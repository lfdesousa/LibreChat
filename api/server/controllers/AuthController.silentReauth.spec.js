/**
 * PILOT-IDLE-SESSION-LOGIN ADDENDUM-3 (WU-R): when the IdP grants the refresh but no console-audience id_token
 * is at hand, the refresh endpoint hands the browser NO token and asks it to re-authenticate silently
 * (`X-AuditTrace-Refresh-Outcome: sovereign_reauth_required`). The console never signs a token for an OpenID
 * session, and the access token never reaches the browser.
 *
 * The harness below (mocks, key, `browser`, `refresh`, `gate`) is the ADDENDUM-2 RED file's, unchanged except for
 * a `generateToken` double on `~/models` (to prove it is never called) and the real `setOpenIDAuthTokens` import.
 * Real on the path: `refreshController`, `setOpenIDAuthTokens`, the per-session lock, the real `requireJwtAuth`
 * over both real strategies. Doubles: the IdP grant, the JWKS key, the database.
 *
 * Destination: api/server/controllers/AuthController.silentReauth.spec.js
 */
jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), debug: jest.fn(), warn: jest.fn(), info: jest.fn() },
  getTenantId: jest.fn(() => undefined),
  runAsSystem: (callback) => callback(),
  DEFAULT_SESSION_EXPIRY: 900000,
  DEFAULT_REFRESH_TOKEN_EXPIRY: 604800000,
}));
jest.mock('librechat-data-provider', () => ({
  ErrorTypes: {},
  CacheKeys: { AUTH_USER_DOC: 'AUTH_USER_DOC' },
  SystemRoles: { USER: 'USER', ADMIN: 'ADMIN' },
  errorsToString: jest.fn(),
}));
jest.mock('@librechat/api', () => {
  const jsonwebtoken = require('jsonwebtoken');
  return {
    OPENID_EXPIRY_BUFFER_SECONDS: 30,
    AGENT_TRIGGER_SCOPE: 'agent_trigger',
    tenantContextMiddleware: (_req, _res, next) => next(),
    getAuthFailureReasonCategory: jest.fn(() => 'category'),
    buildSafeAuthLogContext: jest.fn(() => ({})),
    recordRumProxyRequest: jest.fn(),
    math: jest.fn((value, fallback) => fallback),
    isEnabled: jest.fn((value) => value === 'true' || value === true),
    findOpenIDUser: jest.fn(),
    getOpenIdEmail: jest.fn(() => undefined),
    getOpenIdIssuer: jest.fn(() => 'https://issuer.example.test/realms/audittrace'),
    normalizeOpenIdIssuer: (value) =>
      typeof value === 'string' ? value.replace(/\/+$/, '') : undefined,
    buildOpenIDRefreshParams: jest.fn(() => ({ scope: 'openid profile email' })),
    buildAuthUserDocCacheKey: jest.fn(() => 'auth-user-doc-key'),
    getAuthUserDocCacheMode: jest.fn(() => 'off'),
    getCachedAuthUserDoc: jest.fn(),
    invalidateCachedAuthUserDoc: jest.fn(),
    setCachedAuthUserDoc: jest.fn(),
    getHttpsProxyAgent: jest.fn(() => undefined),
    isAccessTokenJwt: jest.fn(() => true),
    storeOpenIdSession: jest.fn(),
    checkEmailConfig: jest.fn(),
    isEmailDomainAllowed: jest.fn(),
    shouldUseSecureCookie: jest.fn(() => false),
    resolveAppConfigForUser: jest.fn(async () => ({})),
    setCloudFrontCookies: jest.fn(() => false),
    getCloudFrontConfig: jest.fn(() => null),
    parseCloudFrontCookieScope: jest.fn(() => null),
    CLOUDFRONT_SCOPE_COOKIE: 'LibreChat-CloudFront-Scope',
    getValidOpenIdReuseUserId: (openidUserId, secret = process.env.JWT_REFRESH_SECRET) => {
      if (!openidUserId || !secret) return null;
      try {
        const payload = jsonwebtoken.verify(openidUserId, secret);
        return typeof payload === 'object' && payload != null && typeof payload.id === 'string'
          ? payload.id
          : null;
      } catch {
        return null;
      }
    },
  };
});
jest.mock('~/models', () => ({
  deleteAllUserSessions: jest.fn(),
  getUserById: jest.fn(),
  findSession: jest.fn(),
  updateUser: jest.fn(),
  findUser: jest.fn(),
  isAgentTriggerPrincipalActive: jest.fn(() => true),
  generateToken: jest.fn(async () => 'console-signed-token'),
}));
jest.mock('~/strategies/validators', () => ({ registerSchema: { safeParse: jest.fn() } }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn().mockResolvedValue({}) }));
jest.mock('~/server/utils', () => ({ sendEmail: jest.fn() }));
jest.mock('~/server/services/GraphTokenService', () => ({ getGraphApiToken: jest.fn() }));
jest.mock('~/cache/getLogStores', () =>
  jest.fn(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() })),
);
jest.mock('openid-client', () => ({ refreshTokenGrant: jest.fn() }));
const mockKey = { publicPem: null };
jest.mock('jwks-rsa', () =>
  Object.assign(
    jest.fn(() => ({
      getSigningKey: jest.fn(async () => ({ getPublicKey: () => mockKey.publicPem })),
    })),
    { passportJwtSecret: jest.fn(() => (_req, _rawJwt, done) => done(null, mockKey.publicPem)) },
  ),
);
/** The real AuthService, with the two Mongo-backed session-document writers doubled. */
jest.mock('~/server/services/AuthService', () => ({
  ...jest.requireActual('~/server/services/AuthService'),
  storeOpenIDSession: jest.fn(),
  deleteOpenIDSessionDocument: jest.fn(),
}));
/** `~/strategies` (the index) pulls every login strategy; the controller needs three names of it. */
jest.mock('~/strategies', () => ({
  getOpenIdConfig: jest.fn(),
  getOpenIdEmail: jest.fn(() => undefined),
  verifyOpenIdAccessToken: (...args) =>
    jest.requireActual('~/strategies/openIdJwtStrategy').verifyOpenIdAccessToken(...args),
}));

