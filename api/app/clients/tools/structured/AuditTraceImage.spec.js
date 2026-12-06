/**
 * AuditTraceImage (W-IMG-2): the console image tool talks ONLY to the audited BFF.
 * The fake BFF is a real loopback HTTP server; the header resolver is the real one
 * (`resolveHeaders`), never a mock, so the placeholders are resolved by the code that
 * resolves them for the custom endpoint.
 */
const http = require('http');
const axios = require('axios');
const { ContentTypes } = require('librechat-data-provider');
const AuditTraceImage = require('./AuditTraceImage');

const { DEFAULT_TIMEOUT_MS, BFF_TIMEOUT_MS } = AuditTraceImage;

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
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  received = [];
  delete process.env.AUDITTRACE_IMAGE_MODEL;
  delete process.env.AUDITTRACE_IMAGE_SIZE;
  delete process.env.AUDITTRACE_IMAGE_TIMEOUT_MS;
  delete process.env.AUDITTRACE_IMAGE_MAX_PROMPT_CHARS;
  respond = (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ created: 1, data: [{ b64_json: PNG.toString('base64') }] }));
  };
});

/** The client payload (req.body) carries a placeholder id; the run's requestBody carries the real one. */
const PLACEHOLDER_BODY = { messageId: 'client-placeholder', conversationId: 'client-conv' };
const RUN_CONFIG = {
  configurable: { requestBody: { messageId: 'msg-1', conversationId: 'conv-1' } },
};
const makeTool = (user, body = PLACEHOLDER_BODY) =>
  new AuditTraceImage({ isAgent: true, req: { user, body } });
const run = (tool, input, config = RUN_CONFIG) => tool._call(input, undefined, config);

