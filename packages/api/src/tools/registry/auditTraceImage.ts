import type { ExtendedJsonSchema } from './schema';

/**
 * The single source of the audittrace_image prompt limit (F36b). Both the registry definition
 * (what the model sees on the definitions-only agents path) and the runtime tool class use it.
 */
export const DEFAULT_IMAGE_MAX_PROMPT_CHARS = 400;

/** AUDITTRACE_IMAGE_MAX_PROMPT_CHARS as an integer > 0; anything else falls back to the default. */
export function resolveImageMaxPromptChars(): number {
  const parsed = Number(process.env.AUDITTRACE_IMAGE_MAX_PROMPT_CHARS);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_IMAGE_MAX_PROMPT_CHARS;
}

/** The limit in words the model can count: roughly 7 characters per word. */
export function imageLimitInWords(maxChars: number): string {
  return `at most ${maxChars} characters (about ${Math.floor(maxChars / 7)} words, two or three short sentences)`;
}

/**
 * No `maxLength` on purpose: a schema bound makes the validator answer the model with a generic
 * "did not match expected schema" that hides the limit. The limit is stated in words and the
 * tool refuses with the measured length instead.
 */
export function buildAuditTraceImageSchema(maxChars: number): ExtendedJsonSchema {
  return {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: `A detailed text description of the image to generate, in English, ${imageLimitInWords(maxChars)}.`,
      },
    },
    required: ['prompt'],
  };
}

export function buildAuditTraceImageDescription(maxChars: number): string {
  return `Generate an image from a text description. Create one image per call, and do not repeat the description outside the "prompt" field. The prompt must be ${imageLimitInWords(maxChars)}.`;
}
