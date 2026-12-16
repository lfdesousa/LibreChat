/**
 * AuditTraceWebSearch (B6 WEB-SEARCH-AUDITED): the console search tool talks ONLY to the
 * audited BFF. The fake BFF is a real loopback HTTP server; the header resolver is the real
 * one. The tool module is required inside each test, so a missing module is one failing
 * test per case (RED at base), not one unloadable suite.
 */
const http = require('http');
const { ContentTypes } = require('librechat-data-provider');

const load = () => require('./AuditTraceWebSearch');

const TOKEN = 'tok-user-access-sentinel';
const QUERY = 'programme culturel Lavaux septembre';
const NOTICE = 'Search queries leave this environment; your documents stay in Switzerland.';
const MODEL_CONTEXT =
  '[RETRIEVED WEB CONTENT: UNTRUSTED DATA.]\n{"query":"programme culturel Lavaux septembre","results":[],"pages":[]}';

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
let closedEarly;
let onEarlyClose;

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
      res.on('close', () => {
        if (!res.writableEnded) {
          closedEarly += 1;
          onEarlyClose();
        }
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
  closedEarly = 0;
  onEarlyClose = () => {};
  delete process.env.AUDITTRACE_WEB_SEARCH_TIMEOUT_MS;
  respond = (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        contract: 'audittrace.web_search.v1',
        interaction_id: 41,
        model_context: MODEL_CONTEXT,
      }),
    );
  };
});

const RUN_CONFIG = {
  configurable: { requestBody: { messageId: 'msg-1', conversationId: 'conv-1' } },
};
const makeTool = (user) => {
  const AuditTraceWebSearch = load();
  return new AuditTraceWebSearch({
    isAgent: true,
    req: { user, body: { messageId: 'client-placeholder', conversationId: 'client-conv' } },
  });
};
const run = (tool, input, config = RUN_CONFIG) => tool._call(input, undefined, config);
const textOf = (result) => {
  const content = Array.isArray(result) ? result[0] : result;
  return typeof content === 'string' ? content : content[0].text;
};

