const cookies = require('cookie');
const jwt = require('jsonwebtoken');
const openIdClient = require('openid-client');
const { logger } = require('@librechat/data-schemas');
const {
  math,
  isEnabled,
  findOpenIDUser,
  getOpenIdIssuer,
  buildOpenIDRefreshParams,
} = require('@librechat/api');
const {
  requestPasswordReset,
  setOpenIDAuthTokens,
  storeOpenIDSession,
  deleteOpenIDSessionDocument,
  setCloudFrontAuthCookies,
  resetPassword,
  setAuthTokens,
  registerUser,
} = require('~/server/services/AuthService');
const {
  deleteAllUserSessions,
  getUserById,
  findSession,
  updateUser,
  findUser,
} = require('~/models');
const { getGraphApiToken } = require('~/server/services/GraphTokenService');
const { getOpenIdConfig, getOpenIdEmail, verifyOpenIdAccessToken } = require('~/strategies');
const { withSessionLock } = require('~/server/services/AuditTraceAuth/refreshLock');
const { reloadSession, saveSession } = require('~/server/services/AuditTraceAuth/settle');
const { getBoundOpenIDUserId } = require('~/server/services/AuditTraceAuth/binding');
const { refreshGrantWithRetry } = require('~/server/services/AuditTraceAuth/refreshGrant');
const {
  classifyRefreshFailure,
} = require('~/server/services/AuditTraceAuth/classifyRefreshFailure');
const {
  SESSION_EXPIRED,
  REFRESH_TOKEN_REJECTED,
} = require('~/server/services/AuditTraceAuth/sessionFailureMessages');
const {
  REAUTH_REQUIRED,
  isUnexpiredToken,
  setRefreshOutcome,
  chooseRefreshAnswerToken,
} = require('~/server/services/AuditTraceAuth/refreshOutcome');

const AUTH_REFRESH_USER_PROJECTION = '-password -__v -totpSecret -backupCodes -federatedTokens';
/**
 * Max age (ms) LibreChat reuses a cached OpenID session token before forcing an IdP refresh.
 * Env-overridable (accepts an arithmetic expression, e.g. `60 * 60 * 24 * 1000`, like
 * `SESSION_EXPIRY`): deployments whose IdP revokes the previous access token on refresh can
 * widen this to the access-token lifetime so a still-valid token is not rotated/revoked out
 * from under downstream consumers (e.g. MCP servers that introspect the bearer). Defaults to
 * 15 minutes.
 */
const OPENID_REUSE_MAX_SESSION_AGE_MS = math(
  process.env.OPENID_REUSE_MAX_SESSION_AGE_MS,
  15 * 60 * 1000,
);

const registrationController = async (req, res) => {
  try {
    const response = await registerUser(req.body);
    const { status, message } = response;
    res.status(status).send({ message });
  } catch (err) {
    logger.error('[registrationController]', err);
    return res.status(500).json({ message: err.message });
  }
};

const sanitizeUserForAuthResponse = (user) => {
  const source = (typeof user?.toObject === 'function' ? user.toObject() : user) || {};
  const {
    password: _pw,
    __v: _v,
    totpSecret: _ts,
    backupCodes: _bc,
    federatedTokens: _ft,
    ...safeUser
  } = source;
  return safeUser;
};

const getValidOpenIDReuseUserId = (parsedCookies) => {
  const openidUserId = parsedCookies.openid_user_id;
  if (!openidUserId || !process.env.JWT_REFRESH_SECRET) {
    return null;
  }

  try {
    const payload = jwt.verify(openidUserId, process.env.JWT_REFRESH_SECRET);
    return typeof payload === 'object' && payload != null && typeof payload.id === 'string'
      ? payload.id
      : null;
  } catch {
    return null;
  }
};

