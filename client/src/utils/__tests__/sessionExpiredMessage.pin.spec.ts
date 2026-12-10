/**
 * PILOT-IDLE-SESSION-LOGIN: RED tests (spec 2026-12-10). Placed by the runner at
 * client/src/utils/__tests__/sessionExpiredMessage.pin.spec.ts on a pristine export.
 * R1, R3, R4 must be RED before the fix; M1, R2, R5 are GREEN pins that must stay GREEN.
 */
import en from '../../locales/en/translation.json';
import fr from '../../locales/fr/translation.json';
import getLoginError from '../getLoginError';
import { isSafeRedirect } from '../redirect';

const SESSION_EXPIRED = 'session_expired';
const EXPIRED_KEY = 'com_auth_error_session_expired';

describe('PILOT-IDLE-SESSION-LOGIN', () => {
  it('M1 (mechanism, GREEN today): a raw axios 401 message maps to the credentials key', () => {
    expect(getLoginError('Request failed with status code 401')).toBe('com_auth_error_login');
  });

  it('R1: the session-expired sentinel maps to the expired-session key, not the credentials key', () => {
    expect(getLoginError(SESSION_EXPIRED)).toBe(EXPIRED_KEY);
  });

  it('R2 (pin): a real login failure still maps to the credentials key', () => {
    expect(getLoginError('Request failed with status code 401')).toBe('com_auth_error_login');
    expect(getLoginError('Request failed with status code 404')).toBe('com_auth_error_login');
  });

  it('R3: EN and FR carry the expired-session text, distinct from the credentials text', () => {
    const enMap = en as Record<string, string>;
    const frMap = fr as Record<string, string>;
    expect(typeof enMap[EXPIRED_KEY]).toBe('string');
    expect(typeof frMap[EXPIRED_KEY]).toBe('string');
    expect(enMap[EXPIRED_KEY]).not.toBe(enMap['com_auth_error_login']);
    expect(frMap[EXPIRED_KEY]).not.toBe(frMap['com_auth_error_login']);
    expect(frMap[EXPIRED_KEY]).not.toBe(enMap[EXPIRED_KEY]);
  });

  it.each(['/\t/evil.example', '/\n/evil.example', '/\r/evil.example'])(
    'R4: a return path that a URL parser resolves to another origin is refused (%j)',
    (target) => {
      expect(new URL(target, 'https://console.example').origin).not.toBe('https://console.example');
      expect(isSafeRedirect(target)).toBe(false);
    },
  );

  it('R5 (pin): the existing return-path rules hold', () => {
    expect(isSafeRedirect('/c/abc?x=1')).toBe(true);
    expect(isSafeRedirect('//evil.example')).toBe(false);
    expect(isSafeRedirect('https://evil.example')).toBe(false);
    expect(isSafeRedirect('/\\evil.example')).toBe(false);
    expect(isSafeRedirect('/login')).toBe(false);
  });
});
