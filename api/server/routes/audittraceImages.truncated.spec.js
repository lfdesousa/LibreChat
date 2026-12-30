/**
 * IR-1 console upload control, review r1 B1: a body that ends right after a part header must not
 * stop the console.
 *
 * busboy destroys the file stream with "Unexpected end of form". A stream error nobody listens to
 * is an uncaught exception, and the console's handler exits the process. So the route runs here in
 * a CHILD process with that handler's behaviour, and the test asks the process itself: does it
 * answer, is it alive, does it serve the next request. Only the login, the role check, the session
 * token and the logger are stubs; the route, busboy, axios and the sockets are real.
 */
const net = require('net');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const API_DIR = path.join(__dirname, '../..');

/** The route behind the stubs, in a plain node process. It prints its port, then serves. */
const CHILD = `
const Module = require('module');
const path = require('path');
const api = process.cwd();
const noop = () => {};
const stubs = {
  '@librechat/data-schemas': { logger: { warn: noop, error: noop, debug: noop, info: noop } },
  '@librechat/api': { checkAccess: async () => true, limiterCache: () => undefined },
  'librechat-data-provider': {
    Permissions: { USE: 'USE', CREATE: 'CREATE' },
    PermissionTypes: { MEMORIES: 'MEMORIES' },
  },
  '~/models': { getRoleByName: async () => ({}) },
  '~/server/middleware': {
    requireJwtAuth: (req, _res, next) => ((req.user = { id: 'user-1' }), next()),
  },
  '~/server/services/AuditTraceAuth': { getFreshAccessToken: async () => 'session-access-token' },
};
const load = Module._load;
Module._load = function (request, ...rest) {
  if (Object.hasOwn(stubs, request)) {
    return stubs[request];
  }
  const local = request.startsWith('~/') ? path.join(api, request.slice(2)) : request;
  return load.call(this, local, ...rest);
};
/** What api/server/index.js does with an uncaught exception it does not know: the process ends. */
process.on('uncaughtException', (error) => {
  process.stderr.write('UNCAUGHT ' + error.message);
  process.exit(1);
});
const express = require('express');
const app = express();
app.use('/api/audittrace/images', require(path.join(api, 'server/routes/audittraceImages')));
const server = app.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));
`;

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/** A BFF that answers the limits and reads every upload to its end. */
const startBff = async () => {
  const uploads = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(404);
      return res.end();
    }
    uploads.push(req.url);
    req.on('error', () => undefined);
    req.on('end', () => {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [] }));
    });
    return req.resume();
  });
  const port = await listen(server);
  return {
    port,
    uploads,
    close: () => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))),
  };
};

const BOUNDARY = 'ir1boundary';
const header = (field) =>
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field}"; filename="a.png"\r\n` +
  'Content-Type: image/png\r\n\r\n';
const BODIES = {
  'right after the header of the file part': header('file'),
  'right after the header of a part under another field': header('wrong'),
  'inside the file part': header('file') + 'PNG',
};

/** One request; `chunked` leaves out the length. Resolves with the answer or the socket error. */
const post = (port, body, chunked) =>
  new Promise((resolve) => {
    const headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
    if (!chunked) {
      headers['content-length'] = Buffer.byteLength(body);
    }
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: '/api/audittrace/images', headers },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
      },
    );
    req.on('error', (error) => resolve({ error: error.code }));
    if (chunked) {
      req.write(body);
      return req.end();
    }
    return req.end(body);
  });

describe('audittraceImages route: a body cut off after a part header (review r1 B1)', () => {
  let bff;
  let child;

  /** A console process whose BFF is the given port. */
  const startConsole = async (bffPort) => {
    child = spawn(process.execPath, ['-e', CHILD], {
      cwd: API_DIR,
      env: {
        PATH: process.env.PATH,
        AUDITTRACE_MEMORY_BACKEND: 'sovereign',
        AUDITTRACE_BFF_BASE_URL: `http://127.0.0.1:${bffPort}`,
      },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const port = await new Promise((resolve, reject) => {
      child.stdout.once('data', (chunk) => resolve(Number(chunk)));
      child.once('exit', () => reject(new Error(`the console did not start: ${stderr}`)));
    });
    return { port, stderr: () => stderr };
  };

  afterEach(async () => {
    if (child && child.exitCode === null) {
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await gone;
    }
    if (bff) {
      await bff.close();
      bff = undefined;
    }
  });

  const cases = Object.keys(BODIES).flatMap((name) => [
    [name, 'with a length', false],
    [name, 'chunked', true],
  ]);

  it.each(cases)(
    'a body that ends %s, sent %s, is answered 400 and the console serves the next request',
    async (name, _how, chunked) => {
      bff = await startBff();
      const console_ = await startConsole(bff.port);
      const refused = { status: 400, body: { code: 'image_request_invalid' } };
      expect(await post(console_.port, BODIES[name], chunked)).toEqual(refused);
      expect(await post(console_.port, BODIES[name], chunked)).toEqual(refused);
      expect(console_.stderr()).not.toContain('UNCAUGHT');
      expect(child.exitCode).toBe(null);
    },
  );

  it.each(cases)(
    'a body that ends %s, sent %s, with the BFF unreachable, leaves the console serving',
    async (name, _how, chunked) => {
      const closed = net.createServer();
      const port = await listen(closed);
      await new Promise((resolve) => closed.close(resolve));
      const console_ = await startConsole(port);
      expect((await post(console_.port, BODIES[name], chunked)).status).toBe(400);
      expect((await post(console_.port, BODIES[name], chunked)).status).toBe(400);
      expect(console_.stderr()).not.toContain('UNCAUGHT');
      expect(child.exitCode).toBe(null);
    },
  );

  it('a body cut off after the BFF request was opened is answered 400 and the console serves on (breaks if the outbound body has no error handler)', async () => {
    bff = await startBff();
    const console_ = await startConsole(bff.port);
    const answer = new Promise((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: console_.port,
          method: 'POST',
          path: '/api/audittrace/images',
          headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
        },
        (res) => res.resume().on('end', () => resolve(res.statusCode)),
      );
      req.on('error', (error) => resolve(error.code));
      req.write(header('file').slice(0, 20));
      /** A turn of the loop at a time until the BFF has the request; the guard only ends a hang. */
      const { uploads } = bff;
      let over = false;
      const guard = setTimeout(() => {
        over = true;
        req.destroy();
        resolve('the BFF request never opened');
      }, 3000);
      const waitForBff = () => {
        if (uploads.length) {
          clearTimeout(guard);
          return req.end();
        }
        return over ? undefined : setImmediate(waitForBff);
      };
      waitForBff();
    });
    expect(await answer).toBe(400);
    expect((await post(console_.port, BODIES['inside the file part'], false)).status).toBe(400);
    expect(console_.stderr()).not.toContain('UNCAUGHT');
    expect(child.exitCode).toBe(null);
  });
});