const { createHash, generateKeyPairSync } = require('crypto');
const jwt = require('jsonwebtoken');
const passport = require('passport');
const openIdClient = require('openid-client');
const { findOpenIDUser } = require('@librechat/api');
const { getUserById, generateToken } = require('~/models');
const { setOpenIDAuthTokens } = require('~/server/services/AuthService');
const { getOpenIdConfig } = require('~/strategies');
const { refreshController } = require('./AuthController');

const ISSUER = 'https://issuer.example.test/realms/audittrace';
const CLIENT = 'audittrace-librechat';
const SUB = 'kc-sub-A';
const USER = {
  _id: { toString: () => 'user-A' },
  email: 'a@example.test',
  openidId: SUB,
  role: 'USER',
  provider: 'openid',
};
const T0_MS = Date.UTC(2026, 11, 10, 14, 17, 47);
const IDLE_MS = 330_000;
const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = key.privateKey.export({ type: 'pkcs8', format: 'pem' });
const sign = (claims, issuedAtMs) => {
  const iat = Math.floor(issuedAtMs / 1000);
  return jwt.sign(
    { sub: SUB, iss: ISSUER, azp: CLIENT, iat, exp: iat + 300, ...claims },
    privatePem,
    {
      algorithm: 'RS256',
      keyid: 'kid-1',
      noTimestamp: true,
    },
  );
};
/** Claim shapes measured on Keycloak 24.0.5 with the chart realm. */
const idToken = (atMs) => sign({ aud: CLIENT, typ: 'ID' }, atMs);
const accessToken = (atMs) => sign({ aud: 'audittrace-server', typ: 'Bearer' }, atMs);
const envBefore = { ...process.env };
const hashOf = (rt) => createHash('sha256').update(rt).digest('base64url');

