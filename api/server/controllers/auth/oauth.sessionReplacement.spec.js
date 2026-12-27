/**
 * WS-SESSION-EXPIRY-MID-TURN, the interactive half: the OAuth handler marks a replaced session id READY only
 * once the new record holds the tokens and is saved, and abandons it on every other exit. The end-to-end run
 * uses real express-session, the real OpenID callback authenticator, this handler and the real token source.
 */
jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  DEFAULT_SESSION_EXPIRY: 60000,
}));
const mockAdminRedirect = jest.fn();
jest.mock('@librechat/api', () => ({
  isEnabled: (value) => value === 'true' || value === true,
  getAdminPanelUrl: () => 'https://admin.example',
  isAdminPanelRedirect: (...args) => mockAdminRedirect(...args),
  generateAdminExchangeCode: async () => 'exchange-code',
  buildOpenIDRefreshParams: () => ({}),
  OPENID_EXPIRY_BUFFER_SECONDS: 30,
}));
jest.mock('openid-client', () => ({ refreshTokenGrant: jest.fn() }));
jest.mock('~/server/services/PermissionService', () => ({
  syncUserEntraGroupMemberships: async () => undefined,
}));
/** Stores what the real `setOpenIDAuthTokens` stores in the session, and like it nothing without a token. */
jest.mock('~/server/services/AuthService', () => ({
  setAuthTokens: async () => undefined,
  storeOpenIDSession: async () => undefined,
  setOpenIDAuthTokens: (tokenset, req, res, { userId }) => {
    if (!tokenset.access_token || !tokenset.refresh_token) {
      return;
    }
    req.session.openidTokens = {
      accessToken: tokenset.access_token,
      refreshToken: tokenset.refresh_token,
      userId,
    };
  },
}));
jest.mock('~/cache/getLogStores', () => () => ({}));
const mockCheckBan = jest.fn();
jest.mock('~/server/middleware', () => ({ checkBan: (...args) => mockCheckBan(...args) }));
jest.mock('~/models', () => ({ generateToken: async () => 'app-token' }));

const express = require('express');
const session = require('express-session');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const openIdClient = require('openid-client');
const { createOpenIDCallbackAuthenticator } = jest.requireActual('@librechat/api');
const succession = require('~/server/services/AuditTraceAuth/sessionSuccession');
const {
  getTokenSource,
  configureTokenSource,
} = require('~/server/services/AuditTraceAuth/tokenSource');
const { createOAuthHandler } = require('./oauth');

const openidUser = (id, tokens = true) => ({
  _id: id,
  email: `${id}@example.com`,
  provider: 'openid',
  tokenset: tokens
    ? {
        access_token: jwt.sign({ sub: id, exp: Math.floor(Date.now() / 1000) + 300 }, 'unit-only'),
        refresh_token: `rt-${id}`,
      }
    : { access_token: 'at-without-refresh' },
});

const originalEnv = process.env;
beforeEach(() => {
  process.env = { ...originalEnv, OPENID_REUSE_TOKENS: 'true' };
  jest.clearAllMocks();
  succession._entries.clear();
  mockAdminRedirect.mockReturnValue(false);
  mockCheckBan.mockResolvedValue(undefined);
});
afterAll(() => {
  process.env = originalEnv;
});

