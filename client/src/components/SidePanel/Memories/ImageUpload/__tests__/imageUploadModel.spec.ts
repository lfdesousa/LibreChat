/**
 * IR-1 console upload control: the pure model behind the dialog.
 *
 * The closed sets below are the memory server's and the BFF's own, copied by the spec's measure
 * script from AuditTrace-AI (it fails when these literals differ from the product's sets). The
 * model must equal them: a code the server can answer and the console cannot word is a defect.
 */
import en from '~/locales/en/translation.json';

/* eslint-disable @typescript-eslint/no-require-imports */
let uploadModel: any = {};
try {
  uploadModel = require('../imageUploadModel');
} catch (error) {
  if ((error as { code?: string }).code !== 'MODULE_NOT_FOUND') {
    throw error;
  }
}

// AT:ITEM_CODES
const AT_ITEM_CODES = [
  'image_archive_not_supported',
  'image_decode_failed',
  'image_decode_timeout',
  'image_empty',
  'image_format_not_accepted',
  'image_format_not_supported',
  'image_heic_not_enabled',
  'image_limit_reached',
  'image_pdf_use_documents',
  'image_pipeline_unavailable',
  'image_svg_not_supported',
  'image_too_large',
  'image_too_many_pixels',
  'image_type_mismatch',
];
// AT:REQUEST_CODES
const AT_REQUEST_CODES = [
  'image_ingest_disabled',
  'image_pipeline_unavailable',
  'image_request_too_large',
  'image_too_many_files',
];
// AT:STATES
const AT_STATES = [
  'failed',
  'pending_scan',
  'refused',
  'rejected_malware',
  'scan_failed',
  'scan_unrecoverable',
  'stored',
];
// AT:GATEWAY_CODES
const AT_GATEWAY_CODES = [
  'auth_service_unavailable',
  'internal_error',
  'invalid_token',
  'missing_token',
  'request_too_large',
  'token_exchange_invalid',
  'token_exchange_refused',
  'upstream_unavailable',
];
/** What the fork API itself answers (consoleImagesClient and the route). */
const CONSOLE_CODES = [
  'image_not_found',
  'image_request_body_timeout',
  'image_request_invalid',
  'image_scope_missing',
  'image_upload_not_available',
  'image_upload_not_permitted',
  'image_upload_rate_limited',
  'network',
  'unknown',
];

const sorted = (values: Iterable<string> | undefined) => [...(values ?? [])].sort();
const union = (...sets: string[][]) => [...new Set(sets.flat())].sort();
const ALL_CODES = union(AT_ITEM_CODES, AT_REQUEST_CODES, AT_GATEWAY_CODES, CONSOLE_CODES);
const localeKeys = (prefix: string) =>
  Object.keys(en as Record<string, string>)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length))
    .sort();

const IMAGE_ID = 'fae18535-dc1f-4559-8e61-dbca2e33a613';
const item = (over: Record<string, unknown> = {}) => ({
  index: 0,
  image_id: IMAGE_ID,
  status: 'pending_scan',
  tier: 'private',
  sha256_original: 'a'.repeat(64),
  code: null,
  message: null,
  ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  image_id: IMAGE_ID,
  state: 'pending_scan',
  refusal_code: null,
  tier: 'private',
  trace_id: 'b'.repeat(32),
  warnings: [],
  ...over,
});

describe('imageUploadModel: closed sets equal the product', () => {
  it('item codes', () => expect(sorted(uploadModel.ITEM_CODES)).toEqual(AT_ITEM_CODES));
  it('request codes', () => expect(sorted(uploadModel.REQUEST_CODES)).toEqual(AT_REQUEST_CODES));
  it('gateway codes', () => expect(sorted(uploadModel.GATEWAY_CODES)).toEqual(AT_GATEWAY_CODES));
  it('console codes', () => expect(sorted(uploadModel.CONSOLE_CODES)).toEqual(CONSOLE_CODES));
  it('states', () => expect(sorted(uploadModel.STATES)).toEqual(AT_STATES));

  it('terminal states are every state but pending_scan (the server settles only pending rows)', () => {
    expect(sorted(uploadModel.TERMINAL_STATES)).toEqual(
      AT_STATES.filter((s) => s !== 'pending_scan'),
    );
  });

  it('a refusal is every item code but the unavailable pipeline, plus the two size refusals of a request (the server rule: state_for_code)', () => {
    expect(sorted(uploadModel.REFUSED_CODES)).toEqual(
      union(
        AT_ITEM_CODES.filter((code) => code !== 'image_pipeline_unavailable'),
        ['image_request_too_large', 'request_too_large'],
      ),
    );
  });
});

