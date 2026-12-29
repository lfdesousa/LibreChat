/**
 * IR-1 console upload control: the fork's HTTP boundary to the BFF for images.
 *
 * `uploadConsoleImage` POSTs ONE file to the BFF `POST /console/images` (multipart field `files`),
 * with the caller's own access token. `readConsoleImage` reads the item's row through the BFF's
 * general memory proxy, `GET /memory/images/<id>`. Each test names what breaks it.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');

const mockPost = jest.fn();
const mockRequest = jest.fn();
jest.mock('axios', () => ({
  post: (...args) => mockPost(...args),
  request: (...args) => mockRequest(...args),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

const { logger } = require('@librechat/data-schemas');

/** The module under test, or `{}` while it does not exist: every red is an assertion, not an import. */
const load = () => {
  try {
    return require('./consoleImagesClient');
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') {
      return {};
    }
    throw error;
  }
};
const client = load();
const BFF = 'http://bff.test:8766';
const TOKEN = 'the-users-own-access-token';
const IMAGE_ID = 'fae18535-dc1f-4559-8e61-dbca2e33a613';
const SECRET_NAME = 'MARKER-campagne-secrete-7f3a.png';

const ACCEPTED = {
  items: [
    {
      index: 0,
      image_id: IMAGE_ID,
      status: 'pending_scan',
      tier: 'private',
      sha256_original: '3523c7f6ca61a3c2bfd3308f99a5aec1b168f4aa2fd626cbc2f3fe4669ab8625',
      code: null,
      message: null,
    },
  ],
};
const REFUSED = {
  items: [
    {
      index: 0,
      image_id: null,
      status: 'refused',
      tier: 'private',
      sha256_original: '1e5d3570f87fff48740bcfa1d2743563b231f26321bb307f908d900d60cf83c8',
      code: 'image_svg_not_supported',
      message: 'SVG files are not supported: export to PNG.',
    },
  ],
};

/** form-data's multipart text, as it would go on the wire. */
const wireText = (form) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    form.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    form.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
    form.on('error', reject);
    form.resume();
  });