describe('every exit of the handler settles the replacement', () => {
  const run = async (overrides = {}, res = {}) => {
    const handle = { ready: jest.fn(), abandon: jest.fn() };
    const saved = [];
    const req = {
      user: openidUser('user-1'),
      sessionID: 'sid-new',
      session: {
        save: jest.fn((done) => {
          saved.push(handle.ready.mock.calls.length);
          done();
        }),
      },
      sessionReplacement: handle,
      ...overrides,
    };
    const response = { headersSent: false, redirect: jest.fn(), ...res };
    const next = jest.fn();
    await createOAuthHandler('https://console.example')(req, response, next);
    return { handle, req, next, saved };
  };
  const settledAs = ({ handle }) => ({
    ready: handle.ready.mock.calls.length,
    abandoned: handle.abandon.mock.calls.length > 0,
  });
  const ABANDONED = { ready: 0, abandoned: true };

  it('success: ready with the stored owner, after the save', async () => {
    const { handle, req, saved } = await run();

    expect(req.session.save).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([0]);
    expect(handle.ready).toHaveBeenCalledWith('sid-new', 'user-1');
  });

  it('exit 1, headers already sent: abandoned', async () => {
    expect(settledAs(await run({}, { headersSent: true }))).toEqual(ABANDONED);
  });

  it('exit 2, banned: abandoned', async () => {
    expect(settledAs(await run({ banned: true }))).toEqual(ABANDONED);
  });

  it('exit 3, admin panel redirect: abandoned', async () => {
    mockAdminRedirect.mockReturnValue(true);
    expect(settledAs(await run())).toEqual(ABANDONED);
  });

  it('exit 4, a login without token reuse: abandoned', async () => {
    process.env.OPENID_REUSE_TOKENS = 'false';
    expect(settledAs(await run())).toEqual(ABANDONED);
  });

  it('exit 5, an error: abandoned', async () => {
    const outcome = await run({
      session: { save: jest.fn((done) => done(new Error('store write refused'))) },
    });

    expect(outcome.next).toHaveBeenCalledWith(expect.any(Error));
    expect(settledAs(outcome)).toEqual(ABANDONED);
  });

  it('tokens not stored: ready is given no owner, so the table drops the entry', async () => {
    const replacement = succession.begin('sid-old', 1000);
    const ready = jest.spyOn(replacement, 'ready');
    await run({ user: openidUser('user-1', false), sessionReplacement: replacement });

    expect(ready).toHaveBeenCalledWith('sid-new', undefined);
    expect(succession.lookup('sid-old')).toBeUndefined();
  });

  it('without a replacement the handler saves nothing itself', async () => {
    const { req } = await run({ sessionReplacement: undefined });

    expect(req.session.save).not.toHaveBeenCalled();
  });
});

describe('end to end: callback, handler, a turn on the replaced id', () => {
  configureTokenSource({
    getOpenIdConfig: () => ({}),
    verifyOpenIdAccessToken: async () => ({ sub: 'kc-sub' }),
    storeOpenIDSession: async () => undefined,
  });

  const turnAcrossSignIn = async (signingIn) => {
    const store = new session.MemoryStore();
    const held = {};
    const app = express();
    app.use(session({ secret: 'unit-only', resave: false, saveUninitialized: false, store }));
    app.post('/login', (req, res) => {
      req.session.openidTokens = {
        accessToken: jwt.sign({ exp: Math.floor(Date.now() / 1000) + 10 }, 'unit-only'),
        refreshToken: 'rt-old',
        userId: 'user-1',
      };
      res.json({});
    });
    app.post('/turn', (req, res) => {
      req.user = { id: 'user-1', openidId: 'kc-sub' };
      held.source = getTokenSource(req);
      res.json({ sid: req.sessionID });
    });
    const authenticate = createOpenIDCallbackAuthenticator({
      passport: {
        authenticate: (_strategy, _options, done) => () => done(null, openidUser(signingIn), {}),
      },
      logger: { warn: jest.fn(), error: jest.fn() },
      clientDomain: 'https://console.example',
      authFailedError: 'auth_failed',
      beginSessionReplacement: succession.beginForRequest,
    });
    app.get(
      '/callback',
      (req, res, next) => {
        req.logIn = (user, _options, done) => {
          req.user = user;
          done();
        };
        authenticate(req, res, next);
      },
      createOAuthHandler('https://console.example/'),
    );
    const agent = request.agent(app);
    await agent.post('/login');
    const turn = await agent.post('/turn');
    const callback = await agent.get('/callback');
    expect(callback.status).toBe(302);
    expect(succession.lookup(turn.body.sid)).toMatchObject({ state: 'ready', owner: signingIn });
    return held.source;
  };

  it('the same user signs in again: the turn follows and gets the new token', async () => {
    const source = await turnAcrossSignIn('user-1');

    const token = await source.current();

    expect(jwt.decode(token).sub).toBe('user-1');
    expect(openIdClient.refreshTokenGrant).not.toHaveBeenCalled();
  });

  it('another user signs in: the turn ends and gets no token', async () => {
    const source = await turnAcrossSignIn('user-2');

    await expect(source.current()).rejects.toMatchObject({
      code: 'sovereign_session_expired',
      detail: 'express_session_gone',
    });
  });
});
