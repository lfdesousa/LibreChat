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
 * What the store holds now for this request's session, WITHOUT loading it into the request. express-session
 * saves at the end of a reply any session it loaded and does not know to be saved, so a session that is only
 * loaded and then signed out, replaced or refreshed elsewhere would be written back. A caller that only
 * needs to look therefore looks here.
 * A request without a store (a test double) is looked at through `reload`.
 *
 * @param {{session?: object, sessionID?: string, sessionStore?: {get?: Function}}} req
 * @returns {Promise<object|undefined>} the record, `undefined` when there is none; rejects on a store fault
 */
function peekSession(req) {
  if (typeof req?.sessionStore?.get === 'function') {
    return readRecord(req.sessionStore, req.sessionID);
  }
  return readSession(req).then((read) => (read === 'loaded' ? req.session : undefined));
}

/**
 * Loads the stored record into `req.session` through the session's own `reload`, which keeps it under
 * express-session's save tracking. For a caller that is about to write and save it, and no other: see
 * `peekSession`. Keeps the two ways a `reload` can fail apart: the store could not be read (rejects) or it
 * has no record for this id (`'missing'`).
 *
 * @param {{session?: object, sessionID?: string, sessionStore?: {get?: Function}}} req
 * @returns {Promise<'loaded'|'missing'>} on `'loaded'`, `req.session` is the freshly read session
 */
function readSession(req) {
  if (!req?.session) {
    return Promise.resolve('missing');
  }
  return reloadSession(req.session).then(
    () => 'loaded',
    async (error) => {
      if (typeof req.sessionStore?.get !== 'function') {
        logger.warn('[sovereign-token] session reload failed', error);
        return 'missing';
      }
      if (await readRecord(req.sessionStore, req.sessionID)) {
        throw error;
      }
      return 'missing';
    },
  );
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

module.exports = { reloadSession, saveSession, peekSession, readSession, readRecord };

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
