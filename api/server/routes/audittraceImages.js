const os = require('os');
const crypto = require('crypto');
const fsp = require('fs/promises');
const multer = require('multer');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { logger } = require('@librechat/data-schemas');
const { checkAccess, limiterCache } = require('@librechat/api');
const { Permissions, PermissionTypes } = require('librechat-data-provider');

const {
  uploadConsoleImage,
  readConsoleImage,
  ConsoleImageRefusal,
} = require('~/server/services/AuditTraceMemory/consoleImagesClient');
const { isSovereignBackend } = require('~/server/services/AuditTraceMemory/config');
const { getFreshAccessToken } = require('~/server/services/AuditTraceAuth');
const { requireJwtAuth } = require('~/server/middleware');
const { getRoleByName } = require('~/models');

/**
 * IR-1 console upload control: the fork's image routes.
 *
 * Stores nothing: no Mongo, no cache; the upload is a temporary file removed before the answer
 * leaves, on every path. One file per request, so each file has its own trace and audit row.
 * The access token is read server-side from the session (the evidence route's pattern).
 * Every answer of these routes is JSON, `{code[, message]}` when it refuses.
 */
const router = express.Router();

/** The BFF's ceiling for this route (`console_images_max_body_bytes`); the server sets the file cap. */
const DEFAULT_MAX_BYTES = 51048576;
/** Three full selections of 20 files. */
const DEFAULT_USER_MAX = 60;
const DEFAULT_USER_WINDOW_MINUTES = 15;

const positiveInt = (value, fallback) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
const maxBytes = () =>
  positiveInt(process.env.AUDITTRACE_IMAGE_UPLOAD_MAX_BYTES, DEFAULT_MAX_BYTES);
const tmpDir = () => process.env.AUDITTRACE_IMAGE_UPLOAD_TMP_DIR || os.tmpdir();

/** An answer as data, so a route can clean up BEFORE it sends anything. */
const refusal = (status, code, message) => ({
  status,
  body: typeof message === 'string' ? { code, message } : { code },
});

const errorAnswer = (error) => {
  if (error instanceof ConsoleImageRefusal) {
    return refusal(error.status, error.code, error.serverMessage);
  }
  /** Never the error itself: a transport error carries its request, and that carries the token. */
  logger.error('[audittraceImages] unexpected error', { name: error?.name, code: error?.code });
  return refusal(500, 'unknown');
};

const send = (res, answer) => res.status(answer.status).json(answer.body);

/** Every route below needs the console login: the session token is read server-side. */
router.use(requireJwtAuth);

/** Uploads one user may start per window. Status reads are not counted. */
const uploadUserLimiter = rateLimit({
  windowMs:
    positiveInt(process.env.AUDITTRACE_IMAGE_UPLOAD_USER_WINDOW, DEFAULT_USER_WINDOW_MINUTES) *
    60 *
    1000,
  max: positiveInt(process.env.AUDITTRACE_IMAGE_UPLOAD_USER_MAX, DEFAULT_USER_MAX),
  keyGenerator: (req) => req.user.id,
  handler: (_req, res) => send(res, refusal(429, 'image_upload_rate_limited')),
  store: limiterCache('audittrace_image_upload_user_limiter'),
  standardHeaders: false,
  legacyHeaders: false,
});

const requireSovereign = (_req, res, next) =>
  isSovereignBackend() ? next() : send(res, refusal(404, 'image_upload_not_available'));

/** The permission the button needs, checked where it counts, before the body is received. */
const requireCreate = async (req, res, next) => {
  const allowed = await checkAccess({
    req,
    user: req.user,
    permissionType: PermissionTypes.MEMORIES,
    permissions: [Permissions.USE, Permissions.CREATE],
    getRoleByName,
  });
  return allowed ? next() : send(res, refusal(403, 'image_upload_not_permitted'));
};

const getAccessToken = async (req) => (await getFreshAccessToken(req)) || null;

/** Remove every file multer wrote for this request; a missing file is not an error. */
const removeUploads = async (req) => {
  /** After a refused second file multer leaves `req.file` set WITHOUT a path: skip it. */
  const paths = [req.file, ...(Array.isArray(req.files) ? req.files : [])]
    .map((file) => file?.path)
    .filter((filePath) => typeof filePath === 'string');
  await Promise.all(paths.map((filePath) => fsp.rm(filePath, { force: true })));
};

/** multer for one request: read per request so the ceiling and directory follow the environment. */
const receiveOne = (req, res) =>
  new Promise((resolve, reject) => {
    const upload = multer({
      storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, tmpDir()),
        /** Never the user's file name: a random one. */
        filename: (_req, _file, cb) => cb(null, `ir1-${crypto.randomUUID()}`),
      }),
      limits: { fileSize: maxBytes(), files: 1, fields: 0 },
    }).single('file');
    upload(req, res, (error) => (error ? reject(error) : resolve()));
  });

/** Receive the one file and forward it; every outcome is an answer. */
const forwardUpload = async (req, res) => {
  try {
    await receiveOne(req, res);
  } catch (error) {
    const tooLarge = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
    return tooLarge
      ? refusal(413, 'image_request_too_large')
      : refusal(400, 'image_request_invalid');
  }
  if (!req.file) {
    return refusal(400, 'image_request_invalid');
  }
  try {
    const { status, items } = await uploadConsoleImage({
      token: await getAccessToken(req),
      filePath: req.file.path,
      contentType: req.file.mimetype,
    });
    return { status, body: { items } };
  } catch (error) {
    return errorAnswer(error);
  }
};

router.get('/capability', (_req, res) => res.status(200).json({ upload: isSovereignBackend() }));

router.post('/', requireSovereign, uploadUserLimiter, requireCreate, async (req, res) => {
  let answer;
  try {
    answer = await forwardUpload(req, res);
  } finally {
    /** Before the answer leaves: the temporary file never outlives its request. */
    await removeUploads(req);
  }
  return send(res, answer);
});

router.get('/:imageId', async (req, res) => {
  try {
    const row = await readConsoleImage({
      token: await getAccessToken(req),
      imageId: req.params.imageId,
    });
    return res.status(200).json(row);
  } catch (error) {
    return send(res, errorAnswer(error));
  }
});

/** Whatever else fails (role lookup, limiter store) answers `{code}`, never an HTML error page. */
router.use((error, _req, res, _next) => send(res, errorAnswer(error)));

module.exports = router;
