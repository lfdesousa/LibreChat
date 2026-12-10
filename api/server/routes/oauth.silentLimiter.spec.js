/**
 * PILOT-IDLE-SESSION-LOGIN ADDENDUM-4 (B2, S2): the silent pair against the REAL login limiter. The mock header is the
 * ADDENDUM-3 route file's (the fork's own `api/server/routes/oauth.test.js` at the pinned commit), with the limiter made real.
 *
 * Destination: api/server/routes/oauth.silentLimiter.spec.js
 */
const express = require('express');
const request = require('supertest');

const originalDomainClient = process.env.DOMAIN_CLIENT;
process.env.DOMAIN_CLIENT = 'http://client.test';

const mockLogger = {
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
};

const mockOAuthHandler = jest.fn((_req, res) => res.status(204).end());
const mockOpenIDCallbackMiddleware = jest.fn((_req, _res, next) => next());
const mockCreateOpenIDCallbackAuthenticator = jest.fn(() => mockOpenIDCallbackMiddleware);
const mockBuildOAuthFailureLog = jest.fn(({ provider, req, err, info, defaultMessage }) => ({
  provider,
  code: err?.code ?? info?.code ?? info?.error ?? req.query?.error,
  name: err?.name ?? info?.name,
  message:
    err?.message ??
    info?.message ??
    info?.error_description ??
    req.query?.error_description ??
    defaultMessage,
  cause_code: err?.cause?.code ?? info?.cause?.code,
  cause_name: err?.cause?.name ?? info?.cause?.name,
  has_code: req.query?.code != null,
  has_state: req.query?.state != null,
  query_error: req.query?.error,
  query_error_description: req.query?.error_description,
  path: req.path,
  forwarded_for: req.headers?.['x-forwarded-for'],
  user_agent: req.headers?.['user-agent'],
}));
const mockGetOAuthFailureMessage = jest.fn(
  (req) =>
    req.session?.messages?.pop() ??
    req.query?.error_description ??
    req.query?.error ??
    'OAuth authentication failed',
);
const mockRedirectToAuthFailure = jest.fn((res, { clientDomain, authFailedError }) =>
  res.redirect(`${clientDomain}/login?redirect=false&error=${authFailedError}`),
);
const mockPassportAuthenticate = jest.fn(() => (_req, _res, next) => next());

jest.mock('passport', () => ({
  authenticate: (...args) => mockPassportAuthenticate(...args),
}));

const mockRandomState = jest.fn(() => 'random-state');
jest.mock('openid-client', () => ({
  randomState: (...args) => mockRandomState(...args),
}));

jest.mock('@librechat/data-schemas', () => ({
  logger: mockLogger,
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  ErrorTypes: {
    AUTH_FAILED: 'auth_failed',
  },
}));

jest.mock('@librechat/api', () => ({
  buildOAuthFailureLog: (...args) => mockBuildOAuthFailureLog(...args),
  createOpenIDCallbackAuthenticator: (...args) => mockCreateOpenIDCallbackAuthenticator(...args),
  createSetBalanceConfig: jest.fn(() => (_req, _res, next) => next()),
  getOAuthFailureMessage: (...args) => mockGetOAuthFailureMessage(...args),
  redirectToAuthFailure: (...args) => mockRedirectToAuthFailure(...args),
  /** The limiter's two imports: no Redis store (the in-memory default), and the address as its key. */
  limiterCache: () => undefined,
  removePorts: (req) => req['ip'],
}));

const mockLogViolation = jest.fn();
jest.mock('~/cache', () => ({ logViolation: (...args) => mockLogViolation(...args) }));

/** REAL limiter (real express-rate-limit, the fork's own options); everything else of the middleware index is a pass. */
jest.mock('~/server/middleware', () => ({
  checkDomainAllowed: jest.fn((_req, _res, next) => next()),
  loginLimiter: jest.requireActual('~/server/middleware/limiters/loginLimiter'),
  logHeaders: jest.fn((_req, _res, next) => next()),
}));

jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler: jest.fn(() => mockOAuthHandler),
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

/**
 * One app per test: a fresh router and a fresh limiter window. Every request comes from ONE address (supertest's
 * loopback). The header `x-test-user` picks the server-side session of one of several users behind that address.
 * FIXTURE (adapted by the builder, assertions untouched, ADDENDUM-4 section 6): `boundSession` is the real binding of an
 * OpenID session (`req.session.openidTokens.userId`, what the refresh endpoint reads) plus the silent states the session
 * remembers. `x-test-sid` puts a SECOND session of the same user behind the same address (S1 of the r3 gate).
 * `randomState` answers the user's own state, as the real start records it, so the callback below is the PENDING one.
 */
const boundSession = (n) => ({
  openidTokens: { userId: `user-${n}` },
  silentReauth: { states: [`state-${n}`] },
});
function createApp() {
  jest.resetModules();
  const sessions = new Map();
  const app = express();
  app.use((req, _res, next) => {
    const n = req.headers['x-test-user'];
    if (n) {
      const sid = req.headers['x-test-sid'] ?? `sid-${n}`;
      if (!sessions.has(sid)) {
        sessions.set(sid, boundSession(n));
      }
      req.session = sessions.get(sid);
      req.sessionID = sid;
      mockRandomState.mockReturnValue(`state-${n}`);
    }
    next();
  });
  app.use('/oauth', require('./oauth'));
  app.use((err, _req, res, _next) => res.status(500).json({ message: err.message }));
  return app;
}

