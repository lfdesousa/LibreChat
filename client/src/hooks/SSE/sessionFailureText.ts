import type { TranslationKeys } from '~/hooks/useLocalize';

/**
 * The text of each sovereign session failure the server names in `sessionFailureCode` on a reconcile event.
 * The English strings are those the server writes into the saved error message (pinned by a server test).
 */
const SESSION_FAILURE_KEYS: Readonly<Record<string, TranslationKeys>> = Object.freeze({
  sovereign_session_expired: 'com_ui_session_failure_expired',
  sovereign_sso_session_ended: 'com_ui_session_failure_ended',
  sovereign_refresh_token_rejected: 'com_ui_session_failure_rejected',
  sovereign_refresh_failed: 'com_ui_session_failure_unavailable',
});

/** @returns the translation key for a known code; `undefined` for anything else */
export function sessionFailureKey(code: string | undefined): TranslationKeys | undefined {
  return code != null && Object.prototype.hasOwnProperty.call(SESSION_FAILURE_KEYS, code)
    ? SESSION_FAILURE_KEYS[code]
    : undefined;
}
