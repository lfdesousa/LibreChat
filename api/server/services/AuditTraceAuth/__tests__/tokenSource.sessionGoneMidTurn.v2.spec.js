/**
 * WS-SESSION-EXPIRY-MID-TURN: what the request token source does when the Express session cannot be
 * re-read in the middle of a turn. REAL express-session (the fork's pinned version) with its MemoryStore:
 * the session objects, `reload`, `regenerate` and `destroy` are the library's, not doubles. The turn is the
 * resumable shape: the POST answers at once and the generation keeps the request object.
 * Clock: a `Date.now` stub; no wall-clock wait decides anything. No network: the grant is a jest mock.
 *
 * Neuters (each must turn the named test RED after the fix):
 *   N1 classify a store read error as SESSION_EXPIRED again ............ "store read error"
 *   N2 drop the logger call in either catch branch ..................... "store read error", "names the cause"
 *   N3 give a record without refresh token the detail express_session_gone "without a refresh token"
 *   N4 let the terminal save take a token whose exp has passed ......... "never a token past its exp"
 *   N5 let the last good token through outside the terminal save ....... "outside the terminal save"
 *   N6 stop recording the successor in regenerateSession ............... "silent re-login"
 *   N7 follow a successor whose record belongs to another user ......... "another user"
 */
jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@librechat/api', () => ({
  OPENID_EXPIRY_BUFFER_SECONDS: 30,
  buildOpenIDRefreshParams: jest.fn(() => ({ scope: 'openid' })),
}));
jest.mock('openid-client', () => ({ refreshTokenGrant: jest.fn() }));

const express = require('express');
const session = require('express-session');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const openIdClient = require('openid-client');
const { logger } = require('@librechat/data-schemas');
const { getTokenSource, configureTokenSource } = require('../tokenSource');
const settle = require('../settle');
const { regenerateSession } = settle;
/** Rig shim: on a tree without `replaceSession` the routes take the old steps, so the pins still run there. */
const replaceSession =
  settle.replaceSession ??
  (async (req, carry) => {
    await regenerateSession(req);
    carry(req.session);
  });
const succession = (() => {
  try {
    return require('../sessionSuccession');
  } catch (_error) {
    return undefined;
  }
})();
const requestContext = require('../../AuditTraceConversations/requestContext');

const T0_MS = Date.UTC(2026, 11, 25, 14, 47, 0);
const SUB = 'kc-sub-0001';
const clock = { ms: T0_MS };
const nowS = () => Math.floor(clock.ms / 1000);
const makeToken = (expS) =>
  jwt.sign({ sub: SUB, exp: expS }, 'unit-only-secret', { noTimestamp: true });
const failureOf = (p) =>
  p.then(
    () => null,
    (e) => e,
  );
const logged = (fn) => fn.mock.calls.map((call) => call.map(String).join(' ')).join('\n');

configureTokenSource({
  getOpenIdConfig: () => ({ clientId: 'audittrace-librechat' }),
  verifyOpenIdAccessToken: async () => ({ sub: SUB }),
  storeOpenIDSession: async () => undefined,
});

/** One console: a login, a turn that answers at once and keeps its request, a re-login, a sign-out. */
const makeConsole = () => {
  const store = new session.MemoryStore();
  const held = {};
  const fault = { error: undefined };
  const realGet = store.get.bind(store);
  store.get = (sid, cb) => (fault.error ? cb(fault.error) : realGet(sid, cb));
  const app = express();
  app.use(
    session({
      secret: 'unit-only',
      resave: false,
      saveUninitialized: false,
      store,
      cookie: { maxAge: 15 * 60 * 1000 },
    }),
  );
  app.post('/login', (req, res) => {
    req.session.openidTokens = {
      accessToken: makeToken(nowS() + 300),
      refreshToken: 'rt-0',
      userId: 'user-1',
    };
    res.json({ sid: req.sessionID });
  });
  app.post('/turn', (req, res) => {
    req.user = { id: 'user-1', openidId: SUB };
    held.req = req;
    held.source = getTokenSource(req);
    res.json({ sid: req.sessionID });
  });
  app.post('/relogin', async (req, res) => {
    const carried = req.session.openidTokens; // silentCallback.js: store, regenerate, carry the tokens over
    await replaceSession(req, (fresh) => {
      fresh.openidTokens = carried;
    });
    res.json({ sid: req.sessionID });
  });
  app.post('/relogin-as-other-user', async (req, res) => {
    const carried = { ...req.session.openidTokens, userId: 'user-2' };
    await replaceSession(req, (fresh) => {
      fresh.openidTokens = carried;
    });
    res.json({ sid: req.sessionID });
  });
  const realSet = store.set.bind(store);
  store.set = (sid, sess, cb) => {
    if (fault.setError) {
      return cb(fault.setError);
    }
    return fault.gap ? fault.gap().then(() => realSet(sid, sess, cb)) : realSet(sid, sess, cb);
  };
  const gets = [];
  const wrappedGet = store.get;
  store.get = (sid, cb) => {
    gets.push(sid);
    return wrappedGet(sid, cb);
  };
  app.post('/relogin-fresh', async (req, res) => {
    try {
      await replaceSession(req, (fresh) => {
        fresh.openidTokens = {
          accessToken: makeToken(nowS() + 300),
          refreshToken: 'rt-new',
          userId: req.query.u,
        };
      });
      res.json({ sid: req.sessionID });
    } catch (error) {
      fault.setError = undefined;
      res.status(500).json({ failed: String(error.message) });
    }
  });
  app.post('/slow', async (req, res) => {
    req.user = { id: 'user-1', openidId: SUB };
    held.slowReq = req;
    held.slowSid = req.sessionID;
    held.slowSource = getTokenSource(req);
    held.started();
    await held.release;
    held.slowToken = await held.slowSource.current().catch((e) => e);
    res.json({ sid: req.sessionID });
  });
  app.post('/logout', (req, res) => req.session.destroy(() => res.json({})));
  const record = (sid) =>
    new Promise((resolve, reject) => store.get(sid, (e, r) => (e ? reject(e) : resolve(r))));
  return { agent: request.agent(app), app, store, held, fault, record, gets };
};

