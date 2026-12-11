/**
 * The browser half of silent re-authentication (PILOT-IDLE-SESSION-LOGIN ADDENDUM-3 WU-R (4), ADDENDUM-4).
 *
 * One hidden frame on the silent start; the callback document posts `{ type, outcome }` to its parent.
 * A message counts only when it comes from the page's OWN origin AND from THAT frame. The frame, the
 * listener and the timer are released on every exit path by one `release` function.
 */
export const SILENT_REAUTH_MESSAGE_TYPE = 'audittrace-silent-reauth';
export const SILENT_REAUTH_LOCK = 'audittrace-silent-reauth';
/** How long the page waits for the frame's message before treating the attempt as `timeout`. */
export const SILENT_REAUTH_TIMEOUT_MS = 20_000;

/** The closed set the callback document may send, plus the one the page itself produces. */
export type SilentReauthOutcome =
  | 'ok'
  | 'login_required'
  | 'principal_mismatch'
  | 'retry'
  | 'failed'
  | 'timeout';

const SENT_OUTCOMES = new Set(['ok', 'login_required', 'principal_mismatch', 'retry', 'failed']);

/**
 * Opens ONE hidden frame on `src` and resolves with the outcome its document posts, or `timeout`.
 * Never rejects.
 */
export function runSilentReauthFrame(
  src: string,
  timeoutMs: number = SILENT_REAUTH_TIMEOUT_MS,
): Promise<SilentReauthOutcome> {
  return new Promise<SilentReauthOutcome>((resolve) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.setAttribute('title', 'session renewal');
    frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden';

    const release = () => {
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      frame.remove();
    };
    const finish = (outcome: SilentReauthOutcome) => {
      release();
      resolve(outcome);
    };
    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin || event.source !== frame.contentWindow) {
        return;
      }
      const data = event.data as { type?: unknown; outcome?: unknown } | null;
      if (data == null || data.type !== SILENT_REAUTH_MESSAGE_TYPE) {
        return;
      }
      finish(
        typeof data.outcome === 'string' && SENT_OUTCOMES.has(data.outcome)
          ? (data.outcome as SilentReauthOutcome)
          : 'failed',
      );
    }

    window.addEventListener('message', onMessage);
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    frame.src = src;
    document.body.appendChild(frame);
  });
}

/**
 * Runs `task` under the Web Locks lock when the browser has it, so two tabs do not both open a frame.
 * Without `navigator.locks` the task runs unlocked: the in-page shared promise still makes it one
 * recovery per tab, and the server's `retry` outcome covers a collision between tabs.
 */
export function withSilentReauthLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (locks == null || typeof locks.request !== 'function') {
    return task();
  }
  return locks.request(SILENT_REAUTH_LOCK, task) as Promise<T>;
}
