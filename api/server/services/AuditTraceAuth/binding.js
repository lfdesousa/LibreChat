const { createHash } = require('crypto');
const jwt = require('jsonwebtoken');

/**
 * The user an OpenID session is bound to, tied to the refresh token actually PRESENTED:
 *  1. the server-side `userId` the session record carries (written at login and preserved by
 *     every refresh, so a refresh token the mid-turn source rotated never breaks the binding);
 *  2. else the signed `openid_user_id` cookie whose `refreshTokenHash` equals the hash of the
 *     presented refresh token (a signed binding minted for ANOTHER token does not count);
 *  3. else `null`: no binding, no identity.
 *
 * Shared by the refresh endpoint and the silent re-authentication, so both answer "whose session is
 * this" with one definition.
 *
 * @param {{ session?: { openidTokens?: { userId?: unknown } } }} req
 * @param {Record<string, string>} parsedCookies
 * @param {string | undefined} presentedRefreshToken
 * @returns {string | null}
 */
const getBoundOpenIDUserId = (req, parsedCookies, presentedRefreshToken) => {
  const sessionUserId = req.session?.openidTokens?.userId;
  if (typeof sessionUserId === 'string' && sessionUserId) {
    return sessionUserId;
  }
  const signed = parsedCookies.openid_user_id;
  if (!signed || !process.env.JWT_REFRESH_SECRET || !presentedRefreshToken) {
    return null;
  }
  try {
    const payload = jwt.verify(signed, process.env.JWT_REFRESH_SECRET);
    const hash = createHash('sha256').update(presentedRefreshToken).digest('base64url');
    return typeof payload === 'object' &&
      payload != null &&
      typeof payload.id === 'string' &&
      payload.refreshTokenHash === hash
      ? payload.id
      : null;
  } catch {
    return null;
  }
};

module.exports = { getBoundOpenIDUserId };