describe('AuditTraceImage', () => {
  it('posts to the BFF /v1/images/generations with the resolved header set and the OpenAI images body', async () => {
    const [content, artifact] = await run(makeTool(userWithToken()), { prompt: 'a red cube' });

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
    const [, artifact] = await run(makeTool(userWithToken()), { prompt: 'x' });
    expect(JSON.parse(received[0].body)).toMatchObject({ model: 'other-model', size: '512x512' });
    expect(artifact.content[0].image_url.url.startsWith('data:image/jpeg;base64,')).toBe(true);
  });

  it('carries no provider key: an env key is never sent, only the user token', async () => {
    process.env.IMAGE_GEN_OAI_API_KEY = 'provider-key-sentinel';
    process.env.DALLE_API_KEY = 'provider-key-sentinel';
    try {
      await run(makeTool(userWithToken()), { prompt: 'x' });
    } finally {
      delete process.env.IMAGE_GEN_OAI_API_KEY;
      delete process.env.DALLE_API_KEY;
    }
    const wire = JSON.stringify(received[0].headers) + received[0].body;
    expect(wire).not.toContain('provider-key-sentinel');
    expect(received[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('A2: an expired token sends ZERO requests to the BFF and reports that sign-in is required', async () => {
    const result = await run(makeTool(userWithToken(nowSec() - 10)), { prompt: 'x' });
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
    const result = await run(makeTool({ id: 'u1' }), { prompt: 'x' });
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
    const result = await run(makeTool(userWithToken()), { prompt: 'x' });
    expect(result[0][0].text).toMatch(pattern);
    expect(result[1]).toEqual({});
  });

  it('a 200 without b64_json (a url answer) is not shown', async () => {
    respond = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ url: 'https://elsewhere.example/i.png' }] }));
    };
    const result = await run(makeTool(userWithToken()), { prompt: 'x' });
    expect(result[1]).toEqual({});
    expect(JSON.stringify(result)).not.toContain('elsewhere.example');
  });

  it('refuses an empty prompt before any request', async () => {
    await expect(run(makeTool(userWithToken()), { prompt: '' })).rejects.toThrow(/prompt/i);
    expect(received).toHaveLength(0);
  });

  it('transport failure reports without leaking the BFF address', async () => {
    const saved = process.env.AUDITTRACE_BFF_BASE_URL;
    process.env.AUDITTRACE_BFF_BASE_URL = 'http://127.0.0.1:1';
    try {
      const result = await run(makeTool(userWithToken()), { prompt: 'x' });
      expect(result[0][0].text).toMatch(/image service failed/i);
      expect(JSON.stringify(result)).not.toContain('127.0.0.1');
    } finally {
      process.env.AUDITTRACE_BFF_BASE_URL = saved;
    }
  });

  it('B1: the header ids come from the run requestBody, not from the client payload placeholder', async () => {
    const tool = makeTool(userWithToken(), {
      messageId: 'client-placeholder',
      conversationId: 'c-x',
    });
    await tool.invoke(
      { prompt: 'x' },
      { configurable: { requestBody: { messageId: 'resp-1', conversationId: 'conv-resp' } } },
    );
    expect(received[0].headers['x-audittrace-message-id']).toBe('resp-1');
    expect(received[0].headers['x-session-id']).toBe('conv-resp');
  });

  it('B1: with no run requestBody the tool falls back to req.body', async () => {
    await run(makeTool(userWithToken()), { prompt: 'x' }, {});
    expect(received[0].headers['x-audittrace-message-id']).toBe('client-placeholder');
    expect(received[0].headers['x-session-id']).toBe('client-conv');
  });

  it('B2: 501 images_not_configured is reported as not available on this deployment', async () => {
    respond = (_req, res) => {
      res.statusCode = 501;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { code: 'images_not_configured', message: 'n/a' } }));
    };
    const result = await run(makeTool(userWithToken()), { prompt: 'x' });
    expect(result[0][0].text).toMatch(/not available on this deployment/i);
    expect(result[1]).toEqual({});
  });

  it('B2: a BFF without the route (404) is reported as not available on this deployment', async () => {
    respond = (_req, res) => {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ detail: 'Not Found' }));
    };
    const result = await run(makeTool(userWithToken()), { prompt: 'x' });
    expect(result[0][0].text).toMatch(/not available on this deployment/i);
  });

  it('B2: other statuses stay distinct (a plain 501 and a 403 are not "not available")', async () => {
    for (const [status, pattern] of [
      [501, /image service failed \(501\)/i],
      [403, /refused the request \(403\)/i],
    ]) {
      respond = (_req, res) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: { code: 'something_else' } }));
      };
      const result = await run(makeTool(userWithToken()), { prompt: 'x' });
      expect(result[0][0].text).toMatch(pattern);
      expect(result[0][0].text).not.toMatch(/not available on this deployment/i);
    }
  });

  it('A1: the default timeout is strictly above the BFF 120 s and the env value is honoured', async () => {
    expect(BFF_TIMEOUT_MS).toBe(120000);
    expect(DEFAULT_TIMEOUT_MS).toBeGreaterThan(BFF_TIMEOUT_MS);
    const spy = jest.spyOn(axios, 'request');
    try {
      await run(makeTool(userWithToken()), { prompt: 'x' });
      expect(spy.mock.calls[0][0].timeout).toBe(DEFAULT_TIMEOUT_MS);
      process.env.AUDITTRACE_IMAGE_TIMEOUT_MS = '4321';
      await run(makeTool(userWithToken()), { prompt: 'x' });
      expect(spy.mock.calls[1][0].timeout).toBe(4321);
    } finally {
      spy.mockRestore();
    }
  });

  it('A1: a client-side timeout is reported as a timeout, not as unreachable', async () => {
    process.env.AUDITTRACE_IMAGE_TIMEOUT_MS = '50';
    respond = () => {
      // never answers; the client aborts and drops the socket
    };
    const result = await run(makeTool(userWithToken()), { prompt: 'x' });
    expect(result[0][0].text).toMatch(/timed out/i);
    expect(result[0][0].text).not.toMatch(/unreachable/i);
  });

  describe('F36: prompt length cap', () => {
    const textOf = (result) => result[0][0].text;

    it('states the default cap of 400 in the schema and both descriptions', () => {
      const tool = makeTool(userWithToken());
      expect(tool.schema.properties.prompt.description).toMatch(/at most 400 characters/);
      expect(tool.description).toMatch(/at most 400 characters/);
      expect(tool.description_for_model).toMatch(/at most 400 characters/);
    });

    it('states the limit in words the model can count (about N/7 words, short sentences)', () => {
      const tool = makeTool(userWithToken());
      for (const text of [
        tool.schema.properties.prompt.description,
        tool.description,
        tool.description_for_model,
      ]) {
        expect(text).toMatch(/about 57 words/);
        expect(text).toMatch(/two or three short sentences/);
      }
    });

    it('F36b: the validating schema carries NO maxLength, so the explicit refusal is reachable', () => {
      // A maxLength in the schema makes LangChain refuse BEFORE _call with the generic
      // "Received tool input did not match expected schema", hiding the measured-length refusal.
      expect(JSON.stringify(makeTool(userWithToken()).schema)).not.toMatch(/maxLength/);
      expect(JSON.stringify(AuditTraceImage.jsonSchema)).not.toMatch(/maxLength/);
    });

    it('takes the cap from AUDITTRACE_IMAGE_MAX_PROMPT_CHARS', () => {
      process.env.AUDITTRACE_IMAGE_MAX_PROMPT_CHARS = '250';
      const tool = makeTool(userWithToken());
      expect(tool.schema.properties.prompt.description).toMatch(/at most 250 characters/);
      expect(tool.schema.properties.prompt.description).toMatch(/about 35 words/);
      expect(tool.description_for_model).toMatch(/at most 250 characters/);
    });

    it.each(['abc', '0', '-5', '', '12.5'])('falls back to 400 for the invalid value %p', (v) => {
      process.env.AUDITTRACE_IMAGE_MAX_PROMPT_CHARS = v;
      expect(makeTool(userWithToken()).schema.properties.prompt.description).toMatch(
        /at most 400 characters/,
      );
    });

    it('refuses a longer prompt without calling the BFF and without truncating', async () => {
      const result = await run(makeTool(userWithToken()), { prompt: 'x'.repeat(401) });
      expect(textOf(result)).toBe(
        'The prompt has 401 characters; the limit is 400. Rewrite it in at most 400 characters and call again.',
      );
      expect(result[1]).toEqual({});
      expect(received).toHaveLength(0);
    });

    it('sends a prompt of exactly the cap in full', async () => {
      const prompt = 'y'.repeat(400);
      await run(makeTool(userWithToken()), { prompt });
      expect(received).toHaveLength(1);
      expect(JSON.parse(received[0].body).prompt).toBe(prompt);
    });

    it('sends a prompt longer than the default in full when the configured cap allows it', async () => {
      process.env.AUDITTRACE_IMAGE_MAX_PROMPT_CHARS = '500';
      const prompt = 'w'.repeat(450);
      await run(makeTool(userWithToken()), { prompt });
      expect(JSON.parse(received[0].body).prompt).toBe(prompt);
    });

    it('measures the trimmed prompt: padding does not count, trimmed length is reported', async () => {
      const padded = `   ${'a'.repeat(401)}   `;
      const refused = await run(makeTool(userWithToken()), { prompt: padded });
      expect(textOf(refused)).toBe(
        'The prompt has 401 characters; the limit is 400. Rewrite it in at most 400 characters and call again.',
      );
      expect(received).toHaveLength(0);
      const prompt = 'b'.repeat(400);
      await run(makeTool(userWithToken()), { prompt: `  ${prompt}  ` });
      expect(received).toHaveLength(1);
      expect(JSON.parse(received[0].body).prompt).toBe(prompt);
    });

    it('applies the configured cap to the runtime check', async () => {
      process.env.AUDITTRACE_IMAGE_MAX_PROMPT_CHARS = '10';
      const result = await run(makeTool(userWithToken()), { prompt: 'z'.repeat(11) });
      expect(textOf(result)).toBe(
        'The prompt has 11 characters; the limit is 10. Rewrite it in at most 10 characters and call again.',
      );
      expect(received).toHaveLength(0);
    });
  });

  it('only available to agents', () => {
    expect(() => new AuditTraceImage({ isAgent: false, req: {} })).toThrow(/agents/i);
  });
});
