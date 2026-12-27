import type { NextFunction, Response } from 'express';
import {
  createOpenIDCallbackAuthenticator,
  logOpenIDCallbackFailure,
  redirectToAuthFailure,
  type OpenIDCallbackRequest,
  type OpenIDCallbackAuthenticatorOptions,
} from './callback';

type CallbackFn = (err: unknown, user: unknown, info: unknown) => void;
type TestRequest = OpenIDCallbackRequest;

const logger = {
  warn: jest.fn(),
  error: jest.fn(),
};

function createRequest(overrides: Partial<TestRequest> = {}): TestRequest {
  return {
    headers: {},
    method: 'GET',
    path: '/openid/callback',
    originalUrl: '/openid/callback',
    query: {},
    ...overrides,
  } as TestRequest;
}

function createResponse(): Response {
  return {
    redirect: jest.fn(),
  } as unknown as Response;
}

function createNext(): jest.MockedFunction<NextFunction> {
  return jest.fn() as jest.MockedFunction<NextFunction>;
}

function createAuthenticator(
  callbackHandler: (
    callback: CallbackFn,
    req: TestRequest,
    res: Response,
    next: NextFunction,
  ) => void,
) {
  const passport = {
    authenticate: jest.fn((_strategy: 'openid', _options, callback: CallbackFn) => {
      return (req: TestRequest, res: Response, next: NextFunction) => {
        callbackHandler(callback, req, res, next);
      };
    }),
  };
  const options: OpenIDCallbackAuthenticatorOptions = {
    passport,
    logger,
    clientDomain: 'http://client.test',
    authFailedError: 'auth_failed',
  };

  return {
    middleware: createOpenIDCallbackAuthenticator(options),
    passport,
  };
}

