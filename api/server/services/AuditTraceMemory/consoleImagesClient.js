/**
 * The console's image arm of the sovereign memory adapter (IR-1 console upload control).
 *
 * Upload: ONE file per request to the BFF `POST /console/images` (multipart field `files`), which
 * exchanges for `memory:upload:write` only and forces the private tier. Status: the item's row
 * through the BFF's general memory proxy, `GET /memory/images/<id>` (the BFF has no
 * `/console/images/<id>`). The caller's own access token is forwarded as-is; nothing is minted
 * here. The user's file name never leaves this process: the part is always named `image`.
 */
const fs = require('fs');
const axios = require('axios');
const FormData = require('form-data');
const { logger } = require('@librechat/data-schemas');

const { getConfig } = require('./config');

/** `str(uuid.uuid4())` as the memory server writes it: lower-case, hyphenated. */
const IMAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PART_FIELD = 'files';
const PART_FILENAME = 'image';

/**
 * The BFF waits this long for the memory server (`orchestrator_timeout_seconds`); the upload must
 * outlast it so the BFF's answer wins. The general 15 s BFF timeout does not apply to an upload.
 */
const BFF_UPSTREAM_BUDGET_MS = 120000;
const DEFAULT_UPLOAD_TIMEOUT_MS = BFF_UPSTREAM_BUDGET_MS + 10000;

const uploadTimeoutMs = () => {
  const parsed = Number(process.env.AUDITTRACE_IMAGE_UPLOAD_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_UPLOAD_TIMEOUT_MS;
};

/** The code of an answer that carries none, by status. */
const CODE_BY_STATUS = Object.freeze({
  400: 'image_request_invalid',
  403: 'image_scope_missing',
  404: 'image_not_found',
  408: 'image_request_body_timeout',
  413: 'image_request_too_large',
  422: 'image_request_invalid',
});

/** A refusal the route answers as `{code[, message]}` with `status`. Never carries upstream `detail`. */
class ConsoleImageRefusal extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} [serverMessage] - the memory server's own plain sentence, sent with a code.
   */
  constructor(status, code, serverMessage) {
    super(`console image request refused (${status} ${code})`);
    this.name = 'ConsoleImageRefusal';
    this.status = status;
    this.code = code;
    this.serverMessage = serverMessage;
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @returns {ConsoleImageRefusal} */
function refusalOf(status, data) {
  if (isRecord(data) && typeof data.code === 'string' && data.code !== '') {
    const message = typeof data.message === 'string' ? data.message : undefined;
    return new ConsoleImageRefusal(status, data.code, message);
  }
  if (isRecord(data) && isRecord(data.error) && typeof data.error.code === 'string') {
    return new ConsoleImageRefusal(status, data.error.code);
  }
  const byStatus = Object.hasOwn(CODE_BY_STATUS, status) ? CODE_BY_STATUS[status] : 'unknown';
  return new ConsoleImageRefusal(status, byStatus);
}

const baseUrl = () => getConfig().bffBaseUrl.replace(/\/+$/, '');

/**
 * One BFF call. A transport failure becomes a 502; only the error's name and code are logged,
 * because the error object carries the request, and the request carries the bearer token.
 *
 * @param {string} route - the BFF route, for the log line.
 * @param {() => Promise<{status: number, data: unknown}>} call
 */
async function reachBff(route, call) {
  try {
    return await call();
  } catch (error) {
    logger.error(`[AuditTraceMemory] BFF ${route} unreachable`, {
      name: error?.name,
      code: error?.code,
    });
    throw new ConsoleImageRefusal(502, 'upstream_unavailable');
  }
}

const requireToken = (token) => {
  if (!token) {
    throw new ConsoleImageRefusal(401, 'missing_token');
  }
};

/**
 * @param {object} params
 * @param {string|null|undefined} params.token - the user's access token, read off the session.
 * @param {string} params.filePath - the temporary file the route wrote.
 * @param {string} [params.contentType] - the type the browser claimed.
 * @returns {Promise<{status: number, items: unknown[]}>} a 202 or a 422 item list, unchanged.
 * @throws {ConsoleImageRefusal} every other outcome.
 */
async function uploadConsoleImage({ token, filePath, contentType }) {
  requireToken(token);
  const formData = new FormData();
  formData.append(PART_FIELD, fs.createReadStream(filePath), {
    filename: PART_FILENAME,
    contentType,
  });

  const { status, data } = await reachBff('/console/images', () =>
    axios.post(`${baseUrl()}/console/images`, formData, {
      headers: { Authorization: `Bearer ${token}`, ...formData.getHeaders() },
      timeout: uploadTimeoutMs(),
      maxBodyLength: Infinity,
      /** Following a redirect would keep a replay copy of the whole body. */
      maxRedirects: 0,
      validateStatus: () => true,
    }),
  );
  if ((status === 202 || status === 422) && isRecord(data) && Array.isArray(data.items)) {
    return { status, items: data.items };
  }
  throw refusalOf(status, data);
}

/**
 * @param {object} params
 * @param {string|null|undefined} params.token
 * @param {unknown} params.imageId
 * @returns {Promise<unknown>} the row, unchanged.
 * @throws {ConsoleImageRefusal}
 */
async function readConsoleImage({ token, imageId }) {
  requireToken(token);
  if (typeof imageId !== 'string' || !IMAGE_ID_PATTERN.test(imageId)) {
    throw new ConsoleImageRefusal(400, 'image_request_invalid');
  }

  const response = await reachBff('/memory/images', () =>
    axios.request({
      method: 'GET',
      url: `${baseUrl()}/memory/images/${imageId}`,
      headers: { Authorization: `Bearer ${token}` },
      timeout: getConfig().timeoutMs,
      maxRedirects: 0,
      validateStatus: () => true,
    }),
  );
  if (response.status >= 400) {
    throw refusalOf(response.status, response.data);
  }
  return response.data;
}

module.exports = {
  uploadConsoleImage,
  readConsoleImage,
  ConsoleImageRefusal,
  IMAGE_ID_PATTERN,
  BFF_UPSTREAM_BUDGET_MS,
  DEFAULT_UPLOAD_TIMEOUT_MS,
};
