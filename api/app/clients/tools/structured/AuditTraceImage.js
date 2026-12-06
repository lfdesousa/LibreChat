const axios = require('axios');
const { logger } = require('@librechat/data-schemas');
const { Tool } = require('@librechat/agents/langchain/tools');
const { resolveHeaders, OpenIDReauthRequiredError } = require('@librechat/api');
const { ContentTypes } = require('librechat-data-provider');
const { getConfig } = require('~/server/services/AuditTraceMemory/config');

/**
 * Image generation through the audited BFF only (IMAGES-AUDITED W-IMG-2).
 *
 * The console holds no provider host and no provider key: the request goes to
 * `<AUDITTRACE_BFF_BASE_URL>/v1/images/generations` with the user's own token, the same way
 * the AuditTrace custom endpoint reaches chat. The header values are TEMPLATES, resolved per
 * request by the shared `resolveHeaders` (the resolver the custom endpoint uses), so the
 * token and the ids come from the session, never from this file or the environment.
 */
const IMAGE_HEADERS = Object.freeze({
  Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}',
  'X-AuditTrace-Message-Id': '{{LIBRECHAT_BODY_MESSAGEID}}',
  'X-Session-Id': '{{LIBRECHAT_BODY_CONVERSATIONID}}',
});

const DEFAULT_MODEL = 'flux';
const DEFAULT_SIZE = '1024x1024';
/** The BFF's own upstream budget is 120 s; the tool must outlast it so the BFF's answer (and its row) wins. */
const BFF_TIMEOUT_MS = 120000;
const DEFAULT_TIMEOUT_MS = BFF_TIMEOUT_MS + 10000;

const NOT_AVAILABLE_MESSAGE =
  'Image generation is not available on this deployment. No image was produced.';
const TIMEOUT_MESSAGE = 'The image service timed out before answering. No image was produced.';

const SIGN_IN_MESSAGE =
  'Image generation needs a valid sign-in and your session has expired or is missing. Ask the user to sign in again, then retry. No image was requested.';

const displayMessage =
  "The tool displayed an image. All generated images are already plainly visible, so don't repeat the descriptions in detail. Do not list download links as they are available in the UI already. The user may download the images by clicking on them, but do not mention anything about downloading to the user.";

/** The provider rejects longer prompts (FLUX: 400); the model is told the limit, never truncated. */
const DEFAULT_MAX_PROMPT_CHARS = 400;

/** AUDITTRACE_IMAGE_MAX_PROMPT_CHARS as an integer > 0; anything else falls back to the default. */
function resolveMaxPromptChars() {
  const parsed = Number(process.env.AUDITTRACE_IMAGE_MAX_PROMPT_CHARS);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PROMPT_CHARS;
}

/** The limit in words the model can count: roughly 7 characters per word. */
function limitInWords(maxChars) {
  return `at most ${maxChars} characters (about ${Math.floor(maxChars / 7)} words, two or three short sentences)`;
}

/**
 * No `maxLength` here on purpose (F36b): LangChain validates the schema before `_call` and answers
 * the model with the generic "Received tool input did not match expected schema", which hides the
 * limit. The limit is stated in words, and `_call` refuses with the measured length instead.
 */
function buildJsonSchema(maxChars) {
  return {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: `A detailed text description of the image to generate, in English, ${limitInWords(maxChars)}.`,
      },
    },
    required: ['prompt'],
  };
}

/** MIME by magic bytes (JPEG, PNG, WebP), as the audit row records it; PNG when unknown. */
function sniffMime(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return 'image/png';
}

class AuditTraceImage extends Tool {
  constructor(fields = {}) {
    super();
    if (!fields.isAgent && !fields.override) {
      throw new Error('This tool is only available for agents.');
    }
    this.req = fields.req;
    /** Maps the [content, artifact] tuple to ToolMessage fields. */
    this.responseFormat = 'content_and_artifact';
    this.name = 'audittrace_image';
    this.maxPromptChars = resolveMaxPromptChars();
    this.description = `Generate an image from a text description. Create one image per call, and do not repeat the description outside the "prompt" field. The prompt must be ${limitInWords(this.maxPromptChars)}.`;
    this.description_for_model = `Use audittrace_image to create an image from a text description. One image per call. The prompt must be in English, describe the image in concrete detail, and be ${limitInWords(this.maxPromptChars)}.`;
    this.schema = buildJsonSchema(this.maxPromptChars);
  }

