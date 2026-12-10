import { SESSION_EXPIRED, SESSION_RENEWAL } from 'librechat-data-provider';
import { TranslationKeys } from '~/hooks';

const getLoginError = (errorText: string): TranslationKeys => {
  const defaultError: TranslationKeys = 'com_auth_error_login';

  if (!errorText) {
    return defaultError;
  }

  /** The session sentinels are matched by EQUALITY: a server message that merely contains the text must not select them. */
  if (errorText === SESSION_EXPIRED) {
    return 'com_auth_error_session_expired';
  }
  if (errorText === SESSION_RENEWAL) {
    return 'com_auth_error_session_renewal';
  }

  switch (true) {
    case errorText.includes('429'):
      return 'com_auth_error_login_rl';
    case errorText.includes('403'):
      return 'com_auth_error_login_ban';
    case errorText.includes('500'):
      return 'com_auth_error_login_server';
    case errorText.includes('422'):
      return 'com_auth_error_login_unverified';
    default:
      return defaultError;
  }
};

export default getLoginError;
