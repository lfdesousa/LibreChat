const { logger } = require('@librechat/data-schemas');
const { beginForRequest } = require('./sessionSuccession');

/**
 * Promise adapters for express-session's callback-only `reload` / `save`. A promise-returning
 * implementation (a test double, a future store) settles the same way as its callback.
 */

/**
 * @param {{reload?: Function}|undefined} session
 * @returns {Promise<void>} resolves when the session was re-read from the store; rejects when it is gone
 */
function reloadSession(session) {
  if (typeof session?.reload !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const result = session.reload((err) => (err ? reject(err) : resolve()));
    if (typeof result?.then === 'function') {
      result.then(() => resolve(), reject);
    }
  });
}

/**
 * @param {{save?: Function}|undefined} session
 * @returns {Promise<void>} resolves when the session record was written to the store
 */
function saveSession(session) {
  if (typeof session?.save !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const result = session.save((err) => (err ? reject(err) : resolve()));
    if (typeof result?.then === 'function') {
      result.then(() => resolve(), reject);
    }
  });
}

/**
 * Re-reads the request's session from its store by the steps of express-session's `reload`, keeping the two
 * ways it can fail apart: the store could not be read (rejects with the store's own error, also when the
 * record cannot be made a session) or it has no record for this id (`'missing'`).
 * A request without a store (a test double) keeps the `reload` behaviour.
 *
 * @param {{session?: object, sessionID?: string, sessionStore?: {get?: Function, createSession?: Function}}} req
 * @returns {Promise<'loaded'|'missing'>} on `'loaded'`, `req.session` is the freshly read session
 */
function readSession(req) {
  const store = req?.sessionStore;
  if (typeof store?.get !== 'function' || typeof store.createSession !== 'function') {
    return reloadSession(req?.session).then(
      () => 'loaded',
      (error) => {
        logger.warn('[sovereign-token] session reload failed', error);
        return 'missing';
      },
    );
  }
  return readRecord(store, req.sessionID).then((record) => {
    if (!record) {
      return 'missing';
    }
    store.createSession(req, record);
    return 'loaded';
  });
}

/**
 * @param {{get: Function}} store
 * @param {string} sid
 * @returns {Promise<object|undefined>} the stored record; rejects with the store's own error
 */
function readRecord(store, sid) {
  return new Promise((resolve, reject) => {
    store.get(sid, (err, record) => (err ? reject(err) : resolve(record || undefined)));
  });
}

module.exports = { reloadSession, saveSession, readSession, readRecord };

/**
 * @param {{session?: {regenerate?: Function}}|undefined} req
 * @returns {Promise<void>} resolves once express-session has replaced `req.session` with a NEW session (new id,
 *   empty); the old one is destroyed
 */
function regenerateSession(req) {
  if (typeof req?.session?.regenerate !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const result = req.session.regenerate((err) => (err ? reject(err) : resolve()));
    if (typeof result?.then === 'function') {
      result.then(() => resolve(), reject);
    }
  });
}

module.exports.regenerateSession = regenerateSession;

/**
 * Replaces the session id for a re-login: the replacement is registered BEFORE the old id is destroyed and
 * marked ready only AFTER the new record, with what `carry` put in it, has been saved. The only caller of
 * `regenerateSession` (pinned by a test): a replacement nobody recorded would strand a running turn.
 *
 * @param {import('express').Request} req
 * @param {(session: object) => void} [carry]
 */
async function replaceSession(req, carry) {
  if (typeof req?.session?.regenerate !== 'function') {
    return;
  }
  const replacement = beginForRequest(req);
  try {
    await regenerateSession(req);
    carry?.(req.session);
    await saveSession(req.session);
    replacement.ready(req.sessionID, req.session.openidTokens?.userId);
  } finally {
    /** A no-op once `ready` ran. */
    replacement.abandon();
  }
}

module.exports.replaceSession = replaceSession;
