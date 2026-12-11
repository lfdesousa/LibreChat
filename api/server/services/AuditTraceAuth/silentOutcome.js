/**
 * The ONE way the silent re-authentication answers (PILOT-IDLE-SESSION-LOGIN, ADDENDUM-3 and -4).
 *
 * The silent flow runs in a hidden frame of the console's own page. Whatever happens, the frame gets a
 * minimal document that posts `{ type, outcome }` to `window.parent` with the console origin as the
 * target, and nothing else: never a redirect (the frame would render the IdP's login form or the
 * login page), never JSON (the page cannot read a frame's body), never a token or a claim.
 *
 * The outcome set is closed:
 *   ok                 the tokenset was stored; the page asks for its token again
 *   login_required     the SSO session is over (or the flow is not allowed): the page shows the login page
 *   principal_mismatch the SSO session belongs to another user: nothing was stored
 *   retry              the answer belongs to a superseded request: the page starts once more
 *   failed             anything else: the page stays and the request fails once
 */
const { logger } = require('@librechat/data-schemas');

const SILENT_REAUTH_MESSAGE_TYPE = 'audittrace-silent-reauth';
const SILENT_OUTCOMES = Object.freeze([
  'ok',
  'login_required',
  'principal_mismatch',
  'retry',
  'failed',
]);

/** @returns {string} the console origin, the only target the document posts to */
const getConsoleOrigin = () => {
  try {
    return new URL(process.env.DOMAIN_CLIENT ?? '').origin;
  } catch {
    return '';
  }
};

const documentFor = (outcome) => {
  const message = JSON.stringify({ type: SILENT_REAUTH_MESSAGE_TYPE, outcome });
  const origin = JSON.stringify(getConsoleOrigin());
  return `<!doctype html><meta charset="utf-8"><title></title><script>window.parent.postMessage(${message},${origin});</script>`;
};

/**
 * @param {import('express').Response} res
 * @param {typeof SILENT_OUTCOMES[number]} outcome
 * @param {{ status?: number, reason?: string, errorClass?: string }} [detail] - `reason` is a fixed word, never a value of the request; `errorClass` is an error's `name`, never its message
 * @returns {import('express').Response}
 */
function sendSilentOutcome(res, outcome, { status = 200, reason, errorClass } = {}) {
  const closed = SILENT_OUTCOMES.includes(outcome) ? outcome : 'failed';
  const log = closed === 'failed' ? logger.warn : logger.info;
  /** The closed outcome, the fixed reason word and the error class sit in the message itself so a log counter reads them. */
  const summary = [
    `outcome=${closed}`,
    ...(reason ? [`reason=${reason}`] : []),
    ...(typeof errorClass === 'string' && /^\w{1,64}$/.test(errorClass)
      ? [`error_class=${errorClass}`]
      : []),
  ].join(' ');
  log.call(logger, `[silentReauth] silent re-authentication answered ${summary}`, {
    event_name: 'silent_reauth_completed',
    outcome: closed,
    ...(reason ? { reason } : {}),
    ...(typeof errorClass === 'string' && /^\w{1,64}$/.test(errorClass)
      ? { error_class: errorClass }
      : {}),
  });
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'text/html; charset=utf-8');
  return res.status(status).send(documentFor(closed));
}

module.exports = { SILENT_OUTCOMES, SILENT_REAUTH_MESSAGE_TYPE, sendSilentOutcome };