const isRecentOpenIDSessionRefresh = (openidTokens) => {
  const lastRefreshedAt = Number(openidTokens?.lastRefreshedAt);
  const elapsed = Date.now() - lastRefreshedAt;
  return (
    Number.isFinite(lastRefreshedAt) && elapsed >= 0 && elapsed <= OPENID_REUSE_MAX_SESSION_AGE_MS
  );
};

/**
 * What the session can answer with, without an IdP refresh, when it was refreshed recently:
 *  - `{ token, type }`: its still-valid id_token (the console's own gate accepts it);
 *  - `{ reauthRequired: true }`: the last grant came WITHOUT an id_token (its access token is still alive but
 *    the console's gate refuses it), so a second grant cannot help: the browser must re-authenticate silently;
 *  - `null`: nothing alive, the caller makes a grant.
 * The access token is never a candidate: it never reaches the browser.
 */
const getReusableOpenIDSessionToken = (openidTokens) => {
  if (!isRecentOpenIDSessionRefresh(openidTokens)) {
    return null;
  }
  const answer = chooseRefreshAnswerToken({ sessionIdToken: openidTokens?.idToken });
  if (answer) {
    return answer;
  }
  return isUnexpiredToken(openidTokens?.accessToken) ? { reauthRequired: true } : null;
};

const resetPasswordRequestController = async (req, res) => {
  try {
    const resetService = await requestPasswordReset(req);
    if (resetService instanceof Error) {
      return res.status(400).json(resetService);
    } else {
      return res.status(200).json(resetService);
    }
  } catch (e) {
    logger.error('[resetPasswordRequestController]', e);
    return res.status(400).json({ message: e.message });
  }
};

const resetPasswordController = async (req, res) => {
  try {
    const resetPasswordService = await resetPassword(
      req.body.userId,
      req.body.token,
      req.body.password,
    );
    if (resetPasswordService instanceof Error) {
      return res.status(400).json(resetPasswordService);
    } else {
      await deleteAllUserSessions({ userId: req.body.userId });
      return res.status(200).json(resetPasswordService);
    }
  } catch (e) {
    logger.error('[resetPasswordController]', e);
    return res.status(400).json({ message: e.message });
  }
};

/**
 * Once the cookies are re-issued with the active refresh token, the Session document the OLD cookie
 * named is dead weight (and a revocation hole): a mid-turn rotation moves the session's token on
 * while the cookie keeps the login one. The presented and the active tokens are handled by the
 * store (previous token) and kept, respectively. Best effort: a failure is logged, never fails the refresh.
 */
const revokeSupersededCookieSession = async (userId, parsedCookies, ...keptRefreshTokens) => {
  const named = parsedCookies.refreshToken;
  if (!named || keptRefreshTokens.includes(named)) {
    return;
  }
  try {
    await deleteOpenIDSessionDocument(userId, named);
  } catch (error) {
    logger.error('[refreshController] Failed to delete the superseded cookie session', error);
  }
};

/**
 * No bearer the console accepts is at hand: no token, the outcome header, and the browser re-authenticates
 * silently (`GET /oauth/openid/silent`). The console never signs a token for an OpenID session.
 * One warn per recovering GRANT (the reuse window answers the same without a log line).
 */
const sendReauthRequired = (res, flags) => {
  if (flags) {
    logger.warn(
      '[refreshController] OpenID refresh without a usable id_token; silent re-authentication required',
      {
        event_name: 'refresh_reauth_required',
        ...flags,
      },
    );
  }
  setRefreshOutcome(res, REAUTH_REQUIRED);
  return res.status(401).send({ message: 'Silent re-authentication required' });
};

/**
 * A refresh answered WITHOUT an id_token (`tokenset.claims()` is undefined): identity cannot come
 * from the grant, so it comes from the binding to the presented refresh token plus the `sub` of the
 * new access token, verified by the OpenID JWT strategy's own verifier (JWKS signature, issuer
 * allow-list, `azp === OPENID_CLIENT_ID`) and equal to the bound user's `openidId`. Any gap is a
 * 401 to `/login` with nothing stored: never an unverified decode, never a 403 crash.
 */