/** A turn that started with a token good for 300 s and is now 20 s from its `exp` (inside the 30 s buffer). */
const turnNearExpiry = async () => {
  const c = makeConsole();
  const login = await c.agent.post('/login');
  const turn = await c.agent.post('/turn');
  expect(turn.body.sid).toBe(login.body.sid);
  c.startToken = c.held.req.session.openidTokens.accessToken;
  clock.ms = T0_MS + 280 * 1000;
  return c;
};

describe('token source: the Express session cannot be re-read mid-turn', () => {
  let nowSpy;
  beforeEach(() => {
    clock.ms = T0_MS;
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock.ms);
    jest.clearAllMocks();
    openIdClient.refreshTokenGrant.mockImplementation(async () => ({
      access_token: makeToken(nowS() + 300),
      refresh_token: 'rt-1',
      expires_in: 300,
      claims: () => ({ sub: SUB }),
    }));
  });
  afterEach(() => nowSpy.mockRestore());

  it('positive control: with the session in the store, the turn refreshes and goes on', async () => {
    const c = await turnNearExpiry();
    const token = await c.held.source.current();
    expect(jwt.decode(token).exp).toBe(nowS() + 300);
    expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(1);
  });

  it('pin: after a sign-out the running turn stops with a final session failure', async () => {
    const c = await turnNearExpiry();
    await c.agent.post('/logout');
    const failure = await failureOf(c.held.source.current());
    expect(failure?.message).toBe(
      'sovereign session failure: sovereign_session_expired (express_session_gone)',
    );
    expect(openIdClient.refreshTokenGrant).not.toHaveBeenCalled();
    expect(await failureOf(c.held.source.current())).toBe(failure);
  });

  it('a session that is not in the store names the cause in the log', async () => {
    const c = await turnNearExpiry();
    await c.agent.post('/logout');
    await failureOf(c.held.source.current());
    expect(logged(logger.warn)).toContain('session not in the store');
  });

  it('silent re-login: the session id is replaced and the running turn follows the new session', async () => {
    const c = await turnNearExpiry();
    const relogin = await c.agent.post('/relogin');
    expect(relogin.body.sid).not.toBe(c.held.req.sessionID);
    const token = await c.held.source.current();
    expect(jwt.decode(token).exp).toBe(nowS() + 300);
    expect(openIdClient.refreshTokenGrant.mock.calls.map((call) => call[1])).toEqual(['rt-0']);
    const successor = await c.record(relogin.body.sid);
    expect({
      at: successor.openidTokens.accessToken,
      rt: successor.openidTokens.refreshToken,
    }).toEqual({ at: token, rt: 'rt-1' });
  });

  it('a re-login of another user is never followed', async () => {
    const c = await turnNearExpiry();
    await c.agent.post('/relogin-as-other-user');
    const failure = await failureOf(c.held.source.current());
    expect({ code: failure?.code, detail: failure?.detail }).toEqual({
      code: 'sovereign_session_expired',
      detail: 'express_session_gone',
    });
    expect(openIdClient.refreshTokenGrant).not.toHaveBeenCalled();
  });

  it('store read error: a retryable server-side failure, never a session expiry, cause logged with its stack', async () => {
    const c = await turnNearExpiry();
    c.fault.error = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const failure = await failureOf(c.held.source.current());
    expect({ code: failure?.code, status: failure?.status, detail: failure?.detail }).toEqual({
      code: 'sovereign_refresh_failed',
      status: 502,
      detail: 'session_store_error',
    });
    expect(logger.error.mock.calls.some((call) => call.includes(c.fault.error))).toBe(true);
    c.fault.error = undefined; // the store is back: the same turn goes on
    const token = await c.held.source.current();
    expect(jwt.decode(token).exp).toBe(nowS() + 300);
  });

  it('a session record without a refresh token is named as such', async () => {
    const c = await turnNearExpiry();
    const sid = c.held.req.sessionID;
    const record = await c.record(sid);
    delete record.openidTokens.refreshToken;
    await new Promise((resolve, reject) =>
      c.store.set(sid, record, (e) => (e ? reject(e) : resolve())),
    );
    const failure = await failureOf(c.held.source.current());
    expect({ code: failure?.code, detail: failure?.detail }).toEqual({
      code: 'sovereign_session_expired',
      detail: 'session_tokens_missing',
    });
  });
});