function browser(session) {
  const binding = jwt.sign(
    { id: 'user-A', refreshTokenHash: hashOf('rt-0') },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: 36000 },
  );
  return {
    headers: { cookie: `token_provider=openid; refreshToken=rt-0; openid_user_id=${binding}` },
    sessionID: 'sid-1',
    session,
  };
}
async function refresh(session) {
  const res = { statusCode: 200, headers: {} };
  res.status = jest.fn((code) => ((res.statusCode = code), res));
  res.set = jest.fn((name, value) => ((res.headers[String(name).toLowerCase()] = value), res));
  res.setHeader = res.set;
  for (const name of ['send', 'json', 'redirect']) {
    res[name] = jest.fn((body) => ((res.body = body), res));
  }
  res.cookie = jest.fn(() => res);
  await refreshController(browser(session), res);
  return {
    status: res.statusCode,
    token: res.body?.token,
    outcome: res.headers['x-audittrace-refresh-outcome'],
  };
}
/** Runs ONE bearer through the console's own gate: the real `requireJwtAuth`, both real strategies. */
function gate(token, session) {
  const requireJwtAuth = require('~/server/middleware/requireJwtAuth');
  const req = {
    ...browser(session),
    method: 'GET',
    url: '/api/user',
    originalUrl: '/api/user',
    path: '/api/user',
  };
  req.headers = { ...req.headers, authorization: `Bearer ${token}` };
  return new Promise((resolve) => {
    const res = { headersSent: false };
    res.status = (code) => ((res.statusCode = code), res);
    res.json = () => resolve(`refused: ${res.statusCode}`);
    res.end = res.json;
    requireJwtAuth(req, res, (err) =>
      resolve(err ? `error: ${err.message}` : `accepted: ${req.user?.id} via ${req.authStrategy}`),
    );
  });
}
/** AC-R1 as one value: what the console does with the bearer a refresh answer carries. */
const fateOfAnswer = async (answer, session) =>
  answer.token ? gate(answer.token, session) : `withheld: ${answer.status}`;

