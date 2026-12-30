/**
 * IR-1 console upload control: the fork API route the browser calls.
 *
 *   GET  /api/audittrace/images/capability   is the control offered here at all
 *   POST /api/audittrace/images              ONE file (field `file`) to the BFF POST /console/images
 *   GET  /api/audittrace/images/:imageId     the item's row, through the BFF memory proxy
 *
 * The route stores nothing: the upload is passed to the BFF as it arrives (the streaming spec
 * proves it on real sockets; axios is mocked here). The access token is read from the session,
 * server-side. Each test names what breaks it.
 */
const fs = require('fs');
const path = require('path');
const util = require('util');
const express = require('express');
const request = require('supertest');

const mockPost = jest.fn();
const mockRequest = jest.fn();
/** The limits question: the policy's built-in defaults. */
const mockGet = async () => ({
  status: 200,
  data: {
    limits: {
      image_request_max_bytes: 51048576,
      console_discard_timeout_seconds: 30,
      console_discard_max_bytes: 204194304,
    },
  },
});
jest.mock('axios', () => ({
  get: (...args) => mockGet(...args),
  /** As the real client does, the mock reads the streamed body to its end before it answers. */
  post: async (url, body, options) => {
    if (typeof body?.[Symbol.asyncIterator] === 'function') {
      for await (const piece of body) {
        void piece;
      }
    }
    return mockPost(url, body, options);
  },
  request: (...args) => mockRequest(...args),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));
/** ADDENDUM-1 B3: the login check is a mock the tests can make refuse. `null` = not signed in. */
let mockUser = { id: 'user-1', role: 'USER' };
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (mockUser === null) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = mockUser;
    return next();
  },
}));
/** ADDENDUM-1 S4: the permission check is the fork's own `checkAccess`; the limiter store is in memory. */
const mockCheckAccess = jest.fn();
jest.mock('@librechat/api', () => ({
  checkAccess: (...args) => mockCheckAccess(...args),
  limiterCache: () => undefined,
}));
const mockGetRoleByName = jest.fn();
jest.mock('~/models', () => ({ getRoleByName: (...args) => mockGetRoleByName(...args) }));

const { logger } = require('@librechat/data-schemas');
/** Everything any log call was given, expanded the way a log transport would see it. */
const logged = () =>
  util.inspect(
    ['warn', 'error', 'debug', 'info'].flatMap((level) => logger[level].mock.calls),
    { depth: 8, breakLength: Infinity },
  );

const load = (name) => {
  try {
    return require(name);
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') {
      return null;
    }
    throw error;
  }
};
const imagesRouter = load('./audittraceImages');

const BFF = 'http://bff.test:8766';
const TOKEN = 'session-access-token';
const IMAGE_ID = 'fae18535-dc1f-4559-8e61-dbca2e33a613';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const ACCEPTED = {
  items: [
    {
      index: 0,
      image_id: IMAGE_ID,
      status: 'pending_scan',
      tier: 'private',
      sha256_original: 'a'.repeat(64),
      code: null,
      message: null,
    },
  ],
};
const HOSTILE_BROWSER = {
  Authorization: 'Bearer browser-app-jwt',
  Cookie: 'refreshToken=hostile-refresh; connect.sid=hostile-session',
};

const buildApp = ({ accessToken = TOKEN } = {}) => {
  expect(typeof imagesRouter).toBe('function');
  const app = express();
  app.use((req, _res, next) => {
    req.session = accessToken ? { openidTokens: { accessToken } } : {};
    next();
  });
  app.use('/api/audittrace/images', imagesRouter);
  return app;
};
const post = (app, { name = 'photo.png', type = 'image/png', body = PNG } = {}) =>
  request(app)
    .post('/api/audittrace/images')
    .set(HOSTILE_BROWSER)
    .attach('file', body, { filename: name, contentType: type });