const completeRefreshWithoutIdToken = async ({
  req,
  res,
  parsedCookies,
  tokenset,
  refreshToken,
  openIdConfig,
}) => {
  const denied = (reason) => {
    logger.warn(`[refreshController] OpenID refresh without id_token refused: ${reason}`);
    setRefreshOutcome(res, REFRESH_TOKEN_REJECTED);
    return res.status(401).redirect('/login');
  };
  const boundUserId = getBoundOpenIDUserId(req, parsedCookies, refreshToken);
  if (!boundUserId) {
    return denied('no_binding');
  }
  let payload;
  try {
    payload = await verifyOpenIdAccessToken(tokenset.access_token, openIdConfig);
  } catch {
    return denied('access_token_not_verified');
  }
  const user = await getUserById(boundUserId, AUTH_REFRESH_USER_PROJECTION);
  if (!user?.openidId || payload?.sub !== user.openidId) {
    return denied('subject_mismatch');
  }
  const activeRefreshToken = tokenset.refresh_token || refreshToken;
  await storeOpenIDSession(user._id.toString(), activeRefreshToken, user.tenantId, refreshToken);
  setOpenIDAuthTokens(tokenset, req, res, {
    userId: user._id.toString(),
    existingRefreshToken: refreshToken,
    tenantId: user.tenantId,
  });
  await revokeSupersededCookieSession(
    user._id.toString(),
    parsedCookies,
    refreshToken,
    activeRefreshToken,
  );
  await saveSession(req.session);
  /** The session keeps the refreshed tokens (the BFF calls and the mid-turn source use them). */
  const answer = chooseRefreshAnswerToken({ sessionIdToken: req.session?.openidTokens?.idToken });
  if (!answer) {
    return sendReauthRequired(res, {
      has_access_token: Boolean(tokenset.access_token),
      has_refresh_token: Boolean(tokenset.refresh_token),
    });
  }
  return res.status(200).send({ token: answer.token, user: sanitizeUserForAuthResponse(user) });
};

/**
 * Serves the session's token without an IdP refresh when it was refreshed recently and is still
 * outside the expiry buffer (the browser's own earlier refresh, or the mid-turn token source).
 * The reuse needs a binding to the user: the signed `openid_user_id` cookie or the session's
 * server-side `userId`.
 *
 * @returns {Promise<import('express').Response|undefined>} the sent response, or `undefined` when no reuse applies
 */
const serveReusableOpenIDSession = async (req, res, parsedCookies) => {
  /**
   * Reuse skips an IdP refresh only for recently-refreshed server-side tokens.
   * Stale, missing, or near-expiry tokens fall through to refreshTokenGrant so
   * upstream revocations and cookie/session extension are checked regularly.
   */
  const reusableSessionToken = getReusableOpenIDSessionToken(req.session?.openidTokens);
  const reuseUserId = reusableSessionToken
    ? (getValidOpenIDReuseUserId(parsedCookies) ?? req.session?.openidTokens?.userId ?? null)
    : null;
  if (!reuseUserId) {
    return undefined;
  }
  const user = await getUserById(reuseUserId, AUTH_REFRESH_USER_PROJECTION);
  if (!user) {
    return undefined;
  }
  if (reusableSessionToken.reauthRequired) {
    return sendReauthRequired(res);
  }
  const cloudFrontCookiesSet = setCloudFrontAuthCookies(req, res, user);
  logger.debug('[refreshController] OpenID session token reused', {
    token_type: reusableSessionToken.type,
    has_id_token: Boolean(req.session?.openidTokens?.idToken),
    has_access_token: Boolean(req.session?.openidTokens?.accessToken),
    cloudfront_cookies_set: cloudFrontCookiesSet,
  });
  return res.status(200).send({
    token: reusableSessionToken.token,
    user: sanitizeUserForAuthResponse(user),
  });
};

const reloadOpenIDSession = (req) =>
  reloadSession(req.session).catch(() => {
    logger.debug('[refreshController] OpenID session reload failed; using the request copy');
  });

