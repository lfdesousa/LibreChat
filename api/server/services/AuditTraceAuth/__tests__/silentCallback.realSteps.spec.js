/**
 * PILOT-IDLE-SESSION-LOGIN round 3 (live defect, 2026-12-10): the silent callback ran the REAL `setBalanceConfig` against a
 * response stand-in with no `locals`, and every renewal failed with
 * `Cannot set properties of undefined (setting 'balanceConfigEnabled')`. The earlier tests stubbed that middleware.
 *
 * Here the callback is built EXACTLY as `api/server/routes/oauth.js` wires it: the real `createSetBalanceConfig` (stubbed
 * app config and balance store), the real `checkDomainAllowed` (stubbed app config) and the real `checkBan` (stubbed
 * stores), on a real express response. Only the IdP strategy and the token store are doubles.
 */
const express = require('express');
const request = require('supertest');

const originalDomainClient = process.env.DOMAIN_CLIENT;
const originalBan = process.env.BAN_VIOLATIONS;
process.env.DOMAIN_CLIENT = 'http://client.test';

const mockLogger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };
const mockGetAppConfig = jest.fn();
const mockFindBalanceByUser = jest.fn();
const mockUpsertBalanceFields = jest.fn();
const mockBanStore = { get: jest.fn(), delete: jest.fn(), set: jest.fn(), opts: { ttl: 1000 } };

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: mockLogger,
}));
jest.mock('keyv', () => ({
  Keyv: jest.fn(() => ({ get: jest.fn(async () => undefined), set: jest.fn() })),
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  keyvMongo: {},
}));
const mockGetLogStores = jest.fn();
jest.mock('~/cache', () => ({ getLogStores: (...args) => mockGetLogStores(...args) }));
jest.mock('~/models', () => ({
  findUser: jest.fn(),
  findBalanceByUser: jest.fn(),
  upsertBalanceFields: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: (...args) => mockGetAppConfig(...args),
}));

const { createSetBalanceConfig } = require('@librechat/api');
const checkBan = require('~/server/middleware/checkBan');
const checkDomainAllowed = require('~/server/middleware/checkDomainAllowed');
const { createSilentCallback } = require('../silentCallback');

