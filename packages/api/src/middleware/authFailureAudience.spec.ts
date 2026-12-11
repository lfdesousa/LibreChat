/**
 * PILOT-IDLE-SESSION-LOGIN ADDENDUM-1 (WU-S, AC-S4): a bearer refused for its AUDIENCE is not "malformed".
 * Destination: packages/api/src/middleware/authFailureAudience.spec.ts
 * The error objects are produced by the real `jsonwebtoken.verify`, not typed by hand.
 */
import jwt from 'jsonwebtoken';
import { getAuthFailureReasonCategory } from './auth';

const SECRET = 'test-secret';
const refusal = (token: string, options: jwt.VerifyOptions): unknown => {
  try {
    jwt.verify(token, SECRET, options);
  } catch (error) {
    return error;
  }
  throw new Error('the token was accepted');
};
const token = jwt.sign({ sub: 'u', aud: 'audittrace-server' }, SECRET, { expiresIn: 300 });

describe('getAuthFailureReasonCategory and an audience refusal', () => {
  it('R15: `jwt audience invalid` is its own category', () => {
    const error = refusal(token, { audience: 'audittrace-librechat' });
    expect((error as Error).message).toBe('jwt audience invalid. expected: audittrace-librechat');
    expect(getAuthFailureReasonCategory(undefined, error)).toBe('audience_mismatch');
  });

  it('P4 pin: a token that is not a JWT stays `malformed_jwt`; an expired one stays `expired_jwt`', () => {
    expect(getAuthFailureReasonCategory(undefined, refusal('undefined', {}))).toBe('malformed_jwt');
    const expired = jwt.sign({ sub: 'u', exp: 1 }, SECRET);
    expect(getAuthFailureReasonCategory(undefined, refusal(expired, {}))).toBe('expired_jwt');
  });
});