  static get jsonSchema() {
    return buildJsonSchema(resolveMaxPromptChars());
  }

  /** A message the model relays to the user; never an image. */
  text(message) {
    return [[{ type: ContentTypes.TEXT, text: message }], {}];
  }

  /**
   * `config` is the run's RunnableConfig: the chat turns resolve the same header templates against
   * `configurable.requestBody` (the server-side response message id), never against the client
   * payload in `req.body`, which carries a placeholder id. `req.body` is the fallback only.
   */
  async _call({ prompt } = {}, _runManager, config) {
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      throw new Error('Missing required field: prompt');
    }
    const promptLength = prompt.trim().length;
    if (promptLength > this.maxPromptChars) {
      return this.text(
        `The prompt has ${promptLength} characters; the limit is ${this.maxPromptChars}. Rewrite it in at most ${this.maxPromptChars} characters and call again.`,
      );
    }

    let headers;
    try {
      headers = resolveHeaders({
        headers: { ...IMAGE_HEADERS },
        user: this.req?.user,
        body: config?.configurable?.requestBody ?? this.req?.body,
        stripUnresolved: true,
      });
    } catch (error) {
      if (error instanceof OpenIDReauthRequiredError) {
        return this.text(SIGN_IN_MESSAGE);
      }
      throw error;
    }

    const { bffBaseUrl } = getConfig();
    const parsedTimeout = Number(process.env.AUDITTRACE_IMAGE_TIMEOUT_MS);
    const timeout =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;

    let response;
    try {
      response = await axios.request({
        method: 'POST',
        url: `${bffBaseUrl.replace(/\/+$/, '')}/v1/images/generations`,
        headers: { ...headers, 'Content-Type': 'application/json' },
        data: {
          model: process.env.AUDITTRACE_IMAGE_MODEL || DEFAULT_MODEL,
          prompt: prompt.trim(),
          n: 1,
          size: process.env.AUDITTRACE_IMAGE_SIZE || DEFAULT_SIZE,
          response_format: 'b64_json',
        },
        timeout,
        validateStatus: () => true,
      });
    } catch (error) {
      // The transport error names the BFF host: it stays in the server log, never in the tool result.
      logger.error('[AuditTraceImage] image request failed', { code: error?.code });
      if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') {
        return this.text(TIMEOUT_MESSAGE);
      }
      return this.text('The image service failed (unreachable). No image was produced.');
    }

    if (response.status === 401) {
      return this.text(SIGN_IN_MESSAGE);
    }
    if (
      response.status === 404 ||
      (response.status === 501 && response.data?.error?.code === 'images_not_configured')
    ) {
      return this.text(NOT_AVAILABLE_MESSAGE);
    }
    if (response.status >= 400 && response.status < 500) {
      return this.text(
        `The image service refused the request (${response.status}). No image was produced.`,
      );
    }
    if (response.status >= 300) {
      return this.text(`The image service failed (${response.status}). No image was produced.`);
    }

    const b64 = response.data?.data?.[0]?.b64_json;
    if (typeof b64 !== 'string' || b64 === '') {
      return this.text('The image service returned no image data. No image was produced.');
    }
    const mime = sniffMime(Buffer.from(b64, 'base64'));
    return [
      [{ type: ContentTypes.TEXT, text: displayMessage }],
      {
        content: [
          { type: ContentTypes.IMAGE_URL, image_url: { url: `data:${mime};base64,${b64}` } },
        ],
      },
    ];
  }
}

module.exports = AuditTraceImage;
module.exports.IMAGE_HEADERS = IMAGE_HEADERS;
module.exports.DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
module.exports.BFF_TIMEOUT_MS = BFF_TIMEOUT_MS;
