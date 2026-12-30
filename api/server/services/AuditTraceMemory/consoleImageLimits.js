/**
 * The three numbers the console's image upload route needs, read from the BFF
 * (`GET /console/images/limits`), which has them from the request-limits policy (IR-1 ADDENDUM-6).
 *
 * No number here is a setting. The BFF is asked with the caller's own token, at most once per
 * `REFRESH_MS`; one question serves every upload that arrives while it is open. When the BFF does
 * not answer, or answers anything but three positive whole numbers, the last good answer stays in
 * force; before any good answer, the policy's built-in defaults. The BFF enforces the same policy
 * on the same request, so a console that is behind can refuse too early or pass on a body the BFF
 * then refuses, never admit one.
 */
const axios = require('axios');
const { logger } = require('@librechat/data-schemas');

const { getConfig } = require('./config');

const LIMITS_PATH = '/console/images/limits';
/** The policy's built-in defaults for these three fields. */
const DEFAULTS = Object.freeze({
  image_request_max_bytes: 51048576,
  console_discard_timeout_seconds: 30,
  console_discard_max_bytes: 204194304,
});
const FIELDS = Object.keys(DEFAULTS);
/** How old an answer may be before the BFF is asked again. */
const REFRESH_MS = 30000;
/** An upload does not wait longer than this for the limits. */
const ASK_TIMEOUT_MS = 2000;
/** The answer is four short fields: anything larger is not it. */
const ANSWER_MAX_BYTES = 4096;

let inForce = DEFAULTS;
let askedAt = null;
let asking = null;

const wellFormed = (limits) =>
  limits !== null &&
  typeof limits === 'object' &&
  FIELDS.every((field) => Number.isSafeInteger(limits[field]) && limits[field] > 0);

const ask = async (token) => {
  try {
    const response = await axios.get(
      `${getConfig().bffBaseUrl.replace(/\/+$/, '')}${LIMITS_PATH}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        timeout: ASK_TIMEOUT_MS,
        maxContentLength: ANSWER_MAX_BYTES,
        /** The token is for the BFF only. */
        maxRedirects: 0,
        validateStatus: (status) => status === 200,
      },
    );
    const limits = response.data?.limits;
    if (!wellFormed(limits)) {
      throw Object.assign(new Error('not three positive whole numbers'), { code: 'malformed' });
    }
    inForce = Object.freeze(Object.fromEntries(FIELDS.map((field) => [field, limits[field]])));
  } catch (error) {
    /** Never the error itself: a transport error carries its request, and that carries the token. */
    logger.warn('[consoleImageLimits] the BFF gave no limits; the last known ones stay in force', {
      name: error?.name,
      code: error?.code,
      status: error?.response?.status,
    });
  }
  askedAt = Date.now();
  return inForce;
};

/**
 * The limits for one upload. Never rejects.
 *
 * @param {string} token - the caller's access token.
 * @returns {Promise<typeof DEFAULTS>}
 */
const currentLimits = (token) => {
  if (askedAt !== null && Date.now() - askedAt < REFRESH_MS) {
    return Promise.resolve(inForce);
  }
  if (asking === null) {
    asking = ask(token).finally(() => {
      asking = null;
    });
  }
  return asking;
};

/** What is in force without asking: for an answer decided before there is a token. */
const lastKnownLimits = () => inForce;

module.exports = { currentLimits, lastKnownLimits, DEFAULTS, REFRESH_MS, LIMITS_PATH };
