/**
 * What the session remembers about silent re-authentication starts, and who may start one
 * (PILOT-IDLE-SESSION-LOGIN ADDENDUM-3 and -4).
 *
 * The OpenID strategy keeps ONE pending authorization request per session and a later start overwrites
 * it. So the session also remembers the `state` of its last few silent starts: a callback carrying the
 * PENDING one goes to the strategy; one carrying an EARLIER one is answered `retry` without calling the
 * strategy (its request was superseded); an unknown one is not silent at all and takes the interactive
 * path. States are compared in constant time.
 */
const { createHash, timingSafeEqual } = require('crypto');
const cookies = require('cookie');
const { getBoundOpenIDUserId } = require('./binding');

/** How many silent starts a session remembers (a design choice: one renewal, its `retry`, and reloads). */
const REMEMBERED_STATES = 4;

const digest = (value) => createHash('sha256').update(value).digest();
const sameState = (a, b) => timingSafeEqual(digest(a), digest(b));

/**
 * The ONLY accepted shape of a silent start: a navigation of a frame the console's own page opened.
 * A same-site page sends `same-site`, another site `cross-site`, a typed address `none`, and an absent
 * header (a client that sends no Fetch Metadata) is refused too: fail closed.
 *
 * @param {{ headers?: Record<string, string | string[] | undefined> }} req
 * @returns {{ ok: true } | { ok: false, reason: 'fetch_metadata_absent' | 'fetch_metadata_refused' }}
 */
function checkSilentStartOrigin(req) {
  const site = req.headers?.['sec-fetch-site'];
  const dest = req.headers?.['sec-fetch-dest'];
  if (site === undefined && dest === undefined) {
    return { ok: false, reason: 'fetch_metadata_absent' };
  }
  return site === 'same-origin' && dest === 'iframe'
    ? { ok: true }
    : { ok: false, reason: 'fetch_metadata_refused' };
}

/**
 * @param {import('express').Request} req
 * @returns {string | null} the user the request's OpenID session is bound to, or `null`
 */
function getSilentBoundUserId(req) {
  const parsed = req.headers?.cookie ? cookies.parse(req.headers.cookie) : {};
  const presented = req.session?.openidTokens?.refreshToken || parsed.refreshToken;
  return getBoundOpenIDUserId(req, parsed, presented);
}

/**
 * @param {{ session?: { silentReauth?: { states?: string[] } } }} req
 * @param {string} state - the `state` of the start about to be made
 */
function rememberSilentStart(req, state) {
  const previous = req.session?.silentReauth?.states ?? [];
  req.session.silentReauth = { states: [...previous, state].slice(-REMEMBERED_STATES) };
}

/**
 * @param {import('express').Request} req - a GET of the callback
 * @returns {'pending' | 'earlier' | 'none'}
 */
function classifySilentCallback(req) {
  const candidate = req.query?.state;
  const states = req.session?.silentReauth?.states;
  if (typeof candidate !== 'string' || !candidate || !Array.isArray(states) || !states.length) {
    return 'none';
  }
  if (sameState(candidate, states[states.length - 1])) {
    return 'pending';
  }
  return states.some((remembered) => sameState(candidate, remembered)) ? 'earlier' : 'none';
}

/**
 * Whether this request of the OAuth router belongs to the silent pair, and so is not counted by the
 * per-address login limiter: the silent start, or the callback of a silent start of THIS session.
 *
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function isSilentRequest(req) {
  if (req.method !== 'GET') {
    return false;
  }
  if (req.path === '/openid/silent') {
    return true;
  }
  return req.path === '/openid/callback' && classifySilentCallback(req) !== 'none';
}

module.exports = {
  REMEMBERED_STATES,
  checkSilentStartOrigin,
  getSilentBoundUserId,
  rememberSilentStart,
  classifySilentCallback,
  isSilentRequest,
};
