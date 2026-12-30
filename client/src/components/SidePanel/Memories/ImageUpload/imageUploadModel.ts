/**
 * IR-1 console upload control: the pure model of one file's journey.
 *
 * The closed sets are the memory server's (`image_ingest.refusal_codes`, `image_ingest.states`)
 * and the BFF's (`route_refusals`, `body_limit_refusal`); `imageUploadModel.spec.ts` pins them by
 * equality. No React, no I/O, no clock: the dialog owns those.
 */
import type { TranslationKeys } from '~/hooks';

export const ITEM_CODES = [
  'image_empty',
  'image_too_large',
  'image_type_mismatch',
  'image_format_not_supported',
  'image_svg_not_supported',
  'image_archive_not_supported',
  'image_pdf_use_documents',
  'image_heic_not_enabled',
  'image_format_not_accepted',
  'image_too_many_pixels',
  'image_decode_failed',
  'image_decode_timeout',
  'image_pipeline_unavailable',
  'image_limit_reached',
] as const;

export const REQUEST_CODES = [
  'image_request_too_large',
  'image_too_many_files',
  'image_ingest_disabled',
  'image_pipeline_unavailable',
] as const;

/** What the BFF answers itself, before or instead of the memory server. */
export const GATEWAY_CODES = [
  'missing_token',
  'invalid_token',
  'auth_service_unavailable',
  'token_exchange_refused',
  'token_exchange_invalid',
  'upstream_unavailable',
  'internal_error',
  'request_too_large',
] as const;

/** What the fork API answers itself, plus the two the browser can only conclude. */
export const CONSOLE_CODES = [
  'image_scope_missing',
  'image_upload_not_available',
  'image_upload_not_permitted',
  'image_upload_rate_limited',
  'image_not_found',
  'image_request_invalid',
  'image_request_body_timeout',
  'network',
  'unknown',
] as const;

export const STATES = [
  'pending_scan',
  'refused',
  'rejected_malware',
  'scan_failed',
  'scan_unrecoverable',
  'stored',
  'failed',
] as const;

type Code =
  | (typeof ITEM_CODES)[number]
  | (typeof REQUEST_CODES)[number]
  | (typeof GATEWAY_CODES)[number]
  | (typeof CONSOLE_CODES)[number];
type State = (typeof STATES)[number] | 'queued' | 'uploading' | 'watch_stopped';

/** Written out in full: the compiler checks every code has a sentence, and every key is found. */
const CODE_KEYS: Record<Code, TranslationKeys> = {
  image_empty: 'com_image_upload_code_image_empty',
  image_too_large: 'com_image_upload_code_image_too_large',
  image_type_mismatch: 'com_image_upload_code_image_type_mismatch',
  image_format_not_supported: 'com_image_upload_code_image_format_not_supported',
  image_svg_not_supported: 'com_image_upload_code_image_svg_not_supported',
  image_archive_not_supported: 'com_image_upload_code_image_archive_not_supported',
  image_pdf_use_documents: 'com_image_upload_code_image_pdf_use_documents',
  image_heic_not_enabled: 'com_image_upload_code_image_heic_not_enabled',
  image_format_not_accepted: 'com_image_upload_code_image_format_not_accepted',
  image_too_many_pixels: 'com_image_upload_code_image_too_many_pixels',
  image_decode_failed: 'com_image_upload_code_image_decode_failed',
  image_decode_timeout: 'com_image_upload_code_image_decode_timeout',
  image_pipeline_unavailable: 'com_image_upload_code_image_pipeline_unavailable',
  image_limit_reached: 'com_image_upload_code_image_limit_reached',
  image_request_too_large: 'com_image_upload_code_image_request_too_large',
  image_too_many_files: 'com_image_upload_code_image_too_many_files',
  image_ingest_disabled: 'com_image_upload_code_image_ingest_disabled',
  missing_token: 'com_image_upload_code_missing_token',
  invalid_token: 'com_image_upload_code_invalid_token',
  auth_service_unavailable: 'com_image_upload_code_auth_service_unavailable',
  token_exchange_refused: 'com_image_upload_code_token_exchange_refused',
  token_exchange_invalid: 'com_image_upload_code_token_exchange_invalid',
  upstream_unavailable: 'com_image_upload_code_upstream_unavailable',
  internal_error: 'com_image_upload_code_internal_error',
  request_too_large: 'com_image_upload_code_request_too_large',
  image_scope_missing: 'com_image_upload_code_image_scope_missing',
  image_upload_not_available: 'com_image_upload_code_image_upload_not_available',
  image_upload_not_permitted: 'com_image_upload_code_image_upload_not_permitted',
  image_upload_rate_limited: 'com_image_upload_code_image_upload_rate_limited',
  image_not_found: 'com_image_upload_code_image_not_found',
  image_request_invalid: 'com_image_upload_code_image_request_invalid',
  image_request_body_timeout: 'com_image_upload_code_image_request_body_timeout',
  network: 'com_image_upload_code_network',
  unknown: 'com_image_upload_code_unknown',
};

