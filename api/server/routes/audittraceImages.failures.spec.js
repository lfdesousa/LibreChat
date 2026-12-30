/**
 * IR-1 console upload control: the upload route when something around it fails.
 *
 * Added after the second spec gate: a failing role lookup answers JSON `{code}` (never an HTML
 * error page). The abandoned upload is in the streaming spec.
 */
const util = require('util');
const express = require('express');
const request = require('supertest');

const mockPost = jest.fn();
jest.mock('axios', () => ({ post: (...args) => mockPost(...args), request: jest.fn() }));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'user-1', role: 'USER' };
    return next();
  },
}));
const mockCheckAccess = jest.fn();
jest.mock('@librechat/api', () => ({
  checkAccess: (...args) => mockCheckAccess(...args),
  limiterCache: () => undefined,
}));
jest.mock('~/models', () => ({ getRoleByName: jest.fn() }));

const { logger } = require('@librechat/data-schemas');
const imagesRouter = require('./audittraceImages');

const LEAK = 'LEAK-connection-string-4b7d';

const buildApp = () => {
  const app = express();
  app.use((req, _res, next) => {
    req.session = { openidTokens: { accessToken: 'session-access-token' } };
    next();
  });
  app.use('/api/audittrace/images', imagesRouter);
  return app;
};

describe('audittraceImages route: failures around the upload', () => {
  const ORIGINAL_ENV = { ...process.env };
  beforeEach(() => {
    process.env.AUDITTRACE_BFF_BASE_URL = 'http://bff.test:8766';
    process.env.AUDITTRACE_MEMORY_BACKEND = 'sovereign';
    mockPost.mockReset();
    mockCheckAccess.mockReset().mockResolvedValue(true);
    logger.error.mockClear();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('a failing role lookup answers 500 {code: unknown} as JSON, logged without the error', async () => {
    mockCheckAccess.mockRejectedValue(
      Object.assign(new Error(`role store down ${LEAK}`), { url: LEAK }),
    );
    const response = await request(buildApp())
      .post('/api/audittrace/images')
      .attach('file', Buffer.from('x'), { filename: 'a.png', contentType: 'image/png' });
    expect(response.status).toBe(500);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.body).toEqual({ code: 'unknown' });
    expect(mockPost).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
    expect(util.inspect(logger.error.mock.calls, { depth: 8 })).not.toContain(LEAK);
  });
});
