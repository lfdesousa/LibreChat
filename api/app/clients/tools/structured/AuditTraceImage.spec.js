/**
 * AuditTraceImage (W-IMG-2): the console image tool talks ONLY to the audited BFF.
 * The fake BFF is a real loopback HTTP server; the header resolver is the real one
 * (`resolveHeaders`), never a mock, so the placeholders are resolved by the code that
 * resolves them for the custom endpoint.
 */
const http = require('http');
const { ContentTypes } = require('librechat-data-provider');
const AuditTraceImage = require('./AuditTraceImage');

const TOKEN = 'tok-user-access-sentinel';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('payload'),
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('payload')]);

const nowSec = () => Math.floor(Date.now() / 1000);
const userWithToken = (expiresAt = nowSec() + 3600) => ({
  id: 'u1',
  provider: 'openid',
  openidId: 'sub-1',
  federatedTokens: { access_token: TOKEN, id_token: undefined, expires_at: expiresAt },
});

let server;
let received;
let respond;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      respond(req, res);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.AUDITTRACE_BFF_BASE_URL = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  delete process.env.AUDITTRACE_BFF_BASE_URL;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  received = [];
  delete process.env.AUDITTRACE_IMAGE_MODEL;
  delete process.env.AUDITTRACE_IMAGE_SIZE;
  respond = (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ created: 1, data: [{ b64_json: PNG.toString('base64') }] }));
  };
});

const makeTool = (user, body = { messageId: 'msg-1', conversationId: 'conv-1' }) =>
  new AuditTraceImage({ isAgent: true, req: { user, body } });

describe('AuditTraceImage', () => {
  it('posts to the BFF /v1/images/generations with the resolved header set and the OpenAI images body', async () => {
    const [content, artifact] = await makeTool(userWithToken())._call({ prompt: 'a red cube' });

    expect(received).toHaveLength(1);
    const [r] = received;
    expect(r.method).toBe('POST');
    expect(r.url).toBe('/v1/images/generations');
    expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(r.headers['x-audittrace-message-id']).toBe('msg-1');
    expect(r.headers['x-session-id']).toBe('conv-1');
    expect(JSON.parse(r.body)).toEqual({
      model: 'flux',
      prompt: 'a red cube',
      n: 1,
      size: '1024x1024',
      response_format: 'b64_json',
    });
    expect(content[0].type).toBe(ContentTypes.TEXT);
    expect(artifact.content[0].type).toBe(ContentTypes.IMAGE_URL);
    expect(artifact.content[0].image_url.url).toBe(
      `data:image/png;base64,${PNG.toString('base64')}`,
    );
  });

  it('takes model and size from configuration, and labels the data URI by magic bytes', async () => {
    process.env.AUDITTRACE_IMAGE_MODEL = 'other-model';
    process.env.AUDITTRACE_IMAGE_SIZE = '512x512';
    respond = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: JPEG.toString('base64') }] }));
    };
    const [, artifact] = await makeTool(userWithToken())._call({ prompt: 'x' });
    expect(JSON.parse(received[0].body)).toMatchObject({ model: 'other-model', size: '512x512' });
    expect(artifact.content[0].image_url.url.startsWith('data:image/jpeg;base64,')).toBe(true);
  });

  it('carries no provider key: an env key is never sent, only the user token', async () => {
    process.env.IMAGE_GEN_OAI_API_KEY = 'provider-key-sentinel';
    process.env.DALLE_API_KEY = 'provider-key-sentinel';
    try {
      await makeTool(userWithToken())._call({ prompt: 'x' });
    } finally {
      delete process.env.IMAGE_GEN_OAI_API_KEY;
      delete process.env.DALLE_API_KEY;
    }
    const wire = JSON.stringify(received[0].headers) + received[0].body;
    expect(wire).not.toContain('provider-key-sentinel');
    expect(received[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('A2: an expired token sends ZERO requests to the BFF and reports that sign-in is required', async () => {
    const result = await makeTool(userWithToken(nowSec() - 10))._call({ prompt: 'x' });
    expect(received).toHaveLength(0);
    const text = result[0][0].text;
    expect(text).toMatch(/sign in again/i);
    expect(result[1]).toEqual({});
  });

  it('no OpenID token info at all: no template leaks, the BFF answers 401, the tool reports sign-in', async () => {
    respond = (_req, res) => {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ detail: 'Not authenticated' }));
    };
    const result = await makeTool({ id: 'u1' })._call({ prompt: 'x' });
    expect(received).toHaveLength(1);
    expect(received[0].headers.authorization).toBeUndefined();
    expect(JSON.stringify(received[0].headers)).not.toContain('{{');
    expect(result[0][0].text).toMatch(/sign in again/i);
  });

  it.each([
    [400, /refused the request/i],
    [502, /image service failed/i],
    [504, /image service failed/i],
  ])('maps a BFF %i answer to a tool message, never an image', async (status, pattern) => {
    respond = (_req, res) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'boom-detail', type: 'x' } }));
    };
    const result = await makeTool(userWithToken())._call({ prompt: 'x' });
    expect(result[0][0].text).toMatch(pattern);
    expect(result[1]).toEqual({});
  });

  it('a 200 without b64_json (a url answer) is not shown', async () => {
    respond = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ url: 'https://elsewhere.example/i.png' }] }));
    };
    const result = await makeTool(userWithToken())._call({ prompt: 'x' });
    expect(result[1]).toEqual({});
    expect(JSON.stringify(result)).not.toContain('elsewhere.example');
  });

  it('refuses an empty prompt before any request', async () => {
    await expect(makeTool(userWithToken())._call({ prompt: '' })).rejects.toThrow(/prompt/i);
    expect(received).toHaveLength(0);
  });

  it('transport failure reports without leaking the BFF address', async () => {
    const saved = process.env.AUDITTRACE_BFF_BASE_URL;
    process.env.AUDITTRACE_BFF_BASE_URL = 'http://127.0.0.1:1';
    try {
      const result = await makeTool(userWithToken())._call({ prompt: 'x' });
      expect(result[0][0].text).toMatch(/image service failed/i);
      expect(JSON.stringify(result)).not.toContain('127.0.0.1');
    } finally {
      process.env.AUDITTRACE_BFF_BASE_URL = saved;
    }
  });

  it('only available to agents', () => {
    expect(() => new AuditTraceImage({ isAgent: false, req: {} })).toThrow(/agents/i);
  });
});
