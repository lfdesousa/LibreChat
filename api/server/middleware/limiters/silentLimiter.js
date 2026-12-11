const rateLimit = require('express-rate-limit');
const { limiterCache } = require('@librechat/api');
const { sendSilentOutcome } = require('~/server/services/AuditTraceAuth/silentOutcome');

/**
 * The budget of the silent re-authentication START, per BOUND USER (never per address: several users can
 * share one address, and the address budget belongs to the interactive login). 20 starts per 5 minutes is far
 * above one renewal per token lifetime plus reloads and one `retry`, and far below a loop.
 *
 * It sits behind the Fetch Metadata and binding checks, so a refused start costs nothing. It has its own store
 * key and never scores a violation (`logViolation` returns for a request without a user). A refusal is the
 * outcome document `failed` with status 429, so the frame reports at once instead of timing out.
 */
const SILENT_WINDOW_MS = 5 * 60 * 1000;
const SILENT_MAX_STARTS = 20;

const silentLimiter = rateLimit({
  windowMs: SILENT_WINDOW_MS,
  limit: SILENT_MAX_STARTS,
  keyGenerator: (_req, res) => res.locals.silentBoundUserId,
  store: limiterCache('silent_limiter'),
  handler: (_req, res) => sendSilentOutcome(res, 'failed', { status: 429, reason: 'rate_limited' }),
});

module.exports = silentLimiter;
module.exports.SILENT_MAX_STARTS = SILENT_MAX_STARTS;