describe('AuditTraceMemory/consoleImagesClient (IR-1 console upload control)', () => {
  const ORIGINAL_ENV = { ...process.env };
  let filePath;

  beforeEach(() => {
    process.env.AUDITTRACE_BFF_BASE_URL = BFF;
    filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ir1-client-')), 'upload.bin');
    fs.writeFileSync(filePath, Buffer.from('PNGBYTES'));
    mockPost.mockReset();
    mockRequest.mockReset();
    jest.clearAllMocks();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
  });

  const upload = (over = {}) => {
    expect(typeof client.uploadConsoleImage).toBe('function');
    return client.uploadConsoleImage({
      token: TOKEN,
      filePath,
      contentType: 'image/png',
      ...over,
    });
  };
  const read = (over = {}) => {
    expect(typeof client.readConsoleImage).toBe('function');
    return client.readConsoleImage({ token: TOKEN, imageId: IMAGE_ID, ...over });
  };

  describe('upload', () => {
    it('POSTs to <BFF>/console/images with exactly the caller token (breaks if the path or the header changes)', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      await upload();
      expect(mockPost).toHaveBeenCalledTimes(1);
      const [url, , options] = mockPost.mock.calls[0];
      expect(url).toBe(`${BFF}/console/images`);
      expect(options.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(
        Object.keys(options.headers)
          .map((k) => k.toLowerCase())
          .sort(),
      ).toEqual(['authorization', 'content-type']);
      expect(options.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    });

    it('sends ONE part named `files` with the claimed type (breaks on `file`: the server answers 422 "Field required")', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      await upload();
      const text = await wireText(mockPost.mock.calls[0][1]);
      expect(text.match(/Content-Disposition: form-data; name="([^"]+)"/g)).toEqual([
        'Content-Disposition: form-data; name="files"',
      ]);
      expect(text).toContain('Content-Type: image/png');
      expect(text).toContain('PNGBYTES');
    });

    it('never sends the user file name: the part is named `image` (breaks if the name is forwarded)', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      await upload({ filename: SECRET_NAME });
      const text = await wireText(mockPost.mock.calls[0][1]);
      expect(text).toContain('filename="image"');
      expect(text).not.toContain('MARKER');
    });

    it('sends no query string and no tier (breaks if the fork tries to pick a tier)', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      await upload({ tier: 'corpus' });
      const [url, , options] = mockPost.mock.calls[0];
      expect(url).toBe(`${BFF}/console/images`);
      expect(options.params).toBeUndefined();
    });

    it('waits longer than the BFF waits for the memory server (breaks at the 15 s default: a slow intake would read "unreachable" while the image is being stored)', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      process.env.AUDITTRACE_BFF_TIMEOUT_MS = '15000';
      await upload();
      expect(typeof client.BFF_UPSTREAM_BUDGET_MS).toBe('number');
      expect(client.DEFAULT_UPLOAD_TIMEOUT_MS).toBeGreaterThan(client.BFF_UPSTREAM_BUDGET_MS);
      expect(mockPost.mock.calls[0][2].timeout).toBe(client.DEFAULT_UPLOAD_TIMEOUT_MS);
      process.env.AUDITTRACE_IMAGE_UPLOAD_TIMEOUT_MS = '200000';
      await upload();
      expect(mockPost.mock.calls[1][2].timeout).toBe(200000);
    });

    it.each([
      [202, ACCEPTED],
      [422, REFUSED],
    ])('returns the items of a %i unchanged, with the status', async (status, data) => {
      mockPost.mockResolvedValue({ status, data });
      await expect(upload()).resolves.toEqual({ status, items: data.items });
    });

    it('a 422 WITHOUT items is a refusal of the request, not an item list', async () => {
      mockPost.mockResolvedValue({
        status: 422,
        data: { detail: [{ loc: ['body', 'files'], msg: 'Field required', type: 'missing' }] },
      });
      await expect(upload()).rejects.toMatchObject({ status: 422, code: 'image_request_invalid' });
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
      [
        503,
        {
          code: 'image_pipeline_unavailable',
          message: 'The image pipeline is not available. Try again later.',
        },
        'image_pipeline_unavailable',
      ],
      [
        413,
        { code: 'image_too_many_files', message: 'Too many files in one request.' },
        'image_too_many_files',
      ],
      [
        413,
        {
          code: 'image_request_too_large',
          message: 'a POST /memory/images request body exceeds the limit of 256 bytes',
        },
        'image_request_too_large',
      ],
      [
        413,
        {
          error: { code: 'request_too_large', status: 413 },
          detail: 'request body exceeds the limit of 4096 bytes',
        },
        'request_too_large',
      ],
      [
        401,
        { error: { code: 'missing_token', status: 401 }, detail: 'Sign-in required' },
        'missing_token',
      ],
      [
        401,
        {
          error: { code: 'invalid_token', status: 401 },
          detail: 'Your sign-in is no longer valid',
        },
        'invalid_token',
      ],
      [
        502,
        {
          error: { code: 'token_exchange_refused', status: 502 },
          detail: 'AuditTrace is unavailable',
        },
        'token_exchange_refused',
      ],
      [
        502,
        {
          error: { code: 'auth_service_unavailable', status: 502 },
          detail: 'AuditTrace is temporarily unavailable',
        },
        'auth_service_unavailable',
      ],
      [
        502,
        {
          error: { code: 'upstream_unavailable', status: 502 },
          detail: 'AuditTrace is temporarily unavailable',
        },
        'upstream_unavailable',
      ],
      [
        403,
        { detail: 'Required scope: memory:upload:write (or audittrace:admin)' },
        'image_scope_missing',
      ],
      [408, { detail: 'timeout' }, 'image_request_body_timeout'],
      [400, { detail: 'Invalid multipart data.' }, 'image_request_invalid'],
      [500, 'plain text', 'unknown'],
    ])('a %i %j is refused with the same status and code %s', async (status, data, code) => {
      mockPost.mockResolvedValue({ status, data });
      await expect(upload()).rejects.toMatchObject({ status, code });
    });

    it('the refusal carries no upstream `detail` text (breaks if a scope name or a host reaches the browser)', async () => {
      mockPost.mockResolvedValue({
        status: 403,
        data: { detail: 'Required scope: memory:upload:write (or audittrace:admin)' },
      });
      const error = await upload().catch((e) => e);
      expect(JSON.stringify({ ...error, message: error.message })).not.toContain('memory:upload');
    });

    it('with no token it answers 401 missing_token and never calls the BFF', async () => {
      await expect(upload({ token: null })).rejects.toMatchObject({
        status: 401,
        code: 'missing_token',
      });
      expect(mockPost).not.toHaveBeenCalled();
    });

    it('a transport failure is 502 upstream_unavailable; the host stays in the server log only', async () => {
      mockPost.mockRejectedValue(new Error('connect ECONNREFUSED bff.test:8766'));
      const error = await upload().catch((e) => e);
      expect(error).toMatchObject({ status: 502, code: 'upstream_unavailable' });
      expect(error.message).not.toContain('bff.test');
      expect(logger.error).toHaveBeenCalled();
    });

    it('no log line carries the file name (breaks if a log names the upload)', async () => {
      mockPost.mockRejectedValue(new Error('boom'));
      await upload({ filename: SECRET_NAME }).catch(() => undefined);
      const logged = JSON.stringify(
        ['warn', 'error', 'debug', 'info'].flatMap((level) => logger[level].mock.calls),
      );
      expect(logged).not.toContain('MARKER');
    });
  });

  describe('ADDENDUM-1 S3: transport and log rules', () => {
    const LEAK = 'LEAK-bearer-token-9f1c';
    const transportError = () =>
      Object.assign(new Error('connect ECONNREFUSED'), {
        name: 'AxiosError',
        code: 'ECONNREFUSED',
        config: { headers: { Authorization: `Bearer ${LEAK}` } },
      });
    const logged = () =>
      util.inspect(
        ['warn', 'error', 'debug', 'info'].flatMap((level) => logger[level].mock.calls),
        { depth: 8, breakLength: Infinity },
      );

    it('the upload follows no redirect (a followed redirect keeps a replay copy of the whole body)', async () => {
      mockPost.mockResolvedValue({ status: 202, data: ACCEPTED });
      await upload();
      expect(mockPost.mock.calls[0][2].maxRedirects).toBe(0);
    });

    it('the status read follows no redirect either', async () => {
      mockRequest.mockResolvedValue({ status: 200, data: { image_id: IMAGE_ID, state: 'stored' } });
      await read();
      expect(mockRequest.mock.calls[0][0].maxRedirects).toBe(0);
    });

    it('positive control: the log reader does see inside an error object', () => {
      logger.error('control', transportError());
      expect(logged()).toContain(LEAK);
    });

    it.each([
      ['upload', () => mockPost.mockRejectedValue(transportError()), () => upload()],
      ['status read', () => mockRequest.mockRejectedValue(transportError()), () => read()],
    ])(
      'a failed %s is logged without the error object (it holds the bearer token)',
      async (_label, arrange, act) => {
        arrange();
        await expect(act()).rejects.toMatchObject({ status: 502, code: 'upstream_unavailable' });
        expect(logger.error).toHaveBeenCalled();
        expect(logged()).not.toContain(LEAK);
      },
    );
  });

  describe('status read', () => {
    it('GETs <BFF>/memory/images/<id> with exactly the caller token (breaks on /console/images/<id>: the BFF has no such route)', async () => {
      const row = {
        image_id: IMAGE_ID,
        state: 'stored',
        refusal_code: null,
        trace_id: 'a'.repeat(32),
      };
      mockRequest.mockResolvedValue({ status: 200, data: row });
      await expect(read()).resolves.toEqual(row);
      const call = mockRequest.mock.calls[0][0];
      expect(call.method).toBe('GET');
      expect(call.url).toBe(`${BFF}/memory/images/${IMAGE_ID}`);
      expect(call.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    });

    it.each([
      '../upload/status',
      `${IMAGE_ID}/../../episodic`,
      'FAE18535-DC1F-4559-8E61-DBCA2E33A613',
      `${IMAGE_ID}\n`,
      '',
      'abc',
      42,
      null,
    ])(
      'refuses the id %j with 400 before any network call (the id is a lower-case UUID or nothing)',
      async (imageId) => {
        await expect(read({ imageId })).rejects.toMatchObject({
          status: 400,
          code: 'image_request_invalid',
        });
        expect(mockRequest).not.toHaveBeenCalled();
      },
    );

    it('relays 404 as image_not_found (unknown and not-yours look the same)', async () => {
      mockRequest.mockResolvedValue({ status: 404, data: { detail: 'image not found' } });
      await expect(read()).rejects.toMatchObject({ status: 404, code: 'image_not_found' });
    });

    it('with no token it answers 401 and never calls the BFF', async () => {
      await expect(read({ token: undefined })).rejects.toMatchObject({
        status: 401,
        code: 'missing_token',
      });
      expect(mockRequest).not.toHaveBeenCalled();
    });
  });
});