describe('terminal save after a final session failure', () => {
  let nowSpy;
  beforeEach(() => {
    clock.ms = T0_MS;
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock.ms);
    jest.clearAllMocks();
  });
  afterEach(() => nowSpy.mockRestore());

  const deadTurn = async () => {
    const c = await turnNearExpiry();
    await c.agent.post('/logout');
    c.failure = await failureOf(c.held.source.current());
    expect(c.failure?.code).toBe('sovereign_session_expired');
    return c;
  };
  const inRequest = (c, fn) =>
    requestContext.runWithRequestAccessToken({ source: c.held.source, sub: SUB }, fn);

  it('outside the terminal save the dead source keeps refusing (the generation must stop)', async () => {
    const c = await deadTurn();
    const again = await failureOf(inRequest(c, () => requestContext.getRequestAccessToken()));
    expect(again).toBe(c.failure);
  });

  it('the terminal save gets the last token the turn was given while its exp is still ahead', async () => {
    const c = await deadTurn();
    expect(typeof requestContext.runTerminalSave).toBe('function');
    const token = await inRequest(c, () =>
      requestContext.runTerminalSave(() => requestContext.getRequestAccessToken()),
    );
    expect(token).toBe(c.startToken);
    expect(jwt.decode(token).exp).toBeGreaterThan(nowS());
  });

  it('the terminal save never gets a token past its exp', async () => {
    const c = await deadTurn();
    expect(typeof requestContext.runTerminalSave).toBe('function');
    clock.ms = T0_MS + 300 * 1000; // exp reached
    const failure = await failureOf(
      inRequest(c, () =>
        requestContext.runTerminalSave(() => requestContext.getRequestAccessToken()),
      ),
    );
    expect(failure).toBe(c.failure);
  });
});

