/**
 * @jest-environment @happy-dom/jest-environment
 */
/**
 * PILOT-IDLE-SESSION-LOGIN WU-FC (ADDENDUM-2 R30, P12; ADDENDUM-3 R42, R43, P16; ADDENDUM-4 R56, P21; ADDENDUM-1 R19):
 * the one refresh function recovers silently through a hidden frame and decides, from the server's outcome, who navigates.
 * Harness: the fork's own `specs/request-interceptor.spec.ts` pattern (axios adapter double, happy-dom).
 */
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import type { InternalAxiosRequestConfig } from 'axios';

const mockAdapter = jest.fn();
let originalAdapter: typeof axios.defaults.adapter;
let dataRequest: typeof import('../src/request').default;
let hrefWrites: string[];
let savedLocation: Location;

const REAUTH = 'sovereign_reauth_required';
const NOTICE_KEY = 'librechat.auth.notice';
const jwt = (expiresAtMs: number) =>
  `header.${Buffer.from(JSON.stringify({ exp: Math.floor(expiresAtMs / 1000) })).toString('base64url')}.signature`;

const ok = (config: InternalAxiosRequestConfig, data: unknown) =>
  Promise.resolve({ data, status: 200, headers: {}, config });
const refused = (config: InternalAxiosRequestConfig, status = 401, outcome?: string) =>
  Promise.reject({
    response: { status, headers: outcome ? { 'x-audittrace-refresh-outcome': outcome } : {} },
    config,
  });
const isRefresh = (config: InternalAxiosRequestConfig) =>
  config.url?.includes('/api/auth/refresh') === true;
const refreshCalls = () => mockAdapter.mock.calls.filter(([config]) => isRefresh(config));
const frames = () =>
  Array.from(document.querySelectorAll('iframe')).filter((f) =>
    (f.getAttribute('src') ?? '').includes('/oauth/openid/silent'),
  );
const settle = async (turns = 20) => {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};
const postFrom = (frame: HTMLIFrameElement, outcome: string, origin = window.location.origin) =>
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'audittrace-silent-reauth', outcome },
      origin,
      source: frame.contentWindow as unknown as MessageEventSource,
    }),
  );

/** Answers every NEW frame with the next outcome of `script` (the last one repeats), as the callback document would. */
function scriptFrames(script: string[], onAnswer?: (outcome: string) => void) {
  let answered = 0;
  const timer = setInterval(() => {
    const frame = frames().find((candidate) => candidate.dataset.answered !== 'yes');
    if (!frame) {
      return;
    }
    frame.dataset.answered = 'yes';
    const outcome = script[Math.min(answered, script.length - 1)];
    answered += 1;
    onAnswer?.(outcome);
    postFrom(frame, outcome);
  }, 1);
  return { stop: () => clearInterval(timer), count: () => answered };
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
  axios.defaults.headers.common['Authorization'] = `Bearer ${jwt(Date.now() + 60 * 60_000)}`;
});

afterEach(() => {
  jest.useRealTimers();
  delete axios.defaults.headers.common['Authorization'];
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete (window as Window & { __librechatAuthRecovery?: unknown }).__librechatAuthRecovery;
  delete (navigator as Navigator & { locks?: unknown }).locks;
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

/** A server that has a lost session until a frame reported `ok`, then serves the token. */
function lostSessionUntilHealed(state: { healed: boolean }) {
  mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
    if (isRefresh(config)) {
      return state.healed
        ? ok(config, { token: 'fresh', user: { id: 'u' } })
        : refused(config, 401, REAUTH);
    }
    const sent = String(
      (config.headers as Record<string, string> | undefined)?.Authorization ?? '',
    );
    return sent.includes('fresh') ? ok(config, { ok: true }) : refused(config);
  });
}