describe('imageUploadModel: every code and state has plain words, and no words are orphaned', () => {
  it('the locale holds one sentence per code, and only those', () => {
    expect(localeKeys('com_image_upload_code_')).toEqual(ALL_CODES);
  });

  it('the locale holds one label per state, plus the stopped watch, and only those', () => {
    expect(localeKeys('com_image_upload_state_')).toEqual(
      union(AT_STATES, ['queued', 'uploading', 'watch_stopped']),
    );
  });

  it('no sentence is empty, repeats its key, or uses an em dash', () => {
    for (const [key, value] of Object.entries(en as Record<string, string>)) {
      if (!key.startsWith('com_image_upload_')) {
        continue;
      }
      expect(value.trim().length).toBeGreaterThan(3);
      expect(value).not.toContain(key);
      expect(value).not.toContain('\u2014');
    }
    expect(localeKeys('com_image_upload_').length).toBeGreaterThan(ALL_CODES.length);
  });

  it.each(ALL_CODES)('messageKeyFor(%s) is its own key', (code) => {
    expect(uploadModel.messageKeyFor?.(code)).toBe(`com_image_upload_code_${code}`);
  });

  it.each(['image_brand_new_code', '', '__proto__', 'constructor'])(
    'messageKeyFor(%j) is the unknown sentence, never a missing key',
    (code) => {
      expect(uploadModel.messageKeyFor?.(code)).toBe('com_image_upload_code_unknown');
    },
  );
});

describe('imageUploadModel: what one answer means for one file', () => {
  it('an accepted item is being checked, and is watched by its id', () => {
    expect(uploadModel.fromUploadAnswer?.({ items: [item()] })).toMatchObject({
      phase: 'checking',
      imageId: IMAGE_ID,
      code: null,
    });
  });

  it('a refused item is terminal, keeps the server sentence, and has no id to watch', () => {
    const view = uploadModel.fromUploadAnswer?.({
      items: [
        item({
          image_id: null,
          status: 'refused',
          code: 'image_svg_not_supported',
          message: 'SVG files are not supported: export to PNG.',
        }),
      ],
    });
    expect(view).toMatchObject({
      phase: 'refused',
      imageId: null,
      code: 'image_svg_not_supported',
      serverMessage: 'SVG files are not supported: export to PNG.',
      messageKey: 'com_image_upload_code_image_svg_not_supported',
    });
    expect(uploadModel.isTerminal?.(view)).toBe(true);
  });

  it('an item the pipeline could not take is a failure, not a refusal of the file', () => {
    expect(
      uploadModel.fromUploadAnswer?.({
        items: [item({ image_id: null, status: 'failed', code: 'image_pipeline_unavailable' })],
      }),
    ).toMatchObject({ phase: 'failed', code: 'image_pipeline_unavailable' });
  });

  it.each([
    {},
    { items: [] },
    { items: [item(), item()] },
    { items: [item({ status: 'weird' })] },
    null,
    'text',
  ])(
    'an answer it cannot read (%j) is an unknown failure, never "stored" and never "checking"',
    (body) => {
      expect(uploadModel.fromUploadAnswer?.(body)).toMatchObject({
        phase: 'failed',
        code: 'unknown',
      });
    },
  );

  it.each([
    [
      503,
      { code: 'image_ingest_disabled', message: 'Image upload is not enabled on this deployment.' },
      'failed',
      'image_ingest_disabled',
    ],
    [413, { code: 'image_request_too_large' }, 'refused', 'image_request_too_large'],
    [413, { code: 'request_too_large' }, 'refused', 'request_too_large'],
    [401, { code: 'invalid_token' }, 'failed', 'invalid_token'],
    [502, { code: 'token_exchange_refused' }, 'failed', 'token_exchange_refused'],
    [403, { code: 'image_scope_missing' }, 'failed', 'image_scope_missing'],
    [500, { code: 'something_new' }, 'failed', 'unknown'],
    [500, undefined, 'failed', 'unknown'],
  ])('a refused request (%i %j) is %s with code %s', (status, body, phase, code) => {
    expect(uploadModel.fromRefusal?.(status, body)).toMatchObject({ phase, code, imageId: null });
  });

  it('a request that never got an answer is a network failure', () => {
    expect(uploadModel.fromRefusal?.(undefined, undefined)).toMatchObject({
      phase: 'failed',
      code: 'network',
    });
  });

  it('a refusal keeps the server sentence only when it came with a known code', () => {
    expect(
      uploadModel.fromRefusal?.(503, {
        code: 'image_ingest_disabled',
        message: 'Image upload is not enabled on this deployment.',
      }),
    ).toMatchObject({ serverMessage: 'Image upload is not enabled on this deployment.' });
    expect(
      uploadModel.fromRefusal?.(500, { code: 'something_new', message: 'internal host bff:8766' }),
    ).toMatchObject({
      serverMessage: null,
    });
  });
});

