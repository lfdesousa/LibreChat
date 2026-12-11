/**
 * @jest-environment @happy-dom/jest-environment
 */
/**
 * PILOT-IDLE-SESSION-LOGIN ADDENDUM-4 (B1): every consumer of a refresh answer calls the ONE exported
 * `request.refreshToken()`. These tests drive that function the way its three direct consumers do
 * (page load through the mutation; the two stream hooks on a 401), so the recovery must live inside it.
 * Harness: the fork's own `specs/request-interceptor.spec.ts` pattern at the pinned commit (axios adapter double).
 *
 * Destination: packages/data-provider/specs/request-refresh-consumers.spec.ts
 */
import axios from 'axios';
import type { InternalAxiosRequestConfig } from 'axios';
import { setTokenHeader } from '../src/headers-helpers';

const mockAdapter = jest.fn();
let originalAdapter: typeof axios.defaults.adapter;
let dataRequest: typeof import('../src/request').default;
let hrefWrites: string[];
let savedLocation: Location;

const REAUTH = 'sovereign_reauth_required';
const SILENT_PATH = '/oauth/openid/silent';

const ok = (config: InternalAxiosRequestConfig, data: unknown) =>
  Promise.resolve({ data, status: 200, headers: {}, config });
const refused = (config: InternalAxiosRequestConfig, outcome?: string) =>
  Promise.reject({
    response: { status: 401, headers: outcome ? { 'x-audittrace-refresh-outcome': outcome } : {} },
    config,
  });
const callsFor = (part: string) =>
  mockAdapter.mock.calls.filter(([config]) => config.url?.includes(part) === true);
const jwt = (expiresAtMs: number) =>
  `header.${Buffer.from(JSON.stringify({ exp: Math.floor(expiresAtMs / 1000) })).toString('base64url')}.signature`;
const settle = async (turns = 20) => {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};
const framesOnSilentStart = () =>
  Array.from(document.querySelectorAll('iframe')).filter((frame) =>
    (frame.getAttribute('src') ?? '').includes(SILENT_PATH),
  );

/**
 * The stand-in for the silent callback document: once the page has opened a frame on the silent start, the session is
 * healed (`state.healed`) and the frame posts its outcome to the page, from the page's own origin and from that frame.
 */
function answerSilentFrames(state: { healed: boolean; frames?: number }, outcome: string) {
  state.frames = 0;
  const timer = setInterval(() => {
    const [frame] = framesOnSilentStart();
    if (!frame || frame.dataset.answered === 'yes') {
      return;
    }
    frame.dataset.answered = 'yes';
    state.frames = (state.frames ?? 0) + 1;
    state.healed = outcome === 'ok';
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'audittrace-silent-reauth', outcome },
        origin: window.location.origin,
        source: frame.contentWindow as unknown as MessageEventSource,
      }),
    );
  }, 1);
  return () => clearInterval(timer);
}

beforeAll(async () => {
  originalAdapter = axios.defaults.adapter;
  axios.defaults.adapter = mockAdapter;
  dataRequest = (await import('../src/request')).default;
});