describe('ADDENDUM-1: a turn follows only its own user, on a detached holder, across the re-login window', () => {
  let nowSpy;
  beforeEach(() => {
    clock.ms = T0_MS;
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock.ms);
    jest.clearAllMocks();
    succession?._entries.clear();
    openIdClient.refreshTokenGrant.mockImplementation(async () => ({
      access_token: makeToken(nowS() + 300),
      refresh_token: 'rt-1',
      expires_in: 300,
      claims: () => ({ sub: SUB }),
    }));
  });
  const cleanups = [];
  afterEach(() => {
    cleanups.splice(0).forEach((undo) => undo());
    jest.useRealTimers();
    nowSpy.mockRestore();
  });
  const inRequest = (c, fn) =>
    requestContext.runWithRequestAccessToken({ source: c.held.source, sub: SUB }, fn);
  const warnOf = (needle) =>
    logger.warn.mock.calls.find((call) => String(call[0]).includes(needle));
  const allLogs = () =>
    JSON.stringify(
      [logger.info, logger.warn, logger.error, logger.debug].map((fn) =>
        fn.mock.calls.map((call) => call.map((a) => (a instanceof Error ? a.message : a))),
      ),
    );
  /** Event-loop turns (not time): lets an ask run until it is parked or settled. */
  const turns = async () => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
  };
  /** Holds a re-login between "old id destroyed" and "new record saved". */
  const reloginHeldInWindow = async (c, user) => {
    let reached;
    const inWindow = new Promise((r) => {
      reached = r;
    });
    let release;
    const wait = new Promise((r) => {
      release = r;
    });
    c.fault.gap = async () => {
      reached();
      await wait;
    };
    cleanups.push(() => {
      c.fault.gap = undefined;
      release();
    });
    const relogin = c.agent.post(`/relogin-fresh?u=${user}`).then((x) => x);
    await inWindow;
    return {
      release: () => {
        c.fault.gap = undefined;
        release();
        return relogin;
      },
    };
  };

  it('B1 another user re-login with a FRESH token: the second ask is the same failure, never that token', async () => {
    const c = await turnNearExpiry();
    const r = await c.agent.post('/relogin-fresh?u=user-2');
    const other = (await c.record(r.body.sid)).openidTokens.accessToken;
    const first = await failureOf(c.held.source.current());
    expect(first?.code).toBe('sovereign_session_expired');
    const second = await c.held.source.current().catch((e) => e);
    expect(second === other).toBe(false);
    expect(second).toBe(first);
    expect(c.held.req.session.openidTokens?.userId).not.toBe('user-2');
  });

  it('B1 the failed-turn save after another user re-login gets the turn own token or nothing', async () => {
    const c = await turnNearExpiry();
    const r = await c.agent.post('/relogin-fresh?u=user-2');
    const other = (await c.record(r.body.sid)).openidTokens.accessToken;
    const first = await failureOf(c.held.source.current());
    expect(typeof requestContext.runTerminalSave).toBe('function');
    const saved = await inRequest(c, () =>
      requestContext.runTerminalSave(() => requestContext.getRequestAccessToken()),
    );
    expect(saved === other).toBe(false);
    expect(saved).toBe(c.startToken);
    clock.ms = T0_MS + 300 * 1000;
    const late = await failureOf(
      inRequest(c, () =>
        requestContext.runTerminalSave(() => requestContext.getRequestAccessToken()),
      ),
    );
    expect(late).toBe(first);
  });

  it('B1 the owner is read from the successor RECORD at follow time, before anything is bound', async () => {
    const c = await turnNearExpiry();
    const r = await c.agent.post('/relogin-fresh?u=user-1');
    const rec = await c.record(r.body.sid);
    rec.openidTokens.userId = 'user-2';
    await new Promise((res) => c.store.set(r.body.sid, rec, res));
    const first = await failureOf(c.held.source.current());
    const second = await c.held.source.current().catch((e) => e);
    expect({
      code: first?.code,
      same: second === first,
      token: second === rec.openidTokens.accessToken,
    }).toEqual({ code: 'sovereign_session_expired', same: true, token: false });
    expect(c.held.req.session.openidTokens?.userId).not.toBe('user-2');
  });

  it('B1 a record without a token pair: the second ask still fails with the remembered failure', async () => {
    const c = await turnNearExpiry();
    const sid = c.held.req.sessionID;
    const rec = await c.record(sid);
    delete rec.openidTokens;
    await new Promise((res) => c.store.set(sid, rec, res));
    const first = await failureOf(c.held.source.current());
    const second = await c.held.source.current().catch((e) => e);
    expect(first?.code).toBe('sovereign_session_expired');
    expect(second).toBe(first);
  });

  it('B2 a pending request that sent the REPLACED cookie is followed but never handed the new session', async () => {
    const c = makeConsole();
    const login = await c.agent.post('/login');
    const oldCookie = login.headers['set-cookie'][0].split(';')[0];
    clock.ms = T0_MS + 280 * 1000;
    let started;
    const s = new Promise((r) => {
      started = r;
    });
    c.held.started = started;
    let rel;
    c.held.release = new Promise((r) => {
      rel = r;
    });
    cleanups.push(() => rel());
    const slow = request(c.app)
      .post('/slow')
      .set('Cookie', oldCookie)
      .then((x) => x);
    await s;
    const r = await c.agent.post('/relogin-fresh?u=user-1');
    rel();
    const answer = await slow;
    const set = decodeURIComponent((answer.headers['set-cookie'] || []).join(';'));
    expect({
      followed: typeof c.held.slowToken === 'string',
      newSidInSetCookie: set.includes(r.body.sid),
      requestSid: c.held.slowReq.sessionID === c.held.slowSid,
    }).toEqual({ followed: true, newSidInSetCookie: false, requestSid: true });
  });

  it('S1 an ask inside the re-login window waits for the new record and gets the token', async () => {
    const c = await turnNearExpiry();
    const held = await reloginHeldInWindow(c, 'user-1');
    const asking = c.held.source.current().then(
      (t) => ({ token: typeof t === 'string' }),
      (e) => ({ failed: e.message }),
    );
    await turns();
    await held.release();
    expect(await asking).toEqual({ token: true });
  });

  it('S1 a re-login that does not finish within the bound fails WITHOUT being remembered', async () => {
    const c = await turnNearExpiry();
    const held = await reloginHeldInWindow(c, 'user-1');
    jest.useFakeTimers({
      doNotFake: [
        'Date',
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'queueMicrotask',
        'performance',
        'hrtime',
        'setInterval',
        'clearInterval',
      ],
    });
    const asking = failureOf(c.held.source.current());
    await jest.advanceTimersByTimeAsync(60 * 1000);
    const during = await asking;
    jest.useRealTimers();
    expect({ code: during?.code, detail: during?.detail, status: during?.status }).toEqual({
      code: 'sovereign_refresh_failed',
      detail: 'session_relogin_pending',
      status: 502,
    });
    await held.release();
    expect(typeof (await c.held.source.current().catch((e) => e))).toBe('string');
  });

  it('S1 a re-login that throws clears its entry: the turn ends, nothing is left pending', async () => {
    const c = await turnNearExpiry();
    c.fault.setError = new Error('store write refused');
    const r = await c.agent.post('/relogin-fresh?u=user-1');
    expect(r.status).toBe(500);
    const f = await failureOf(c.held.source.current());
    expect(f?.detail).toBe('express_session_gone');
    expect(succession?._entries.size).toBe(0);
  });

  it('S5 the follow is logged at warn with hashed ids, and no log line carries a session id', async () => {
    const c = await turnNearExpiry();
    const old = c.held.req.sessionID;
    const r = await c.agent.post('/relogin-fresh?u=user-1');
    expect(typeof (await c.held.source.current())).toBe('string');
    const follow = warnOf('turn follows');
    expect(follow?.[1]).toEqual({
      replaced: expect.stringMatching(/^[0-9a-f]{8}$/),
      next: expect.stringMatching(/^[0-9a-f]{8}$/),
    });
    expect(warnOf('session id replaced by a re-login')?.[1]).toEqual(follow[1]);
    expect(allLogs().includes(old) || allLogs().includes(r.body.sid)).toBe(false);
  });

  it('B3 the "not in the store" line separates the causes: id hash, seconds left on the token, successor state', async () => {
    const c = await turnNearExpiry();
    const sid = c.held.req.sessionID;
    await c.agent.post('/logout');
    await failureOf(c.held.source.current());
    expect(warnOf('session not in the store')?.[1]).toEqual({
      sid: expect.stringMatching(/^[0-9a-f]{8}$/),
      token_left_s: 20,
      successor: 'none',
    });
    expect(allLogs().includes(sid)).toBe(false);
  });

  it('S5/A3 the table is bounded: expired entries go at the next insert, and the count never passes the cap', () => {
    expect(typeof succession?.begin).toBe('function');
    succession.begin('sid-a', 1000).ready('sid-b', 'user-1');
    expect(succession.lookup('sid-a')?.next).toBe('sid-b');
    clock.ms += 1001;
    succession.begin('sid-c', 1000);
    expect(succession._entries.has('sid-a')).toBe(false);
    for (let i = 0; i < succession.MAX_ENTRIES + 5; i += 1) {
      succession.begin(`sid-${i}`, 1000);
    }
    expect(succession._entries.size).toBeLessThanOrEqual(succession.MAX_ENTRIES);
  });

  it('A1 a chain that passes through another user is not followed, and that user record is never read', async () => {
    const c = await turnNearExpiry();
    const other = await c.agent.post('/relogin-fresh?u=user-2');
    await c.agent.post('/relogin-fresh?u=user-1');
    c.gets.length = 0;
    const f = await failureOf(c.held.source.current());
    expect({ detail: f?.detail, readOther: c.gets.includes(other.body.sid) }).toEqual({
      detail: 'express_session_gone',
      readOther: false,
    });
    expect(warnOf('session not in the store')?.[1]?.successor).toBe('other_user');
  });

  it('A4 a successor record that cannot be made a session is a store error, not remembered', async () => {
    const c = await turnNearExpiry();
    await c.agent.post('/relogin-fresh?u=user-1');
    const realCreate = c.store.createSession.bind(c.store);
    c.store.createSession = (holder, record) => {
      if (!holder.headers) {
        throw new TypeError('malformed record');
      }
      return realCreate(holder, record);
    };
    const f = await failureOf(c.held.source.current());
    expect({ code: f?.code, detail: f?.detail }).toEqual({
      code: 'sovereign_refresh_failed',
      detail: 'session_store_error',
    });
    c.store.createSession = realCreate;
    expect(typeof (await c.held.source.current().catch((e) => e))).toBe('string');
  });

  it('pin: a sign-out of the successor stops the turn', async () => {
    const c = await turnNearExpiry();
    await c.agent.post('/relogin-fresh?u=user-1');
    await c.agent.post('/logout');
    const f = await failureOf(c.held.source.current());
    expect(f?.detail).toBe('express_session_gone');
  });
});