describe('imageUploadModel: what a status row means', () => {
  it('pending_scan keeps the watch', () => {
    const view = uploadModel.fromStatus?.(row());
    expect(view).toMatchObject({ phase: 'checking', imageId: IMAGE_ID });
    expect(uploadModel.isTerminal?.(view)).toBe(false);
  });

  it('stored is terminal and carries the trace id', () => {
    const view = uploadModel.fromStatus?.(row({ state: 'stored', width: 4, height: 4 }));
    expect(view).toMatchObject({ phase: 'stored', traceId: 'b'.repeat(32), code: null });
    expect(uploadModel.isTerminal?.(view)).toBe(true);
  });

  it('refused names its code', () => {
    expect(
      uploadModel.fromStatus?.(row({ state: 'refused', refusal_code: 'image_too_many_pixels' })),
    ).toMatchObject({
      phase: 'refused',
      code: 'image_too_many_pixels',
      messageKey: 'com_image_upload_code_image_too_many_pixels',
    });
  });

  it('failed names its code', () => {
    expect(
      uploadModel.fromStatus?.(
        row({ state: 'failed', refusal_code: 'image_pipeline_unavailable' }),
      ),
    ).toMatchObject({
      phase: 'failed',
      code: 'image_pipeline_unavailable',
    });
  });

  it.each([
    ['rejected_malware', 'refused'],
    ['scan_failed', 'failed'],
    ['scan_unrecoverable', 'failed'],
  ])('%s is %s, worded by its state (the row has no code)', (state, phase) => {
    const view = uploadModel.fromStatus?.(row({ state }));
    expect(view).toMatchObject({ phase, messageKey: `com_image_upload_state_${state}` });
    expect(uploadModel.isTerminal?.(view)).toBe(true);
  });

  it.each([row({ state: 'brand_new_state' }), row({ state: undefined }), {}, null, 'text'])(
    'a row it cannot read (%j) ends the watch as an unknown failure, never as stored',
    (body) => {
      const view = uploadModel.fromStatus?.(body);
      expect(view).toMatchObject({ phase: 'failed', code: 'unknown' });
      expect(uploadModel.isTerminal?.(view)).toBe(true);
    },
  );

  it.each(AT_STATES.filter((state) => state !== 'pending_scan'))('%s is terminal', (state) => {
    expect(uploadModel.isTerminal?.(uploadModel.fromStatus?.(row({ state })))).toBe(true);
  });
});

describe('imageUploadModel: what a result of the data path means', () => {
  it('an answer is read as an item list', () => {
    expect(
      uploadModel.fromUploadResult?.({ kind: 'answer', body: { items: [item()] } }),
    ).toMatchObject({
      phase: 'checking',
      imageId: IMAGE_ID,
    });
  });

  it('a 422 with items is an item list too (every file refused is an answer)', () => {
    expect(
      uploadModel.fromUploadResult?.({
        kind: 'refusal',
        status: 422,
        body: {
          items: [
            item({
              image_id: null,
              status: 'refused',
              code: 'image_empty',
              message: 'The file is empty.',
            }),
          ],
        },
      }),
    ).toMatchObject({ phase: 'refused', code: 'image_empty' });
  });

  it('a refusal without items is worded by its code', () => {
    expect(
      uploadModel.fromUploadResult?.({
        kind: 'refusal',
        status: 503,
        body: { code: 'image_ingest_disabled' },
      }),
    ).toMatchObject({ phase: 'failed', code: 'image_ingest_disabled' });
  });

  it('no answer is a network failure', () => {
    expect(uploadModel.fromUploadResult?.({ kind: 'no_answer' })).toMatchObject({
      phase: 'failed',
      code: 'network',
    });
  });

  it('a status answer is read as a row', () => {
    expect(
      uploadModel.fromStatusResult?.({ kind: 'answer', body: row({ state: 'stored' }) }),
    ).toMatchObject({
      phase: 'stored',
    });
  });

  it.each([400, 401, 403, 404, 499])('a %i on the status read ends the watch', (status) => {
    const view = uploadModel.fromStatusResult?.({
      kind: 'refusal',
      status,
      body: { code: 'image_not_found' },
    });
    expect(view).toMatchObject({ phase: 'failed', code: 'image_not_found' });
    expect(uploadModel.isTerminal?.(view)).toBe(true);
  });

  it.each([
    { kind: 'refusal', status: 500, body: {} },
    { kind: 'refusal', status: 502, body: { code: 'upstream_unavailable' } },
    { kind: 'refusal', status: 503, body: {} },
    { kind: 'no_answer' },
  ])('%j on the status read keeps the watch (null: no change)', (result) => {
    expect(uploadModel.fromStatusResult).toBeInstanceOf(Function);
    expect(uploadModel.fromStatusResult(result)).toBeNull();
  });
});

