/**
 * IR-1 console upload control: what `uploadConsoleImage` puts on the wire.
 *
 * axios is NOT mocked: a local server stands in for the BFF and records what arrives. The body is
 * a stream (IR-1 ADDENDUM-4), so only the wire shows the part that was built. Each test names what
 * breaks it.
 */
const http = require('http');
const { Readable } = require('stream');

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

const { logger } = require('@librechat/data-schemas');
const { uploadConsoleImage } = require('./consoleImagesClient');

const TOKEN = 'the-users-own-access-token';
const SECRET_NAME = 'MARKER-campagne-secrete-7f3a.png';
/** Headers the HTTP transport adds; every other header is one this client chose. */
const TRANSPORT_HEADERS = [
  'accept',
  'accept-encoding',
  'connection',
  'host',
  'transfer-encoding',
  'user-agent',
];

describe('AuditTraceMemory/consoleImagesClient on the wire', () => {
  const ORIGINAL_ENV = { ...process.env };
  let server;
  let seen;

  beforeEach(async () => {
    seen = [];
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('error', () => undefined);
      req.on('end', () => {
        seen.push({
          url: req.url,
          headers: req.headers,
          text: Buffer.concat(chunks).toString('latin1'),
        });
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: [] }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.AUDITTRACE_BFF_BASE_URL = `http://127.0.0.1:${server.address().port}`;
    jest.clearAllMocks();
  });

  afterEach(async () => {
    process.env = { ...ORIGINAL_ENV };
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const upload = (over = {}) =>
    uploadConsoleImage({
      token: TOKEN,
      stream: Readable.from([Buffer.from('PNGBYTES')]),
      contentType: 'image/png',
      ...over,
    });

  it('POSTs to <BFF>/console/images with exactly the caller token (breaks if the path or the header changes)', async () => {
    await upload();
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('/console/images');
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(
      Object.keys(seen[0].headers)
        .filter((name) => !TRANSPORT_HEADERS.includes(name))
        .sort(),
    ).toEqual(['authorization', 'content-type']);
    expect(seen[0].headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
  });

  it('sends ONE part named `files` with the claimed type (breaks on `file`: the server answers 422 "Field required")', async () => {
    await upload();
    expect(seen[0].text.match(/Content-Disposition: form-data; name="([^"]+)"/g)).toEqual([
      'Content-Disposition: form-data; name="files"',
    ]);
    expect(seen[0].text).toContain('Content-Type: image/png\r\n\r\nPNGBYTES\r\n--');
    const boundary = seen[0].headers['content-type'].split('boundary=')[1];
    expect(seen[0].text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
  });

  it('never sends the user file name: the part is named `image` (breaks if the name is forwarded)', async () => {
    await upload({ filename: SECRET_NAME });
    expect(seen[0].text).toContain('filename="image"');
    expect(seen[0].text).not.toContain('MARKER');
  });

  it('a claimed type that is not a plain type/subtype is replaced (breaks if it can add a header line)', async () => {
    await upload({ contentType: 'image/png\r\nX-Injected: 1' });
    expect(seen[0].text).toContain('Content-Type: application/octet-stream\r\n');
    expect(seen[0].text).not.toContain('X-Injected');
  });

  it('a call this process aborted is not logged as an unreachable BFF (breaks if a refused upload writes an error line)', async () => {
    const aborted = new AbortController();
    aborted.abort();
    await expect(upload({ signal: aborted.signal })).rejects.toMatchObject({ status: 502 });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('positive control: a BFF that cannot be reached IS logged', async () => {
    process.env.AUDITTRACE_BFF_BASE_URL = 'http://127.0.0.1:1';
    await expect(upload()).rejects.toMatchObject({ status: 502 });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
