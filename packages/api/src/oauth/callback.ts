import type { NextFunction, Response } from 'express';
import {
  buildOAuthFailureLog,
  isOAuthProtocolFailure,
  type OAuthFailureLog,
  type OAuthFailureRequest,
} from './failure';

type LoginFunction = (
  user: unknown,
  options: { session: false },
  done: (err?: unknown) => void,
) => void;

export type OpenIDCallbackRequest = OAuthFailureRequest & {
  logIn?: LoginFunction;
  user?: unknown;
  /** express-session: `regenerate` replaces `req.session` with a NEW session (new id, empty). */
  session?: OAuthFailureRequest['session'] & {
    regenerate?: (callback: (err?: unknown) => void) => void;
  };
  sessionReplacement?: SessionReplacement;
};

/** A pending "this session id is being replaced" record; the handler that stores the tokens settles it. */
export type SessionReplacement = {
  ready: (next: string, owner: unknown) => void;
  abandon: () => void;
};

type OpenIDCallback = (err: unknown, user: unknown, info: unknown) => void;

type PassportMiddleware = (
  req: OpenIDCallbackRequest,
  res: Response,
  next: NextFunction,
) => unknown;

type PassportLike = {
  authenticate: (
    strategy: 'openid',
    options: {
      failureMessage: true;
      session: false;
    },
    callback: OpenIDCallback,
  ) => PassportMiddleware;
};

type OAuthCallbackLogLevel = 'warn' | 'error';

type OAuthCallbackLogger = Record<
  OAuthCallbackLogLevel,
  (message: string, details: OAuthFailureLog) => void
>;

export type AuthFailureRedirectOptions = {
  clientDomain?: string;
  authFailedError: string;
};

export type LogOpenIDCallbackFailureOptions = {
  logger: OAuthCallbackLogger;
  req: OAuthFailureRequest;
  err?: unknown;
  info?: unknown;
  level?: OAuthCallbackLogLevel;
};

export type OpenIDCallbackAuthenticatorOptions = AuthFailureRedirectOptions & {
  logger: OAuthCallbackLogger;
  passport: PassportLike;
  /** Called BEFORE the session id is replaced, so that a turn still running on it can follow. */
  beginSessionReplacement?: (req: OpenIDCallbackRequest) => SessionReplacement;
};

export function redirectToAuthFailure(
  res: Response,
  { clientDomain, authFailedError }: AuthFailureRedirectOptions,
): void {
  res.redirect(`${clientDomain}/login?redirect=false&error=${authFailedError}`);
}

export function logOpenIDCallbackFailure({
  logger,
  req,
  err,
  info,
  level = 'warn',
}: LogOpenIDCallbackFailureOptions): void {
  logger[level](
    level === 'error'
      ? '[OpenID OAuth] Callback authentication error'
      : '[OpenID OAuth] Callback authentication failed',
    buildOAuthFailureLog({
      provider: 'openid',
      req,
      err,
      info,
      defaultMessage: 'OpenID authentication failed',
    }),
  );
}

/**
 * Replaces the Express session with a new one (a new id) once the IdP has authenticated the user, so a
 * session id that existed BEFORE the login (planted or stale) never carries the tokens stored after it.
 * Without a `regenerate` (no express-session) there is nothing to replace.
 */
export function regenerateSession(req: OpenIDCallbackRequest): Promise<void> {
  const regenerate = req.session?.regenerate;
  if (typeof regenerate !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    regenerate.call(req.session, (err?: unknown) => (err ? reject(err) : resolve()));
  });
}

export function createOpenIDCallbackAuthenticator({
  passport,
  logger,
  clientDomain,
  authFailedError,
  beginSessionReplacement,
}: OpenIDCallbackAuthenticatorOptions): (
  req: OpenIDCallbackRequest,
  res: Response,
  next: NextFunction,
) => unknown {
  return (req: OpenIDCallbackRequest, res: Response, next: NextFunction): unknown => {
    return passport.authenticate(
      'openid',
      {
        failureMessage: true,
        session: false,
      },
      (err: unknown, user: unknown, info: unknown) => {
        if (err) {
          if (isOAuthProtocolFailure(err, info)) {
            logOpenIDCallbackFailure({ logger, req, err, info });
            return redirectToAuthFailure(res, { clientDomain, authFailedError });
          }

          logOpenIDCallbackFailure({ logger, req, err, info, level: 'error' });
          return next(err);
        }

        if (!user) {
          logOpenIDCallbackFailure({ logger, req, err, info });
          return redirectToAuthFailure(res, { clientDomain, authFailedError });
        }

        if (typeof req.logIn !== 'function') {
          req.user = user;
          return next();
        }

        return req.logIn(user, { session: false }, (loginErr?: unknown) => {
          if (loginErr) {
            logOpenIDCallbackFailure({ logger, req, err: loginErr, info, level: 'error' });
            return next(loginErr);
          }
          if (typeof req.session?.regenerate !== 'function') {
            return next();
          }
          /** The tokens the next handler stores land in the NEW session. */
          const replacement = beginSessionReplacement?.(req);
          return regenerateSession(req).then(
            () => {
              req.sessionReplacement = replacement;
              return next();
            },
            (regenerateErr: unknown) => {
              replacement?.abandon();
              logOpenIDCallbackFailure({ logger, req, err: regenerateErr, info, level: 'error' });
              return next(regenerateErr);
            },
          );
        });
      },
    )(req, res, next);
  };
}
