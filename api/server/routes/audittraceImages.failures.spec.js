/**
 * IR-1 console upload control: the upload route when something around it fails.
 *
 * Added after the second spec gate: a failing role lookup answers JSON `{code}` (never an HTML
 * error page), and an upload the browser abandons halfway leaves no temporary file.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const http = require('http');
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
  let tmpRoot;
  const leftovers = () => fs.readdirSync(tmpRoot);
  /** Waits for a condition; the only bound is jest's own timeout. */
  const until = async (condition) => {
    while (!condition()) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ir1-fail-'));
    process.env.AUDITTRACE_BFF_BASE_URL = 'http://bff.test:8766';
    process.env.AUDITTRACE_MEMORY_BACKEND = 'sovereign';
    process.env.AUDITTRACE_IMAGE_UPLOAD_TMP_DIR = tmpRoot;
    mockPost.mockReset();
    mockCheckAccess.mockReset().mockResolvedValue(true);
    logger.error.mockClear();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    fs.rmSync(tmpRoot, { recursive: true, force: true });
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
    expect(leftovers()).toEqual([]);
    expect(logger.error).toHaveBeenCalled();
    expect(util.inspect(logger.error.mock.calls, { depth: 8 })).not.toContain(LEAK);
  });

  it('an upload the browser abandons halfway leaves no temporary file and reaches no BFF', async () => {
    const server = buildApp().listen(0);
    try {
      const boundary = 'ir1boundary';
      const upload = http.request({
        port: server.address().port,
        method: 'POST',
        path: '/api/audittrace/images',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': 1024 * 1024,
        },
      });
      upload.on('error', () => undefined);
      upload.write(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\n` +
          'Content-Type: image/png\r\n\r\n',
      );
      upload.write(Buffer.alloc(64 * 1024, 1));
      /** Positive control: the half-received file is on disk before the browser goes away. */
      await until(() => leftovers().length === 1);
      upload.destroy();
      await until(() => leftovers().length === 0);
      expect(mockPost).not.toHaveBeenCalled();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