describe('GATE r2: nothing destroyed comes back, one bounded wait, overlapping re-logins', () => {
  let nowSpy;
  beforeEach(() => {
    clock.ms = T0_MS;
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock.ms);
    jest.clearAllMocks();
    succession?._entries.clear();
    openIdClient.refreshTokenGrant.mockImplementation(grantFresh);
  });
  afterEach(() => {
    jest.useRealTimers();
    nowSpy.mockRestore();
  });

  const grantFresh = async () => ({
    access_token: makeToken(nowS() + 300),
    refresh_token: 'rt-1',
    expires_in: 300,
    claims: () => ({ sub: SUB }),
  });
  const turns = async (n = 40) => {
    for (let i = 0; i < n; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const defer = () => {
    let go;
    const p = new Promise((resolve) => {
      go = resolve;
    });
    return { p, go };
  };
  const show = (p) =>
    p.then(
      (t) => (typeof t === 'string' ? 'TOKEN' : String(t)),
      (e) => `${e.code}/${e.detail}`,
    );
  const gone = 'sovereign_session_expired/express_session_gone';

  /** A refresh grant held open until `go()`; `at` resolves when it was called. */
  const holdGrant = () => {
    const at = defer();
    const release = defer();
    openIdClient.refreshTokenGrant.mockImplementation(async () => {
      at.go();
      await release.p;
      return grantFresh();
    });
    return { at: at.p, go: release.go };
  };

  const near = async () => {
    const c = makeConsole();
    const login = await c.agent.post('/login');
    c.cookie = login.headers['set-cookie'][0].split(';')[0];
    await c.agent.post('/turn');
    clock.ms = T0_MS + 280 * 1000;
    return c;
  };

  /**
   * A re-login whose request has ALREADY loaded the old session: `start()` runs it up to the window between
   * "old id destroyed" and "new record saved", `save(err)` lets the save go (or fail).
   */
  const heldRelogin = async (c, user, name) => {
    const loaded = defer();
    const start = defer();
    const inWindow = defer();
    const save = defer();
    c.app.post(`/held-${name}`, async (req, res) => {
      loaded.go();
      await start.p;
      try {
        await replaceSession(req, (fresh) => {
          fresh.openidTokens = {
            accessToken: makeToken(nowS() + 300),
            refreshToken: `rt-${name}`,
            userId: user,
          };
          const realSave = fresh.save.bind(fresh);
          fresh.save = (cb) => {
            inWindow.go();
            save.p.then((err) => (err ? cb(err) : realSave(cb)));
            return fresh;
          };
        });
        res.json({ sid: req.sessionID });
      } catch (error) {
        res.status(500).json({ failed: error.message });
      }
    });
    const done = request(c.app)
      .post(`/held-${name}`)
      .set('Cookie', c.cookie)
      .then((x) => x);
    await loaded.p;
    return {
      start: async () => {
        start.go();
        await inWindow.p;
      },
      save: async (err) => {
        save.go(err);
        await done;
      },
    };
  };

  it('H1 two overlapping re-logins of the same user: an ask waiting on the first gets a token', async () => {
    const c = await near();
    const a = await heldRelogin(c, 'user-1', 'a');
    const b = await heldRelogin(c, 'user-1', 'b');
    await a.start();
    const ask = show(c.held.source.current());
    await turns();
    await b.start();
    await a.save();
    await turns();
    await b.save();
    expect([await ask, await show(c.held.source.current())]).toEqual(['TOKEN', 'TOKEN']);
  });

  it('H1b the second overlapping re-login fails: the successor the first one saved is kept', async () => {
    const c = await near();
    const a = await heldRelogin(c, 'user-1', 'a');
    const b = await heldRelogin(c, 'user-1', 'b');
    await a.start();
    await a.save();
    await b.start();
    await b.save(new Error('store write refused'));
    expect(await show(c.held.source.current())).toBe('TOKEN');
  });

  it('H1b2 the first saves while the second is pending, then the second fails: the first is restored', async () => {
    const c = await near();
    const a = await heldRelogin(c, 'user-1', 'a');
    const b = await heldRelogin(c, 'user-1', 'b');
    await a.start();
    await b.start();
    await a.save();
    await b.save(new Error('store write refused'));
    expect(await show(c.held.source.current())).toBe('TOKEN');
  });

  it('H1c overlapping re-logins of two users: the turn never gets the other user token', async () => {
    const c = await near();
    const a = await heldRelogin(c, 'user-1', 'a');
    const b = await heldRelogin(c, 'user-2', 'b');
    await a.start();
    const ask = c.held.source.current().catch((e) => e);
    await turns();
    await b.start();
    await b.save();
    await a.save();
    const got = [await ask, await c.held.source.current().catch((e) => e)];
    const otherSid = Object.keys(c.store.sessions).find((k) =>
      c.store.sessions[k].includes('user-2'),
    );
    const other = (await c.record(otherSid)).openidTokens.accessToken;
    expect(got.includes(other)).toBe(false);
  });

  it('H2 a sign-out while the grant is in flight: the session is not written back', async () => {
    const c = await near();
    const sid = c.held.req.sessionID;
    const grant = holdGrant();
    const ask = show(c.held.source.current());
    await grant.at;
    await c.agent.post('/logout');
    grant.go();
    expect({ outcome: await ask, back: Boolean(await c.record(sid)) }).toEqual({
      outcome: gone,
      back: false,
    });
  });

  it('H2b the same after a follow: the signed-out SUCCESSOR is not written back', async () => {
    const c = await near();
    const relogin = await c.agent.post('/relogin');
    const grant = holdGrant();
    const ask = show(c.held.source.current());
    await grant.at;
    await c.agent.post('/logout');
    grant.go();
    expect({ outcome: await ask, back: Boolean(await c.record(relogin.body.sid)) }).toEqual({
      outcome: gone,
      back: false,
    });
  });

  it('H2c the tokens are removed from the record while the grant runs: nothing is written back', async () => {
    const c = await near();
    const sid = c.held.req.sessionID;
    const grant = holdGrant();
    const ask = show(c.held.source.current());
    await grant.at;
    const record = await c.record(sid);
    delete record.openidTokens;
    await new Promise((resolve) => c.store.set(sid, record, resolve));
    grant.go();
    expect({ outcome: await ask, tokens: Boolean((await c.record(sid)).openidTokens) }).toEqual({
      outcome: 'sovereign_session_expired/session_tokens_missing',
      tokens: false,
    });
  });

  it('H2d a store fault at the second read writes nothing and is not remembered', async () => {
    const c = await near();
    const sid = c.held.req.sessionID;
    const grant = holdGrant();
    const ask = show(c.held.source.current());
    await grant.at;
    c.fault.error = new Error('read ECONNRESET');
    grant.go();
    expect(await ask).toBe('sovereign_refresh_failed/session_store_error');
    c.fault.error = undefined;
    expect((await c.record(sid)).openidTokens.refreshToken).toBe('rt-0');
    openIdClient.refreshTokenGrant.mockImplementation(grantFresh);
    expect(await show(c.held.source.current())).toBe('TOKEN');
  });

  it('H2e one failed load after the grant is a store error, never an expiry', async () => {
    const c = await near();
    const grant = holdGrant();
    const ask = show(c.held.source.current());
    await grant.at;
    const get = c.store.get;
    c.store.get = (sid, cb) => {
      c.store.get = get;
      cb(new Error('read ECONNRESET'));
    };
    grant.go();
    expect(await ask).toBe('sovereign_refresh_failed/session_store_error');
  });

  it('H2f another user found under the own id after the grant: refused, and at every later ask', async () => {
    const c = await near();
    const sid = c.held.req.sessionID;
    const grant = holdGrant();
    const ask = show(c.held.source.current());
    await grant.at;
    const record = await c.record(sid);
    record.openidTokens = {
      accessToken: makeToken(nowS() + 300),
      refreshToken: 'rt-2',
      userId: 'user-2',
    };
    await new Promise((resolve) => c.store.set(sid, record, resolve));
    grant.go();
    expect([await ask, await show(c.held.source.current())]).toEqual([gone, gone]);
  });

  it('H3 a re-login while the grant is in flight: the replaced id is not alive again, the turn follows', async () => {
    const c = await near();
    const sid = c.held.req.sessionID;
    const grant = holdGrant();
    const ask = show(c.held.source.current());
    await grant.at;
    await c.agent.post('/relogin-fresh?u=user-1');
    grant.go();
    expect({ outcome: await ask, alive: Boolean(await c.record(sid)) }).toEqual({
      outcome: 'TOKEN',
      alive: false,
    });
  });

  it('H4 six asks during a stuck re-login: the total wait stays at one bound', async () => {
    const c = await near();
    const a = await heldRelogin(c, 'user-1', 'a');
    await a.start();
    jest.useFakeTimers({
      doNotFake: [
        'Date',
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'queueMicrotask',
        'performance',
        'hrtime',
        'setInterval',
        'clearInterval',
      ],
    });
    let elapsed = 0;
    const settledAt = [];
    const outcomes = [];
    const asks = [1, 2, 3, 4, 5, 6].map(() =>
      show(c.held.source.current()).then((outcome) => {
        settledAt.push(elapsed);
        outcomes.push(outcome);
      }),
    );
    for (let i = 0; i < 80; i += 1) {
      elapsed += 500;
      clock.ms += 500;
      await jest.advanceTimersByTimeAsync(500);
      await turns(3);
    }
    await Promise.all(asks);
    jest.useRealTimers();
    await a.save();
    expect(outcomes).toEqual(Array(6).fill('sovereign_refresh_failed/session_relogin_pending'));
    expect(Math.max(...settledAt)).toBeLessThanOrEqual(6000);
  });

  it('H5 the record under the turn own id belongs to another user: refused, whatever its token', async () => {
    const c = await near();
    const sid = c.held.req.sessionID;
    const record = await c.record(sid);
    record.openidTokens = {
      accessToken: makeToken(nowS() + 299),
      refreshToken: 'rt-2',
      userId: 'user-2',
    };
    await new Promise((resolve) => c.store.set(sid, record, resolve));
    expect(await show(c.held.source.current())).toBe(gone);
  });

  it('a successor of another user is never bound: no holder is made of it and no follow announced', async () => {
    const c = await near();
    const relogin = await c.agent.post('/relogin-fresh?u=user-1');
    const record = await c.record(relogin.body.sid);
    record.openidTokens.userId = 'user-2';
    await new Promise((resolve) => c.store.set(relogin.body.sid, record, resolve));
    const createSession = jest.spyOn(c.store, 'createSession');
    expect(await show(c.held.source.current())).toBe(gone);
    expect(createSession).not.toHaveBeenCalled();
    expect(
      logger.warn.mock.calls.filter((call) => String(call[0]).includes('turn follows')),
    ).toEqual([]);
  });

  it('a successor record with no tokens is logged apart from another user (A5)', async () => {
    const c = await near();
    const relogin = await c.agent.post('/relogin-fresh?u=user-1');
    const record = await c.record(relogin.body.sid);
    delete record.openidTokens;
    await new Promise((resolve) => c.store.set(relogin.body.sid, record, resolve));
    expect(await show(c.held.source.current())).toBe(gone);
    const line = logger.warn.mock.calls.find((call) =>
      String(call[0]).includes('session not in the store'),
    );
    expect(line?.[1]?.successor).toBe('no_tokens');
  });

  it('asks queued before a follow refresh the successor under its own lock: never two grants at once', async () => {
    const c = await near();
    await c.agent.post('/relogin-fresh?u=user-1');
    /** The successor record's token is near expiry, and so is every token a grant returns. */
    const next = Object.keys(c.store.sessions)[0];
    const record = await c.record(next);
    record.openidTokens.accessToken = makeToken(nowS() + 20);
    await new Promise((resolve) => c.store.set(next, record, resolve));
    let running = 0;
    let most = 0;
    const gates = [];
    openIdClient.refreshTokenGrant.mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      const gate = defer();
      gates.push(gate);
      await gate.p;
      running -= 1;
      return { ...(await grantFresh()), access_token: makeToken(nowS() + 10) };
    });
    const first = c.held.source.current();
    const queued = c.held.source.current();
    await turns();
    /** A request of the NEW session asks while the first grant is held: it shares the successor's lock. */
    const other = { sessionID: next, sessionStore: c.store, user: { id: 'user-1', openidId: SUB } };
    c.store.createSession(other, await c.record(next));
    const fromNewSession = getTokenSource(other).current();
    for (let i = 0; i < 6; i += 1) {
      await turns();
      gates.shift()?.go();
    }
    await Promise.all([first, queued, fromNewSession]);
    expect(most).toBe(1);
  });
});