describe('WU-R: silent re-authentication, the console never issues a token (PILOT-IDLE-SESSION-LOGIN ADDENDUM-3)', () => {
  let session;
  let now;
  let lastAccess;

  beforeEach(() => {
    now = T0_MS;
    jest.useFakeTimers({ now, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    Object.assign(process.env, {
      OPENID_REUSE_TOKENS: 'true',
      OPENID_CLIENT_ID: CLIENT,
      JWT_REFRESH_SECRET: 'refresh-secret',
      JWT_SECRET: 'console-secret',
    });
    delete process.env.OPENID_AUDIENCE;
    mockKey.publicPem = key.publicKey.export({ type: 'spki', format: 'pem' });
    const config = { serverMetadata: () => ({ issuer: ISSUER, jwks_uri: `${ISSUER}/certs` }) };
    getOpenIdConfig.mockReturnValue(config);
    getUserById.mockResolvedValue(USER);
    findOpenIDUser.mockResolvedValue({ user: { ...USER }, error: null, migration: false });
    passport.use('openidJwt', require('~/strategies/openIdJwtStrategy')(config));
    passport.use('jwt', require('~/strategies/jwtStrategy')());
    openIdClient.refreshTokenGrant.mockReset();
    session = {
      openidTokens: {
        accessToken: accessToken(now),
        idToken: idToken(now),
        refreshToken: 'rt-0',
        lastRefreshedAt: now,
        userId: 'user-A',
      },
    };
  });
  afterEach(() => {
    jest.useRealTimers();
    process.env = { ...envBefore };
  });

  const idle = () => {
    now += IDLE_MS;
    jest.setSystemTime(now);
  };
  /** Every grant answers with tokens issued NOW; `withIdToken` is the measured difference. */
  const idpAnswers = (withIdToken) =>
    openIdClient.refreshTokenGrant.mockImplementation(async () => {
      lastAccess = accessToken(Date.now());
      const id_token = withIdToken ? idToken(Date.now()) : undefined;
      return {
        access_token: lastAccess,
        refresh_token: `rt-${openIdClient.refreshTokenGrant.mock.calls.length}`,
        expires_in: 300,
        token_type: 'Bearer',
        ...(id_token ? { id_token } : {}),
        claims: () => (id_token ? jwt.decode(id_token) : undefined),
      };
    });

  const seen = (answer) => ({
    status: answer.status,
    outcome: answer.outcome,
    hasToken: answer.token !== undefined,
  });
  const REAUTH = { status: 401, outcome: 'sovereign_reauth_required', hasToken: false };
  /** Booleans only, so a failure prints no token. */
  const consoleSigned = (token) => {
    try {
      jwt.verify(token, process.env.JWT_SECRET);
      return true;
    } catch {
      return false;
    }
  };

  it('P13 pin: with an id_token nothing changes: 200, accepted by the primary strategy, no outcome header', async () => {
    idpAnswers(true);
    idle();
    const answer = await refresh(session);
    expect([answer.status, answer.outcome, await fateOfAnswer(answer, session)]).toEqual([
      200,
      undefined,
      'accepted: user-A via openidJwt',
    ]);
  });

  it('P14 pin: no refresh answer carries a console-signed token, and the console signer is never called', async () => {
    const signed = [];
    for (const withIdToken of [true, false]) {
      idpAnswers(withIdToken);
      idle();
      const answer = await refresh(session);
      signed.push(answer.token ? consoleSigned(answer.token) : false);
      jest.setSystemTime(now + 700);
      const again = await refresh(session);
      signed.push(again.token ? consoleSigned(again.token) : false);
    }
    expect(signed).toEqual([false, false, false, false]);
    expect(generateToken).not.toHaveBeenCalled();
  });

  describe('the grant succeeds WITHOUT an id_token (the lost session)', () => {
    beforeEach(() => idpAnswers(false));

    it('R31: the answer is 401 sovereign_reauth_required with no token; the session keeps the refreshed tokens', async () => {
      idle();
      const answer = await refresh(session);
      expect(seen(answer)).toEqual(REAUTH);
      expect(session.openidTokens).toMatchObject({
        accessToken: lastAccess,
        refreshToken: 'rt-1',
        userId: 'user-A',
      });
    });

    it('A3: the answer logs the warn event `refresh_reauth_required` (the live counters count it) and no token value', async () => {
      const { logger } = require('@librechat/data-schemas');
      logger.warn.mockClear();
      idle();
      await refresh(session);
      const events = logger.warn.mock.calls.filter(
        ([, context]) => context?.event_name === 'refresh_reauth_required',
      );
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(lastAccess);
    });

    it('R32: the access token never reaches the browser, on the grant answer or inside the reuse window', async () => {
      idle();
      const first = await refresh(session);
      jest.setSystemTime(now + 700);
      const second = await refresh(session);
      expect([first.token === lastAccess, second.token === lastAccess]).toEqual([false, false]);
      expect(seen(second)).toEqual(REAUTH);
      expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(1);
    });

    it('R33: five concurrent refresh calls make one grant; all five are told to re-authenticate, none gets a token', async () => {
      idle();
      const answers = await Promise.all(Array.from({ length: 5 }, () => refresh(session)));
      expect(answers.map(seen)).toEqual(Array(5).fill(REAUTH));
      expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(1);
    });

    it('R34: after the silent callback stored a fresh tokenset, the next refresh call is accepted without a grant', async () => {
      idle();
      const before = seen(await refresh(session));
      /** What the OpenID callback does today (`createOAuthHandler`): the code grant's tokenset into the session. */
      const at = Date.now();
      const tokenset = {
        access_token: accessToken(at),
        id_token: idToken(at),
        refresh_token: 'rt-silent',
        expires_in: 300,
      };
      const req = browser(session);
      const res = { cookie: jest.fn(), set: jest.fn(), setHeader: jest.fn() };
      setOpenIDAuthTokens(tokenset, req, res, { userId: 'user-A' });
      const answer = await refresh(session);
      expect([before, answer.status, await fateOfAnswer(answer, session)]).toEqual([
        REAUTH,
        200,
        'accepted: user-A via openidJwt',
      ]);
      expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(1);
    });

    it('R35: three idles in a row on a lost session: each asks for one silent re-authentication, one grant each', async () => {
      const answers = [];
      for (let cycle = 0; cycle < 3; cycle += 1) {
        idle();
        answers.push(seen(await refresh(session)));
      }
      expect(answers).toEqual(Array(3).fill(REAUTH));
      expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(3);
    });
  });

  /** ---- carried from ADDENDUM-2 (pins of the gate and the principal check) ---- */
  const idToken0 = () => session.openidTokens.idToken;

  it('P7 pin: three idles in a row WITH an id_token stay signed in, one grant each', async () => {
    idpAnswers(true);
    const fates = [];
    for (let cycle = 0; cycle < 3; cycle += 1) {
      idle();
      fates.push(await fateOfAnswer(await refresh(session), session));
    }
    expect(fates).toEqual(Array(3).fill('accepted: user-A via openidJwt'));
    expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(3);
  });

  it('P8 pin: five concurrent refresh calls WITH an id_token make one grant and all five are accepted', async () => {
    idpAnswers(true);
    idle();
    const answers = await Promise.all(Array.from({ length: 5 }, () => refresh(session)));
    expect(await Promise.all(answers.map((answer) => fateOfAnswer(answer, session)))).toEqual(
      Array(5).fill('accepted: user-A via openidJwt'),
    );
    expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(1);
  });

  it('P9 pin: a grant the IdP refuses yields no token at all (the only road to the login page)', async () => {
    idle();
    openIdClient.refreshTokenGrant.mockRejectedValue(
      Object.assign(new Error('invalid_grant'), {
        error: 'invalid_grant',
        error_description: 'Token is not active',
        status: 400,
      }),
    );
    const answer = await refresh(session);
    expect([answer.token, answer.status]).toEqual([undefined, 403]);
  });

  it('P10 pin (a pin of the GATE, not a recovery mechanism): a console-signed bearer of the bound user passes the real gate of an OpenID session, and is refused once expired', async () => {
    const consoleToken = jwt.sign({ id: 'user-A' }, process.env.JWT_SECRET, { expiresIn: 300 });
    expect(await gate(consoleToken, session)).toBe('accepted: user-A via jwt');
    jest.setSystemTime(now + 301_000);
    expect(await gate(consoleToken, session)).toBe('refused: 401');
  });

  it('R27: a console-signed bearer of ANOTHER user is refused on this OpenID session (principal identity)', async () => {
    const other = { ...USER, _id: { toString: () => 'user-B' }, openidId: 'kc-sub-B' };
    getUserById.mockImplementation(async (id) => (id === 'user-B' ? other : USER));
    const foreign = jwt.sign({ id: 'user-B' }, process.env.JWT_SECRET, { expiresIn: 300 });
    expect(await gate(foreign, session)).toBe('refused: 401');
  });

  it('P11 pin: the refreshed access token is refused by the real gate (both strategies)', async () => {
    idle();
    expect(await gate(accessToken(now), session)).toBe('refused: 401');
  });

  /** ---- carried from ADDENDUM-1 (the measured idle sequence, pins and the access-token rules) ---- */
  it('P1 pin: right after login the refresh endpoint serves the id_token and the primary strategy accepts it', async () => {
    jest.setSystemTime(T0_MS + 500);
    const answer = await refresh(session);
    expect(answer).toMatchObject({ status: 200, token: idToken0() });
    expect(await gate(answer.token, session)).toBe('accepted: user-A via openidJwt');
  });

  it('P2 pin: after 330 s the login id_token is refused as expired (the measured first rejections)', async () => {
    jest.setSystemTime(T0_MS + 330_000);
    expect(await gate(idToken0(), session)).toBe('refused: 401');
  });

  it('P3 pin: a refresh grant that returns an id_token keeps the console signed in; the next call reuses it with no second grant', async () => {
    idpAnswers(true);
    idle();
    const answer = await refresh(session);
    expect(await fateOfAnswer(answer, session)).toBe('accepted: user-A via openidJwt');
    jest.setSystemTime(now + 700);
    const reused = await refresh(session);
    expect(reused.token).toBe(answer.token);
    expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(1);
  });

  describe('the grant succeeds WITHOUT an id_token: what reaches the browser (ADDENDUM-1 R11 to R13, kept)', () => {
    beforeEach(() => idpAnswers(false));

    it("R11: the refresh answer never carries a bearer the console's gate refuses", async () => {
      idle();
      expect(await fateOfAnswer(await refresh(session), session)).toMatch(
        /^(accepted: user-A via \w+|withheld: \d+)$/,
      );
    });

    it('R12: the next refresh call (the reuse branch) never carries one either, and makes no second grant', async () => {
      idle();
      await refresh(session);
      jest.setSystemTime(now + 700);
      expect(await fateOfAnswer(await refresh(session), session)).toMatch(
        /^(accepted: user-A via \w+|withheld: \d+)$/,
      );
      expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(1);
    });

    it('R13: the access token is never sent to the browser (grant answer and reuse answer, and never in a response body)', async () => {
      idle();
      const first = await refresh(session);
      jest.setSystemTime(now + 700);
      const second = await refresh(session);
      expect([first.token === lastAccess, second.token === lastAccess]).toEqual([false, false]);
    });
  });

  /** ---- ADDENDUM-1 R16 ... R17: the outcome vocabulary and the defect signal ---- */
  describe('R16: every non-token answer of the OpenID branch names its outcome; statuses unchanged', () => {
    const grantRefused = (fields) =>
      openIdClient.refreshTokenGrant.mockRejectedValue(Object.assign(new Error('grant'), fields));

    it('no refresh token anywhere: 200 `Refresh token not provided` with sovereign_session_expired', async () => {
      const res = { statusCode: 200, headers: {} };
      res.status = jest.fn((code) => ((res.statusCode = code), res));
      res.set = jest.fn((name, value) => ((res.headers[String(name).toLowerCase()] = value), res));
      res.send = jest.fn((body) => ((res.body = body), res));
      await refreshController(
        {
          headers: { cookie: 'token_provider=openid' },
          sessionID: 'sid-none',
          session: { openidTokens: {} },
        },
        res,
      );
      expect([res.statusCode, res.body, res.headers['x-audittrace-refresh-outcome']]).toEqual([
        200,
        'Refresh token not provided',
        'sovereign_session_expired',
      ]);
    });

    it.each([
      [
        'invalid_grant naming the session',
        { error: 'invalid_grant', error_description: 'Session not active', status: 400 },
        'sovereign_sso_session_ended',
      ],
      [
        'another OAuth 4xx',
        { error: 'invalid_client', status: 401 },
        'sovereign_refresh_token_rejected',
      ],
      ['a 5xx', { status: 503 }, 'sovereign_refresh_failed'],
      ['a transport error', { code: 'ECONNRESET' }, 'sovereign_refresh_failed'],
    ])('%s: status 403 as before, the named outcome', async (_name, fields, outcome) => {
      idle();
      grantRefused(fields);
      const promise = refresh(session);
      await jest.advanceTimersByTimeAsync(2_000);
      const answer = await promise;
      expect([answer.status, answer.outcome]).toEqual([403, outcome]);
    });

    it('the binding refusals (no binding; a subject that is not the bound user) are sovereign_refresh_token_rejected with status 401', async () => {
      idle();
      idpAnswers(false);
      getUserById.mockResolvedValue({ ...USER, openidId: 'kc-sub-OTHER' });
      const answer = await refresh(session);
      expect([answer.status, answer.outcome]).toEqual([401, 'sovereign_refresh_token_rejected']);
    });
  });

  it('R17: a rejection after a refresh grant logs `since_refresh_s` (a number); a request with no refreshed session logs none', async () => {
    const { buildSafeAuthLogContext } = require('@librechat/api');
    const rejected = () =>
      buildSafeAuthLogContext.mock.calls
        .map(([, , extra]) => extra)
        .filter((extra) => extra?.event_name === 'jwt_auth_rejected');
    buildSafeAuthLogContext.mockClear();
    jest.setSystemTime(T0_MS + 330_000);
    await gate(idToken0(), session);
    expect(rejected().map((extra) => extra.since_refresh_s)).toEqual([330]);
    buildSafeAuthLogContext.mockClear();
    await gate(idToken0(), {
      openidTokens: { ...session.openidTokens, lastRefreshedAt: undefined },
    });
    expect(
      rejected().map((extra) => 'since_refresh_s' in extra && extra.since_refresh_s !== undefined),
    ).toEqual([false]);
  });

  /** ---- ADDENDUM-2 (3'): bounded attempts, inside the lock ---- */
  describe('R29: a failing IdP is attempted a bounded number of times; a refusing IdP never again', () => {
    it('the grant fails twice (transport), then succeeds: ONE answer, 200, 3 attempts', async () => {
      idle();
      const ok = async () => {
        const at = Date.now();
        return {
          access_token: accessToken(at),
          id_token: idToken(at),
          refresh_token: 'rt-9',
          expires_in: 300,
          claims: () => jwt.decode(idToken(at)),
        };
      };
      openIdClient.refreshTokenGrant
        .mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
        .mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
        .mockImplementationOnce(ok);
      const promise = refresh(session);
      await jest.advanceTimersByTimeAsync(5_000);
      const answer = await promise;
      expect([answer.status, openIdClient.refreshTokenGrant.mock.calls.length]).toEqual([200, 3]);
    });

    it('three failures in a row: the last error decides (403 + sovereign_refresh_failed) after exactly 3 attempts', async () => {
      idle();
      openIdClient.refreshTokenGrant.mockRejectedValue(
        Object.assign(new Error('boom'), { status: 502 }),
      );
      const promise = refresh(session);
      await jest.advanceTimersByTimeAsync(10_000);
      const answer = await promise;
      expect([
        answer.status,
        answer.outcome,
        openIdClient.refreshTokenGrant.mock.calls.length,
      ]).toEqual([403, 'sovereign_refresh_failed', 3]);
    });

    it('invalid_grant: ONE attempt, no token', async () => {
      idle();
      openIdClient.refreshTokenGrant.mockRejectedValue(
        Object.assign(new Error('invalid_grant'), {
          error: 'invalid_grant',
          error_description: 'Token is not active',
          status: 400,
        }),
      );
      const answer = await refresh(session);
      expect([answer.token, openIdClient.refreshTokenGrant.mock.calls.length]).toEqual([
        undefined,
        1,
      ]);
    });
  });
});
