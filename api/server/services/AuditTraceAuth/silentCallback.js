const { logger } = require('@librechat/data-schemas');
const { sendSilentOutcome } = require('./silentOutcome');
const { replaceSession } = require('./settle');
const { classifySilentCallback, getSilentBoundUserId } = require('./silentState');

/** The IdP answers of the interaction family: the SSO session cannot serve this request without a page. */
const INTERACTION_FAMILY = new Set([
  'login_required',
  'interaction_required',
  'consent_required',
  'account_selection_required',
]);

/**
 * A response that only RECORDS that a step tried to answer. The steps of the interactive callback (domain
 * check, ban check) answer a refusal themselves with a redirect or a JSON 403; on the silent branch such an
 * answer must never reach the frame, so the step runs against this sink and the refusal becomes an outcome.
 *
 * `locals` IS the real response's `locals` (shared, not copied): the real `setBalanceConfig` writes
 * `res.locals.balanceConfigEnabled` / `balanceData`, which later steps and the real response must see.
 * Members the real steps use: `locals` (setBalanceConfig), `redirect` (checkDomainAllowed), `status().json()` (checkBan).
 *
 * @param {{ locals?: object }} [real] - the real response; its `locals` is shared
 */
function createRefusalSink(real) {
  const sink = { refused: false, headersSent: false, locals: real?.locals ?? {} };
  const refuse = () => {
    sink.refused = true;
    return sink;
  };
  const ignore = () => sink;
  return Object.assign(sink, {
    status: refuse,
    json: refuse,
    send: refuse,
    redirect: refuse,
    end: refuse,
    sendStatus: refuse,
    set: ignore,
    setHeader: ignore,
    cookie: ignore,
  });
}

const authenticate = (passport, req, res) =>
  new Promise((resolve) => {
    passport.authenticate('openid', { failureMessage: true, session: false }, (err, user, info) =>
      resolve({ err, user, info }),
    )(req, res, (err) => resolve({ err }));
  });

const logIn = (req, user) =>
  new Promise((resolve, reject) => {
    if (typeof req.logIn !== 'function') {
      req.user = user;
      return resolve();
    }
    return req.logIn(user, { session: false }, (err) => (err ? reject(err) : resolve()));
  });

/**
 * Runs a middleware of the interactive chain against the sink (sharing the real response's `locals`).
 * @returns {Promise<'next' | 'refused'>} anything else (a throw, `next(err)`, a step that answers nothing) rejects
 */
async function runStep(step, req, res) {
  const sink = createRefusalSink(res);
  let passed = false;
  let failure;
  await step(req, sink, (err) => {
    if (err) {
      failure = err;
      return;
    }
    passed = true;
  });
  if (failure) {
    throw failure;
  }
  if (sink.refused) {
    return 'refused';
  }
  if (!passed) {
    throw new Error('silent re-authentication step answered nothing');
  }
  return 'next';
}

/**
 * The silent callback: the SAME registered redirect URI as the interactive login, never a redirect.
 * EVERY exit goes through `sendSilentOutcome`; the interactive handler and `redirectToAuthFailure` are never
 * reached. Closed outcomes per step:
 *   IdP `error` of the interaction family, or no user ........ login_required
 *   `sub` differs from the bound user ........................ principal_mismatch (nothing stored)
 *   the domain is refused, the user or the address is banned . login_required (the interactive login then shows the real refusal)
 *   any step throws .......................................... failed (nothing stored)
 *   all pass ................................................. ok (tokenset stored as the interactive callback does, THEN the session id regenerated and the tokens carried over)
 * A callback carrying an EARLIER silent `state` is answered `retry` and the strategy is not called.
 *
 * @param {object} deps
 * @param {import('passport')} deps.passport
 * @param {import('express').RequestHandler} deps.setBalanceConfig
 * @param {import('express').RequestHandler} deps.checkDomainAllowed
 * @param {(req: unknown, res: unknown) => Promise<unknown>} deps.checkBan - sets `req.banned` and answers when banned
 * @param {(req: unknown, res: unknown) => Promise<void>} deps.storeLogin - the interactive callback's token storage
 * @returns {(req: import('express').Request, res: import('express').Response) => Promise<void>}
 */
function createSilentCallback({
  passport,
  setBalanceConfig,
  checkDomainAllowed,
  checkBan,
  storeLogin,
}) {
  return async function silentCallback(req, res) {
    try {
      if (classifySilentCallback(req) === 'earlier') {
        return sendSilentOutcome(res, 'retry', { reason: 'superseded' });
      }
      const { err, user } = await authenticate(passport, req, res);
      if (err) {
        return INTERACTION_FAMILY.has(err.error)
          ? sendSilentOutcome(res, 'login_required', { reason: err.error })
          : sendSilentOutcome(res, 'failed', { reason: 'strategy_error' });
      }
      if (!user) {
        return sendSilentOutcome(res, 'login_required', { reason: 'no_user' });
      }
      const boundUserId = getSilentBoundUserId(req);
      if (!boundUserId) {
        return sendSilentOutcome(res, 'login_required', { reason: 'unbound' });
      }
      if (String(user._id ?? user.id) !== boundUserId) {
        return sendSilentOutcome(res, 'principal_mismatch');
      }
      await logIn(req, user);
      if ((await runStep(setBalanceConfig, req, res)) === 'refused') {
        return sendSilentOutcome(res, 'failed', { reason: 'balance_refused' });
      }
      if ((await runStep(checkDomainAllowed, req, res)) === 'refused') {
        return sendSilentOutcome(res, 'login_required', { reason: 'domain_refused' });
      }
      /** Through `runStep`: a ban check that fails (`next(err)`) is a failure, never a pass. */
      const banStep = await runStep(checkBan, req, res);
      if (req.banned || banStep === 'refused') {
        return sendSilentOutcome(res, 'login_required', { reason: 'banned' });
      }
      /**
       * Store FIRST: a store that throws leaves the session the user arrived with intact (nothing stored, id unchanged).
       * Only then is the id replaced, and the stored tokens are carried into the new session.
       */
      await storeLogin(req, res);
      const carried = req.session?.openidTokens;
      await replaceSession(req, (fresh) => {
        if (carried !== undefined) {
          fresh.openidTokens = carried;
        }
      });
      return sendSilentOutcome(res, 'ok');
    } catch (error) {
      /** The error goes to the logging system (message and stack), never to disk; the outcome line carries the class only. */
      logger.error('[silentReauth] silent re-authentication step failed', error);
      return sendSilentOutcome(res, 'failed', { reason: 'step_failed', errorClass: error?.name });
    }
  };
}

/**
 * One handler for the registered callback: a callback of a silent start of THIS session goes to the silent
 * branch, every other one to the interactive chain (and its limiter).
 *
 * @param {import('express').RequestHandler} silent
 * @param {import('express').RequestHandler} interactive
 * @returns {import('express').RequestHandler}
 */
const createCallbackDispatcher = (silent, interactive) => (req, res, next) =>
  classifySilentCallback(req) === 'none' ? interactive(req, res, next) : silent(req, res, next);

module.exports = { INTERACTION_FAMILY, createSilentCallback, createCallbackDispatcher };
