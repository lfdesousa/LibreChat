/**
 * PILOT-IDLE-SESSION-LOGIN WU-FS (ADDENDUM-3 R37 to R41, ADDENDUM-4 R44 to R47, R51 to R54): the silent start and the silent callback
 * through the REAL OAuth router, the real silent limiter and the real express-rate-limit. Doubles: `passport.authenticate` (a scripted
 * strategy that keeps ONE pending request per session, as openid-client's does), the session store, the steps of the interactive chain.
 *
 * Why not the real strategy: `openid-client` is ESM-only and the fork's own specs double it everywhere; its single pending record
 * (`req.session[sessionKey] = stateData`, never deleted) is reproduced by `scriptedStrategy` below and was read in the deps tree.
 */
const express = require('express');
const request = require('supertest');

const originalDomainClient = process.env.DOMAIN_CLIENT;
process.env.DOMAIN_CLIENT = 'http://client.test';

const mockLogger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };
const mockOAuthHandler = jest.fn((_req, res) => res.status(204).end());
const mockInteractiveAuthenticator = jest.fn((_req, _res, next) => next());
const mockSetBalanceConfig = jest.fn((_req, _res, next) => next());
const mockPassportAuthenticate = jest.fn(() => (_req, _res, next) => next());
const mockRandomState = jest.fn();
const mockCheckBan = jest.fn(async (_req, _res, next) => next());
const mockCheckDomainAllowed = jest.fn((_req, _res, next) => next());
const mockStoreLogin = jest.fn(async () => undefined);
const mockLoginLimiter = jest.fn((_req, _res, next) => next());

/**
 * Every test starts from the same doubles: `jest.clearAllMocks()` only clears calls and leaves a `mockImplementation`
 * set by an earlier test in place, which made a test depend on the order of the file (R41 under seeds 20261211, 1, 3).
 */
const resetDoubles = () => {
  jest.resetAllMocks();
  mockOAuthHandler.mockImplementation((_req, res) => res.status(204).end());
  mockInteractiveAuthenticator.mockImplementation((_req, _res, next) => next());
  mockSetBalanceConfig.mockImplementation((_req, _res, next) => next());
  mockPassportAuthenticate.mockImplementation(() => (_req, _res, next) => next());
  mockCheckBan.mockImplementation(async (_req, _res, next) => next());
  mockCheckDomainAllowed.mockImplementation((_req, _res, next) => next());
  mockStoreLogin.mockImplementation(async () => undefined);
  mockLoginLimiter.mockImplementation((_req, _res, next) => next());
  mockRandomState.mockReturnValue('state-1');
};