const STATE_KEYS: Record<State, TranslationKeys> = {
  queued: 'com_image_upload_state_queued',
  uploading: 'com_image_upload_state_uploading',
  watch_stopped: 'com_image_upload_state_watch_stopped',
  pending_scan: 'com_image_upload_state_pending_scan',
  refused: 'com_image_upload_state_refused',
  rejected_malware: 'com_image_upload_state_rejected_malware',
  scan_failed: 'com_image_upload_state_scan_failed',
  scan_unrecoverable: 'com_image_upload_state_scan_unrecoverable',
  stored: 'com_image_upload_state_stored',
  failed: 'com_image_upload_state_failed',
};

const WATCHED_STATE = 'pending_scan';
export const TERMINAL_STATES = STATES.filter((state) => state !== WATCHED_STATE);

/** The server's rule (`state_for_code`): an unavailable pipeline fails, every other item code refuses. */
export const REFUSED_CODES = [
  ...ITEM_CODES.filter((code) => code !== 'image_pipeline_unavailable'),
  'image_request_too_large',
  'request_too_large',
] as const;

const REFUSED: ReadonlySet<string> = new Set(REFUSED_CODES);
const TERMINAL: ReadonlySet<string> = new Set(TERMINAL_STATES);
const isCode = (code: string): code is Code => Object.hasOwn(CODE_KEYS, code);
const isState = (state: string): state is State => Object.hasOwn(STATE_KEYS, state);

export type Phase =
  | 'queued'
  | 'uploading'
  | 'checking'
  | 'stored'
  | 'refused'
  | 'failed'
  | 'watch_stopped';

export type ItemView = {
  phase: Phase;
  imageId: string | null;
  code: string | null;
  messageKey: TranslationKeys;
  /** The memory server's own sentence, shown instead of the key when present. */
  serverMessage: string | null;
  traceId: string | null;
};

export type DataResult =
  | { kind: 'answer'; body: unknown }
  | { kind: 'refusal'; status: number; body: unknown }
  | { kind: 'no_answer' };

export const MAX_SELECTION = 20;

/**
 * The wait before each status read, in order; after the last the watch stops. Each read is one
 * audit row and one token exchange on the server side, so the plan is short and backs off.
 */
export const POLL_DELAYS_MS: readonly number[] = [3000, 6000, 12000, 24000, 48000];
export const MAX_POLLS = POLL_DELAYS_MS.length;
export const WATCH_BUDGET_MS = POLL_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);

/** The wait before status read number `attempt` (from 0); `null` when the watch is over. */
export function pollDelayMs(attempt: number): number | null {
  return Number.isInteger(attempt) && attempt >= 0 && attempt < MAX_POLLS
    ? POLL_DELAYS_MS[attempt]
    : null;
}

export function splitSelection<T>(files: T[]): { taken: T[]; left: number } {
  const taken = files.slice(0, MAX_SELECTION);
  return { taken, left: files.length - taken.length };
}

