const busboy = require('busboy');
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
const {
  currentLimits,
  lastKnownLimits,
} = require('~/server/services/AuditTraceMemory/consoleImageLimits');
const { isSovereignBackend } = require('~/server/services/AuditTraceMemory/config');
const { getFreshAccessToken } = require('~/server/services/AuditTraceAuth');
const { requireJwtAuth } = require('~/server/middleware');
const { getRoleByName } = require('~/models');

/**
 * IR-1 console upload control: the fork's image routes.
 *
 * Stores nothing: no Mongo, no cache, no temporary file, no copy of the file in memory. The upload
 * is passed to the BFF piece by piece as it arrives (IR-1 ADDENDUM-4). One file per request, so
 * each file has its own trace and audit row.
 * The access token is read server-side from the session (the evidence route's pattern).
 * Every answer of these routes is JSON, `{code[, message]}` when it refuses.
 */
const router = express.Router();

/**
 * The request ceiling and the two bounds of the discard are NOT settings of the console: they are
 * the request-limits policy's `image_request_max_bytes`, `console_discard_timeout_seconds` and
 * `console_discard_max_bytes`, read from the BFF (`consoleImageLimits`, IR-1 ADDENDUM-6).
 */
/** Three full selections of 20 files. */
const DEFAULT_USER_MAX = 60;
const DEFAULT_USER_WINDOW_MINUTES = 15;

const positiveInt = (value, fallback) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
/**
 * What a one-file form adds around the file: busboy refuses a part header over 16 KiB, and a
 * boundary line is at most 70 characters (RFC 2046) plus its dashes and line ends, twice.
 */
const FORM_FRAMING_MAX_BYTES = 16 * 1024 + 2 * 80;
/**
 * More than the client ever puts around the file on the way out (two boundary lines, one part
 * header with a type of at most 255 characters): a file the console accepts always fits the
 * BFF's ceiling, so the BFF never has to refuse it mid-stream.
 */
const OUTBOUND_FRAMING_MAX_BYTES = 512;
/** The largest file this route passes on. */
const maxFileBytes = (limits) => limits.image_request_max_bytes - OUTBOUND_FRAMING_MAX_BYTES;

/** An answer as data. */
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
/**
 * Read what a refused request still sends and drop it, piece by piece, so that a browser which is
 * still sending can read the answer it was already given. Bounded in time and in bytes by the
 * policy (`console_discard_timeout_seconds`, `console_discard_max_bytes`): past either bound the
 * connection is closed.
 */
const discardRest = (req, limits) => {
  if (req.complete || req.destroyed) {
    return;
  }
  const { socket } = req;
  const bound = limits.console_discard_max_bytes;
  let dropped = 0;
  let timer;
  const count = (piece) => {
    dropped += piece.length;
    if (dropped > bound) {
      cut();
    }
  };
  const done = () => {
    clearTimeout(timer);
    req.off('data', count);
    socket.off('close', done);
  };
  const cut = () => {
    done();
    req.destroy();
  };
  timer = setTimeout(cut, limits.console_discard_timeout_seconds * 1000);
  req.on('data', count);
  req.once('end', done);
  req.once('close', done);
  /** Once the answer has left, `req` is no longer told that the connection closed: ask the socket. */
  socket.once('close', done);
  req.resume();
};
/**
 * An answer decided before the request ended: it leaves AT ONCE, so a browser that stopped
 * sending has it; only then is the rest of the body dropped (IR-1 ADDENDUM-5).
 */
const sendEarly = (req, res, answer, limits) => {
  send(res, answer);
  discardRest(req, limits);
};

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
  handler: (req, res) =>
    sendEarly(req, res, refusal(429, 'image_upload_rate_limited'), lastKnownLimits()),
  store: limiterCache('audittrace_image_upload_user_limiter'),
  standardHeaders: false,
  legacyHeaders: false,
});

const requireSovereign = (req, res, next) =>
  isSovereignBackend()
    ? next()
    : sendEarly(req, res, refusal(404, 'image_upload_not_available'), lastKnownLimits());

/** The permission the button needs, checked where it counts, before the body is received. */
const requireCreate = async (req, res, next) => {
  const allowed = await checkAccess({
    req,
    user: req.user,
    permissionType: PermissionTypes.MEMORIES,
    permissions: [Permissions.USE, Permissions.CREATE],
    getRoleByName,
  });
  return allowed
    ? next()
    : sendEarly(req, res, refusal(403, 'image_upload_not_permitted'), lastKnownLimits());
};

const getAccessToken = async (req) => (await getFreshAccessToken(req)) || null;

const TOO_LARGE = refusal(413, 'image_request_too_large');
const INVALID = refusal(400, 'image_request_invalid');