jest.mock('passport', () => ({ authenticate: (...args) => mockPassportAuthenticate(...args) }));
jest.mock('openid-client', () => ({ randomState: (...args) => mockRandomState(...args) }));
jest.mock('@librechat/data-schemas', () => ({ logger: mockLogger }));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  ErrorTypes: { AUTH_FAILED: 'auth_failed' },
}));
jest.mock('@librechat/api', () => ({
  buildOAuthFailureLog: jest.fn(() => ({})),
  createOpenIDCallbackAuthenticator: jest.fn(
    () =>
      (...args) =>
        mockInteractiveAuthenticator(...args),
  ),
  createSetBalanceConfig: jest.fn(
    () =>
      (...args) =>
        mockSetBalanceConfig(...args),
  ),
  getOAuthFailureMessage: jest.fn(),
  redirectToAuthFailure: jest.fn(),
  limiterCache: () => undefined,
  removePorts: (req) => req['ip'],
}));
jest.mock('~/cache', () => ({ logViolation: jest.fn() }));
jest.mock('~/server/middleware', () => ({
  checkBan: (...args) => mockCheckBan(...args),
  checkDomainAllowed: (...args) => mockCheckDomainAllowed(...args),
  loginLimiter: (...args) => mockLoginLimiter(...args),
  logHeaders: (_req, _res, next) => next(),
}));
jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler: jest.fn(
    () =>
      (...args) =>
        mockOAuthHandler(...args),
  ),
  storeOpenIDLogin: (...args) => mockStoreLogin(...args),
}));
jest.mock('~/models', () => ({ findBalanceByUser: jest.fn(), upsertBalanceFields: jest.fn() }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

afterAll(() => {
  if (originalDomainClient === undefined) {
    delete process.env.DOMAIN_CLIENT;
    return;
  }
  process.env.DOMAIN_CLIENT = originalDomainClient;
});

const FRAME = {
  'sec-fetch-site': 'same-origin',
  'sec-fetch-dest': 'iframe',
  'sec-fetch-mode': 'navigate',
};
const FRAME_CALLBACK = { 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'iframe' };
/** Sentinels: none of them may appear in any log call (R53). */
const SENTINEL = {
  nonce: 'SENTINEL-NONCE',
  state: 'SENTINEL-STATE',
  code: 'SENTINEL-CODE',
  verifier: 'SENTINEL-VERIFIER',
};

/**
 * The real strategy's session protocol, in one place: a start OVERWRITES the one pending record; a callback reads it.
 * `verdict` scripts what the IdP answered to the callback: `{ user }`, `{ idpError }`, `{ fail: true }` or `{ throws }`.
 */
function scriptedStrategy(verdict) {
  const starts = [];
  const callbacks = [];
  mockPassportAuthenticate.mockImplementation((_name, options, callback) => (req, res, next) => {
    if (typeof callback !== 'function') {
      req.session.pending = { state: options.state, prompt: options.prompt };
      starts.push(options);
      return res
        .status(302)
        .set('Location', `https://idp.test/auth?state=${options.state}&prompt=${options.prompt}`)
        .end();
    }
    callbacks.push(req.query.state);
    if (verdict.throws) {
      return next(verdict.throws);
    }
    if (verdict.idpError) {
      return callback(Object.assign(new Error('idp'), { error: verdict.idpError }));
    }
    if (verdict.fail) {
      return callback(null, false, { message: 'Unable to verify authorization request state' });
    }
    return callback(null, verdict.user);
  });
  return { starts, callbacks };
}

const BOUND = 'user-A';
const USER_A = {
  _id: { toString: () => 'user-A' },
  email: 'a@example.test',
  provider: 'openid',
  tokenset: {},
};
const USER_B = {
  _id: { toString: () => 'user-B' },
  email: 'b@example.test',
  provider: 'openid',
  tokenset: {},
};

/** An app whose session behaves like express-session's: `regenerate` swaps in a NEW object with a NEW id. */
function createApp({ session = {} } = {}) {
  jest.resetModules();
  const holder = { sessionID: 'sid-0', session: undefined, regenerations: 0 };
  const make = (initial) => {
    const fresh = { ...initial };
    Object.defineProperty(fresh, 'regenerate', {
      enumerable: false,
      value: (done) => {
        holder.regenerations += 1;
        holder.sessionID = `sid-${holder.regenerations}`;
        holder.session = make({});
        holder.current.session = holder.session;
        holder.current.sessionID = holder.sessionID;
        done();
      },
    });
    return fresh;
  };
  holder.session = make({ openidTokens: { userId: BOUND }, ...session });
  const app = express();
  app.use((req, _res, next) => {
    holder.current = req;
    req.session = holder.session;
    req.sessionID = holder.sessionID;
    next();
  });
  app.use('/oauth', require('./oauth'));
  app.use((err, _req, res, _next) => res.status(500).json({ message: err.message }));
  return { app, holder };
}

const snapshot = (value) => JSON.parse(JSON.stringify(value));
const silentStart = (app) => request(app).get('/oauth/openid/silent').set(FRAME);
const outcomeOf = (response) => /"outcome":"([a-z_]+)"/.exec(response.text)?.[1];
const isDocument = (response) =>
  response.status === 200 &&
  /audittrace-silent-reauth/.test(response.text) &&
  response.headers.location === undefined;
const allLogText = () =>
  ['debug', 'info', 'warn', 'error']
    .flatMap((level) => mockLogger[level].mock.calls)
    .map((args) => JSON.stringify(args))
    .join('\n');

describe('WU-FS: the silent callback answers outcome documents only (ADDENDUM-3 and -4)', () => {
  beforeEach(resetDoubles);

  const startThenCallback = async (verdict, { sessionInit } = {}) => {
    const { app, holder } = createApp(sessionInit);
    const strategy = scriptedStrategy(verdict);
    await silentStart(app);
    const callback = await request(app)
      .get('/oauth/openid/callback?code=c1&state=state-1')
      .set(FRAME_CALLBACK);
    return { app, holder, strategy, callback };
  };

  it('R37: the IdP answers login_required: 200 with the document, no redirect, the session unchanged', async () => {
    const { app, holder } = createApp();
    scriptedStrategy({ idpError: 'login_required' });
    await silentStart(app);
    const before = snapshot(holder.session);
    const callback = await request(app)
      .get('/oauth/openid/callback?code=c1&state=state-1')
      .set(FRAME_CALLBACK);
    expect([
      isDocument(callback),
      outcomeOf(callback),
      holder.sessionID,
      snapshot(holder.session),
    ]).toEqual([true, 'login_required', 'sid-0', before]);
    expect(mockStoreLogin).not.toHaveBeenCalled();
    expect(mockOAuthHandler).not.toHaveBeenCalled();
  });

  it('R38: success: ok, the document holds no token, the login is stored FIRST and the session id then changes with the tokens carried into the new session', async () => {
    const seen = {};
    mockStoreLogin.mockImplementation(async (req) => {
      /** What `setOpenIDAuthTokens` does: write into the session that is current at that moment. */
      seen.sessionIdAtStore = req.sessionID;
      req.session.openidTokens = { userId: BOUND, refreshToken: 'rt-new' };
    });
    const { holder, callback } = await startThenCallback({ user: USER_A });
    expect([isDocument(callback), outcomeOf(callback)]).toEqual([true, 'ok']);
    expect(callback.text).not.toMatch(/eyJ|rt-new|access_token|id_token/);
    expect(callback.headers['cache-control']).toBe('no-store');
    expect(seen.sessionIdAtStore).toBe('sid-0');
    expect(holder.sessionID).toBe('sid-1');
    expect(holder.session.openidTokens).toEqual({ userId: BOUND, refreshToken: 'rt-new' });
    expect(mockOAuthHandler).not.toHaveBeenCalled();
  });

  it('R38 (store throws): nothing is stored and the session the user arrived with is untouched, id and content', async () => {
    mockStoreLogin.mockImplementation(async () => {
      throw new TypeError('store down: SENTINEL-STORE-MESSAGE');
    });
    const { app, holder } = createApp();
    scriptedStrategy({ user: USER_A });
    await silentStart(app);
    const before = snapshot(holder.session);
    const callback = await request(app)
      .get('/oauth/openid/callback?code=c1&state=state-1')
      .set(FRAME_CALLBACK);
    expect([
      isDocument(callback),
      outcomeOf(callback),
      holder.sessionID,
      holder.regenerations,
    ]).toEqual([true, 'failed', 'sid-0', 0]);
    expect(snapshot(holder.session)).toEqual(before);
  });

  it('A7 (reversed by the operator, 2026-12-10): a failed step logs the error object to the logger, never to disk', async () => {
    mockStoreLogin.mockImplementation(async () => {
      throw new TypeError('store down: SENTINEL-STORE-MESSAGE');
    });
    await startThenCallback({ user: USER_A });
    const logged = mockLogger.error.mock.calls.filter(([text]) =>
      /^\[silentReauth\].*step failed/.test(String(text)),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0][1]).toBeInstanceOf(TypeError);
    expect(logged[0][1].message).toContain('SENTINEL-STORE-MESSAGE');
    expect(allLogText()).toContain('step_failed');
    expect(allLogText()).toContain('TypeError');
  });

  it('F1: the document posts to the console origin (DOMAIN_CLIENT) and never to the wildcard', async () => {
    const { callback } = await startThenCallback({ idpError: 'login_required' });
    const target = /postMessage\((\{.*?\}),("[^"]*")\)/.exec(callback.text);
    expect(target).not.toBeNull();
    expect(JSON.parse(target[2])).toBe(new URL(process.env.DOMAIN_CLIENT).origin);
    expect(JSON.parse(target[2])).not.toBe('*');
    expect(JSON.parse(target[1])).toEqual({
      type: 'audittrace-silent-reauth',
      outcome: 'login_required',
    });
    expect(callback.text).not.toMatch(/postMessage\([^)]*['"]\*['"]\)/);
  });

  it('R39: the SSO session belongs to another user: principal_mismatch, nothing stored, session unchanged', async () => {
    const { app, holder } = createApp();
    scriptedStrategy({ user: USER_B });
    await silentStart(app);
    const before = snapshot(holder.session);
    const callback = await request(app)
      .get('/oauth/openid/callback?code=c1&state=state-1')
      .set(FRAME_CALLBACK);
    expect([
      isDocument(callback),
      outcomeOf(callback),
      holder.sessionID,
      snapshot(holder.session),
    ]).toEqual([true, 'principal_mismatch', 'sid-0', before]);
    expect(mockStoreLogin).not.toHaveBeenCalled();
  });

  it('R41: two silent starts on one session: the callback of the superseded one answers retry, the strategy is not called, the pending request is untouched', async () => {
    const { app, holder } = createApp();
    const strategy = scriptedStrategy({ user: USER_A });
    mockRandomState.mockReturnValue('state-1');
    await silentStart(app);
    mockRandomState.mockReturnValue('state-2');
    await silentStart(app);
    const pendingBefore = snapshot(holder.session.pending);
    const stale = await request(app)
      .get('/oauth/openid/callback?code=c1&state=state-1')
      .set(FRAME_CALLBACK);
    expect([
      isDocument(stale),
      outcomeOf(stale),
      strategy.callbacks,
      snapshot(holder.session.pending),
    ]).toEqual([true, 'retry', [], pendingBefore]);
    const current = await request(app)
      .get('/oauth/openid/callback?code=c2&state=state-2')
      .set(FRAME_CALLBACK);
    expect([outcomeOf(current), strategy.callbacks]).toEqual(['ok', ['state-2']]);
  });

  describe('R51: every refusal on the silent branch is an outcome document, never the interactive answer', () => {
    it.each([
      [
        'a banned user',
        () =>
          mockCheckBan.mockImplementation(async (req, res) => {
            req.banned = true;
            res.status(403).json({ message: 'banned' });
          }),
        'login_required',
      ],
      [
        'a refused domain',
        () => mockCheckDomainAllowed.mockImplementation((_req, res) => res.redirect('/login')),
        'login_required',
      ],
      [
        'a throwing balance step',
        () =>
          mockSetBalanceConfig.mockImplementation((_req, _res, next) => next(new Error('balance'))),
        'failed',
      ],
      [
        'a throwing store',
        () =>
          mockStoreLogin.mockImplementation(async () => {
            throw new Error('store');
          }),
        'failed',
      ],
    ])(
      '%s: status 200, the outcome document, no Location, no interactive handler',
      async (_name, arrange, expected) => {
        arrange();
        const { holder, callback } = await startThenCallback({ user: USER_A });
        expect([callback.status, isDocument(callback), outcomeOf(callback)]).toEqual([
          200,
          true,
          expected,
        ]);
        expect(mockOAuthHandler).not.toHaveBeenCalled();
        /** Nothing stored and the session untouched, for every refusal and for a throwing store alike. */
        expect(holder.sessionID).toBe('sid-0');
        expect(holder.regenerations).toBe(0);
        if (_name !== 'a throwing store') {
          expect(mockStoreLogin).not.toHaveBeenCalled();
        }
      },
    );

    it('a strategy error outside the interaction family and a state the strategy cannot verify are closed outcomes too', async () => {
      const failed = await startThenCallback({ idpError: 'server_error' });
      expect(outcomeOf(failed.callback)).toBe('failed');
      const unverifiable = await startThenCallback({ fail: true });
      expect(outcomeOf(unverifiable.callback)).toBe('login_required');
    });
  });

  it('R52: an EARLIER state answers retry without the strategy; an UNKNOWN state is the interactive path and is counted by the login limiter; the pending record is intact in both', async () => {
    const { app, holder } = createApp();
    const strategy = scriptedStrategy({ user: USER_A });
    mockRandomState.mockReturnValue('state-1');
    await silentStart(app);
    mockRandomState.mockReturnValue('state-2');
    await silentStart(app);
    const pendingBefore = snapshot(holder.session.pending);
    mockLoginLimiter.mockClear();
    const earlier = await request(app)
      .get('/oauth/openid/callback?code=c&state=state-1')
      .set(FRAME_CALLBACK);
    expect([
      outcomeOf(earlier),
      strategy.callbacks,
      mockLoginLimiter.mock.calls.length,
      mockInteractiveAuthenticator.mock.calls.length,
    ]).toEqual(['retry', [], 0, 0]);
    const unknown = await request(app).get('/oauth/openid/callback?code=c&state=never-started');
    expect([
      unknown.status,
      mockLoginLimiter.mock.calls.length,
      mockInteractiveAuthenticator.mock.calls.length,
      strategy.callbacks,
    ]).toEqual([204, 1, 1, []]);
    expect(snapshot(holder.session.pending)).toEqual(pendingBefore);
  });

  it('R53: the nonce, state, code and verifier of the authorization request appear in no log call of any level (start and callback)', async () => {
    mockRandomState.mockReturnValue(SENTINEL.state);
    const { app, holder } = createApp();
    scriptedStrategy({ user: USER_A });
    await silentStart(app);
    holder.session.pending = {
      ...holder.session.pending,
      nonce: SENTINEL.nonce,
      code_verifier: SENTINEL.verifier,
    };
    await request(app)
      .get(`/oauth/openid/callback?code=${SENTINEL.code}&state=${SENTINEL.state}`)
      .set(FRAME_CALLBACK);
    const text = allLogText();
    expect(text).toMatch(/silent_reauth_completed/);
    for (const value of Object.values(SENTINEL)) {
      expect(text).not.toContain(value);
    }
  });

  it("R54 (covers the surviving clause of R40): an unbound start from the console's own frame answers 200 login_required and never calls the strategy", async () => {
    const { app } = createApp({ session: { openidTokens: {} } });
    const strategy = scriptedStrategy({ user: USER_A });
    const response = await silentStart(app);
    expect([
      response.status,
      isDocument(response),
      outcomeOf(response),
      strategy.starts,
      mockPassportAuthenticate.mock.calls.filter(([name]) => name === 'openid'),
    ]).toEqual([200, true, 'login_required', [], []]);
  });

  it('the start asks the IdP for prompt=none with a state and records the state in the session', async () => {
    const { app, holder } = createApp();
    const strategy = scriptedStrategy({ user: USER_A });
    const response = await silentStart(app);
    expect([
      response.status,
      strategy.starts[0].prompt,
      strategy.starts[0].state,
      holder.session.silentReauth.states,
    ]).toEqual([302, 'none', 'state-1', ['state-1']]);
  });

  it('a session remembers its last 4 silent starts, no more', async () => {
    const { app, holder } = createApp();
    scriptedStrategy({ user: USER_A });
    for (let n = 1; n <= 6; n++) {
      mockRandomState.mockReturnValue(`state-${n}`);
      await silentStart(app);
    }
    expect(holder.session.silentReauth.states).toEqual([
      'state-3',
      'state-4',
      'state-5',
      'state-6',
    ]);
  });
});

describe('Fetch Metadata of the silent start: the 9 measured cases of ADDENDUM-4 section 5 (chromium 148, one TLS stand-in)', () => {
  /** [case name in `.fetch-metadata-measurements.json`, Sec-Fetch-Site, Sec-Fetch-Dest, accepted?] */
  const MEASURED = [
    ['own_frame', 'same-origin', 'iframe', true],
    ['own_frame_through_foreign_hop', 'same-site', 'iframe', false],
    ['sibling_frame', 'same-site', 'iframe', false],
    ['sibling_frame_through_hop', 'same-site', 'iframe', false],
    ['cross_site_frame', 'cross-site', 'iframe', false],
    ['sibling_top_navigation', 'same-site', 'document', false],
    ['sibling_img', 'same-site', 'image', false],
    ['sibling_fetch_no_cors', 'same-site', 'empty', false],
    ['typed_address', 'none', 'document', false],
  ];

  beforeEach(resetDoubles);

  it.each(MEASURED)('%s (%s / %s): accepted=%s', async (_name, site, dest, accepted) => {
    const { app } = createApp();
    const strategy = scriptedStrategy({ user: USER_A });
    const response = await request(app)
      .get('/oauth/openid/silent')
      .set({ 'sec-fetch-site': site, 'sec-fetch-dest': dest });
    if (accepted) {
      expect([response.status, strategy.starts.length]).toEqual([302, 1]);
    } else {
      expect([
        response.status,
        isDocument(response) || response.status === 403,
        outcomeOf(response),
        strategy.starts.length,
      ]).toEqual([403, true, 'failed', 0]);
    }
  });

  it('a browser that sends no Fetch Metadata is refused with the outcome failed and a countable reason', async () => {
    const { app } = createApp();
    scriptedStrategy({ user: USER_A });
    const response = await request(app).get('/oauth/openid/silent');
    expect([response.status, outcomeOf(response)]).toEqual([403, 'failed']);
    expect(JSON.stringify(mockLogger.warn.mock.calls)).toContain('fetch_metadata_absent');
  });
});
