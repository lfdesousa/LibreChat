const crypto = require('crypto');
const { logger } = require('@librechat/data-schemas');

/**
 * Which session id replaced which: a re-login regenerates the id, and a turn that is still running on the old one
 * may follow its OWN user's successor. In-process: one console replica, like the refresh lock.
 *
 * An entry is PENDING from before the old id is destroyed until the new record, with its tokens, has been saved;
 * only then is it READY and carries the user it belongs to. It never authenticates a request: it is read only
 * by the token source of a request that was already authenticated under the replaced id. Bounded by time and count.
 *
 * Two re-logins of one id may overlap (two tabs). The newer one is the entry; a successor the older one saved is
 * kept as its `fallback` and restored if the newer one fails.
 */
const DEFAULT_LIFE_MS = 15 * 60 * 1000;
const PENDING_LIFE_MS = 60 * 1000;
const MAX_ENTRIES = 1024;
/** The TOTAL a turn waits for one re-login, counted from the moment its entry became pending. */
const RELOGIN_WAIT_MS = 5000;

/**
 * @typedef {{
 *   state: 'pending'|'ready', next?: string, owner?: string, began: number, until: number,
 *   settled: Promise<string>, settle: (outcome: string) => void, fallback?: object,
 * }} Entry
 */
/** @type {Map<string, Entry>} */
const entries = new Map();

/** @returns {string} a short hash of a session id for log lines; the id itself is never logged */
const shortId = (sid) =>
  typeof sid === 'string' && sid
    ? crypto.createHash('sha256').update(sid).digest('hex').slice(0, 8)
    : 'none';

const drop = (key) => {
  entries.get(key)?.settle('abandoned');
  entries.delete(key);
};

function prune(now) {
  for (const [key, entry] of entries) {
    if (entry.until <= now) {
      drop(key);
    }
  }
  while (entries.size >= MAX_ENTRIES) {
    drop(entries.keys().next().value);
  }
}

/**
 * Call BEFORE the old session id is destroyed. After `ready` or `abandon` the handle does nothing more.
 * @param {string|undefined} replaced
 * @param {number} [lifeMs] the session cookie's maxAge
 * @returns {{ready: (next: string, owner: unknown) => void, abandon: () => void}}
 */
function begin(replaced, lifeMs) {
  const now = Date.now();
  const previous = entries.get(replaced);
  prune(now);
  if (!replaced) {
    return { ready: () => undefined, abandon: () => undefined };
  }
  let settle;
  const settled = new Promise((resolve) => {
    settle = resolve;
  });
  /** @type {Entry} */
  const entry = {
    state: 'pending',
    began: previous?.state === 'pending' ? previous.began : now,
    until: now + PENDING_LIFE_MS,
    settled,
    settle,
    fallback: previous?.state === 'ready' ? previous : previous?.fallback,
  };
  entries.set(replaced, entry);
  let done = false;

  const abandon = () => {
    if (done) {
      return;
    }
    done = true;
    if (entries.get(replaced) === entry) {
      if (entry.fallback && entry.fallback.until > Date.now()) {
        entries.set(replaced, entry.fallback);
      } else {
        entries.delete(replaced);
      }
    }
    settle('abandoned');
  };

  /** Call AFTER the new session record, with its tokens, was saved to the store. */
  const ready = (next, owner) => {
    if (done) {
      return;
    }
    if (!next || next === replaced || owner == null) {
      return abandon();
    }
    const readyEntry = {
      state: 'ready',
      next,
      owner: String(owner),
      began: entry.began,
      until: Date.now() + (lifeMs > 0 ? lifeMs : DEFAULT_LIFE_MS),
      settled: Promise.resolve('ready'),
      settle: () => undefined,
    };
    const current = entries.get(replaced);
    if (current !== entry) {
      /** A newer re-login of the same id is pending: keep this successor in case that one fails. */
      if (current?.state === 'pending') {
        current.fallback = readyEntry;
      }
      return abandon();
    }
    done = true;
    entries.set(replaced, readyEntry);
    logger.warn('[sovereign-session] session id replaced by a re-login', {
      replaced: shortId(replaced),
      next: shortId(next),
    });
    settle('ready');
  };

  return { ready, abandon };
}

/**
 * `begin` for the request whose session is about to be replaced.
 * @param {{sessionID?: string, session?: {cookie?: {originalMaxAge?: number}}}} req
 */
const beginForRequest = (req) => begin(req.sessionID, req.session?.cookie?.originalMaxAge);

/** @returns {Entry|undefined} the live entry for a replaced session id, if any */
function lookup(sid) {
  const entry = entries.get(sid);
  return entry && entry.until > Date.now() ? entry : undefined;
}

/** @returns {Promise<'ready'|'abandoned'|'timeout'>} the timer is cleared on every path */
function settledWithin(entry, ms) {
  if (ms <= 0) {
    /** The bound is used up: no timer. An entry that already settled still wins. */
    return Promise.race([entry.settled, Promise.resolve('timeout')]);
  }
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  return Promise.race([entry.settled, timeout]).finally(() => clearTimeout(timer));
}

module.exports = {
  begin,
  beginForRequest,
  lookup,
  settledWithin,
  shortId,
  RELOGIN_WAIT_MS,
  MAX_ENTRIES,
  _entries: entries,
};
