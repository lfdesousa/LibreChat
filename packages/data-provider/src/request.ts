/* eslint-disable @typescript-eslint/no-explicit-any */
import axios from 'axios';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import type { SessionNotice } from './sessionNotice';
import type * as t from './types';
import { runSilentReauthFrame, withSilentReauthLock } from './silentReauth';
import { writeSessionNotice } from './sessionNotice';
import { setTokenHeader } from './headers-helpers';
import * as endpoints from './api-endpoints';

async function _get<T>(url: string, options?: AxiosRequestConfig): Promise<T> {
  const response = await axios.get(url, { ...options });
  return response.data;
}

async function _getResponse<T = unknown>(
  url: string,
  options?: AxiosRequestConfig,
): Promise<AxiosResponse<T>> {
  return await axios.get<T>(url, { ...options });
}

async function _post(url: string, data?: any) {
  const response = await axios.post(url, JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

async function _postMultiPart(url: string, formData: FormData, options?: AxiosRequestConfig) {
  const response = await axios.post(url, formData, {
    ...options,
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return response.data;
}

async function _postTTS(url: string, formData: FormData, options?: AxiosRequestConfig) {
  const response = await axios.post(url, formData, {
    ...options,
    headers: { 'Content-Type': 'multipart/form-data' },
    responseType: 'arraybuffer',
  });
  return response.data;
}

async function _put(url: string, data?: any) {
  const response = await axios.put(url, JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

async function _delete<T>(url: string): Promise<T> {
  const response = await axios.delete(url);
  return response.data;
}

async function _deleteWithOptions<T>(url: string, options?: AxiosRequestConfig): Promise<T> {
  const response = await axios.delete(url, { ...options });
  return response.data;
}

async function _patch(url: string, data?: any) {
  const response = await axios.patch(url, JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

const AUTH_RECOVERY_EVENT = 'authRecovery';
const AUTH_REDIRECT_EVENT = 'authRedirectStarted';
const AUTH_REDIRECT_STORAGE_KEY = 'librechat.auth.redirect.startedAt';
const AUTH_REDIRECT_DEDUPE_MS = 15_000;
const TOKEN_REFRESH_BUFFER_MS = 2 * 60 * 1000;

/**
 * The refresh answer's outcome header (PILOT-IDLE-SESSION-LOGIN). THIS module is the only one that
 * reads it: every consumer asks `getRefreshFailureKind` instead.
 */
const REFRESH_OUTCOME_HEADER = 'x-audittrace-refresh-outcome';
const REAUTH_REQUIRED = 'sovereign_reauth_required';
/** The session is over: nothing the client can do renews it. */
const ENDED_OUTCOMES = new Set([
  'sovereign_session_expired',
  'sovereign_sso_session_ended',
  'sovereign_refresh_token_rejected',
]);
/**
 * A recovery opens at most 2 frames (the first and one `retry`), none after `failed`. A page whose
 * refresh fails on load can therefore open at most 4 frames: the first attempt, its `retry`, and the
 * same two again on the one more attempt AuthContext makes.
 */
const MAX_SILENT_FRAMES = 2;

type RetryableAxiosRequestConfig = AxiosRequestConfig & { _retry?: boolean };

type AuthRecoveryState = {
  lastRedirectStartedAt: number;
  refreshPromise: Promise<string | null> | null;
  /** The refresh call that is running now (the whole recovery, frames included). */
  recovery: Promise<t.TRefreshTokenResponse | undefined> | null;
};

type AuthRecoveryWindow = Window & {
  __librechatAuthRecovery?: AuthRecoveryState;
};

/** How a failed refresh ended: `ended` = the session is over, `failed` = could not renew, `unknown` = no signal. */
export type RefreshFailureKind = 'ended' | 'failed' | 'unknown';
type RecoveryTagged = { recoveryOutcome?: 'ended' | 'failed' };
type RefreshAttempt =
  | { kind: 'answer'; answer: t.TRefreshTokenResponse | undefined }
  | { kind: 'reauth'; error: unknown }
  | { kind: 'rejected'; error: unknown };

const readOutcomeHeader = (headers: unknown): string | undefined => {
  if (headers == null || typeof headers !== 'object') {
    return undefined;
  }
  const bag = headers as { get?: (name: string) => unknown } & Record<string, unknown>;
  const value =
    typeof bag.get === 'function' ? bag.get(REFRESH_OUTCOME_HEADER) : bag[REFRESH_OUTCOME_HEADER];
  return typeof value === 'string' ? value : undefined;
};

const getErrorOutcome = (error: unknown): string | undefined =>
  readOutcomeHeader((error as { response?: { headers?: unknown } } | null)?.response?.headers);

/**
 * What a rejected `refreshToken()` means for its consumer. `ended`: navigate to the login page with
 * the EXPIRED text. `failed`: could not renew: the running page ALSO navigates, with the RENEWAL text (never a console that stops working).
 * `unknown`: a non-200 with no outcome header (a deployment without the header): no signal.
 */
export const getRefreshFailureKind = (error: unknown): RefreshFailureKind => {
  const tagged = (error as RecoveryTagged | null)?.recoveryOutcome;
  if (tagged === 'ended' || tagged === 'failed') {
    return tagged;
  }
  const outcome = getErrorOutcome(error);
  if (outcome != null && ENDED_OUTCOMES.has(outcome)) {
    return 'ended';
  }
  return outcome != null ? 'failed' : 'unknown';
};

const tagFailure = (error: unknown, kind: 'ended' | 'failed') => {
  if (error != null && typeof error === 'object') {
    (error as RecoveryTagged).recoveryOutcome = kind;
    return error;
  }
  return Object.assign(new Error('refresh failed'), { recoveryOutcome: kind });
};

/** The ONE request site of the refresh endpoint. Resolves with the data and the header of a 200. */
const attemptRefresh = async (retry?: boolean): Promise<RefreshAttempt> => {
  try {
    return { kind: 'answer', answer: await _post(endpoints.refreshToken(retry)) };
  } catch (error) {
    return getErrorOutcome(error) === REAUTH_REQUIRED
      ? { kind: 'reauth', error }
      : { kind: 'rejected', error };
  }
};

const unwrapAttempt = (attempt: RefreshAttempt): t.TRefreshTokenResponse | undefined => {
  if (attempt.kind === 'answer') {
    return attempt.answer;
  }
  throw attempt.error;
};

/** A recovery that is not allowed to open a third frame, nor any after `failed`. */
const recoverThroughFrame = async (
  retry?: boolean,
): Promise<t.TRefreshTokenResponse | undefined> => {
  /** Another tab may have recovered while this one waited for the lock. */
  const again = await attemptRefresh(retry);
  if (again.kind !== 'reauth') {
    return unwrapAttempt(again);
  }

  let outcome = await runSilentReauthFrame(endpoints.silentReauth());
  for (let frames = 1; outcome === 'retry' && frames < MAX_SILENT_FRAMES; frames++) {
    outcome = await runSilentReauthFrame(endpoints.silentReauth());
  }

  if (outcome === 'ok') {
    const healed = await attemptRefresh(retry);
    if (healed.kind !== 'reauth') {
      return unwrapAttempt(healed);
    }
    throw tagFailure(healed.error, 'failed');
  }
  if (outcome === 'login_required' || outcome === 'principal_mismatch') {
    throw tagFailure(again.error, 'ended');
  }
  /** `retry` after the second frame, `failed`, `timeout`: the session may be fine, only this renewal failed. */
  throw tagFailure(again.error, 'failed');
};

const runRefresh = async (retry?: boolean): Promise<t.TRefreshTokenResponse | undefined> => {
  const first = await attemptRefresh(retry);
  if (first.kind !== 'reauth') {
    return unwrapAttempt(first);
  }
  return withSilentReauthLock(() => recoverThroughFrame(retry));
};

/**
 * THE refresh call of the console: page load, the stream hooks and the interceptors all come here.
 * A call made while a refresh (or its silent re-authentication) is running waits for it and gets
 * its answer; the check is synchronous, before any await, so a call never waits for itself.
 */
const refreshToken = (retry?: boolean): Promise<t.TRefreshTokenResponse | undefined> => {
  const state = getAuthRecoveryState();
  if (state.recovery) {
    return state.recovery;
  }
  const running = runRefresh(retry).finally(() => {
    state.recovery = null;
  });
  state.recovery = running;
  return running;
};

const SHARE_PAGE_PATH_REGEX = /^\/share\/[^/]+\/?$/;
const SHARED_MESSAGES_PATH_REGEX = /^\/api\/share\/[^/]+$/;
const SHARE_FORK_PATH_REGEX = /^\/api\/share\/[^/]+\/fork$/;

const normalizePathname = (pathname: string) =>
  pathname.startsWith('/') ? pathname : `/${pathname}`;

const stripBasePath = (pathname: string) => {
  const normalizedPathname = normalizePathname(pathname);
  const baseUrl = endpoints.apiBaseUrl();
  if (!baseUrl) {
    return normalizedPathname;
  }

  const normalizedBaseUrl = normalizePathname(baseUrl);
  if (
    normalizedPathname === normalizedBaseUrl ||
    normalizedPathname.startsWith(`${normalizedBaseUrl}/`)
  ) {
    return normalizedPathname.slice(normalizedBaseUrl.length) || '/';
  }
  return normalizedPathname;
};

const isSharePage = () => SHARE_PAGE_PATH_REGEX.test(stripBasePath(window.location.pathname));

const getRequestPathname = (url?: string) => {
  if (typeof url !== 'string') {
    return '';
  }
  try {
    return new URL(url, window.location.origin).pathname;
  } catch {
    return url.split(/[?#]/)[0] ?? '';
  }
};

const isSharedMessagesRequest = (url?: string, method?: string) =>
  method?.toLowerCase() === 'get' &&
  SHARED_MESSAGES_PATH_REGEX.test(stripBasePath(getRequestPathname(url)));

/** The "continue this chat" fork is a deliberate authenticated action initiated
 *  from a share page, so it must reach auth recovery/redirect like the shared
 *  data request — otherwise a logged-out (or cold-loaded) viewer's 401 is
 *  rejected silently instead of routing them through login. */
const isShareForkRequest = (url?: string, method?: string) =>
  method?.toLowerCase() === 'post' &&
  SHARE_FORK_PATH_REGEX.test(stripBasePath(getRequestPathname(url)));

const dispatchTokenUpdatedEvent = (token: string) => {
  setTokenHeader(token);
  clearAuthRedirectStartedAt();
  window.dispatchEvent(new CustomEvent('tokenUpdated', { detail: token }));
};

const getAuthRecoveryState = (): AuthRecoveryState => {
  const browserWindow = window as AuthRecoveryWindow;
  browserWindow.__librechatAuthRecovery ??= {
    lastRedirectStartedAt: 0,
    refreshPromise: null,
    recovery: null,
  };
  return browserWindow.__librechatAuthRecovery;
};

const getAuthRedirectStartedAt = () => {
  const state = getAuthRecoveryState();
  try {
    const startedAt = window.localStorage.getItem(AUTH_REDIRECT_STORAGE_KEY);
    const storedStartedAt = startedAt != null ? Number(startedAt) : 0;
    const finiteStartedAt = Number.isFinite(storedStartedAt) ? storedStartedAt : 0;
    return Math.max(finiteStartedAt, state.lastRedirectStartedAt);
  } catch {
    return state.lastRedirectStartedAt;
  }
};

const setAuthRedirectStartedAt = () => {
  const state = getAuthRecoveryState();
  state.lastRedirectStartedAt = Date.now();
  try {
    window.localStorage.setItem(AUTH_REDIRECT_STORAGE_KEY, String(state.lastRedirectStartedAt));
  } catch {
    // localStorage can be blocked in embedded/private contexts.
  }
};

const clearAuthRedirectStartedAt = () => {
  const state = getAuthRecoveryState();
  state.lastRedirectStartedAt = 0;
  try {
    window.localStorage.removeItem(AUTH_REDIRECT_STORAGE_KEY);
  } catch {
    // Ignore unavailable storage.
  }
};

const isAuthRedirectInProgress = () => {
  const startedAt = getAuthRedirectStartedAt();
  return (
    Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < AUTH_REDIRECT_DEDUPE_MS
  );
};

const dispatchAuthRecoveryEvent = (state: 'started' | 'finished') => {
  window.dispatchEvent(new CustomEvent(AUTH_RECOVERY_EVENT, { detail: { state } }));
};

const setRequestAuthorizationHeader = (config: AxiosRequestConfig, token: string) => {
  const headers = (config.headers ?? {}) as Record<string, string>;
  headers['Authorization'] = `Bearer ${token}`;
  config.headers = headers;
};

const isAuthRecoveryEndpoint = (url?: string) =>
  url?.includes('/api/auth/2fa') === true ||
  url?.includes('/api/auth/logout') === true ||
  url?.includes('/api/auth/refresh') === true;

const isRecoveryRunning = () => {
  const state = getAuthRecoveryState();
  return state.refreshPromise != null || state.recovery != null;
};

const startAuthRecovery = (retryRefresh?: boolean) => {
  const state = getAuthRecoveryState();
  if (state.refreshPromise) {
    return state.refreshPromise;
  }

  dispatchAuthRecoveryEvent('started');
  state.refreshPromise = refreshToken(retryRefresh)
    .then((response) => {
      const token = response?.token ?? '';
      if (!token) {
        return null;
      }
      dispatchTokenUpdatedEvent(token);
      return token;
    })
    .finally(() => {
      state.refreshPromise = null;
      dispatchAuthRecoveryEvent('finished');
    });

  return state.refreshPromise;
};

const redirectToLoginOnce = (notice: SessionNotice = 'expired') => {
  if (isAuthRedirectInProgress()) {
    return;
  }

  const href = endpoints.apiBaseUrl() + endpoints.buildLoginRedirectUrl();
  setAuthRedirectStartedAt();
  writeSessionNotice(notice);
  window.dispatchEvent(new CustomEvent(AUTH_REDIRECT_EVENT, { detail: { href } }));
  window.location.href = href;
};

/**
 * A recovery that produced no usable session ends in the login page, ONCE (never a console that silently stops
 * working): an ENDED session with the EXPIRED text, any other end (a failed renewal, a frame that timed out,
 * a refusal without a signal) with the RENEWAL text. `redirectToLoginOnce` de-duplicates across callers.
 */
const handleRecoveryFailure = (error: unknown) => {
  redirectToLoginOnce(getRefreshFailureKind(error) === 'ended' ? 'expired' : 'renewal');
};

const getBearerToken = () => {
  const authorization = axios.defaults.headers.common['Authorization'];
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    return null;
  }
  return authorization.slice('Bearer '.length);
};

const getJwtExpiryMs = (token: string) => {
  const payload = token.split('.')[1];
  if (!payload) {
    return null;
  }

  try {
    const normalizedPayload = payload.replace(/-/g, '+').replace(/_/g, '/');
    const paddedPayload = normalizedPayload.padEnd(
      normalizedPayload.length + ((4 - (normalizedPayload.length % 4)) % 4),
      '=',
    );
    const decodedPayload = JSON.parse(window.atob(paddedPayload)) as { exp?: number };
    return typeof decodedPayload.exp === 'number' ? decodedPayload.exp * 1000 : null;
  } catch {
    return null;
  }
};

const shouldRefreshBeforeRequest = (url?: string) => {
  if (isAuthRecoveryEndpoint(url) || isAuthRedirectInProgress()) {
    return false;
  }

  const token = getBearerToken();
  if (!token) {
    return false;
  }

  const expiresAt = getJwtExpiryMs(token);
  if (expiresAt == null) {
    return false;
  }

  const timeUntilExpiry = expiresAt - Date.now();
  return timeUntilExpiry > 0 && timeUntilExpiry <= TOKEN_REFRESH_BUFFER_MS;
};

const refreshBeforeRequest = async (url?: string) => {
  const state = getAuthRecoveryState();
  if (state.refreshPromise && !isAuthRecoveryEndpoint(url)) {
    return state.refreshPromise.catch(() => null);
  }

  if (!shouldRefreshBeforeRequest(url)) {
    return null;
  }

  return startAuthRecovery(false).catch(() => null);
};

const withAuthorization = (options: RequestInit | undefined, token: string | null): RequestInit => {
  const headers = new Headers(options?.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return { ...options, headers };
};

async function _authenticatedFetch(url: string, options?: RequestInit): Promise<Response> {
  if (typeof window === 'undefined') {
    return fetch(url, options);
  }

  const token = (await refreshBeforeRequest(url)) ?? getBearerToken();
  const response = await fetch(url, withAuthorization(options, token));
  if (
    response.status !== 401 ||
    isAuthRecoveryEndpoint(url) ||
    isAuthRedirectInProgress() ||
    !getBearerToken()
  ) {
    return response;
  }

  let refreshedToken: string | null;
  try {
    refreshedToken = await startAuthRecovery(false);
  } catch (error) {
    handleRecoveryFailure(error);
    return response;
  }

  if (!refreshedToken) {
    /** A 200 without a token: the refresh endpoint says there is no session left. */
    redirectToLoginOnce('expired');
    return response;
  }

  await response.body?.cancel().catch(() => undefined);
  return fetch(url, withAuthorization(options, refreshedToken));
}

if (typeof window !== 'undefined') {
  axios.interceptors.request.use(async (config) => {
    const token = await refreshBeforeRequest(config.url);
    if (token) {
      setRequestAuthorizationHeader(config, token);
    }
    return config;
  });

  axios.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalRequest = error.config as RetryableAxiosRequestConfig | undefined;
      if (!error.response) {
        return Promise.reject(error);
      }
      if (!originalRequest) {
        return Promise.reject(error);
      }

      const isRefreshRequest = originalRequest.url?.includes('/api/auth/refresh') === true;
      if (isAuthRecoveryEndpoint(originalRequest.url) && !isRefreshRequest) {
        return Promise.reject(error);
      }

      /** The refresh request's own failure is the recovery's business: waiting on the recovery here would wait for itself. */
      if (isRefreshRequest && isRecoveryRunning()) {
        return Promise.reject(error);
      }

      /** Skip refresh when the Authorization header has been cleared (e.g. during logout),
       *  but allow the shared link data request to proceed so private shares can still
       *  recover auth/redirect without unrelated share-page queries forcing login. */
      if (
        !axios.defaults.headers.common['Authorization'] &&
        !(
          isSharePage() &&
          (isSharedMessagesRequest(originalRequest.url, originalRequest.method) ||
            isShareForkRequest(originalRequest.url, originalRequest.method))
        )
      ) {
        return Promise.reject(error);
      }

      if (isAuthRedirectInProgress()) {
        return Promise.reject(error);
      }

      if (error.response.status === 401 && !originalRequest._retry) {
        const hasActiveRecovery = getAuthRecoveryState().refreshPromise != null;
        if (!hasActiveRecovery) {
          console.warn('401 error, refreshing token');
        }
        originalRequest._retry = true;

        try {
          const token = await startAuthRecovery(
            // Handle edge case where we get a blank screen if the initial 401 error is from a refresh token request
            isRefreshRequest,
          );

          if (token) {
            setRequestAuthorizationHeader(originalRequest, token);
            return await axios(originalRequest);
          }

          /** A 200 without a token: no session left. */
          redirectToLoginOnce('expired');
          return Promise.reject(error);
        } catch (recoveryError) {
          /** Every recovery that ends without a session navigates the running page once (`handleRecoveryFailure`); a failed
           *  renewal goes to the login page with the renewal text, and the original 401 reaches the caller once. */
          handleRecoveryFailure(recoveryError);
          return Promise.reject(error);
        }
      }

      return Promise.reject(error);
    },
  );
}

export default {
  get: _get,
  getResponse: _getResponse,
  post: _post,
  postMultiPart: _postMultiPart,
  postTTS: _postTTS,
  put: _put,
  delete: _delete,
  deleteWithOptions: _deleteWithOptions,
  patch: _patch,
  authenticatedFetch: _authenticatedFetch,
  refreshToken,
  dispatchTokenUpdatedEvent,
};