/**
 * The OpenID refresh grant, run under the per-session lock the mid-turn token source shares
 * (`AuditTraceAuth/refreshLock`): the session is re-read once the lock is held, so a token the
 * source refreshed while this request waited is reused instead of presented a second time.
 */
const refreshOpenIdSession = async (req, res, parsedCookies) => {
  await reloadOpenIDSession(req);
  /** For OpenID users, read refresh token from session to avoid large cookie issues */
  const refreshToken = req.session?.openidTokens?.refreshToken || parsedCookies.refreshToken;

  if (!refreshToken) {
    setRefreshOutcome(res, SESSION_EXPIRED);
    return res.status(200).send('Refresh token not provided');
  }

  try {
    const reused = await serveReusableOpenIDSession(req, res, parsedCookies);
    if (reused) {
      return reused;
    }

    const openIdConfig = getOpenIdConfig();
    const refreshParams = buildOpenIDRefreshParams();
    logger.debug('[refreshController] OpenID refresh params', {
      has_scope: Boolean(process.env.OPENID_SCOPE),
      has_refresh_audience: Boolean(process.env.OPENID_REFRESH_AUDIENCE),
    });
    const tokenset = await refreshGrantWithRetry(() =>
      openIdClient.refreshTokenGrant(openIdConfig, refreshToken, refreshParams),
    );
    logger.debug('[refreshController] OpenID refresh succeeded', {
      has_access_token: Boolean(tokenset.access_token),
      has_id_token: Boolean(tokenset.id_token),
      has_refresh_token: Boolean(tokenset.refresh_token),
      expires_in: tokenset.expires_in,
    });
    const claims = tokenset.claims();
    if (!claims) {
      return await completeRefreshWithoutIdToken({
        req,
        res,
        parsedCookies,
        tokenset,
        refreshToken,
        openIdConfig,
      });
    }
    const openidIssuer = getOpenIdIssuer(claims, openIdConfig);
    const { user, error, migration } = await findOpenIDUser({
      findUser,
      email: getOpenIdEmail(claims),
      openidId: claims.sub,
      openidIssuer,
      idOnTheSource: claims.oid,
      strategyName: 'refreshController',
    });

    logger.debug(
      `[refreshController] findOpenIDUser result: user=${user?.email ?? 'null'}, error=${error ?? 'null'}, migration=${migration}, userOpenidId=${user?.openidId ?? 'null'}, claimsSub=${claims.sub}`,
    );

    if (error || !user) {
      logger.warn(
        `[refreshController] Redirecting to /login: error=${error ?? 'null'}, user=${user ? 'exists' : 'null'}`,
      );
      setRefreshOutcome(res, REFRESH_TOKEN_REJECTED);
      return res.status(401).redirect('/login');
    }

    // Handle migration: update user with openidId if found by email without openidId
    // Also handle case where user has mismatched openidId (e.g., after database switch)
    if (migration || user.openidId !== claims.sub) {
      const reason = migration ? 'migration' : 'openidId mismatch';
      await updateUser(user._id.toString(), {
        provider: 'openid',
        openidId: claims.sub,
        ...(openidIssuer ? { openidIssuer } : {}),
      });
      logger.info(
        `[refreshController] Updated user ${user.email} openidId (${reason}): ${user.openidId ?? 'null'} -> ${claims.sub}`,
      );
    }

    const activeRefreshToken = tokenset.refresh_token || refreshToken;
    await storeOpenIDSession(user._id.toString(), activeRefreshToken, user.tenantId, refreshToken);
    const token = setOpenIDAuthTokens(tokenset, req, res, {
      userId: user._id.toString(),
      existingRefreshToken: refreshToken,
      tenantId: user.tenantId,
    });
    await revokeSupersededCookieSession(
      user._id.toString(),
      parsedCookies,
      refreshToken,
      activeRefreshToken,
    );
    await saveSession(req.session);

    return res.status(200).send({ token, user: sanitizeUserForAuthResponse(user) });
  } catch (error) {
    logger.error('[refreshController] OpenID token refresh error', error);
    setRefreshOutcome(res, classifyRefreshFailure(error).code);
    return res.status(403).send('Invalid OpenID refresh token');
  }
};

