const { sendSilentOutcome } = require('./silentOutcome');
const {
  checkSilentStartOrigin,
  getSilentBoundUserId,
  rememberSilentStart,
} = require('./silentState');

/**
 * `GET /oauth/openid/silent`: the login strategy with `prompt=none`, for the console's own hidden frame.
 *
 * The checks run in this order, and each ends in an outcome document, so a refused start costs nothing
 * downstream (no strategy call, no budget):
 *  1. Fetch Metadata: only a frame the console's own page opened (R47);
 *  2. the binding of an OpenID session: an unbound start answers `login_required`, so the page goes to the
 *     login page instead of retrying (R54);
 *  3. the per-bound-user silent limiter (R46);
 *  4. the strategy.
 *
 * @param {object} deps
 * @param {import('passport')} deps.passport
 * @param {() => string} deps.randomState
 * @param {import('express').RequestHandler} deps.silentLimiter
 * @returns {import('express').RequestHandler[]}
 */
function createSilentStart({ passport, randomState, silentLimiter }) {
  const checkOrigin = (req, res, next) => {
    const origin = checkSilentStartOrigin(req);
    return origin.ok
      ? next()
      : sendSilentOutcome(res, 'failed', { status: 403, reason: origin.reason });
  };

  const checkBinding = (req, res, next) => {
    const userId = getSilentBoundUserId(req);
    if (!userId) {
      return sendSilentOutcome(res, 'login_required', { reason: 'unbound' });
    }
    res.locals.silentBoundUserId = userId;
    return next();
  };

  const start = (req, res, next) => {
    const state = randomState();
    rememberSilentStart(req, state);
    return passport.authenticate('openid', { session: false, state, prompt: 'none' })(
      req,
      res,
      next,
    );
  };

  return [checkOrigin, checkBinding, silentLimiter, start];
}

module.exports = { createSilentStart };
