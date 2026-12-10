const { classifyRefreshFailure } = require('./classifyRefreshFailure');
const { REFRESH_FAILED } = require('./sessionFailureMessages');

/** Attempts in total, the first included (a design choice: one blip, one more, then give up). */
const MAX_GRANT_ATTEMPTS = 3;
const GRANT_RETRY_DELAY_MS = 250;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The refresh grant with a bounded number of attempts, for the caller that holds the per-session lock (so no
 * second caller presents the refresh token meanwhile). ONLY a transport error, a timeout or a 5xx is
 * attempted again (`sovereign_refresh_failed`); an OAuth refusal (a 4xx with an `error` code) is final for this
 * refresh token and is never presented twice.
 *
 * @template T
 * @param {() => Promise<T>} grant
 * @returns {Promise<T>} the answer of the first attempt that succeeds; else the error of the last one
 */
async function refreshGrantWithRetry(grant) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await grant();
    } catch (error) {
      if (attempt >= MAX_GRANT_ATTEMPTS || classifyRefreshFailure(error).code !== REFRESH_FAILED) {
        throw error;
      }
      await delay(GRANT_RETRY_DELAY_MS * attempt);
    }
  }
}

module.exports = { MAX_GRANT_ATTEMPTS, refreshGrantWithRetry };
