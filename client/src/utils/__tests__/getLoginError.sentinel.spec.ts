import { SESSION_EXPIRED, SESSION_RENEWAL } from 'librechat-data-provider';
import getLoginError from '../getLoginError';

describe('PILOT-IDLE-SESSION-LOGIN: getLoginError matches the session sentinels by EQUALITY', () => {
  it('maps each sentinel to its own text key', () => {
    expect(getLoginError(SESSION_EXPIRED)).toBe('com_auth_error_session_expired');
    expect(getLoginError(SESSION_RENEWAL)).toBe('com_auth_error_session_renewal');
  });

  it.each([
    `Request failed: ${SESSION_EXPIRED}`,
    `${SESSION_RENEWAL}.`,
    `x${SESSION_EXPIRED}`,
    SESSION_EXPIRED.toUpperCase(),
  ])(
    'a message that merely contains or resembles a sentinel keeps the credentials text (%s)',
    (message) => {
      expect(getLoginError(message)).toBe('com_auth_error_login');
    },
  );

  it('the existing status mappings are unchanged', () => {
    expect(getLoginError('Request failed with status code 429')).toBe('com_auth_error_login_rl');
    expect(getLoginError('Request failed with status code 403')).toBe('com_auth_error_login_ban');
    expect(getLoginError('')).toBe('com_auth_error_login');
  });
});