/**
 * REVIEW r1, F1: a request that is still pending after its own refresh. express-session saves a session it
 * does not know to be saved when the reply ends, so the request's session must be re-read through the
 * library's wrapped `reload`: nothing destroyed comes back and nothing newer is overwritten.
 */
describe('REVIEW r1: the reply of a pending request writes nothing back', () => {
  let nowSpy;
  beforeEach(() => {
    clock.ms = T0_MS;
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock.ms);
    jest.clearAllMocks();
    succession?._entries.clear();
    openIdClient.refreshTokenGrant.mockImplementation(async () => ({
      access_token: makeToken(nowS() + 300),
      refresh_token: 'rt-1',
      expires_in: 300,
      claims: () => ({ sub: SUB }),
    }));
  });
  const pending = [];
  afterEach(() => {
    pending.splice(0).forEach((end) => end());
    nowSpy.mockRestore();
  });
  const defer = () => {
    let go;
    const p = new Promise((resolve) => {
      go = resolve;
    });
    return { p, go };
  };

  /** A request that has refreshed its own token and now works on before it answers. */
  const refreshedAndPending = async () => {
    const c = makeConsole();
    const login = await c.agent.post('/login');
    c.sid = login.body.sid;
    c.cookie = login.headers['set-cookie'][0].split(';')[0];
    clock.ms = T0_MS + 280 * 1000;
    const asked = defer();
    const end = defer();
    pending.push(end.go);
    c.app.post('/pending', async (req, res) => {
      req.user = { id: 'user-1', openidId: SUB };
      await getTokenSource(req).current();
      asked.go();
      await end.p;
      res.json({});
    });
    const reply = request(c.app)
      .post('/pending')
      .set('Cookie', c.cookie)
      .then((x) => x);
    await asked.p;
    expect(openIdClient.refreshTokenGrant).toHaveBeenCalledTimes(1);
    c.finish = async () => {
      end.go();
      await reply;
    };
    return c;
  };

  it('R9 the user signs out, then the reply ends: the signed-out record is not back', async () => {
    const c = await refreshedAndPending();
    await c.agent.post('/logout');
    expect(Boolean(await c.record(c.sid))).toBe(false);
    await c.finish();
    expect(Boolean(await c.record(c.sid))).toBe(false);
  });

  it('R9b the same user re-logs in, then the reply ends: the replaced id is not alive', async () => {
    const c = await refreshedAndPending();
    await c.agent.post('/relogin-fresh?u=user-1');
    expect(Boolean(await c.record(c.sid))).toBe(false);
    await c.finish();
    expect(Boolean(await c.record(c.sid))).toBe(false);
  });

  it('R9c newer tokens are stored meanwhile, then the reply ends: the newer tokens are kept', async () => {
    const c = await refreshedAndPending();
    const record = await c.record(c.sid);
    record.openidTokens.refreshToken = 'rt-NEWER';
    await new Promise((resolve) => c.store.set(c.sid, record, resolve));
    await c.finish();
    expect((await c.record(c.sid)).openidTokens.refreshToken).toBe('rt-NEWER');
  });

  it('R9d after a sign-out and the reply, the OLD cookie opens a new empty session', async () => {
    const c = await refreshedAndPending();
    await c.agent.post('/logout');
    await c.finish();
    c.app.get('/who', (req, res) =>
      res.json({
        sameId: req.sessionID === c.sid,
        tokens: Boolean(req.session.openidTokens?.refreshToken),
      }),
    );
    const who = await request(c.app).get('/who').set('Cookie', c.cookie);
    expect(who.body).toEqual({ sameId: false, tokens: false });
  });

  it('R9e a token another request refreshed is taken without a grant, then sign-out: not back', async () => {
    const c = makeConsole();
    const login = await c.agent.post('/login');
    const sid = login.body.sid;
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    clock.ms = T0_MS + 280 * 1000;
    const loaded = defer();
    const refreshedElsewhere = defer();
    const asked = defer();
    const end = defer();
    pending.push(end.go, refreshedElsewhere.go);
    let given;
    c.app.post('/pending', async (req, res) => {
      req.user = { id: 'user-1', openidId: SUB };
      loaded.go();
      await refreshedElsewhere.p;
      given = await getTokenSource(req).current();
      asked.go();
      await end.p;
      res.json({});
    });
    const reply = request(c.app)
      .post('/pending')
      .set('Cookie', cookie)
      .then((x) => x);
    await loaded.p;
    const record = await c.record(sid);
    const other = makeToken(nowS() + 300);
    record.openidTokens.accessToken = other;
    await new Promise((resolve) => c.store.set(sid, record, resolve));
    refreshedElsewhere.go();
    await asked.p;
    expect(given).toBe(other);
    expect(openIdClient.refreshTokenGrant).not.toHaveBeenCalled();
    await c.agent.post('/logout');
    end.go();
    await reply;
    expect(Boolean(await c.record(sid))).toBe(false);
  });
});