describe('imageUploadModel: the watch is bounded', () => {
  it('asks again MAX_POLLS times, then stops', () => {
    expect(Number.isInteger(uploadModel.MAX_POLLS)).toBe(true);
    expect(uploadModel.MAX_POLLS).toBeGreaterThan(0);
    for (let attempt = 0; attempt < uploadModel.MAX_POLLS; attempt += 1) {
      expect(uploadModel.pollDelayMs(attempt)).toBeGreaterThan(0);
    }
    expect(uploadModel.pollDelayMs(uploadModel.MAX_POLLS)).toBeNull();
    expect(uploadModel.pollDelayMs(uploadModel.MAX_POLLS + 7)).toBeNull();
  });

  it('never asks faster than once a second, and never speeds up', () => {
    expect(uploadModel.MAX_POLLS).toBeGreaterThan(0);
    let previous = 1000;
    for (let attempt = 0; attempt < uploadModel.MAX_POLLS; attempt += 1) {
      const delay = uploadModel.pollDelayMs(attempt);
      expect(delay).toBeGreaterThanOrEqual(previous);
      previous = delay;
    }
  });

  it('the whole watch equals WATCH_BUDGET_MS (derived, not typed twice)', () => {
    expect(uploadModel.MAX_POLLS).toBeGreaterThan(0);
    let total = 0;
    for (let attempt = 0; attempt < uploadModel.MAX_POLLS; attempt += 1) {
      total += uploadModel.pollDelayMs(attempt);
    }
    expect(uploadModel.WATCH_BUDGET_MS).toBe(total);
  });

  it('ADDENDUM-1 S1: the plan is five reads that back off, 93 s in all', () => {
    expect(uploadModel.POLL_DELAYS_MS).toEqual([3000, 6000, 12000, 24000, 48000]);
    expect(uploadModel.MAX_POLLS).toBe(5);
    expect(uploadModel.WATCH_BUDGET_MS).toBe(93000);
    expect(Array.from({ length: 5 }, (_, attempt) => uploadModel.pollDelayMs?.(attempt))).toEqual([
      3000, 6000, 12000, 24000, 48000,
    ]);
  });

  it('ADDENDUM-1 S1: a full selection, watched to the end, reads at most 100 status rows', () => {
    expect(uploadModel.MAX_SELECTION * uploadModel.MAX_POLLS).toBe(100);
  });

  it.each([-1, 0.5, Number.NaN, '0'])('ADDENDUM-1 S1: pollDelayMs(%p) asks nothing', (attempt) => {
    expect(uploadModel.pollDelayMs).toBeInstanceOf(Function);
    expect(uploadModel.pollDelayMs(attempt)).toBeNull();
  });

  it.each([
    ['rejected_malware', null, 'refused'],
    ['scan_failed', null, 'failed'],
    ['refused', 'image_decode_failed', 'refused'],
    ['failed', 'image_pipeline_unavailable', 'failed'],
  ])(
    'ADDENDUM-1 advisory: a row that ends %s (code %s) keeps its trace id',
    (state, refusal_code, phase) => {
      expect(uploadModel.fromStatus).toBeInstanceOf(Function);
      expect(uploadModel.fromStatus(row({ state, refusal_code }))).toMatchObject({
        phase,
        traceId: 'b'.repeat(32),
      });
    },
  );

  it('a selection is capped at MAX_SELECTION files; the rest is named, never dropped silently', () => {
    expect(uploadModel.MAX_SELECTION).toBe(20);
    const files = Array.from({ length: 23 }, (_, i) => ({ name: `${i}.png` }));
    expect(uploadModel.splitSelection?.(files)).toEqual({ taken: files.slice(0, 20), left: 3 });
    expect(uploadModel.splitSelection?.(files.slice(0, 2))).toEqual({
      taken: files.slice(0, 2),
      left: 0,
    });
  });
});
