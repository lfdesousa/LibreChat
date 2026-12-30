/**
 * IR-1 ADDENDUM-4: the upload route passes the file THROUGH. No temporary file, no copy of the
 * file in memory: each piece goes to the BFF as it arrives from the browser.
 *
 * Real sockets on both sides: a raw HTTP client stands in for the browser (it decides when each
 * piece is sent) and a local HTTP server stands in for the BFF (it records when each piece
 * arrives). axios is NOT mocked: a mock cannot tell a streamed body from a stored one.
 * Each test names what breaks it. A timer here is only ever a hang guard, never a measurement.
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'user-1', role: 'USER' };
    return next();
  },
}));
jest.mock('@librechat/api', () => ({
  checkAccess: async () => mockAllowed,
  limiterCache: () => undefined,
}));
jest.mock('~/models', () => ({ getRoleByName: async () => ({}) }));
let mockToken = 'session-access-token';
let mockAllowed = true;
jest.mock('~/server/services/AuditTraceAuth', () => ({
  getFreshAccessToken: async () => mockToken,
}));

/**
 * Required here, before any isolated load: the isolated copy of the route then logs to this same
 * mock. Required only inside a test, the two differed unless an earlier test had required it first.
 */
const { logger } = require('@librechat/data-schemas');

const ROUTE_FILE = path.join(__dirname, 'audittraceImages.js');
const CLIENT_FILE = path.join(__dirname, '../services/AuditTraceMemory/consoleImagesClient.js');
const LIMITS_FILE = path.join(__dirname, '../services/AuditTraceMemory/consoleImageLimits.js');
/** Loaded anew for every test: the limits a test's BFF gave never reach the next test. */
let imagesRouter;
/** The policy's built-in defaults for the console's three fields (typed once, here). */
const POLICY_DEFAULTS = {
  image_request_max_bytes: 51048576,
  console_discard_timeout_seconds: 30,
  console_discard_max_bytes: 204194304,
};

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const until = (check, what) =>
  new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error(`never happened: ${what}`)), 3000);
    const poll = () => {
      if (check()) {
        clearTimeout(guard);
        return resolve();
      }
      return setImmediate(poll);
    };
    poll();
  });