/** Refused by its declared length, before a byte of the body is read. */
const declaredTooLarge = (req, limits) => {
  const declared = Number(req.headers['content-length']);
  return (
    Number.isFinite(declared) && declared > limits.image_request_max_bytes + FORM_FRAMING_MAX_BYTES
  );
};

/**
 * Pass the one file through to the BFF as it arrives. Resolves with `{answer, early}`: `early`
 * when the answer is decided before the browser finished sending. Resolves with `null` when the
 * browser went away: there is nobody to answer.
 */
const forwardUpload = (req, token, limits) =>
  new Promise((resolve) => {
    const outbound = new AbortController();
    let parser;
    let settled = false;
    let forwarding = false;
    let inboundComplete = false;
    let endInbound;
    const inboundEnded = new Promise((resolveEnded, rejectEnded) => {
      endInbound = { well: resolveEnded, badly: rejectEnded };
    });
    /** A refused upload also rejects this; the outbound body is the only listener that matters. */
    inboundEnded.catch(() => undefined);
    /** The file and its claimed type, once the browser has sent the part header. */
    let endFile;
    const file = new Promise((resolveFile, rejectFile) => {
      endFile = { well: resolveFile, badly: rejectFile };
    });
    file.catch(() => undefined);

    const settle = (answer) => {
      if (settled) {
        return;
      }
      settled = true;
      if (!inboundComplete) {
        req.unpipe(parser);
        outbound.abort();
        endInbound.badly(new Error('refused'));
        endFile.badly(new Error('refused'));
      }
      resolve(answer === null ? null : { answer, early: !inboundComplete });
    };

    try {
      parser = busboy({
        headers: req.headers,
        /** busboy reports `limit` when a file REACHES `fileSize`: one more than the largest accepted. */
        limits: { fileSize: maxFileBytes(limits) + 1, files: 1, fields: 0 },
      });
    } catch {
      return resolve({ answer: INVALID, early: true });
    }
    parser.on('file', (field, stream, info) => {
      /**
       * A body cut off inside a part destroys that part's stream with an error. Nobody listening
       * is an uncaught exception, and the console exits on one: every file stream is listened to.
       */
      stream.on('error', () => settle(INVALID));
      if (forwarding || field !== 'file') {
        stream.resume();
        return settle(INVALID);
      }
      forwarding = true;
      stream.on('limit', () => settle(TOO_LARGE));
      endFile.well({ stream, contentType: info.mimeType });
    });
    for (const limit of ['filesLimit', 'fieldsLimit']) {
      parser.on(limit, () => settle(INVALID));
    }
    parser.on('error', () => settle(INVALID));
    parser.on('close', () => {
      if (settled) {
        return;
      }
      if (!forwarding) {
        return settle(INVALID);
      }
      inboundComplete = true;
      endInbound.well();
    });
    req.on('close', () => {
      if (!req.complete) {
        settle(null);
      }
    });
    req.pipe(parser);
    /**
     * The BFF request is opened now, not when the file starts: from then on the BFF's slow-body
     * deadline (`body_idle_timeout_seconds`) covers a browser that stops before the first byte of
     * the file, as it covers one that stops in the middle. A body that is already here and is
     * refused aborts it before anything is sent.
     */
    uploadConsoleImage({ token, file, inboundEnded, signal: outbound.signal }).then(
      ({ status, items }) => settle({ status, body: { items } }),
      (error) => settle(errorAnswer(error)),
    );
  });

router.get('/capability', (_req, res) => res.status(200).json({ upload: isSovereignBackend() }));

router.post('/', requireSovereign, uploadUserLimiter, requireCreate, async (req, res) => {
  /** The token first: the body is not read, and the BFF is not asked, for a caller who has none. */
  let token;
  try {
    token = await getAccessToken(req);
  } catch (error) {
    return sendEarly(req, res, errorAnswer(error), lastKnownLimits());
  }
  if (!token) {
    return sendEarly(req, res, refusal(401, 'missing_token'), lastKnownLimits());
  }
  /** ONE reading of the limits for the whole request: its ceiling and its discard agree. */
  const limits = await currentLimits(token);
  if (declaredTooLarge(req, limits)) {
    return sendEarly(req, res, TOO_LARGE, limits);
  }
  const outcome = await forwardUpload(req, token, limits);
  if (outcome === null) {
    return undefined;
  }
  return outcome.early ? sendEarly(req, res, outcome.answer, limits) : send(res, outcome.answer);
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
router.use((error, req, res, _next) => sendEarly(req, res, errorAnswer(error), lastKnownLimits()));

module.exports = router;