describe('audittraceImages route (IR-1 console upload control)', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env.AUDITTRACE_BFF_BASE_URL = BFF;
    process.env.AUDITTRACE_MEMORY_BACKEND = 'sovereign';
    mockPost.mockReset();
    mockRequest.mockReset();
    mockUser = { id: 'user-1', role: 'USER' };
    mockCheckAccess.mockReset().mockResolvedValue(true);
    ['warn', 'error', 'debug', 'info'].forEach((level) => logger[level].mockClear());
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  describe('capability', () => {
    it('says upload: true under the sovereign backend, without any BFF call', async () => {
      const response = await request(buildApp()).get('/api/audittrace/images/capability');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ upload: true });
      expect(mockPost).not.toHaveBeenCalled();
      expect(mockRequest).not.toHaveBeenCalled();
    });

    it.each([undefined, 'mongo', 'Sovereign'])(
      'says upload: false for backend %j (fail closed)',
      async (backend) => {
        if (backend === undefined) {
          delete process.env.AUDITTRACE_MEMORY_BACKEND;
        } else {
          process.env.AUDITTRACE_MEMORY_BACKEND = backend;
        }
        const response = await request(buildApp()).get('/api/audittrace/images/capability');
        expect(response.body).toEqual({ upload: false });
      },
    );
  });

  describe('upload', () => {
    it('forwards the file to the BFF with the SESSION token, never the browser credentials', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      const response = await post(buildApp());
      expect(response.status).toBe(202);
      expect(response.body).toEqual(ACCEPTED);
      const [url, , options] = mockPost.mock.calls[0];
      expect(url).toBe(`${BFF}/console/images`);
      expect(options.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(JSON.stringify(options.headers)).not.toContain('hostile');
      expect(JSON.stringify(options.headers)).not.toContain('browser-app-jwt');
    });

    it('relays a 422 item list with its status (every file refused is an answer, not an error)', async () => {
      const refused = {
        items: [
          {
            ...ACCEPTED.items[0],
            image_id: null,
            status: 'refused',
            code: 'image_svg_not_supported',
            message: 'SVG files are not supported: export to PNG.',
          },
        ],
      };
      mockPost.mockResolvedValue({ status: 422, data: refused });
      const response = await post(buildApp());
      expect(response.status).toBe(422);
      expect(response.body).toEqual(refused);
    });

    it.each([
      [
        503,
        {
          code: 'image_ingest_disabled',
          message: 'Image upload is not enabled on this deployment.',
        },
        'image_ingest_disabled',
      ],
      [502, { error: { code: 'token_exchange_refused' }, detail: 'x' }, 'token_exchange_refused'],
      [
        403,
        { detail: 'Required scope: memory:upload:write (or audittrace:admin)' },
        'image_scope_missing',
      ],
      [
        413,
        {
          error: { code: 'request_too_large' },
          detail: 'request body exceeds the limit of 51048576 bytes',
        },
        'request_too_large',
      ],
    ])(
      'answers a %i refusal with the same status and {code: %3$s}, and no upstream text',
      async (status, data, code) => {
        mockPost.mockResolvedValue({ status, data });
        const response = await post(buildApp());
        expect(response.status).toBe(status);
        expect(response.body.code).toBe(code);
        expect(JSON.stringify(response.body)).not.toContain('memory:upload');
        expect(Object.keys(response.body).sort()).toEqual(
          typeof data.message === 'string' ? ['code', 'message'] : ['code'],
        );
      },
    );

    it('refuses a request with no `file` part with 400 image_request_invalid', async () => {
      const response = await request(buildApp()).post('/api/audittrace/images').field('note', 'x');
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ code: 'image_request_invalid' });
      expect(mockPost).not.toHaveBeenCalled();
    });

    it('answers 404 image_upload_not_available when the backend is not sovereign, before reading the body', async () => {
      process.env.AUDITTRACE_MEMORY_BACKEND = 'mongo';
      const response = await post(buildApp());
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ code: 'image_upload_not_available' });
      expect(mockPost).not.toHaveBeenCalled();
    });
  });

  describe('status', () => {
    it('relays the row unchanged from <BFF>/memory/images/<id>', async () => {
      const row = {
        image_id: IMAGE_ID,
        state: 'stored',
        refusal_code: null,
        tier: 'private',
        trace_id: 'b'.repeat(32),
        warnings: [],
      };
      mockRequest.mockResolvedValue({ status: 200, data: row });
      const response = await request(buildApp())
        .get(`/api/audittrace/images/${IMAGE_ID}`)
        .set(HOSTILE_BROWSER);
      expect(response.status).toBe(200);
      expect(response.body).toEqual(row);
      const call = mockRequest.mock.calls[0][0];
      expect(call.url).toBe(`${BFF}/memory/images/${IMAGE_ID}`);
      expect(call.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    });

    it('answers unknown and not-yours with the same status and body', async () => {
      mockRequest.mockResolvedValue({ status: 404, data: { detail: 'image not found' } });
      const response = await request(buildApp()).get(`/api/audittrace/images/${IMAGE_ID}`);
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ code: 'image_not_found' });
    });

    it('refuses a non-UUID id with 400 and no BFF call', async () => {
      const response = await request(buildApp()).get('/api/audittrace/images/not-a-uuid');
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ code: 'image_request_invalid' });
      expect(mockRequest).not.toHaveBeenCalled();
    });

    it('answers 401 without a session token and never calls the BFF', async () => {
      const response = await request(buildApp({ accessToken: null })).get(
        `/api/audittrace/images/${IMAGE_ID}`,
      );
      expect(response.status).toBe(401);
      expect(mockRequest).not.toHaveBeenCalled();
    });

    it('exposes no delete, put or patch', async () => {
      for (const verb of ['put', 'patch', 'delete']) {
        const response = await request(buildApp())[verb](`/api/audittrace/images/${IMAGE_ID}`);
        expect(response.status).toBe(404);
      }
      expect(mockRequest).not.toHaveBeenCalled();
    });
  });

  describe('ADDENDUM-1 B3: every route needs the console login', () => {
    it.each([
      ['GET /capability', (app) => request(app).get('/api/audittrace/images/capability')],
      ['POST /', (app) => post(app)],
      ['GET /:imageId', (app) => request(app).get(`/api/audittrace/images/${IMAGE_ID}`)],
    ])(
      '%s answers 401 when the login check refuses, and nothing behind it runs',
      async (_label, call) => {
        mockUser = null;
        const response = await call(buildApp());
        expect(response.status).toBe(401);
        expect(response.body).not.toHaveProperty('upload');
        expect(mockPost).not.toHaveBeenCalled();
        expect(mockRequest).not.toHaveBeenCalled();
        expect(mockCheckAccess).not.toHaveBeenCalled();
      },
    );
  });

  describe('ADDENDUM-1 S4: the create permission is checked on the server', () => {
    it('asks for USE and CREATE on memories, for the signed-in user', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      await post(buildApp());
      expect(mockCheckAccess).toHaveBeenCalledTimes(1);
      const [asked] = mockCheckAccess.mock.calls[0];
      expect(asked.user).toEqual({ id: 'user-1', role: 'USER' });
      expect(asked.permissionType).toBe('MEMORIES');
      expect([...asked.permissions].sort()).toEqual(['CREATE', 'USE']);
      expect(typeof asked.getRoleByName).toBe('function');
    });

    it('answers 403 image_upload_not_permitted without the permission, and the BFF is never called', async () => {
      mockCheckAccess.mockResolvedValue(false);
      const response = await post(buildApp());
      expect(response.status).toBe(403);
      expect(response.body).toEqual({ code: 'image_upload_not_permitted' });
      expect(mockPost).not.toHaveBeenCalled();
    });

    it('does not ask for the create permission to read a status row or the capability', async () => {
      mockCheckAccess.mockResolvedValue(false);
      mockRequest.mockResolvedValue({ status: 200, data: { image_id: IMAGE_ID, state: 'stored' } });
      const app = buildApp();
      expect((await request(app).get(`/api/audittrace/images/${IMAGE_ID}`)).status).toBe(200);
      expect((await request(app).get('/api/audittrace/images/capability')).status).toBe(200);
      expect(mockCheckAccess).not.toHaveBeenCalled();
    });
  });

  describe('ADDENDUM-1 S4: uploads are limited per user', () => {
    /** A fresh copy of the router, so the limiter reads this test's numbers and starts empty. */
    const limitedApp = (max) => {
      process.env.AUDITTRACE_IMAGE_UPLOAD_USER_MAX = String(max);
      let fresh;
      jest.isolateModules(() => {
        fresh = load('./audittraceImages');
      });
      expect(typeof fresh).toBe('function');
      const app = express();
      app.use((req, _res, next) => {
        req.session = { openidTokens: { accessToken: TOKEN } };
        next();
      });
      app.use('/api/audittrace/images', fresh);
      return app;
    };

    it('the upload after the limit is answered 429 image_upload_rate_limited and never reaches the BFF', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      const app = limitedApp(2);
      expect((await post(app)).status).toBe(202);
      expect((await post(app)).status).toBe(202);
      const third = await post(app);
      expect(third.status).toBe(429);
      expect(third.body).toEqual({ code: 'image_upload_rate_limited' });
      expect(mockPost).toHaveBeenCalledTimes(2);
    });

    it('the limit is per user: another user still uploads', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      const app = limitedApp(1);
      expect((await post(app)).status).toBe(202);
      expect((await post(app)).status).toBe(429);
      mockUser = { id: 'user-2', role: 'USER' };
      expect((await post(app)).status).toBe(202);
    });

    it('status reads are not counted against the upload limit', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      mockRequest.mockResolvedValue({ status: 200, data: { image_id: IMAGE_ID, state: 'stored' } });
      const app = limitedApp(1);
      for (let read = 0; read < 3; read += 1) {
        expect((await request(app).get(`/api/audittrace/images/${IMAGE_ID}`)).status).toBe(200);
      }
      expect((await post(app)).status).toBe(202);
    });
  });

  describe('ADDENDUM-1 S3: what the route may write to the log', () => {
    const NAME = 'MARKER-campagne-secrete.png';
    const LEAK = 'LEAK-bearer-token-9f1c';
    /** An error shaped like a transport error: it carries its request, and that carries the token. */
    const transportError = () =>
      Object.assign(new Error(`connect ECONNREFUSED ${LEAK}-host`), {
        name: 'AxiosError',
        code: 'ECONNREFUSED',
        config: { headers: { Authorization: `Bearer ${LEAK}` }, url: `http://${LEAK}-host/x` },
      });

    it.each([
      ['accepted', () => mockPost.mockResolvedValue({ status: 202, data: ACCEPTED })],
      [
        'refused',
        () => mockPost.mockResolvedValue({ status: 503, data: { code: 'image_ingest_disabled' } }),
      ],
      ['unreachable', () => mockPost.mockRejectedValue(transportError())],
    ])('no log line carries the user file name when the upload is %s', async (_label, arrange) => {
      arrange();
      await post(buildApp(), { name: NAME });
      expect(logged()).not.toContain('MARKER');
    });

    it('positive control: the log reader does see inside an error object', () => {
      logger.error('control', transportError());
      expect(logged()).toContain(LEAK);
    });

    it('a transport failure is logged without the error object (it holds the bearer token)', async () => {
      mockPost.mockRejectedValue(transportError());
      const response = await post(buildApp());
      expect(response.status).toBe(502);
      expect(logger.error).toHaveBeenCalled();
      expect(logged()).not.toContain(LEAK);
    });

    it('an unexpected failure is answered 500 unknown and logged without the error object', async () => {
      const answer = { status: 200 };
      Object.defineProperty(answer, 'data', {
        get() {
          throw transportError();
        },
      });
      mockRequest.mockResolvedValue(answer);
      const response = await request(buildApp()).get(`/api/audittrace/images/${IMAGE_ID}`);
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ code: 'unknown' });
      expect(logger.error).toHaveBeenCalled();
      expect(logged()).not.toContain(LEAK);
    });
  });

  describe('the route is mounted where the browser calls it, in both servers', () => {
    const MOUNT = "app.use('/api/audittrace/images', routes.audittraceImages);";
    it.each(['index.js', 'experimental.js'])('%s mounts it', (file) => {
      const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      expect(source).toContain(MOUNT);
    });

    it('routes/index.js exports it', () => {
      const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
      expect(source).toMatch(/^const audittraceImages = require\('\.\/audittraceImages'\);$/m);
      expect(source).toMatch(/^ {2}audittraceImages,$/m);
    });
  });
});
