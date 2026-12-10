/**
 * The one-shot notice the login page shows after a session ended or could not be renewed
 * (PILOT-IDLE-SESSION-LOGIN). It survives a full page navigation in `sessionStorage`, and it is
 * read and removed in one step so it shows once and never on a first visit.
 *
 * It is NOT a URL parameter (a link could forge the text) and it is separate from the redirect
 * de-duplication key in `request.ts`.
 */
export const SESSION_NOTICE_STORAGE_KEY = 'librechat.auth.notice';

/** Context-error sentinels: compared by EQUALITY in `getLoginError`, never by `includes`. */
export const SESSION_EXPIRED = 'session_expired';
export const SESSION_RENEWAL = 'session_renewal';

export type SessionNotice = 'expired' | 'renewal';

export const sentinelForNotice = (notice: SessionNotice): string =>
  notice === 'expired' ? SESSION_EXPIRED : SESSION_RENEWAL;

export function writeSessionNotice(notice: SessionNotice): void {
  try {
    window.sessionStorage.setItem(SESSION_NOTICE_STORAGE_KEY, notice);
  } catch {
    // sessionStorage can be blocked in embedded/private contexts: the notice is best effort.
  }
}

/** Reads the notice and removes it in the same call, so a second read finds nothing. */
export function readAndRemoveSessionNotice(): SessionNotice | null {
  try {
    const stored = window.sessionStorage.getItem(SESSION_NOTICE_STORAGE_KEY);
    window.sessionStorage.removeItem(SESSION_NOTICE_STORAGE_KEY);
    return stored === 'expired' || stored === 'renewal' ? stored : null;
  } catch {
    return null;
  }
}