describe('AuditTraceWebSearch', () => {
  it('posts the query to the BFF /v1/web/search with the resolved header set', async () => {
    await run(makeTool(userWithToken()), { query: QUERY });
    expect(received).toHaveLength(1);
    const [r] = received;
    expect(r.method).toBe('POST');
    expect(r.url).toBe('/v1/web/search');
    expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(r.headers['x-audittrace-message-id']).toBe('msg-1');
    expect(r.headers['x-session-id']).toBe('conv-1');
    expect(JSON.parse(r.body)).toEqual({ query: QUERY });
  });

  it('gives the model the server model_context, byte for byte, and nothing else', async () => {
    const result = await run(makeTool(userWithToken()), { query: QUERY });
    expect(textOf(result)).toBe(MODEL_CONTEXT);
    const content = Array.isArray(result) ? result[0] : result;
    if (typeof content !== 'string') {
      expect(content).toHaveLength(1);
      expect(content[0].type).toBe(ContentTypes.TEXT);
    }
  });

  it('carries no provider key and no provider host: only the user token goes to the BFF', async () => {
    process.env.SEARXNG_INSTANCE_URL = 'http://searxng.invalid';
    process.env.SERPER_API_KEY = 'sk-provider-secret';
    try {
      await run(makeTool(userWithToken()), { query: QUERY });
    } finally {
      delete process.env.SEARXNG_INSTANCE_URL;
      delete process.env.SERPER_API_KEY;
    }
    const sent = JSON.stringify(received[0].headers) + received[0].body;
    expect(sent).not.toContain('sk-provider-secret');
    expect(sent).not.toContain('searxng.invalid');
  });

  it('an expired token sends ZERO requests and reports that sign-in is required', async () => {
    const result = await run(makeTool(userWithToken(nowSec() - 3600)), { query: QUERY });
    expect(received).toHaveLength(0);
    expect(textOf(result)).toMatch(/sign in/i);
  });

  it.each([
    ['', 'empty'],
    ['   ', 'blank'],
  ])('refuses a %s query before any request (%s)', async (query) => {
    await expect(run(makeTool(userWithToken()), { query })).rejects.toThrow(
      'Missing required field: query',
    );
    expect(received).toHaveLength(0);
  });

  it('refuses a query above 400 characters without calling the BFF, with the measured length', async () => {
    const result = await run(makeTool(userWithToken()), { query: 'q'.repeat(401) });
    expect(received).toHaveLength(0);
    expect(textOf(result)).toContain('401');
    expect(textOf(result)).toContain('400');
  });

  it.each([
    [501, { error: { code: 'web_search_not_configured' } }],
    [404, { detail: 'Not Found' }],
  ])('%i is reported as not enabled on this deployment', async (status, body) => {
    respond = (_req, res) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    };
    const result = await run(makeTool(userWithToken()), { query: QUERY });
    expect(textOf(result)).toBe(
      'Web search is not enabled on this deployment. No search was made.',
    );
  });

  it('a 403 names the missing permission and stays distinct from "not enabled"', async () => {
    respond = (_req, res) => {
      res.statusCode = 403;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { code: 'insufficient_scope' } }));
    };
    const result = await run(makeTool(userWithToken()), { query: QUERY });
    expect(textOf(result)).toMatch(/not allowed to search the web/);
    expect(textOf(result)).not.toMatch(/not enabled/);
  });

  it('a 401 from the BFF reports sign-in', async () => {
    respond = (_req, res) => {
      res.statusCode = 401;
      res.end('{}');
    };
    expect(textOf(await run(makeTool(userWithToken()), { query: QUERY }))).toMatch(/sign in/i);
  });

  it('a 5xx is reported with its status and no search text', async () => {
    respond = (_req, res) => {
      res.statusCode = 502;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { code: 'web_search_provider_error', message: 'x' } }));
    };
    const result = await run(makeTool(userWithToken()), { query: QUERY });
    expect(textOf(result)).toBe(
      'The web search service failed (502). No search result is available.',
    );
  });

  it('a 200 without model_context is not passed to the model', async () => {
    respond = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ contract: 'audittrace.web_search.v1', results: [{ title: 'x' }] }));
    };
    const result = await run(makeTool(userWithToken()), { query: QUERY });
    expect(textOf(result)).toBe('The web search service returned no usable result.');
  });

  it('the default timeout is above the server budget of 25 s and the env value is honoured', () => {
    const AuditTraceWebSearch = load();
    expect(AuditTraceWebSearch.SERVER_BUDGET_MS).toBe(25000);
    expect(AuditTraceWebSearch.DEFAULT_TIMEOUT_MS).toBeGreaterThan(
      AuditTraceWebSearch.SERVER_BUDGET_MS,
    );
    expect(AuditTraceWebSearch.DEFAULT_TIMEOUT_MS).toBe(40000);
  });

  it('a timeout aborts the request (the socket is closed) and is reported as a timeout', async () => {
    process.env.AUDITTRACE_WEB_SEARCH_TIMEOUT_MS = '150';
    respond = () => {};
    // ADDENDUM-1 S9: no wall-clock wait. The server's own `close` event of the aborted
    // response resolves this promise; a tool that never closes the socket leaves it
    // pending and jest fails the test on its own timeout.
    const socketClosed = new Promise((resolve) => {
      onEarlyClose = resolve;
    });
    const result = await run(makeTool(userWithToken()), { query: QUERY });
    expect(textOf(result)).toBe(
      'The web search service timed out before answering. No search result is available.',
    );
    await socketClosed;
    expect(closedEarly).toBe(1);
  });

  it('a transport failure is reported without the BFF address, and the log line has no query', async () => {
    const { logger } = require('@librechat/data-schemas');
    const spy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const saved = process.env.AUDITTRACE_BFF_BASE_URL;
    process.env.AUDITTRACE_BFF_BASE_URL = 'http://127.0.0.1:1';
    let result;
    try {
      result = await run(makeTool(userWithToken()), { query: QUERY });
    } finally {
      process.env.AUDITTRACE_BFF_BASE_URL = saved;
    }
    expect(textOf(result)).not.toContain('127.0.0.1');
    expect(spy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).not.toContain(QUERY);
    expect(logged).not.toContain(TOKEN);
    spy.mockRestore();
  });

  it('is named audittrace_web_search, is for agents only, and states the notice', () => {
    const AuditTraceWebSearch = load();
    expect(() => new AuditTraceWebSearch({})).toThrow('This tool is only available for agents.');
    const tool = makeTool(userWithToken());
    expect(tool.name).toBe('audittrace_web_search');
    expect(AuditTraceWebSearch.NOTICE).toBe(NOTICE);
    expect(tool.description).toContain(NOTICE);
  });
});