describe('WU-FC: silent re-authentication in the one refresh function', () => {
  it('P12 pin: N parallel requests answered 401 make ONE refresh request and every request is replayed with the new token', async () => {
    let refreshed = false;
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (isRefresh(config)) {
        refreshed = true;
        return ok(config, { token: 'fresh', user: { id: 'u' } });
      }
      const sent = String(
        (config.headers as Record<string, string> | undefined)?.Authorization ?? '',
      );
      return refreshed && sent.includes('fresh') ? ok(config, { ok: true }) : refused(config);
    });
    const answers = await Promise.all(
      Array.from({ length: 5 }, (_, n) => axios.get(`/api/messages/${n}`)),
    );
    expect(answers.map((answer) => answer.data)).toEqual(Array(5).fill({ ok: true }));
    expect(refreshCalls().length).toBe(1);
  });

  it('P16 pin: a refresh answer with a token opens no frame', async () => {
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
      ok(config, { token: 'fresh' }),
    );
    await expect(dataRequest.refreshToken()).resolves.toMatchObject({ token: 'fresh' });
    expect(frames().length).toBe(0);
  });

  describe('R42: `sovereign_reauth_required` opens one frame under the lock', () => {
    it('takes the Web Locks lock `audittrace-silent-reauth` once, opens ONE frame, and on `ok` replays every waiting request', async () => {
      const locked: string[] = [];
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: {
          request: (name: string, task: () => Promise<unknown>) => (locked.push(name), task()),
        },
      });
      const state = { healed: false };
      lostSessionUntilHealed(state);
      const script = scriptFrames(['ok'], () => (state.healed = true));
      try {
        const answers = await Promise.all([
          axios.get('/api/a'),
          axios.get('/api/b'),
          axios.get('/api/c'),
        ]);
        expect(answers.map((answer) => answer.data)).toEqual(Array(3).fill({ ok: true }));
        expect([locked, script.count(), hrefWrites]).toEqual([['audittrace-silent-reauth'], 1, []]);
      } finally {
        script.stop();
      }
    });

    it('the frame is hidden, removed after its message, and no message listener is left behind', async () => {
      const added: string[] = [];
      const removed: string[] = [];
      const add = window.addEventListener.bind(window);
      const remove = window.removeEventListener.bind(window);
      jest
        .spyOn(window, 'addEventListener')
        .mockImplementation(
          ((type: string, ...rest: unknown[]) => (
            added.push(type),
            add(type, ...(rest as [EventListener]))
          )) as typeof window.addEventListener,
        );
      jest
        .spyOn(window, 'removeEventListener')
        .mockImplementation(
          ((type: string, ...rest: unknown[]) => (
            removed.push(type),
            remove(type, ...(rest as [EventListener]))
          )) as typeof window.removeEventListener,
        );
      const state = { healed: false };
      lostSessionUntilHealed(state);
      const script = scriptFrames(['ok'], () => (state.healed = true));
      try {
        await dataRequest.refreshToken();
        expect(frames().length).toBe(0);
        expect(added.filter((type) => type === 'message').length).toBe(
          removed.filter((type) => type === 'message').length,
        );
      } finally {
        script.stop();
        jest.restoreAllMocks();
      }
    });

    it.each(['login_required', 'principal_mismatch'])(
      'an ended outcome (%s) navigates to the login page with the EXPIRED notice, and opens no second frame',
      async (outcome) => {
        const state = { healed: false };
        lostSessionUntilHealed(state);
        const script = scriptFrames([outcome]);
        try {
          await axios.get('/api/a').catch(() => undefined);
          expect([
            script.count(),
            hrefWrites.length,
            window.sessionStorage.getItem(NOTICE_KEY),
          ]).toEqual([1, 1, 'expired']);
        } finally {
          script.stop();
        }
      },
    );

    it('no message in time (the limiter refusing the start looks the same): the page navigates to login ONCE with the RENEWAL notice, the request fails once, the frame is gone (fake timers)', async () => {
      jest.useFakeTimers();
      lostSessionUntilHealed({ healed: false });
      const request = axios.get('/api/a').then(
        () => 'resolved',
        () => 'rejected',
      );
      await jest.advanceTimersByTimeAsync(1_000);
      expect(frames().length).toBe(1);
      await jest.advanceTimersByTimeAsync(25_000);
      expect(await request).toBe('rejected');
      expect([
        frames().length,
        hrefWrites.length,
        window.sessionStorage.getItem(NOTICE_KEY),
      ]).toEqual([0, 1, 'renewal']);
    });

    /** ROUND 3 (operator rule 2026-12-10, never a dead console): every terminal outcome ends in the login page, ONCE. */
    it.each([
      ['failed', ['failed'], 1, 'renewal'],
      ['retry twice (the bound)', ['retry', 'retry'], 2, 'renewal'],
      ['login_required', ['login_required'], 1, 'expired'],
      ['principal_mismatch', ['principal_mismatch'], 1, 'expired'],
      ['ok but the session is still not there', ['ok'], 1, 'renewal'],
    ])(
      'terminal outcome %s: the page navigates to login exactly once (three waiting requests)',
      async (_name, script, frameCount, notice) => {
        lostSessionUntilHealed({ healed: false });
        const frameScript = scriptFrames(script);
        try {
          await Promise.all([1, 2, 3].map((n) => axios.get(`/api/t/${n}`).catch(() => undefined)));
          expect([
            frameScript.count(),
            hrefWrites.length,
            window.sessionStorage.getItem(NOTICE_KEY),
          ]).toEqual([frameCount, 1, notice]);
          expect(hrefWrites[0]).toContain('/login');
        } finally {
          frameScript.stop();
        }
      },
    );
  });

  describe("R43: a message counts only from the page's own origin AND from the frame it opened", () => {
    it('ignores a message from another origin and one from another window, then accepts the right one', async () => {
      const state = { healed: false };
      lostSessionUntilHealed(state);
      const recovered = dataRequest.refreshToken().then(
        (answer) => `resolved:${answer?.token ?? ''}`,
        () => 'rejected',
      );
      await settle();
      const [frame] = frames();
      expect(frame).toBeDefined();
      state.healed = true;
      postFrom(frame, 'ok', 'http://evil.example');
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'audittrace-silent-reauth', outcome: 'ok' },
          origin: window.location.origin,
          source: window as unknown as MessageEventSource,
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'something-else', outcome: 'ok' },
          origin: window.location.origin,
          source: frame.contentWindow as unknown as MessageEventSource,
        }),
      );
      await settle();
      expect(frames().length).toBe(1);
      postFrom(frame, 'ok');
      expect(await recovered).toBe('resolved:fresh');
    });
  });

  describe('R56: at most 2 frames per recovery; none after `failed` until a new request', () => {
    it('five waiting requests and two `retry` outcomes open exactly 2 frames, then the recovery fails and the page navigates to login once', async () => {
      lostSessionUntilHealed({ healed: false });
      const script = scriptFrames(['retry', 'retry']);
      try {
        const results = await Promise.all(
          Array.from({ length: 5 }, (_, n) =>
            axios.get(`/api/r/${n}`).then(
              () => 'ok',
              () => 'rejected',
            ),
          ),
        );
        expect([results, script.count(), hrefWrites.length]).toEqual([
          Array(5).fill('rejected'),
          2,
          1,
        ]);
      } finally {
        script.stop();
      }
    });

    it('after `failed` the page is on its way to login: no frame opens by itself, and a later request neither opens a frame nor navigates a second time', async () => {
      lostSessionUntilHealed({ healed: false });
      const script = scriptFrames(['failed']);
      try {
        await axios.get('/api/a').catch(() => undefined);
        await settle();
        expect(script.count()).toBe(1);
        await axios.get('/api/b').catch(() => undefined);
        expect([script.count(), hrefWrites.length]).toEqual([1, 1]);
      } finally {
        script.stop();
      }
    });
  });

  it('A4: before opening a frame the recovery asks the refresh endpoint ONCE more (another tab may have recovered): no frame when that answers a token', async () => {
    let calls = 0;
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (!isRefresh(config)) {
        return ok(config, {});
      }
      calls += 1;
      return calls === 1 ? refused(config, 401, REAUTH) : ok(config, { token: 'fresh' });
    });
    await expect(dataRequest.refreshToken()).resolves.toMatchObject({ token: 'fresh' });
    expect([calls, frames().length, hrefWrites]).toEqual([2, 0, []]);
  });

  describe('F2: `authenticatedFetch` (the generation-control POSTs of the stream hooks) navigates only on an ENDED session', () => {
    const realFetch = global.fetch;
    afterEach(() => {
      global.fetch = realFetch;
    });
    const unauthorized = () => new Response(null, { status: 401 });
    const run = async () => {
      global.fetch = jest.fn(async () => unauthorized()) as unknown as typeof fetch;
      const response = await dataRequest.authenticatedFetch('/api/agents/chat/abort', {
        method: 'POST',
      });
      return { status: response.status, fetchCalls: (global.fetch as jest.Mock).mock.calls.length };
    };
    const refreshRefuses = (status: number, outcome?: string) =>
      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
        isRefresh(config) ? refused(config, status, outcome) : ok(config, {}),
      );

    it.each([
      ['sovereign_refresh_failed', 403, 'sovereign_refresh_failed'],
      ['a 401 without the outcome header', 401, undefined],
    ])(
      '%s: the page navigates to login once with the RENEWAL notice, the caller gets the 401 once',
      async (_name, status, outcome) => {
        refreshRefuses(status, outcome);
        expect(await run()).toEqual({ status: 401, fetchCalls: 1 });
        expect([hrefWrites.length, window.sessionStorage.getItem(NOTICE_KEY)]).toEqual([
          1,
          'renewal',
        ]);
      },
    );

    it('an ended outcome navigates to the login page once and stores the EXPIRED notice', async () => {
      refreshRefuses(403, 'sovereign_sso_session_ended');
      expect((await run()).status).toBe(401);
      expect([hrefWrites.length, window.sessionStorage.getItem(NOTICE_KEY)]).toEqual([
        1,
        'expired',
      ]);
    });

    it('a 200 without a token (no session left) navigates and stores the EXPIRED notice', async () => {
      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => ok(config, {}));
      expect((await run()).status).toBe(401);
      expect([hrefWrites.length, window.sessionStorage.getItem(NOTICE_KEY)]).toEqual([
        1,
        'expired',
      ]);
    });
  });

  describe('R30 / R19: who navigates, and which notice is stored', () => {
    const rejectRefresh = (status: number, outcome?: string) =>
      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
        isRefresh(config) ? refused(config, status, outcome) : refused(config),
      );

    it.each([
      ['sovereign_session_expired', 200],
      ['sovereign_sso_session_ended', 403],
      ['sovereign_refresh_token_rejected', 403],
    ])(
      'the ended outcome %s (status %s) navigates once to the login page and stores the EXPIRED notice',
      async (outcome, status) => {
        rejectRefresh(status, outcome);
        await axios.get('/api/a').catch(() => undefined);
        expect([
          frames().length,
          hrefWrites.length,
          window.sessionStorage.getItem(NOTICE_KEY),
        ]).toEqual([0, 1, 'expired']);
      },
    );

    it('a 200 without a token navigates and stores the EXPIRED notice', async () => {
      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
        isRefresh(config) ? ok(config, {}) : refused(config),
      );
      await axios.get('/api/a').catch(() => undefined);
      expect([hrefWrites.length, window.sessionStorage.getItem(NOTICE_KEY)]).toEqual([
        1,
        'expired',
      ]);
    });

    it.each([
      ['sovereign_refresh_failed with status 403', 403, 'sovereign_refresh_failed'],
      ['a 401 without the header', 401, undefined],
      ['a 403 without the header', 403, undefined],
    ])(
      '%s: the request fails once and the page navigates to login once with the RENEWAL notice',
      async (_name, status, outcome) => {
        rejectRefresh(status, outcome);
        const result = await axios.get('/api/a').then(
          () => 'resolved',
          () => 'rejected',
        );
        expect([
          result,
          frames().length,
          hrefWrites.length,
          window.sessionStorage.getItem(NOTICE_KEY),
        ]).toEqual(['rejected', 0, 1, 'renewal']);
      },
    );
  });

  it('the page-load consumer sees the failure kind: ended, failed, unknown', async () => {
    const { getRefreshFailureKind } = await import('../src/request');
    const kinds = [];
    for (const [status, outcome] of [
      [403, 'sovereign_sso_session_ended'],
      [403, 'sovereign_refresh_failed'],
      [401, undefined],
    ] as const) {
      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
        refused(config, status, outcome),
      );
      kinds.push(
        await dataRequest.refreshToken().then(
          () => 'resolved',
          (error) => getRefreshFailureKind(error),
        ),
      );
      delete (window as Window & { __librechatAuthRecovery?: unknown }).__librechatAuthRecovery;
    }
    expect(kinds).toEqual(['ended', 'failed', 'unknown']);
  });
});