/** The stand-in BFF: reads the body as it arrives and says what it saw. */
const startBff = async (answer = { status: 202, body: { items: [{ index: 0 }] } }, limits = {}) => {
  const seen = [];
  /** What the BFF's limits route answers; a test may change it while the BFF runs. */
  const policy = {
    status: 200,
    body: { sha256: null, limits: { ...POLICY_DEFAULTS, ...limits } },
    asks: [],
    moved: [],
    hold: null,
  };
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/console/images/limits?moved=1') {
      policy.moved.push(req.headers.authorization);
      return res.end('{}');
    }
    if (req.method === 'GET' && req.url === '/console/images/limits') {
      policy.asks.push(req.headers.authorization);
      if (policy.hold) {
        await policy.hold;
      }
      res.writeHead(policy.status, {
        'content-type': 'application/json',
        ...(policy.location ? { location: policy.location } : {}),
      });
      return res.end(JSON.stringify(policy.body));
    }
    if (req.method === 'GET') {
      return res.end('{}');
    }
    const entry = {
      url: req.url,
      headers: req.headers,
      bytes: 0,
      text: '',
      ended: false,
      aborted: false,
      tmpAtFirstPiece: null,
    };
    seen.push(entry);
    req.on('data', (chunk) => {
      if (entry.tmpAtFirstPiece === null) {
        entry.tmpAtFirstPiece = fs.readdirSync(process.env.TMPDIR);
      }
      entry.bytes += chunk.length;
      entry.text += chunk.toString('latin1');
    });
    req.on('aborted', () => (entry.aborted = true));
    req.on('end', () => {
      entry.ended = true;
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  const port = await listen(server);
  return { seen, policy, port, close: () => new Promise((resolve) => server.close(resolve)) };
};

/** The stand-in browser: one multipart request whose pieces the test sends when it chooses. */
const browser = (port, { length, agent } = {}) => {
  const boundary = `----browser${crypto.randomUUID()}`;
  const headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  if (length !== undefined) {
    headers['content-length'] = length;
  }
  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/api/audittrace/images',
    headers,
    agent,
  });
  const answer = new Promise((resolve) => {
    req.on('response', (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', (error) => resolve({ error: error.code }));
  });
  const head = (field = 'file', name = 'MARKER-holiday.png') =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\n` +
    'Content-Type: image/png\r\n\r\n';
  return { req, answer, head, tail: `\r\n--${boundary}--\r\n`, boundary };
};

describe('audittraceImages route streams the upload (IR-1 ADDENDUM-4 and ADDENDUM-5)', () => {
  const ORIGINAL_ENV = { ...process.env };
  let tmp;
  let tmpEvents;
  let watcher;
  let consoleServer;
  let consolePort;
  let bff;

  const start = async (answer, limits) => {
    bff = await startBff(answer, limits);
    process.env.AUDITTRACE_BFF_BASE_URL = `http://127.0.0.1:${bff.port}`;
  };

  /** Two real round trips through both servers: turns of the loop, never a wait on the clock. */
  const roundTrips = async () => {
    for (const port of [consolePort, bff.port, consolePort, bff.port]) {
      await new Promise((resolve) =>
        http.get({ host: '127.0.0.1', port, path: '/api/audittrace/images/capability' }, (res) =>
          res.resume().on('end', resolve),
        ),
      );
    }
  };

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(ORIGINAL_ENV.TMPDIR || os.tmpdir(), 'ir1-stream-'));
    tmpEvents = 0;
    watcher = fs.watch(tmp, () => (tmpEvents += 1));
    process.env.TMPDIR = tmp;
    process.env.AUDITTRACE_IMAGE_UPLOAD_TMP_DIR = tmp;
    process.env.AUDITTRACE_MEMORY_BACKEND = 'sovereign';
    mockToken = 'session-access-token';
    mockAllowed = true;
    jest.isolateModules(() => {
      imagesRouter = require('./audittraceImages');
    });
    const app = express();
    app.use('/api/audittrace/images', imagesRouter);
    consoleServer = http.createServer(app);
    consolePort = await listen(consoleServer);
  });

  afterEach(async () => {
    watcher.close();
    consoleServer.closeAllConnections();
    await new Promise((resolve) => consoleServer.close(resolve));
    if (bff) {
      await bff.close();
      bff = undefined;
    }
    process.env = { ...ORIGINAL_ENV };
    jest.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('the BFF has the first piece of the file while the browser still holds the rest (breaks if the route receives the whole file first)', async () => {
    await start();
    const first = crypto.randomBytes(65536);
    const second = crypto.randomBytes(65536);
    const { req, answer, head, tail } = browser(consolePort);
    req.write(head());
    req.write(first);
    await until(() => bff.seen[0]?.bytes >= first.length, 'the BFF received the first piece');
    expect(bff.seen[0].ended).toBe(false);
    req.write(second);
    req.end(tail);
    const response = await answer;
    expect(response.status).toBe(202);
    const sent = crypto.createHash('sha256').update(first).update(second).digest('hex');
    const body = Buffer.from(bff.seen[0].text, 'latin1');
    const offset = body.indexOf('\r\n\r\n') + 4;
    const got = body.subarray(offset, offset + first.length + second.length);
    expect(crypto.createHash('sha256').update(got).digest('hex')).toBe(sent);
  });

  it('nothing is ever written under the temporary directory (breaks on any temp file, however short-lived)', async () => {
    await start();
    const { req, answer, head, tail } = browser(consolePort);
    req.write(head());
    req.write(crypto.randomBytes(3 * 1024 * 1024));
    req.end(tail);
    expect((await answer).status).toBe(202);
    expect(bff.seen[0].tmpAtFirstPiece).toEqual([]);
    expect(fs.readdirSync(tmp)).toEqual([]);
    expect(tmpEvents).toBe(0);
  });

  it('the route and its client load no module that can hold a file (an equality, not a list of bad names)', () => {
    const required = (file) =>
      [...fs.readFileSync(file, 'utf8').matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]).sort();
    expect(required(ROUTE_FILE)).toEqual(
      [
        '@librechat/api',
        '@librechat/data-schemas',
        'busboy',
        'express',
        'express-rate-limit',
        'librechat-data-provider',
        '~/models',
        '~/server/middleware',
        '~/server/services/AuditTraceAuth',
        '~/server/services/AuditTraceMemory/config',
        '~/server/services/AuditTraceMemory/consoleImageLimits',
        '~/server/services/AuditTraceMemory/consoleImagesClient',
      ].sort(),
    );
    expect(required(LIMITS_FILE)).toEqual(['./config', '@librechat/data-schemas', 'axios'].sort());
    expect(required(CLIENT_FILE)).toEqual(
      ['./config', '@librechat/data-schemas', 'axios', 'crypto', 'stream'].sort(),
    );
  });

  it('sends ONE part named `files`, file name `image`, with the session token, and never the user file name', async () => {
    await start();
    const { req, answer, head, tail } = browser(consolePort);
    req.end(head() + 'PNGDATA' + tail);
    expect((await answer).status).toBe(202);
    const [seen] = bff.seen;
    expect(seen.url).toBe('/console/images');
    expect(seen.headers.authorization).toBe('Bearer session-access-token');
    expect(seen.text.match(/Content-Disposition/g)).toHaveLength(1);
    expect(seen.text).toContain('name="files"; filename="image"');
    expect(seen.text).not.toContain('MARKER');
    expect(seen.text).toContain('PNGDATA');
  });

  it.each([
    ['at', 0, 202],
    ['one byte over', 1, 413],
  ])(
    'a file %s the largest accepted size (+%i) is answered %i, and the body never passes the BFF ceiling',
    async (_label, extra, status) => {
      await start(undefined, { image_request_max_bytes: 8192 });
      const largest = 8192 - 512;
      const { req, answer, head, tail } = browser(consolePort);
      req.end(
        Buffer.concat([Buffer.from(head()), Buffer.alloc(largest + extra, 7), Buffer.from(tail)]),
      );
      const response = await answer;
      expect(response.status).toBe(status);
      if (status === 202) {
        expect(bff.seen[0].ended).toBe(true);
        expect(bff.seen[0].bytes).toBeLessThanOrEqual(8192);
        expect(bff.seen[0].bytes).toBeGreaterThan(largest);
      } else {
        expect(response.body).toEqual({ code: 'image_request_too_large' });
        expect(bff.seen.every((seen) => seen.ended === false)).toBe(true);
      }
    },
  );

  it('a body declared over the ceiling is refused 413 before a byte of it is read (the browser sends none)', async () => {
    await start();
    const { req, answer } = browser(consolePort, { length: 51048576 + 16 * 1024 + 161 });
    req.flushHeaders();
    const response = await answer;
    expect(response).toEqual({ status: 413, body: { code: 'image_request_too_large' } });
    expect(bff.seen).toEqual([]);
    req.destroy();
  }, 5000);

  it('a second file is refused 400 and the first never reaches the BFF as a complete upload', async () => {
    await start();
    const { req, answer, head, tail, boundary } = browser(consolePort);
    req.end(
      `${head()}first\r\n--${boundary}\r\n${head().split('\r\n').slice(1).join('\r\n')}second${tail}`,
    );
    const response = await answer;
    expect(response).toEqual({ status: 400, body: { code: 'image_request_invalid' } });
    await until(() => bff.seen.every((seen) => seen.aborted), 'the BFF request was aborted');
    expect(bff.seen.every((seen) => seen.ended === false)).toBe(true);
  });

  it('the upload is closed at the BFF only after the browser request ended (breaks if the closing boundary is sent when the file part ends)', async () => {
    await start();
    const data = crypto.randomBytes(65536);
    const { req, answer, head, boundary } = browser(consolePort);
    req.write(head());
    req.write(data);
    req.write(`\r\n--${boundary}`);
    await until(() => bff.seen[0]?.bytes >= data.length, 'the BFF received the whole file');
    await roundTrips();
    expect(bff.seen[0].ended).toBe(false);
    req.end('--\r\n');
    expect((await answer).status).toBe(202);
    expect(bff.seen[0].ended).toBe(true);
  });

  /** A stand-in BFF that answers as soon as the first piece arrives, the body still open. */
  const startEarlyBff = async (answer) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        return res.end('{}');
      }
      req.once('data', () => {
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer.body));
      });
      req.on('error', () => undefined);
      return req.resume();
    });
    const port = await listen(server);
    bff = {
      seen: [],
      port,
      close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
    };
    process.env.AUDITTRACE_BFF_BASE_URL = `http://127.0.0.1:${port}`;
  };

  it('a refused upload is answered while the browser is still sending, and what it sends next is read and dropped (breaks if the answer waits for the end of the body, or if the connection is cut under the sender)', async () => {
    await start();
    const { req, answer, head, tail } = browser(consolePort);
    let failed = null;
    req.on('error', (error) => (failed = error.code));
    req.write(head('wrong'));
    req.write(Buffer.alloc(65536, 3));
    expect(await answer).toEqual({ status: 400, body: { code: 'image_request_invalid' } });
    for (let index = 0; index < 8; index += 1) {
      req.write(Buffer.alloc(65536, 4));
      await roundTrips();
    }
    await new Promise((resolve) => req.end(tail, resolve));
    expect(failed).toBe(null);
  });

  it('a browser that stops sending is answered as soon as the BFF refuses the slow body (breaks if the route waits for a body that never ends: gate B1)', async () => {
    await startEarlyBff({ status: 408, body: { error: { code: 'request_body_timeout' } } });
    const { req, answer, head } = browser(consolePort);
    req.write(head());
    req.write(crypto.randomBytes(65536));
    expect(await answer).toEqual({ status: 408, body: { code: 'image_request_body_timeout' } });
    req.destroy();
  }, 5000);

  it('a BFF that is busy reads as the pipeline being unavailable, at once', async () => {
    await startEarlyBff({ status: 503, body: { error: { code: 'bff_busy' } } });
    const { req, answer, head } = browser(consolePort);
    req.write(head());
    req.write(crypto.randomBytes(65536));
    expect(await answer).toEqual({ status: 503, body: { code: 'image_pipeline_unavailable' } });
    req.destroy();
  }, 5000);

  it('a client that keeps sending a body declared over the ceiling still reads its 413 (breaks if the connection is closed under the sender: gate B2)', async () => {
    await start(undefined, { image_request_max_bytes: 1048576 });
    const total = 1048576 + 16 * 1024 + 161 + 2500000;
    const { req, answer } = browser(consolePort, { length: total });
    let failed = null;
    req.on('error', (error) => (failed = error.code));
    /** One write of the whole body, as a sender that does not wait to be asked for more. */
    const sentAll = new Promise((resolve) => req.end(Buffer.alloc(total, 7), resolve));
    expect(await answer).toEqual({ status: 413, body: { code: 'image_request_too_large' } });
    await sentAll;
    expect(failed).toBe(null);
    expect(bff.seen).toEqual([]);
  }, 8000);

  it('what is read and dropped after an answer is bounded in bytes (breaks if a refused client can keep the connection for ever by sending)', async () => {
    await start(undefined, { image_request_max_bytes: 65536, console_discard_max_bytes: 131072 });
    const { req, answer, head } = browser(consolePort);
    let closed = false;
    req.on('error', () => undefined);
    req.on('close', () => (closed = true));
    req.write(head('wrong'));
    req.write(Buffer.alloc(1024, 3));
    expect((await answer).status).toBe(400);
    /** The sender stops after 8 MiB and stays silent: only the policy's byte bound (131,072) can
     *  close this connection inside the guard; the default bound (204,194,304) is never reached. */
    let sent = 0;
    const flood = () => {
      if (!closed && !req.destroyed && sent < 8 * 1024 * 1024) {
        sent += 65536;
        req.write(Buffer.alloc(65536, 5));
        setImmediate(flood);
      }
    };
    flood();
    await until(() => closed, 'the connection was closed past the byte bound');
  }, 8000);

  it('what is read and dropped after an answer is bounded in time (breaks if a refused client can keep the connection for ever by staying silent)', async () => {
    await start(undefined, { console_discard_timeout_seconds: 1 });
    const { req, answer, head } = browser(consolePort);
    let closed = false;
    req.on('error', () => undefined);
    req.on('close', () => (closed = true));
    req.write(head('wrong'));
    req.write(Buffer.alloc(1024, 3));
    expect((await answer).status).toBe(400);
    await until(() => closed, 'the connection was closed after the discard deadline');
  }, 8000);

  it('the discard ends when the connection closes (breaks if a closed connection keeps its timer for the whole deadline)', async () => {
    await start();
    const set = jest.spyOn(global, 'setTimeout');
    const clear = jest.spyOn(global, 'clearTimeout');
    const { req, answer, head } = browser(consolePort);
    req.on('error', () => undefined);
    req.write(head('wrong'));
    req.write(Buffer.alloc(1024, 3));
    expect((await answer).status).toBe(400);
    const armed = set.mock.results
      .filter((_result, index) => set.mock.calls[index][1] === 30000)
      .map((result) => result.value);
    expect(armed).toHaveLength(1);
    expect(clear.mock.calls.some(([timer]) => timer === armed[0])).toBe(false);
    req.destroy();
    await until(
      () => clear.mock.calls.some(([timer]) => timer === armed[0]),
      'the discard timer was cleared when the connection closed',
    );
    set.mockRestore();
    clear.mockRestore();
  }, 8000);

  it('a refusal decided after the browser has gone arms no timer (breaks if the discard waits on a request that is already closed)', async () => {
    let release;
    mockToken = new Promise((resolve) => (release = resolve));
    await start();
    const set = jest.spyOn(global, 'setTimeout');
    const { req, head } = browser(consolePort);
    req.on('error', () => undefined);
    req.write(head());
    await roundTrips();
    req.destroy();
    await roundTrips();
    release(null);
    await roundTrips();
    expect(set.mock.calls.filter(([, delay]) => delay === 30000)).toEqual([]);
    set.mockRestore();
  });

  it('the route never closes the connection under a sender', () => {
    const source = fs.readFileSync(ROUTE_FILE, 'utf8');
    expect(source).not.toMatch(/sendAndClose|Connection['"]?\s*[:,]\s*['"]close/i);
  });

  // ---------------------------------------------------------------- ADDENDUM-6, gate B4
  const upload = async (bytes) => {
    const { req, answer, head, tail } = browser(consolePort);
    req.on('error', () => undefined);
    req.end(Buffer.concat([Buffer.from(head()), Buffer.alloc(bytes, 7), Buffer.from(tail)]));
    return (await answer).status;
  };
  /** Refused by its declared length alone (413), or taken (the BFF has a piece of it)? */
  const declared = async (length) => {
    const { req, answer, head } = browser(consolePort, { length });
    req.on('error', () => undefined);
    const before = bff.seen.length;
    req.write(head());
    req.write(Buffer.alloc(4096, 7));
    let decided = false;
    const taken = new Promise((resolve) => {
      const poll = () => {
        if (decided) {
          return undefined;
        }
        return bff.seen.length > before && bff.seen[before].bytes > 0
          ? resolve('taken')
          : setImmediate(poll);
      };
      poll();
    });
    const verdict = await Promise.race([answer.then((response) => response.status), taken]);
    decided = true;
    req.destroy();
    return verdict;
  };
  const OVER_DEFAULT = POLICY_DEFAULTS.image_request_max_bytes + 16 * 1024 + 161;

  it('the built-in defaults are the policy defaults, and the three numbers are no setting of the console (breaks if an env var can set one again)', () => {
    const {
      DEFAULTS,
      REFRESH_MS,
      LIMITS_PATH,
    } = require('../services/AuditTraceMemory/consoleImageLimits');
    expect({ ...DEFAULTS }).toEqual(POLICY_DEFAULTS);
    expect([REFRESH_MS, LIMITS_PATH]).toEqual([30000, '/console/images/limits']);
    for (const file of [ROUTE_FILE, LIMITS_FILE, CLIENT_FILE]) {
      const names = [...fs.readFileSync(file, 'utf8').matchAll(/process\.env\.([A-Z0-9_]+)/g)].map(
        (m) => m[1],
      );
      expect(names.filter((name) => /MAX_BYTES|DISCARD/.test(name))).toEqual([]);
    }
    expect(
      [...fs.readFileSync(ROUTE_FILE, 'utf8').matchAll(/process\.env\.([A-Z0-9_]+)/g)]
        .map((m) => m[1])
        .sort(),
    ).toEqual(['AUDITTRACE_IMAGE_UPLOAD_USER_MAX', 'AUDITTRACE_IMAGE_UPLOAD_USER_WINDOW']);
  });

  it('the BFF is asked on its limits route with the caller token, once for many uploads (breaks if every upload asks, or if another credential is used)', async () => {
    await start();
    expect(await Promise.all([upload(10), upload(10), upload(10)])).toEqual([202, 202, 202]);
    expect(await upload(10)).toBe(202);
    expect(bff.policy.asks).toEqual(['Bearer session-access-token']);
  });

  it('a RAISED policy takes effect at the console (breaks if the ceiling is a constant or a setting: the body the default refuses is taken)', async () => {
    await start(undefined, {
      image_request_max_bytes: POLICY_DEFAULTS.image_request_max_bytes + 1048576,
      console_discard_max_bytes: POLICY_DEFAULTS.console_discard_max_bytes + 4194304,
    });
    expect(await declared(OVER_DEFAULT)).toBe('taken');
    expect(await declared(OVER_DEFAULT + 1048576)).toBe(413);
  }, 8000);

  it('control: under the default ceiling the same declared length is refused 413', async () => {
    await start();
    expect(await declared(OVER_DEFAULT)).toBe(413);
  }, 8000);

  it('a LOWERED policy takes effect at the console', async () => {
    await start(undefined, { image_request_max_bytes: 8192 });
    expect(await upload(8192 - 512 + 1)).toBe(413);
    expect(await upload(8192 - 512)).toBe(202);
  });

  it('a change at the BFF is in force at the console exactly one refresh age later, not before (the staleness bound, on the clock the module reads)', async () => {
    const clock = jest.spyOn(Date, 'now');
    const t0 = 1_800_000_000_000;
    clock.mockReturnValue(t0);
    await start(undefined, { image_request_max_bytes: 8192 });
    expect(await upload(8000)).toBe(413);
    bff.policy.body.limits.image_request_max_bytes = 65536;
    clock.mockReturnValue(t0 + 29999);
    expect(await upload(8000)).toBe(413);
    expect(bff.policy.asks).toHaveLength(1);
    clock.mockReturnValue(t0 + 30000);
    expect(await upload(8000)).toBe(202);
    expect(bff.policy.asks).toHaveLength(2);
  });

  it.each([
    ['answers 503', (policy) => (policy.status = 503)],
    ['answers 401', (policy) => (policy.status = 401)],
    ['answers a zero', (policy) => (policy.body.limits.image_request_max_bytes = 0)],
    ['answers a text', (policy) => (policy.body.limits.console_discard_max_bytes = '204194304')],
    ['answers a fraction', (policy) => (policy.body.limits.console_discard_timeout_seconds = 0.5)],
    ['leaves a field out', (policy) => delete policy.body.limits.console_discard_timeout_seconds],
    ['answers no limits', (policy) => (policy.body = {})],
    ['answers no JSON', (policy) => (policy.body = 'busy')],
  ])(
    'a BFF that %s leaves the LAST GOOD limits in force, and is asked again one refresh age later',
    async (_label, breakIt) => {
      const clock = jest.spyOn(Date, 'now');
      const t0 = 1_800_000_000_000;
      clock.mockReturnValue(t0);
      await start(undefined, { image_request_max_bytes: 8192 });
      expect(await upload(8000)).toBe(413);
      breakIt(bff.policy);
      clock.mockReturnValue(t0 + 30000);
      expect(await upload(8000)).toBe(413);
      expect(await upload(100)).toBe(202);
      expect(bff.policy.asks).toHaveLength(2);
      clock.mockReturnValue(t0 + 60000);
      expect(await upload(8000)).toBe(413);
      expect(bff.policy.asks).toHaveLength(3);
    },
  );

  it('a console that never had an answer runs on the built-in defaults (the BFF limits route is down from the start)', async () => {
    await start();
    bff.policy.status = 503;
    expect(await declared(OVER_DEFAULT)).toBe(413);
    expect(await declared(OVER_DEFAULT - 1)).toBe('taken');
    const { lastKnownLimits } = require('../services/AuditTraceMemory/consoleImageLimits');
    expect({ ...lastKnownLimits() }).toEqual(POLICY_DEFAULTS);
  }, 8000);

  it('a failed question is logged without the token (breaks if the transport error itself is logged)', async () => {
    logger.warn.mockClear();
    await start();
    bff.policy.status = 503;
    expect(await upload(10)).toBe(202);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('session-access-token');
    expect(logger.warn.mock.calls[0][1]).toEqual({
      name: 'AxiosError',
      code: 'ERR_BAD_RESPONSE',
      status: 503,
    });
  });

  it('the limits are read ONCE per request (breaks if a discard uses limits that changed while the upload was in flight)', async () => {
    const clock = jest.spyOn(Date, 'now');
    const t0 = 1_800_000_000_000;
    clock.mockReturnValue(t0);
    await start(undefined, { image_request_max_bytes: 65536, console_discard_timeout_seconds: 7 });
    const set = jest.spyOn(global, 'setTimeout');
    const { req, answer, head, boundary } = browser(consolePort);
    req.on('error', () => undefined);
    req.write(`${head()}first`);
    await until(() => bff.seen[0]?.bytes > 0, 'the first upload is in flight');
    bff.policy.body.limits.console_discard_timeout_seconds = 9;
    clock.mockReturnValue(t0 + 30000);
    expect(await upload(10)).toBe(202);
    const { lastKnownLimits } = jest.requireActual(
      '../services/AuditTraceMemory/consoleImageLimits',
    );
    expect(bff.policy.asks).toHaveLength(2);
    req.write(`\r\n--${boundary}\r\n${head().split('\r\n').slice(1).join('\r\n')}second`);
    expect((await answer).status).toBe(400);
    expect(set.mock.calls.filter(([, delay]) => delay === 7000)).toHaveLength(1);
    expect(set.mock.calls.filter(([, delay]) => delay === 9000 || delay === 30000)).toEqual([]);
    expect(typeof lastKnownLimits).toBe('function');
    req.destroy();
  });

  it('a browser that goes away mid-upload aborts the BFF request (breaks if the cut-off file is sent on as complete)', async () => {
    await start();
    const { req, head } = browser(consolePort);
    req.on('error', () => undefined);
    req.write(head());
    req.write(crypto.randomBytes(65536));
    await until(() => bff.seen[0]?.bytes > 0, 'the BFF received a piece');
    req.destroy();
    await until(() => bff.seen[0].aborted, 'the BFF request was aborted');
    expect(bff.seen[0].ended).toBe(false);
  });

  it('with no session token the answer is 401 and the BFF is never called', async () => {
    mockToken = null;
    await start();
    const { req, answer, head, tail } = browser(consolePort);
    req.end(head() + 'PNGDATA' + tail);
    expect(await answer).toEqual({ status: 401, body: { code: 'missing_token' } });
    expect(bff.seen).toEqual([]);
    expect(bff.policy.asks).toEqual([]);
  });

  it('a BFF 429 (too many uploads in flight) reads as the console upload limit', async () => {
    await start({ status: 429, body: { error: { code: 'upload_in_flight_limit' } } });
    const { req, answer, head, tail } = browser(consolePort);
    req.end(head() + 'PNGDATA' + tail);
    expect(await answer).toEqual({ status: 429, body: { code: 'image_upload_rate_limited' } });
  });

  it('an unreachable BFF is answered 502 upstream_unavailable', async () => {
    const closed = net.createServer();
    const port = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    process.env.AUDITTRACE_BFF_BASE_URL = `http://127.0.0.1:${port}`;
    const { req, answer, head, tail } = browser(consolePort);
    req.end(head() + 'PNGDATA' + tail);
    expect(await answer).toEqual({ status: 502, body: { code: 'upstream_unavailable' } });
  });

  // -------------- rewritten from the route and failures specs: same intent, real sockets
  /** One whole upload with as many files as given; resolves with the answer. */
  const send = async (files, name = 'MARKER-holiday.png') => {
    const { req, answer, head, tail, boundary } = browser(consolePort);
    req.on('error', () => undefined);
    const next = () =>
      `\r\n--${boundary}\r\n${head('file', name).split('\r\n').slice(1).join('\r\n')}`;
    const parts = files.flatMap((file, index) => [
      Buffer.from(index === 0 ? head('file', name) : next()),
      file,
    ]);
    req.end(Buffer.concat([...parts, Buffer.from(tail)]));
    return answer;
  };
  const neverComplete = () => bff.seen.every((seen) => seen.ended === false);

  it('never forwards the user file name', async () => {
    await start();
    expect((await send([Buffer.from('PNG')], 'MARKER-campagne-secrete.png')).status).toBe(202);
    expect(bff.seen).toHaveLength(1);
    expect(bff.seen[0].text).not.toContain('MARKER');
    expect(JSON.stringify(bff.seen[0].headers)).not.toContain('MARKER');
  });

  it('refuses a file over the ceiling with 413 image_request_too_large, and the BFF never receives a complete body', async () => {
    await start(undefined, { image_request_max_bytes: 8192 });
    expect(await send([Buffer.alloc(16384, 1)])).toEqual({
      status: 413,
      body: { code: 'image_request_too_large' },
    });
    await until(() => bff.seen.every((seen) => seen.aborted), 'the BFF request was aborted');
    expect(neverComplete()).toBe(true);
    expect(tmpEvents).toBe(0);
  });

  it('refuses a second file in one request (one file per request, so each has its own trace and row), and the BFF never receives a complete body', async () => {
    await start();
    expect(await send([Buffer.from('a'), Buffer.from('b')])).toEqual({
      status: 400,
      body: { code: 'image_request_invalid' },
    });
    await until(() => bff.seen.every((seen) => seen.aborted), 'the BFF request was aborted');
    expect(neverComplete()).toBe(true);
    expect(tmpEvents).toBe(0);
  });

  it('the temporary directory is empty while the BFF call runs, and the watch does see a file written there (positive control of the leftovers check)', async () => {
    await start();
    const { req, answer, head, tail } = browser(consolePort);
    req.write(head());
    req.write(crypto.randomBytes(65536));
    await until(() => bff.seen[0]?.bytes > 0, 'the BFF call is running');
    expect(fs.readdirSync(tmp)).toEqual([]);
    expect(tmpEvents).toBe(0);
    fs.writeFileSync(path.join(tmp, 'control'), 'x');
    await until(() => tmpEvents > 0, 'the watch saw the control file');
    req.end(tail);
    expect((await answer).status).toBe(202);
  });

  it('an upload the browser abandons halfway leaves no temporary file and never reaches the BFF as a complete body', async () => {
    await start();
    const { req, head } = browser(consolePort, { length: 1024 * 1024 });
    req.on('error', () => undefined);
    req.write(head());
    req.write(Buffer.alloc(64 * 1024, 1));
    await until(() => bff.seen[0]?.bytes > 0, 'positive control: the half file is at the BFF');
    req.destroy();
    await until(() => bff.seen[0].aborted, 'the BFF request was aborted');
    expect(neverComplete()).toBe(true);
    expect(fs.readdirSync(tmp)).toEqual([]);
    expect(tmpEvents).toBe(0);
  });

  it('the permission is checked before the body is received: 403 while the browser has sent no byte, and the BFF is never asked', async () => {
    mockAllowed = false;
    await start();
    const { req, answer } = browser(consolePort, { length: 1024 * 1024 });
    req.on('error', () => undefined);
    req.flushHeaders();
    expect(await answer).toEqual({ status: 403, body: { code: 'image_upload_not_permitted' } });
    expect(bff.seen).toEqual([]);
    expect(bff.policy.asks).toEqual([]);
    req.destroy();
  }, 5000);

  it('the limits question follows no redirect (breaks if the token is sent on to wherever the answer points)', async () => {
    await start();
    bff.policy.status = 302;
    bff.policy.location = '/console/images/limits?moved=1';
    expect((await send([Buffer.from('a')])).status).toBe(202);
    expect(bff.policy.asks).toHaveLength(1);
    expect(bff.policy.moved).toEqual([]);
  });

  it('a base URL with a trailing slash asks the same limits path (breaks if the two BFF calls join the URL differently)', async () => {
    await start(undefined, { image_request_max_bytes: 8192 });
    process.env.AUDITTRACE_BFF_BASE_URL = `http://127.0.0.1:${bff.port}/`;
    expect((await send([Buffer.alloc(8000, 1)])).status).toBe(413);
    expect(bff.policy.asks).toHaveLength(1);
  });

  it('a limits question that is never answered does not hold the upload (breaks if the upload waits for the BFF for ever)', async () => {
    await start();
    let release;
    bff.policy.hold = new Promise((resolve) => (release = resolve));
    expect((await send([Buffer.from('a')])).status).toBe(202);
    expect(bff.policy.asks).toHaveLength(1);
    release();
  }, 15000);

  it('a limits answer larger than a limits answer can be is not adopted (breaks if any amount is read from the BFF)', async () => {
    await start(undefined, { image_request_max_bytes: 8192 });
    bff.policy.body.padding = 'x'.repeat(8192);
    expect((await send([Buffer.alloc(8000, 1)])).status).toBe(202);
    expect(bff.policy.asks).toHaveLength(1);
  });

  /**
   * A refused upload whose sender writes everything it declared. Resolves once the CONSOLE has read
   * every byte of it: the server side is what shows that the rest was taken, since a small body
   * fits in the kernel's buffers whether or not anybody reads it.
   */
  const sendRefused = async (length) => {
    const socket = new Promise((resolve) => consoleServer.once('connection', resolve));
    const { req, answer } = browser(consolePort, { length });
    let failed = null;
    req.on('error', (error) => (failed = error.code));
    req.end(Buffer.alloc(length, 7));
    const { status } = await answer;
    const serverSide = await socket;
    await until(() => serverSide.bytesRead >= length, 'the console read the whole refused body');
    return { status, failed };
  };

  it('a body declared over the ceiling is answered 413 and then read to its end (breaks if the connection is closed with the answer)', async () => {
    await start(undefined, { image_request_max_bytes: 1048576 });
    expect(await sendRefused(32 * 1048576)).toEqual({ status: 413, failed: null });
  }, 8000);

  it('the discard reads up to its own byte bound, not one request ceiling (breaks if the bound is the ceiling)', async () => {
    await start(undefined, {
      image_request_max_bytes: 65536,
      console_discard_max_bytes: 64 * 1048576,
    });
    expect(await sendRefused(32 * 1048576)).toEqual({ status: 413, failed: null });
  }, 8000);

  // ---------------------------------------------------------- review r1: A1, A2, A4
  it.each([
    ['not one byte of the body', () => ''],
    ['half a part header', (head) => head().slice(0, 40)],
    ['a whole part header and no file byte', (head) => head()],
  ])(
    'a browser that sends %s is answered by the slow-body deadline of the BFF (breaks if the BFF request waits for the file)',
    async (_what, piece) => {
      await startEarlyBff({ status: 408, body: { error: { code: 'request_body_timeout' } } });
      const { req, answer, head } = browser(consolePort, { length: 1024 * 1024 });
      req.on('error', () => undefined);
      req.flushHeaders();
      req.write(piece(head));
      expect(await answer).toEqual({ status: 408, body: { code: 'image_request_body_timeout' } });
      req.destroy();
    },
    5000,
  );

  it('a file that starts after the BFF request is open still arrives as one well-formed part (breaks if the part header is sent before the type is known, or twice)', async () => {
    await start();
    const { req, answer, head, tail } = browser(consolePort);
    req.write(head().slice(0, 20));
    await until(() => bff.seen[0]?.bytes > 0, 'the BFF request is open');
    expect(bff.seen[0].text).not.toContain('Content-Disposition');
    req.end(head().slice(20) + 'PNGDATA' + tail);
    expect((await answer).status).toBe(202);
    const boundary = bff.seen[0].headers['content-type'].split('boundary=')[1];
    expect(bff.seen[0].text).toBe(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="image"\r\n` +
        `Content-Type: image/png\r\n\r\nPNGDATA\r\n--${boundary}--\r\n`,
    );
  });

  it('a whole body that is refused for its own shape opens no BFF request (breaks if a refused upload is not aborted before anything is sent)', async () => {
    await start();
    const { req, answer, head, tail } = browser(consolePort);
    req.end(head('wrong') + 'PNGDATA' + tail);
    expect((await answer).status).toBe(400);
    await roundTrips();
    expect(bff.seen).toEqual([]);
  });

  /** The console with its modules loaded anew, after the environment was set. */
  const remount = () => {
    jest.isolateModules(() => {
      imagesRouter = require('./audittraceImages');
    });
    const app = express();
    app.use('/api/audittrace/images', imagesRouter);
    consoleServer.removeAllListeners('request');
    consoleServer.on('request', app);
  };

  /** Each refusal of the route that is decided before the body is looked at. */
  const EARLY = {
    'no permission (403)': [403, () => (mockAllowed = false)],
    'the memory server not selected (404)': [
      404,
      () => (process.env.AUDITTRACE_MEMORY_BACKEND = 'mongo'),
    ],
    'the user limit (429)': [
      429,
      async () => {
        process.env.AUDITTRACE_IMAGE_UPLOAD_USER_MAX = '1';
        remount();
        expect((await send([Buffer.from('a')])).status).toBe(202);
      },
    ],
    'a failing role lookup (500)': [
      500,
      () => {
        mockAllowed = { then: (_resolve, reject) => reject(new Error('role lookup')) };
      },
    ],
  };

  /** Send `length` bytes a megabyte at a time until the console closes; say how far it read. */
  const pour = async (length) => {
    const connection = new Promise((resolve) => consoleServer.once('connection', resolve));
    /** Its own connection: the server side of it is what says how much was read. */
    const { req, answer } = browser(consolePort, {
      length,
      agent: new http.Agent({ keepAlive: true }),
    });
    const serverSide = await connection;
    const piece = Buffer.alloc(1048576, 7);
    let sent = 0;
    req.on('error', () => undefined);
    /** Paced by the write callback: a client that has its answer is told of no more `drain`. */
    const push = () => {
      if (serverSide.destroyed || sent >= length) {
        return req.end();
      }
      const next = piece.subarray(0, Math.min(piece.length, length - sent));
      sent += next.length;
      return req.write(next, () => setImmediate(push));
    };
    push();
    const { status } = await answer;
    await until(
      () => serverSide.bytesRead >= length || serverSide.destroyed,
      'the console read the refused body or closed the connection',
    );
    return { status, read: serverSide.bytesRead };
  };

  it.each(Object.keys(EARLY).flatMap((name) => [1, 51].map((megabytes) => [name, megabytes])))(
    'refused for %s, a body of %i MB is read to its end (breaks if the connection is cut under a sender within the bound)',
    async (name, megabytes) => {
      await start();
      const [status, arrange] = EARLY[name];
      await arrange();
      const got = await pour(megabytes * 1000000);
      expect(got.status).toBe(status);
      expect(got.read).toBeGreaterThanOrEqual(megabytes * 1000000);
    },
    15000,
  );

  it.each(Object.keys(EARLY))(
    'refused for %s, a body of 254 MB is not read past the byte bound of the policy (breaks if node drains it without a bound)',
    async (name) => {
      await start();
      const [status, arrange] = EARLY[name];
      await arrange();
      const got = await pour(254000000);
      expect(got.status).toBe(status);
      expect(got.read).toBeGreaterThan(POLICY_DEFAULTS.console_discard_max_bytes);
      expect(got.read).toBeLessThan(254000000);
    },
    30000,
  );

  it.each(Object.keys(EARLY))(
    'refused for %s, a sender that stays silent is cut at the time bound of the policy (breaks if it waits for node)',
    async (name) => {
      await start(undefined, { console_discard_timeout_seconds: 1 });
      expect((await send([Buffer.from('a')])).status).toBe(202);
      const [status, arrange] = EARLY[name];
      await arrange();
      const { req, answer } = browser(consolePort, { length: 1048576 });
      let closed = false;
      req.on('error', () => undefined);
      req.on('close', () => (closed = true));
      req.write(Buffer.alloc(1024, 3));
      expect((await answer).status).toBe(status);
      await until(() => closed, 'the connection was closed after the discard deadline');
    },
    8000,
  );

  it('a file that passes the ceiling mid-stream is answered 413 and the rest is still read (breaks if the parser stays piped and stops the flow)', async () => {
    await start(undefined, { image_request_max_bytes: 65536 });
    const socket = new Promise((resolve) => consoleServer.once('connection', resolve));
    const { req, answer, head, tail } = browser(consolePort);
    req.on('error', () => undefined);
    req.write(head());
    req.end(Buffer.concat([Buffer.alloc(32 * 1048576, 7), Buffer.from(tail)]));
    expect((await answer).status).toBe(413);
    const serverSide = await socket;
    await until(() => serverSide.bytesRead >= 32 * 1048576, 'the console read the whole file');
  }, 8000);

  it('an upload refused while the file is still unread (the BFF cannot be reached) is still read to its end (breaks if the parser stays piped and stops the flow)', async () => {
    const closed = net.createServer();
    const port = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    process.env.AUDITTRACE_BFF_BASE_URL = `http://127.0.0.1:${port}`;
    const socket = new Promise((resolve) => consoleServer.once('connection', resolve));
    const { req, answer, head, tail } = browser(consolePort);
    req.on('error', () => undefined);
    req.write(head());
    req.end(Buffer.concat([Buffer.alloc(32 * 1048576, 7), Buffer.from(tail)]));
    expect(await answer).toEqual({ status: 502, body: { code: 'upstream_unavailable' } });
    const serverSide = await socket;
    await until(() => serverSide.bytesRead >= 32 * 1048576, 'the console read the whole file');
  }, 8000);
});
