/**
 * PILOT-IDLE-SESSION-LOGIN ADDENDUM-3 (WU-R): the silent start route. The mock header below is the fork's own
 * `api/server/routes/oauth.test.js` at the pinned commit, unchanged (real router, doubled passport).
 *
 * Destination: api/server/routes/oauth.silent.spec.js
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

jest.mock('openid-client', () => ({
  randomState: jest.fn(() => 'random-state'),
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
  /** The silent limiter's import (WU-FS): no Redis store, the in-memory default. */
  limiterCache: () => undefined,
}));

jest.mock('~/server/middleware', () => ({
  checkDomainAllowed: jest.fn((_req, _res, next) => next()),
  loginLimiter: jest.fn((_req, _res, next) => next()),
  logHeaders: jest.fn((_req, _res, next) => next()),
}));

jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler: jest.fn(() => mockOAuthHandler),
}));

jest.mock('~/models', () => ({
  findBalanceByUser: jest.fn(),
  upsertBalanceFields: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(),
}));

afterAll(() => {
  if (originalDomainClient === undefined) {
    delete process.env.DOMAIN_CLIENT;
    return;
  }
  process.env.DOMAIN_CLIENT = originalDomainClient;
});

function getOAuthRouter() {
  jest.resetModules();
  return require('./oauth');
}

/**
 * FIXTURE (adapted by the builder, assertions untouched; ADDENDUM-4 supersedes the unbound 401 of ADDENDUM-3 and
 * demands Fetch Metadata): the session carries the binding of an OpenID session, as the refresh endpoint reads it.
 */
function createApp(sessionMessages) {
  const app = express();
  app.use((req, _res, next) => {
    req.session = { messages: [...(sessionMessages ?? [])], openidTokens: { userId: 'user-1' } };
    req.sessionID = 'sid-1';
    next();
  });
  app.use('/oauth', getOAuthRouter());
  app.use((err, _req, res, _next) => {
    res.status(500).json({ message: err.message });
  });
  return app;
}

const SILENT_FRAME_HEADERS = {
  'sec-fetch-site': 'same-origin',
  'sec-fetch-dest': 'iframe',
  'sec-fetch-mode': 'navigate',
};

describe('WU-R: the silent re-authentication start route (PILOT-IDLE-SESSION-LOGIN ADDENDUM-3)', () => {
  beforeEach(() => {
    mockPassportAuthenticate.mockClear();
    mockPassportAuthenticate.mockImplementation(() => (_req, res) => res.status(302).end());
  });
  /** The router also calls `passport.authenticate` for the other providers when it is built: keep `openid` only. */
  const optionsOf = () =>
    mockPassportAuthenticate.mock.calls
      .filter(([strategy]) => strategy === 'openid')
      .map(([strategy, options]) => [strategy, options?.prompt]);

  it('P15 pin: the interactive start asks the IdP WITHOUT a prompt parameter', async () => {
    const response = await request(createApp()).get('/oauth/openid');
    expect([response.status, optionsOf()]).toEqual([302, [['openid', undefined]]]);
  });

  it('R36: GET /oauth/openid/silent starts the same strategy with prompt=none and a state', async () => {
    const response = await request(createApp())
      .get('/oauth/openid/silent')
      .set(SILENT_FRAME_HEADERS);
    expect([response.status, optionsOf()]).toEqual([302, [['openid', 'none']]]);
    expect(
      typeof mockPassportAuthenticate.mock.calls.find(([strategy]) => strategy === 'openid')?.[1]
        ?.state,
    ).toBe('string');
  });
});