describe('P21 (static pin): one request site for the refresh endpoint, one module reads the outcome header', () => {
  const root = path.resolve(__dirname, '../../..');
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'locales'
          ? []
          : walk(full);
      }
      return /\.(ts|tsx)$/.test(entry.name) && !/\.(spec|test)\.|__tests__|\/specs\//.test(full)
        ? [full]
        : [];
    });
  const sources = [
    ...walk(path.join(root, 'packages/data-provider/src')),
    ...walk(path.join(root, 'client/src')),
  ];

  it('scans a plausible number of files (the gate must not pass on zero)', () => {
    expect(sources.length).toBeGreaterThan(200);
  });

  it('calls `endpoints.refreshToken(` at exactly 1 site (packages/data-provider/src/request.ts)', () => {
    const sites = sources.flatMap((file) =>
      (fs.readFileSync(file, 'utf8').match(/endpoints\.refreshToken\(/g) ?? []).map(() =>
        path.relative(root, file),
      ),
    );
    expect(sites).toEqual(['packages/data-provider/src/request.ts']);
  });

  it('reads the outcome header in exactly 1 module (request.ts)', () => {
    const readers = sources
      .filter((file) => /x-audittrace-refresh-outcome/i.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file));
    expect(readers).toEqual(['packages/data-provider/src/request.ts']);
  });
});