describe('OpenID OAuth callback helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('redirects failed auth attempts to the login failure URL', () => {
    const res = createResponse();

    redirectToAuthFailure(res, {
      clientDomain: 'http://client.test',
      authFailedError: 'auth_failed',
    });

    expect(res.redirect).toHaveBeenCalledWith(
      'http://client.test/login?redirect=false&error=auth_failed',
    );
  });

  it('logs OpenID callback failures with structured OAuth context', () => {
    const req = createRequest({
      query: {
        code: 'secret-code',
        state: 'secret-state',
      },
    });
    const error = Object.assign(new Error('invalid response encountered'), {
      code: 'OAUTH_INVALID_RESPONSE',
      name: 'ClientError',
    });

    logOpenIDCallbackFailure({
      logger,
      req,
      err: error,
      info: { message: 'provider info' },
    });

    expect(logger.warn).toHaveBeenCalledWith(
      '[OpenID OAuth] Callback authentication failed',
      expect.objectContaining({
        provider: 'openid',
        code: 'OAUTH_INVALID_RESPONSE',
        name: 'ClientError',
        message: 'invalid response encountered',
        has_code: true,
        has_state: true,
      }),
    );
  });

  it('continues the successful callback path after logging in without a session', () => {
    const user = { id: 'user-1' };
    const req = createRequest();
    const res = createResponse();
    const next = createNext();
    const logIn = jest.fn((loginUser, _options, done) => {
      req.user = loginUser;
      done();
    });
    req.logIn = logIn;
    const { middleware, passport } = createAuthenticator((callback) =>
      callback(null, user, { message: 'ok' }),
    );

    middleware(req, res, next);

    expect(passport.authenticate).toHaveBeenCalledWith(
      'openid',
      { failureMessage: true, session: false },
      expect.any(Function),
    );
    expect(logIn).toHaveBeenCalledWith(user, { session: false }, expect.any(Function));
    expect(req.user).toBe(user);
    expect(next).toHaveBeenCalledWith();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('sets req.user and continues when req.logIn is unavailable', () => {
    const user = { id: 'user-1' };
    const req = createRequest();
    const res = createResponse();
    const next = createNext();
    const { middleware } = createAuthenticator((callback) => callback(null, user, undefined));

    middleware(req, res, next);

    expect(req.user).toBe(user);
    expect(next).toHaveBeenCalledWith();
  });

  it('logs OpenID protocol failures and redirects without escalating', () => {
    const req = createRequest({
      query: {
        code: 'secret-code',
        state: 'secret-state',
      },
    });
    const res = createResponse();
    const next = createNext();
    const error = Object.assign(new Error('invalid response encountered'), {
      code: 'OAUTH_INVALID_RESPONSE',
      name: 'ClientError',
    });
    const { middleware } = createAuthenticator((callback) => callback(error, false, undefined));

    middleware(req, res, next);

    expect(logger.warn).toHaveBeenCalledWith(
      '[OpenID OAuth] Callback authentication failed',
      expect.objectContaining({
        provider: 'openid',
        code: 'OAUTH_INVALID_RESPONSE',
        name: 'ClientError',
        message: 'invalid response encountered',
        has_code: true,
        has_state: true,
      }),
    );
    expect(res.redirect).toHaveBeenCalledWith(
      'http://client.test/login?redirect=false&error=auth_failed',
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('logs unexpected OpenID errors with context before escalating', () => {
    const req = createRequest({
      query: {
        code: 'secret-code',
        state: 'secret-state',
      },
    });
    const res = createResponse();
    const next = createNext();
    const error = Object.assign(new Error('database exploded'), {
      name: 'DatabaseError',
    });
    const { middleware } = createAuthenticator((callback) => callback(error, false, undefined));

    middleware(req, res, next);

    expect(logger.error).toHaveBeenCalledWith(
      '[OpenID OAuth] Callback authentication error',
      expect.objectContaining({
        provider: 'openid',
        name: 'DatabaseError',
        message: 'database exploded',
        has_code: true,
        has_state: true,
      }),
    );
    expect(next).toHaveBeenCalledWith(error);
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('logs Passport info failures and redirects without escalating', () => {
    const req = createRequest();
    const res = createResponse();
    const next = createNext();
    const { middleware } = createAuthenticator((callback) =>
      callback(null, false, {
        code: 'DOMAIN_DENIED',
        message: 'Email domain not allowed',
      }),
    );

    middleware(req, res, next);

    expect(logger.warn).toHaveBeenCalledWith(
      '[OpenID OAuth] Callback authentication failed',
      expect.objectContaining({
        provider: 'openid',
        code: 'DOMAIN_DENIED',
        message: 'Email domain not allowed',
      }),
    );
    expect(res.redirect).toHaveBeenCalledWith(
      'http://client.test/login?redirect=false&error=auth_failed',
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('logs login errors and sends them to the error handler', () => {
    const user = { id: 'user-1' };
    const req = createRequest();
    const res = createResponse();
    const next = createNext();
    const error = Object.assign(new Error('login failed'), {
      name: 'LoginError',
    });
    req.logIn = jest.fn((_loginUser, _options, done) => done(error));
    const { middleware } = createAuthenticator((callback) =>
      callback(null, user, { message: 'provider info' }),
    );

    middleware(req, res, next);

    expect(logger.error).toHaveBeenCalledWith(
      '[OpenID OAuth] Callback authentication error',
      expect.objectContaining({
        provider: 'openid',
        name: 'LoginError',
        message: 'login failed',
      }),
    );
    expect(next).toHaveBeenCalledWith(error);
  });

  describe('R18: the session id is replaced once the IdP has authenticated the user (session fixation)', () => {
    /** express-session's `regenerate`: a NEW session object under a NEW id, assigned to the request. */
    function withRegenerableSession(
      req: TestRequest & { sessionID?: string },
      onRegenerate?: () => void,
    ) {
      const arrivedWith = 'sid-arrived';
      req.sessionID = arrivedWith;
      req.session = {
        messages: [],
        regenerate: jest.fn((done: (err?: unknown) => void) => {
          onRegenerate?.();
          req.sessionID = 'sid-after-login';
          req.session = { messages: [] };
          done();
        }),
      } as TestRequest['session'];
      return arrivedWith;
    }

    it('leaves req.sessionID different from the id it arrived with, before the next handler runs', async () => {
      const user = { id: 'user-1' };
      const req = createRequest() as TestRequest & { sessionID?: string };
      const arrivedWith = withRegenerableSession(req);
      const res = createResponse();
      const seenByNext: string[] = [];
      const next = jest.fn(() => {
        seenByNext.push(String(req.sessionID));
      }) as unknown as jest.MockedFunction<NextFunction>;
      req.logIn = jest.fn((loginUser, _options, done) => {
        req.user = loginUser;
        done();
      });
      const { middleware } = createAuthenticator((callback) => callback(null, user, {}));

      middleware(req, res, next);
      await new Promise((resolve) => setImmediate(resolve));

      expect(req.sessionID).not.toBe(arrivedWith);
      expect(seenByNext).toEqual(['sid-after-login']);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith();
    });

    it('fails the callback (next(err)) when the session cannot be replaced, and never continues with the old id', async () => {
      const req = createRequest() as TestRequest & { sessionID?: string };
      req.session = {
        messages: [],
        regenerate: jest.fn((done: (err?: unknown) => void) => done(new Error('store down'))),
      } as TestRequest['session'];
      req.logIn = jest.fn((_user, _options, done) => done());
      const next = createNext();
      const { middleware } = createAuthenticator((callback) => callback(null, { id: 'u' }, {}));

      middleware(req, createResponse(), next);
      await new Promise((resolve) => setImmediate(resolve));

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
    });

    describe('ADDENDUM-1 S4: the interactive site registers its replacement', () => {
      const handle = { ready: jest.fn(), abandon: jest.fn() };
      const authenticatorWith = (beginSessionReplacement: unknown) =>
        createOpenIDCallbackAuthenticator({
          passport: {
            authenticate: (_s: unknown, _o: unknown, cb: CallbackFn) => () =>
              cb(null, { id: 'user-1' }, {}),
          },
          logger,
          clientDomain: 'https://console.example',
          authFailedError: 'auth_failed',
          beginSessionReplacement,
        } as unknown as OpenIDCallbackAuthenticatorOptions);
      beforeEach(() => {
        handle.ready.mockClear();
        handle.abandon.mockClear();
      });

      it('begins with the ARRIVING id before the id is replaced, hands the handle on, and does not mark it ready itself', async () => {
        const req = createRequest() as TestRequest & {
          sessionID?: string;
          sessionReplacement?: unknown;
        };
        const order: string[] = [];
        withRegenerableSession(req, () => order.push('regenerate'));
        const begin = jest.fn((r: { sessionID?: string }) => {
          order.push(`begin:${r.sessionID}`);
          return handle;
        });
        req.logIn = jest.fn((loginUser, _options, done) => {
          req.user = loginUser;
          done();
        });
        const next = createNext();
        authenticatorWith(begin)(req, createResponse(), next);
        await new Promise((resolve) => setImmediate(resolve));
        expect(order).toEqual(['begin:sid-arrived', 'regenerate']);
        expect(req.sessionReplacement).toBe(handle);
        expect(handle.ready).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledWith();
      });

      it('abandons the replacement when the session cannot be replaced', async () => {
        const req = createRequest() as TestRequest & { sessionID?: string };
        req.sessionID = 'sid-arrived';
        req.session = {
          messages: [],
          regenerate: jest.fn((done: (err?: unknown) => void) => done(new Error('store down'))),
        } as TestRequest['session'];
        req.logIn = jest.fn((_user, _options, done) => done());
        authenticatorWith(jest.fn(() => handle))(req, createResponse(), createNext());
        await new Promise((resolve) => setImmediate(resolve));
        expect(handle.abandon).toHaveBeenCalledTimes(1);
      });
    });

    it('does not touch a failed authentication: no regeneration for a callback that did not log in', async () => {
      const req = createRequest() as TestRequest & { sessionID?: string };
      const arrivedWith = withRegenerableSession(req);
      const { middleware } = createAuthenticator((callback) =>
        callback(null, false, { message: 'denied' }),
      );

      middleware(req, createResponse(), createNext());
      await new Promise((resolve) => setImmediate(resolve));

      expect(req.sessionID).toBe(arrivedWith);
    });
  });
});