beforeEach(() => {
  mockAdapter.mockReset();
  savedLocation = window.location;
  hrefWrites = [];
  let href = 'http://localhost/c/abc';
  Object.defineProperty(window, 'location', {
    value: {
      ...window.location,
      origin: 'http://localhost',
      pathname: '/c/abc',
      search: '',
      get href() {
        return href;
      },
      set href(value: string) {
        hrefWrites.push(value);
        href = value;
      },
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  delete axios.defaults.headers.common['Authorization'];
  window.localStorage.clear();
  delete (window as Window & { __librechatAuthRecovery?: unknown }).__librechatAuthRecovery;
  document.body.innerHTML = '';
  Object.defineProperty(window, 'location', {
    value: savedLocation,
    writable: true,
    configurable: true,
  });
});

afterAll(() => {
  axios.defaults.adapter = originalAdapter;
});

describe('WU-FC: the one refresh function carries the recovery for every consumer (ADDENDUM-4, B1)', () => {
  it('P19 pin: a refresh answer with a token resolves with it; one request, no frame', async () => {
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
      ok(config, { token: 'fresh', user: { id: 'u' } }),
    );
    await expect(dataRequest.refreshToken()).resolves.toMatchObject({ token: 'fresh' });
    expect([
      callsFor('/api/auth/refresh').length,
      framesOnSilentStart().length,
      hrefWrites,
    ]).toEqual([1, 0, []]);
  });

  it('P20 pin: an ENDED session opens no frame (the consumer decides the navigation, as today)', async () => {
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
      refused(config, 'sovereign_sso_session_ended'),
    );
    const outcome = await dataRequest.refreshToken().then(
      (answer) => `resolved:${answer?.token ?? ''}`,
      () => 'rejected',
    );
    await settle();
    expect([
      outcome === 'rejected' || outcome === 'resolved:',
      framesOnSilentStart().length,
    ]).toEqual([true, 0]);
  });

  it('R48: page load on a LOST session (no bearer yet): the refresh call recovers silently and resolves with a token', async () => {
    const state = { healed: false };
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
      state.healed ? ok(config, { token: 'fresh', user: { id: 'u' } }) : refused(config, REAUTH),
    );
    const stop = answerSilentFrames(state, 'ok');
    try {
      /** Exactly what `useRefreshTokenMutation` runs for AuthContext's `silentRefresh` on a page load. */
      const outcome = await dataRequest.refreshToken().then(
        (answer) => `resolved:${answer?.token ?? ''}`,
        (error) => `rejected:${error?.response?.status}`,
      );
      expect(outcome).toBe('resolved:fresh');
      expect(hrefWrites).toEqual([]);
    } finally {
      stop();
    }
  });

  it('R49: a stream hook that asks for a refresh WHILE a recovery is running waits for it and gets its token', async () => {
    setTokenHeader(jwt(Date.now() + 60 * 60_000));
    let releaseRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => (releaseRecovery = resolve));
    let refreshCalls = 0;
    let messageCalls = 0;
    mockAdapter.mockImplementation(async (config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          await recoveryGate;
          return ok(config, { token: 'fresh', user: { id: 'u' } });
        }
        /** The server while the recovery has not completed (WU-FS (1)). */
        return refused(config, REAUTH);
      }
      messageCalls += 1;
      return messageCalls === 1 ? refused(config) : ok(config, { ok: true });
    });

    const pageRequest = axios.get('/api/messages');
    await settle();
    expect(refreshCalls).toBe(1);

    /** Exactly what `useSSE.ts` and `useResumableSSE.ts` run on a stream 401. */
    const streamRefresh = dataRequest.refreshToken().then(
      (answer) => `resolved:${answer?.token ?? ''}`,
      (error) => `rejected:${error?.response?.status}`,
    );
    await settle();
    releaseRecovery();

    expect(await streamRefresh).toBe('resolved:fresh');
    expect((await pageRequest).data).toEqual({ ok: true });
    expect([framesOnSilentStart().length, hrefWrites]).toEqual([0, []]);
  });

  it('R50: without Web Locks the recovery still completes, through one frame', async () => {
    expect((navigator as Navigator & { locks?: unknown }).locks ?? null).toBeNull();
    const state: { healed: boolean; frames?: number } = { healed: false };
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
      state.healed ? ok(config, { token: 'fresh' }) : refused(config, REAUTH),
    );
    const stop = answerSilentFrames(state, 'ok');
    try {
      const [first, second] = await Promise.all(
        [dataRequest.refreshToken(), dataRequest.refreshToken()].map((call) =>
          call.then(
            (answer) => `resolved:${answer?.token ?? ''}`,
            () => 'rejected',
          ),
        ),
      );
      expect([first, second]).toEqual(['resolved:fresh', 'resolved:fresh']);
      expect(state.frames).toBe(1);
    } finally {
      stop();
    }
  });
});
