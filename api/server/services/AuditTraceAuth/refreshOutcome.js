/**
 * What `POST /api/auth/refresh` tells the browser (PILOT-IDLE-SESSION-LOGIN, ADDENDUM-1 to -4).
 *
 * Two things live here, each as ONE function, so the controller only calls them:
 *  - `chooseRefreshAnswerToken`: the only bearer a refresh answer may carry. It is the grant's
 *    id_token, else the session's still-valid id_token, else nothing. The access token is never a
 *    candidate (its `aud` is the audittrace-server, the console's own gate refuses it), and the console
 *    never signs a token of its own for an OpenID session.
 *  - `setRefreshOutcome`: the `X-AuditTrace-Refresh-Outcome` header every non-token answer of the OpenID
 *    branch carries, so the client reads WHY there is no token instead of guessing from a status.
 */
const jwt = require('jsonwebtoken');
const { OPENID_EXPIRY_BUFFER_SECONDS } = require('@librechat/api');

const REFRESH_OUTCOME_HEADER = 'X-AuditTrace-Refresh-Outcome';
/** The grant succeeded but no console-audience id_token is at hand: the browser must re-authenticate silently. */
const REAUTH_REQUIRED = 'sovereign_reauth_required';

/**
 * @param {unknown} token - a JWT from the trusted server-side session (decoded only: its expiry gates reuse)
 * @param {number} [nowSeconds]
 * @returns {boolean}
 */
const isUnexpiredToken = (token, nowSeconds = Math.floor(Date.now() / 1000)) => {
  if (typeof token !== 'string' || !token) {
    return false;
  }
  const decoded = jwt.decode(token);
  return (
    decoded != null &&
    typeof decoded === 'object' &&
    typeof decoded.exp === 'number' &&
    decoded.exp > nowSeconds + OPENID_EXPIRY_BUFFER_SECONDS
  );
};

/**
 * @param {{ grantIdToken?: string, sessionIdToken?: string }} candidates
 * @returns {{ token: string, type: 'id_token' } | null} `null` means: no bearer, ask for a silent re-authentication
 */
function chooseRefreshAnswerToken({ grantIdToken, sessionIdToken }) {
  if (grantIdToken) {
    return { token: grantIdToken, type: 'id_token' };
  }
  if (isUnexpiredToken(sessionIdToken)) {
    return { token: /** @type {string} */ (sessionIdToken), type: 'id_token' };
  }
  return null;
}

/**
 * @param {import('express').Response} res
 * @param {string} code - one of the `sovereign_*` outcome names
 * @returns {import('express').Response}
 */
function setRefreshOutcome(res, code) {
  return res.set(REFRESH_OUTCOME_HEADER, code);
}

module.exports = {
  REFRESH_OUTCOME_HEADER,
  REAUTH_REQUIRED,
  isUnexpiredToken,
  chooseRefreshAnswerToken,
  setRefreshOutcome,
};