const SILENT_HEADERS = {
  'sec-fetch-site': 'same-origin',
  'sec-fetch-dest': 'iframe',
  'sec-fetch-mode': 'navigate',
};
const silentStart = (app, n) =>
  request(app)
    .get('/oauth/openid/silent')
    .set({ ...SILENT_HEADERS, 'x-test-user': String(n) });
const silentCallback = (app, n) =>
  request(app)
    .get(`/oauth/openid/callback?code=code-${n}&state=state-${n}`)
    .set({ 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'iframe', 'x-test-user': String(n) });
const statusesOf = async (calls) => {
  const statuses = [];
  for (const call of calls) {
    statuses.push((await call()).status);
  }
  return statuses;
};

describe('WU-FS: the silent pair and the login rate limiter (PILOT-IDLE-SESSION-LOGIN ADDENDUM-4, B2)', () => {
  beforeEach(() => {
    mockLogViolation.mockClear();
    mockPassportAuthenticate.mockClear();
    mockPassportAuthenticate.mockImplementation(() => (_req, res) => res.status(302).end());
  });

  it('P17 pin: the interactive start stays limited per address: 7 pass, the 8th answers 429', async () => {
    const app = createApp();
    const statuses = await statusesOf(
      Array.from({ length: 8 }, () => () => request(app).get('/oauth/openid')),
    );
    expect(statuses).toEqual([302, 302, 302, 302, 302, 302, 302, 429]);
  });

  it('P18 pin: the interactive callback (no silent request pending for its state) stays limited too', async () => {
    const app = createApp();
    const statuses = await statusesOf(
      Array.from(
        { length: 8 },
        (_v, i) => () => request(app).get(`/oauth/openid/callback?code=c${i}&state=unknown-${i}`),
      ),
    );
    expect(statuses.filter((s) => s === 429)).toEqual([429]);
    expect(statuses[7]).toBe(429);
  });

  it('R44: five users behind one address each re-authenticate silently once (start + callback): none answers 429', async () => {
    const app = createApp();
    const calls = [1, 2, 3, 4, 5].flatMap((n) => [
      () => silentStart(app, n),
      () => silentCallback(app, n),
    ]);
    const statuses = await statusesOf(calls);
    expect(statuses.filter((s) => s === 429)).toEqual([]);
  });

  it('R45: silent re-authentications do not spend the login budget of their address', async () => {
    const app = createApp();
    await statusesOf(
      [1, 2, 3, 4, 5].flatMap((n) => [() => silentStart(app, n), () => silentCallback(app, n)]),
    );
    const statuses = await statusesOf(
      Array.from({ length: 7 }, () => () => request(app).get('/oauth/openid')),
    );
    expect(statuses).toEqual([302, 302, 302, 302, 302, 302, 302]);
  });

  it("R46 (S1 of gate r3): the bound-user budget is EXACTLY 20 starts per window, shared by the user's sessions, untouched for another user; a refusal is the outcome document, never JSON or a redirect", async () => {
    const app = createApp();
    const responses = [];
    for (let i = 0; i < 30; i++) {
      responses.push(await silentStart(app, 1));
    }
    expect(responses.map((r) => r.status === 302)).toEqual([
      ...Array(20).fill(true),
      ...Array(10).fill(false),
    ]);
    const refused = responses.slice(20);
    expect(
      refused.map((r) => [
        r.status,
        /audittrace-silent-reauth/.test(r.text),
        /"failed"|'failed'/.test(r.text),
        r.headers.location,
      ]),
    ).toEqual(refused.map(() => [429, true, true, undefined]));
    /** A SECOND session of the same bound user shares the exhausted budget (the key is the user, not the session). */
    const secondSession = await request(app)
      .get('/oauth/openid/silent')
      .set({ ...SILENT_HEADERS, 'x-test-user': '1', 'x-test-sid': 'sid-1-second' });
    expect(secondSession.status).toBe(429);
    /** Another user behind the same address is untouched. */
    expect((await silentStart(app, 2)).status).toBe(302);
    expect(mockLogViolation).not.toHaveBeenCalled();
  });

  it('R47: a silent start that is not a same-origin frame navigation never reaches the strategy and costs nothing', async () => {
    const app = createApp();
    const shapes = [
      { 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'iframe' },
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' },
      { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'document' },
      { 'sec-fetch-site': 'none', 'sec-fetch-dest': 'document' },
      {},
    ];
    for (let round = 0; round < 8; round++) {
      for (const shape of shapes) {
        const response = await request(app)
          .get('/oauth/openid/silent')
          .set({ ...shape, 'x-test-user': '1' });
        expect([
          response.status,
          /audittrace-silent-reauth/.test(response.text),
          response.headers.location,
        ]).toEqual([403, true, undefined]);
      }
    }
    expect(
      mockPassportAuthenticate.mock.calls.filter(([strategy]) => strategy === 'openid'),
    ).toEqual([]);
    /** 40 refused starts later, the same session still starts silently and the address still logs in. */
    expect((await silentStart(app, 1)).status).toBe(302);
    expect((await request(app).get('/oauth/openid')).status).toBe(302);
  });
});