export const messageKeyFor = (code: string): TranslationKeys =>
  isCode(code) ? CODE_KEYS[code] : CODE_KEYS.unknown;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

const view = (phase: Phase, over: Partial<ItemView> = {}): ItemView => ({
  phase,
  imageId: null,
  code: null,
  messageKey: STATE_KEYS[phase === 'checking' ? WATCHED_STATE : phase],
  serverMessage: null,
  traceId: null,
  ...over,
});

/** A terminal view worded by `code`; an unknown code keeps no server text. */
const byCode = (code: string | null, over: Partial<ItemView> = {}): ItemView => {
  const known = code !== null && isCode(code);
  const shown = known ? code : 'unknown';
  return view(REFUSED.has(shown) ? 'refused' : 'failed', {
    ...over,
    code: shown,
    messageKey: messageKeyFor(shown),
    serverMessage: known ? (over.serverMessage ?? null) : null,
  });
};

export const queuedView = (): ItemView => view('queued');
export const uploadingView = (): ItemView => view('uploading');
export const watchStoppedView = (current: ItemView): ItemView =>
  view('watch_stopped', { imageId: current.imageId, traceId: current.traceId });
export const checkingView = (current: ItemView): ItemView =>
  view('checking', { imageId: current.imageId, traceId: current.traceId });

/** The one item of a 202 or 422 answer of the fork route. */
export function fromUploadAnswer(body: unknown): ItemView {
  const items = isRecord(body) && Array.isArray(body.items) ? body.items : [];
  const [item] = items;
  if (items.length !== 1 || !isRecord(item)) {
    return byCode(null);
  }
  const imageId = text(item.image_id);
  if (item.status === WATCHED_STATE && imageId !== null) {
    return view('checking', { imageId });
  }
  if (item.status === 'refused' || item.status === 'failed') {
    return byCode(text(item.code), { serverMessage: text(item.message) });
  }
  return byCode(null);
}

/** A refused request: `status` and the fork route's `{code[, message]}`; no status, no answer. */
export function fromRefusal(status: number | undefined, body: unknown): ItemView {
  if (status === undefined) {
    return byCode('network');
  }
  const record = isRecord(body) ? body : {};
  return byCode(text(record.code), { serverMessage: text(record.message) });
}

/** One row of `GET /api/audittrace/images/<id>`. */
export function fromStatus(body: unknown): ItemView {
  const row = isRecord(body) ? body : {};
  const state = text(row.state);
  const ids = { imageId: text(row.image_id), traceId: text(row.trace_id) };
  if (state === WATCHED_STATE) {
    return view('checking', ids);
  }
  if (state === 'stored') {
    return view('stored', ids);
  }
  if (state === 'refused' || state === 'failed') {
    return byCode(text(row.refusal_code), ids);
  }
  if (state !== null && isState(state) && TERMINAL.has(state)) {
    const phase = state === 'rejected_malware' ? 'refused' : 'failed';
    return view(phase, { ...ids, messageKey: STATE_KEYS[state] });
  }
  return byCode(null, ids);
}

const hasItems = (body: unknown): boolean => isRecord(body) && Array.isArray(body.items);

export function fromUploadResult(result: DataResult): ItemView {
  if (result.kind === 'no_answer') {
    return fromRefusal(undefined, undefined);
  }
  if (result.kind === 'answer' || hasItems(result.body)) {
    return fromUploadAnswer(result.body);
  }
  return fromRefusal(result.status, result.body);
}

/** The view after one status read, or `null` to keep watching (a 5xx or no answer may pass). */
export function fromStatusResult(result: DataResult): ItemView | null {
  if (result.kind === 'answer') {
    return fromStatus(result.body);
  }
  if (result.kind === 'refusal' && result.status >= 400 && result.status < 500) {
    return fromRefusal(result.status, result.body);
  }
  return null;
}

export const isTerminal = (item: ItemView | null | undefined): boolean =>
  item != null && (item.phase === 'stored' || item.phase === 'refused' || item.phase === 'failed');
