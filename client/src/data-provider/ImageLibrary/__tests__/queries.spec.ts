/**
 * IR-1 console upload control: the browser's only data path is the fork API.
 *
 * `uploadImage` and `fetchImageStatus` never reject. They resolve one of three shapes:
 *   {kind: 'answer', body}             a 2xx
 *   {kind: 'refusal', status, body}    any other HTTP answer (a 422 item list, a 503 refusal)
 *   {kind: 'no_answer'}                the fork API could not be reached
 */
import { request } from 'librechat-data-provider';

/* eslint-disable @typescript-eslint/no-require-imports */
let lib: any = {};
try {
  lib = require('../queries');
} catch (error) {
  if ((error as { code?: string }).code !== 'MODULE_NOT_FOUND') {
    throw error;
  }
}

const ID = 'fae18535-dc1f-4559-8e61-dbca2e33a613';
const png = () => new File(['x'], 'MARKER-secret-name.png', { type: 'image/png' });

describe('ImageLibrary data path (IR-1 console upload control)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('the paths are the fork API routes, never the BFF or the memory server', () => {
    expect(lib.imageUploadPath?.()).toMatch(/\/api\/audittrace\/images$/);
    expect(lib.imageCapabilityPath?.()).toMatch(/\/api\/audittrace\/images\/capability$/);
    expect(lib.imageStatusPath?.(ID)).toMatch(new RegExp(`/api/audittrace/images/${ID}$`));
    for (const path of [lib.imageUploadPath?.(), lib.imageStatusPath?.(ID)]) {
      expect(path).not.toContain('/console/');
      expect(path).not.toContain('/memory/');
      expect(path).not.toMatch(/^https?:/);
    }
  });

  it.each(['', '..', '../x', 'abc', ID.toUpperCase(), `${ID}/x`, `${ID}\n`])(
    'imageStatusPath(%j) is null, and fetchImageStatus then asks nothing',
    async (id) => {
      const get = jest
        .spyOn(request, 'getResponse')
        .mockResolvedValue({ status: 200, data: {} } as any);
      expect(lib.imageStatusPath?.(id)).toBeNull();
      await expect(lib.fetchImageStatus?.(id)).resolves.toEqual({
        kind: 'refusal',
        status: 400,
        body: { code: 'image_request_invalid' },
      });
      expect(get).not.toHaveBeenCalled();
    },
  );

  it('uploadImage posts ONE part named `file` to the fork route and resolves the body as an answer', async () => {
    const body = { items: [] };
    const post = jest.spyOn(request, 'postMultiPart').mockResolvedValue(body);
    await expect(lib.uploadImage?.(png())).resolves.toEqual({ kind: 'answer', body });
    const [url, form] = post.mock.calls[0];
    expect(url).toMatch(/\/api\/audittrace\/images$/);
    expect([...(form as FormData).keys()]).toEqual(['file']);
  });

  it.each([
    [422, { items: [{ status: 'refused', code: 'image_svg_not_supported' }] }],
    [503, { code: 'image_ingest_disabled' }],
    [413, { code: 'image_request_too_large' }],
  ])(
    'uploadImage resolves a %i as a refusal with its body, it does not throw',
    async (status, data) => {
      jest.spyOn(request, 'postMultiPart').mockRejectedValue({ response: { status, data } });
      await expect(lib.uploadImage?.(png())).resolves.toEqual({
        kind: 'refusal',
        status,
        body: data,
      });
    },
  );

  it('uploadImage resolves no_answer when there was no answer at all', async () => {
    jest.spyOn(request, 'postMultiPart').mockRejectedValue(new Error('Network Error'));
    await expect(lib.uploadImage?.(png())).resolves.toEqual({ kind: 'no_answer' });
  });

  it('uploadImage reports progress in whole percent, 0 to 100', async () => {
    const seen: number[] = [];
    jest.spyOn(request, 'postMultiPart').mockImplementation(async (_url, _form, options: any) => {
      options.onUploadProgress({ loaded: 1, total: 3 });
      options.onUploadProgress({ loaded: 3, total: 3 });
      options.onUploadProgress({ loaded: 5 });
      return { items: [] };
    });
    await lib.uploadImage?.(png(), { onProgress: (percent: number) => seen.push(percent) });
    expect(seen).toEqual([33, 100]);
  });

  it('ADDENDUM-1 B2: uploadImage hands its abort signal to the request', async () => {
    const post = jest.spyOn(request, 'postMultiPart').mockResolvedValue({ items: [] });
    const controller = new AbortController();
    await lib.uploadImage?.(png(), { signal: controller.signal });
    expect((post.mock.calls[0][2] as { signal?: AbortSignal }).signal).toBe(controller.signal);
  });

  it('ADDENDUM-1 B2: an aborted upload resolves no_answer, it does not throw', async () => {
    jest
      .spyOn(request, 'postMultiPart')
      .mockRejectedValue(
        Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' }),
      );
    const controller = new AbortController();
    controller.abort();
    await expect(lib.uploadImage?.(png(), { signal: controller.signal })).resolves.toEqual({
      kind: 'no_answer',
    });
  });

  it('ADDENDUM-1 B2: the second argument is an options object, and may be left out', async () => {
    const post = jest.spyOn(request, 'postMultiPart').mockResolvedValue({ items: [] });
    expect(lib.uploadImage).toHaveLength(1);
    await expect(lib.uploadImage?.(png())).resolves.toEqual({
      kind: 'answer',
      body: { items: [] },
    });
    expect((post.mock.calls[0][2] as { signal?: AbortSignal }).signal).toBeUndefined();
  });

  it('fetchImageStatus resolves the row, and a refusal, without throwing', async () => {
    const row = { image_id: ID, state: 'stored' };
    const get = jest
      .spyOn(request, 'getResponse')
      .mockResolvedValue({ status: 200, data: row } as any);
    await expect(lib.fetchImageStatus?.(ID)).resolves.toEqual({ kind: 'answer', body: row });
    get.mockRejectedValue({ response: { status: 404, data: { code: 'image_not_found' } } });
    await expect(lib.fetchImageStatus?.(ID)).resolves.toEqual({
      kind: 'refusal',
      status: 404,
      body: { code: 'image_not_found' },
    });
    get.mockRejectedValue(new Error('Network Error'));
    await expect(lib.fetchImageStatus?.(ID)).resolves.toEqual({ kind: 'no_answer' });
  });
});