afterAll(() => {
  for (const [name, value] of [
    ['DOMAIN_CLIENT', originalDomainClient],
    ['BAN_VIOLATIONS', originalBan],
  ]) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

const FRAME_CALLBACK = { 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'iframe' };
const user = (overrides = {}) => ({
  _id: { toString: () => 'user-A' },
  id: 'user-A',
  email: 'a@example.test',
  role: 'USER',
  provider: 'openid',
  tokenset: {},
  ...overrides,
});

/** The wiring of `api/server/routes/oauth.js`: real steps, real factories, test doubles only for the IdP and the token store. */
function buildApp({ idpUser = user(), storeLogin = jest.fn(async () => undefined) } = {}) {
  const setBalanceConfig = createSetBalanceConfig({
    getAppConfig: mockGetAppConfig,
    findBalanceByUser: mockFindBalanceByUser,
    upsertBalanceFields: mockUpsertBalanceFields,
  });
  const passport = {
    authenticate: (_name, _options, callback) => () => callback(null, idpUser),
  };
  const silentCallback = createSilentCallback({
    passport,
    setBalanceConfig,
    checkDomainAllowed,
    checkBan,
    storeLogin,
  });
  const seen = { locals: undefined, regenerations: 0 };
  const app = express();
  app.use((req, res, next) => {
    seen.locals = res.locals;
    /** Express 5 `req.ip` is getter-only and the real checkBan assigns it: the test makes it writable (deployment sets BAN_VIOLATIONS off). */
    Object.defineProperty(req, 'ip', { value: '127.0.0.1', writable: true });
    req.session = {
      openidTokens: { userId: 'user-A' },
      silentReauth: { states: ['s1'] },
      regenerate: (done) => {
        seen.regenerations += 1;
        req.session = { regenerate: req.session.regenerate };
        done();
      },
    };
    next();
  });
  app.get('/cb', silentCallback);
  return { app, seen, storeLogin };
}

const outcomeOf = (response) => /"outcome":"([a-z_]+)"/.exec(response.text)?.[1];
const callback = (app) => request(app).get('/cb?code=c&state=s1').set(FRAME_CALLBACK);
const balance = (enabled) => ({ balance: { enabled, startBalance: 100 } });

describe('the silent callback with the REAL balance, domain and ban steps (live defect 2026-12-10)', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    delete process.env.BAN_VIOLATIONS;
    mockFindBalanceByUser.mockResolvedValue(null);
    mockUpsertBalanceFields.mockResolvedValue(undefined);
    mockGetLogStores.mockReturnValue(mockBanStore);
    mockBanStore.opts = { ttl: 1000 };
    mockBanStore.get.mockResolvedValue(undefined);
    mockBanStore.delete.mockResolvedValue(undefined);
    mockBanStore.set.mockResolvedValue(undefined);
  });

  it.each([
    ['balance enabled', balance(true), true],
    ['balance disabled', balance(false), false],
    ['no balance section', {}, false],
  ])(
    '%s: the outcome is ok and the REAL response locals carry the balance flag',
    async (_name, appConfig, enabled) => {
      mockGetAppConfig.mockResolvedValue(appConfig);
      const { app, seen, storeLogin } = buildApp();
      const response = await callback(app);
      expect(mockLogger.error.mock.calls.map(([text, error]) => [text, error?.message])).toEqual(
        [],
      );
      expect(outcomeOf(response)).toBe('ok');
      expect(seen.locals.balanceConfigEnabled).toBe(enabled);
      expect(storeLogin).toHaveBeenCalledTimes(1);
      expect(seen.regenerations).toBe(1);
    },
  );

  it('balance enabled: the real step also writes the balance record for the user', async () => {
    mockGetAppConfig.mockResolvedValue(balance(true));
    const { app } = buildApp();
    expect(outcomeOf(await callback(app))).toBe('ok');
    expect(mockUpsertBalanceFields).toHaveBeenCalledTimes(1);
  });

  it('a refused domain (real checkDomainAllowed): login_required, nothing stored, no redirect', async () => {
    mockGetAppConfig.mockResolvedValue({
      ...balance(false),
      registration: { allowedDomains: ['other.test'] },
    });
    const { app, seen, storeLogin } = buildApp();
    const response = await callback(app);
    expect([response.status, outcomeOf(response), response.headers.location]).toEqual([
      200,
      'login_required',
      undefined,
    ]);
    expect(storeLogin).not.toHaveBeenCalled();
    expect(seen.regenerations).toBe(0);
  });

  it('a banned user (real checkBan, ban store answers a ban): login_required, nothing stored, no JSON 403', async () => {
    process.env.BAN_VIOLATIONS = 'true';
    mockGetAppConfig.mockResolvedValue(balance(false));
    mockBanStore.get.mockResolvedValue({ expiresAt: Date.now() + 60_000 });
    const { app, seen, storeLogin } = buildApp();
    const response = await callback(app);
    expect([response.status, outcomeOf(response)]).toEqual([200, 'login_required']);
    expect(response.headers['content-type']).toMatch(/text\/html/);
    expect(storeLogin).not.toHaveBeenCalled();
    expect(seen.regenerations).toBe(0);
  });

  it('a ban check that fails is the outcome failed, never a pass (fail closed)', async () => {
    process.env.BAN_VIOLATIONS = 'true';
    mockGetAppConfig.mockResolvedValue(balance(false));
    mockBanStore.get.mockRejectedValue(new RangeError('ban store down'));
    const { app, seen, storeLogin } = buildApp();
    const response = await callback(app);
    expect(outcomeOf(response)).toBe('failed');
    expect(storeLogin).not.toHaveBeenCalled();
    expect(seen.regenerations).toBe(0);
  });

  it('ban checks enabled and nobody banned (real checkBan): ok', async () => {
    process.env.BAN_VIOLATIONS = 'true';
    mockGetAppConfig.mockResolvedValue(balance(false));
    const { app } = buildApp();
    expect(outcomeOf(await callback(app))).toBe('ok');
  });

  it('a real step that throws is the outcome failed with the error class in the log', async () => {
    mockGetAppConfig.mockRejectedValue(new RangeError('config store down'));
    const { app, storeLogin } = buildApp();
    const response = await callback(app);
    expect(outcomeOf(response)).toBe('failed');
    expect(storeLogin).not.toHaveBeenCalled();
    const [message] = mockLogger.warn.mock.calls.find(([text]) =>
      String(text).includes('silent re-authentication'),
    );
    expect(message).toContain('outcome=failed reason=step_failed error_class=');
    expect(message).not.toContain('config store down');
  });

  it('a failing step is logged once through the logger with the error object (message and stack reachable)', async () => {
    const failure = new RangeError('config store down');
    mockGetAppConfig.mockRejectedValue(failure);
    const { app } = buildApp();
    await callback(app);
    const stepFailures = mockLogger.error.mock.calls.filter(([text]) =>
      /^\[silentReauth\].*step failed/.test(String(text)),
    );
    expect(stepFailures).toHaveLength(1);
    const [, logged] = stepFailures[0];
    expect(logged).toBe(failure);
    expect(logged.message).toBe('config store down');
    expect(typeof logged.stack).toBe('string');
  });

  it('the failure path writes nothing to the filesystem', async () => {
    const fs = require('fs');
    const append = jest.spyOn(fs, 'appendFileSync').mockImplementation(() => undefined);
    const write = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    try {
      mockGetAppConfig.mockRejectedValue(new RangeError('config store down'));
      const { app } = buildApp();
      expect(outcomeOf(await callback(app))).toBe('failed');
      expect(append).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      append.mockRestore();
      write.mockRestore();
    }
  });

  it('the ok outcome is readable in the message as well', async () => {
    mockGetAppConfig.mockResolvedValue(balance(true));
    const { app } = buildApp();
    await callback(app);
    const [message] = mockLogger.info.mock.calls.find(([text]) =>
      String(text).includes('silent re-authentication'),
    );
    expect(message).toContain('outcome=ok');
  });
});