const refreshController = async (req, res) => {
  const parsedCookies = req.headers.cookie ? cookies.parse(req.headers.cookie) : {};
  const token_provider = parsedCookies.token_provider;

  if (token_provider === 'openid' && isEnabled(process.env.OPENID_REUSE_TOKENS)) {
    /**
     * Decide on the STORED state first: this request's session copy can be a whole turn old, and
     * a request with no refresh token must not queue for the lock. The grant itself runs under
     * the lock, where the session is re-read once more.
     */
    await reloadOpenIDSession(req);
    if (!(req.session?.openidTokens?.refreshToken || parsedCookies.refreshToken)) {
      setRefreshOutcome(res, SESSION_EXPIRED);
      return res.status(200).send('Refresh token not provided');
    }
    return withSessionLock(req.sessionID, () => refreshOpenIdSession(req, res, parsedCookies));
  }

  /** For non-OpenID users, read refresh token from cookies */
  const refreshToken = parsedCookies.refreshToken;
  if (!refreshToken) {
    return res.status(200).send('Refresh token not provided');
  }

  try {
    const payload = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
    const user = await getUserById(payload.id, AUTH_REFRESH_USER_PROJECTION);
    if (!user) {
      return res.status(401).redirect('/login');
    }

    const userId = payload.id;

    if (process.env.NODE_ENV === 'CI') {
      const token = await setAuthTokens(userId, res, null, req);
      return res.status(200).send({ token, user: sanitizeUserForAuthResponse(user) });
    }

    /** Session with the hashed refresh token */
    const session = await findSession(
      {
        userId: userId,
        refreshToken: refreshToken,
      },
      { lean: false },
    );

    if (session && session.expiration > new Date()) {
      const token = await setAuthTokens(userId, res, session, req);

      res.status(200).send({ token, user: sanitizeUserForAuthResponse(user) });
    } else if (req?.query?.retry) {
      // Retrying from a refresh token request that failed (401)
      res.status(403).send('No session found');
    } else if (payload.exp < Date.now() / 1000) {
      res.status(403).redirect('/login');
    } else {
      res.status(401).send('Refresh token expired or not found for this user');
    }
  } catch (err) {
    logger.error(`[refreshController] Invalid refresh token:`, err);
    res.status(403).send('Invalid refresh token');
  }
};

const graphTokenController = async (req, res) => {
  try {
    // Validate user is authenticated via Entra ID
    if (!req.user.openidId || req.user.provider !== 'openid') {
      return res.status(403).json({
        message: 'Microsoft Graph access requires Entra ID authentication',
      });
    }

    // Check if OpenID token reuse is active (required for on-behalf-of flow)
    if (!isEnabled(process.env.OPENID_REUSE_TOKENS)) {
      return res.status(403).json({
        message: 'SharePoint integration requires OpenID token reuse to be enabled',
      });
    }

    const scopes = req.query.scopes;
    if (!scopes) {
      return res.status(400).json({
        message: 'Graph API scopes are required as query parameter',
      });
    }

    const accessToken = req.user.federatedTokens?.access_token;
    if (!accessToken) {
      return res.status(401).json({
        message: 'No federated access token available for token exchange',
      });
    }

    const tokenResponse = await getGraphApiToken(req.user, accessToken, scopes);

    res.json(tokenResponse);
  } catch (error) {
    logger.error('[graphTokenController] Failed to obtain Graph API token:', error);
    res.status(500).json({
      message: 'Failed to obtain Microsoft Graph token',
    });
  }
};

module.exports = {
  refreshController,
  registrationController,
  resetPasswordController,
  resetPasswordRequestController,
  graphTokenController,
};
