/**
 * IR-1 console upload control: the dialog, one row per file, watched until terminal.
 *
 * The data path is mocked at `~/data-provider/ImageLibrary`; the model is real. Time is jest's:
 * no test waits on the wall clock. Contract of the markup (the builder keeps these ids):
 *   image-upload-input            the <input type="file" multiple>
 *   image-upload-item             one per file, with data-phase = the model phase
 *   image-upload-item-message     the sentence of a refused or failed row
 *   image-upload-item-trace       the trace id of a row that has one
 *   image-upload-check-again      on a row whose watch stopped
 *   image-upload-overflow         the "N files were not taken" line
 */
import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

/* eslint-disable @typescript-eslint/no-require-imports */
const mockUploadImage = jest.fn();
const mockFetchImageStatus = jest.fn();
/**
 * Relative: `~/data-provider/ImageLibrary` is this file. NOT `virtual`: jest caches a module id per
 * (importer, specifier) across test files of one worker, so a virtual mock here and a plain one
 * elsewhere made these tests pass or fail by file order.
 */
jest.mock('../../../../../data-provider/ImageLibrary', () => ({
  uploadImage: (...args: unknown[]) => mockUploadImage(...args),
  fetchImageStatus: (...args: unknown[]) => mockFetchImageStatus(...args),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}));

const loadDefault = (name: string): any => {
  try {
    return require(name).default ?? null;
  } catch (error) {
    if ((error as { code?: string }).code !== 'MODULE_NOT_FOUND') {
      throw error;
    }
    return null;
  }
};
const ImageUploadDialog = loadDefault('../ImageUploadDialog');
let uploadModel: any = {};
try {
  uploadModel = require('../imageUploadModel');
} catch {
  uploadModel = {};
}

const ID_A = 'fae18535-dc1f-4559-8e61-dbca2e33a613';
const ID_B = 'ea41c81d-66ad-4278-b112-f33d767a9c9f';
const TRACE = '071686d81cb9d9690c0f7e18173ae779';
const file = (name: string, type = 'image/png') => new File(['x'], name, { type });
const accepted = (imageId: string) => ({
  kind: 'answer',
  body: {
    items: [
      {
        index: 0,
        image_id: imageId,
        status: 'pending_scan',
        tier: 'private',
        sha256_original: 'a'.repeat(64),
        code: null,
        message: null,
      },
    ],
  },
});
const refusedSvg = {
  kind: 'refusal',
  status: 422,
  body: {
    items: [
      {
        index: 0,
        image_id: null,
        status: 'refused',
        tier: 'private',
        sha256_original: 'b'.repeat(64),
        code: 'image_svg_not_supported',
        message: 'SVG files are not supported: export to PNG.',
      },
    ],
  },
};
const statusRow = (state: string, over: Record<string, unknown> = {}) => ({
  kind: 'answer',
  body: {
    image_id: ID_A,
    state,
    refusal_code: null,
    tier: 'private',
    trace_id: TRACE,
    warnings: [],
    ...over,
  },
});

const renderDialog = () => {
  expect(ImageUploadDialog).not.toBeNull();
  return render(<ImageUploadDialog open onOpenChange={jest.fn()} />);
};
const choose = async (...files: File[]) => {
  await act(async () => {
    fireEvent.change(screen.getByTestId('image-upload-input'), { target: { files } });
  });
};
/** Let resolved promises settle, then run the timers that became due. */
const tick = async (ms: number) => {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
};
const rows = () => screen.getAllByTestId('image-upload-item');
const phases = () => rows().map((row) => row.getAttribute('data-phase'));

describe('ImageUploadDialog (IR-1 console upload control)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockUploadImage.mockReset();
    mockFetchImageStatus.mockReset();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('uploads each chosen file in its own request, and shows one row per file with its name', async () => {
    mockUploadImage.mockResolvedValue(refusedSvg);
    renderDialog();
    await choose(file('one.svg', 'image/svg+xml'), file('two.svg', 'image/svg+xml'));
    await tick(0);
    expect(mockUploadImage).toHaveBeenCalledTimes(2);
    expect(mockUploadImage.mock.calls.map(([sent]) => sent.name)).toEqual(['one.svg', 'two.svg']);
    expect(rows()).toHaveLength(2);
    expect(within(rows()[0]).getByText('one.svg')).toBeInTheDocument();
  });

  it('a refused file shows the server sentence and is never watched', async () => {
    mockUploadImage.mockResolvedValue(refusedSvg);
    renderDialog();
    await choose(file('one.svg', 'image/svg+xml'));
    await tick(uploadModel.WATCH_BUDGET_MS ?? 600000);
    expect(phases()).toEqual(['refused']);
    expect(screen.getByTestId('image-upload-item-message')).toHaveTextContent(
      'SVG files are not supported: export to PNG.',
    );
    expect(mockFetchImageStatus).not.toHaveBeenCalled();
  });

  it('an accepted file is watched until it is stored, then the watch stops and the trace id shows', async () => {
    mockUploadImage.mockResolvedValue(accepted(ID_A));
    mockFetchImageStatus
      .mockResolvedValueOnce(statusRow('pending_scan'))
      .mockResolvedValueOnce(statusRow('stored'));
    renderDialog();
    await choose(file('one.png'));
    await tick(0);
    expect(phases()).toEqual(['checking']);
    await tick(uploadModel.pollDelayMs?.(0) ?? 0);
    expect(phases()).toEqual(['checking']);
    await tick(uploadModel.pollDelayMs?.(1) ?? 0);
    expect(phases()).toEqual(['stored']);
    expect(mockFetchImageStatus.mock.calls.map(([id]) => id)).toEqual([ID_A, ID_A]);
    expect(screen.getByTestId('image-upload-item-trace')).toHaveTextContent(TRACE);
    await tick(uploadModel.WATCH_BUDGET_MS ?? 600000);
    expect(mockFetchImageStatus).toHaveBeenCalledTimes(2);
  });

  it('a file the scan rejects ends as refused with the malware sentence', async () => {
    mockUploadImage.mockResolvedValue(accepted(ID_A));
    mockFetchImageStatus.mockResolvedValue(statusRow('rejected_malware'));
    renderDialog();
    await choose(file('one.png'));
    await tick(uploadModel.pollDelayMs?.(0) ?? 0);
    expect(phases()).toEqual(['refused']);
    expect(screen.getByTestId('image-upload-item-message')).toHaveTextContent(
      'com_image_upload_state_rejected_malware',
    );
  });

  it('a refused request shows the sentence of its code (upload switched off)', async () => {
    mockUploadImage.mockResolvedValue({
      kind: 'refusal',
      status: 503,
      body: {
        code: 'image_ingest_disabled',
        message: 'Image upload is not enabled on this deployment.',
      },
    });
    renderDialog();
    await choose(file('one.png'));
    await tick(0);
    expect(phases()).toEqual(['failed']);
    expect(screen.getByTestId('image-upload-item-message')).toHaveTextContent(
      'Image upload is not enabled on this deployment.',
    );
  });

  it('an unknown code shows the unknown sentence with the code, never a blank row', async () => {
    mockUploadImage.mockResolvedValue({
      kind: 'refusal',
      status: 500,
      body: { code: 'something_new' },
    });
    renderDialog();
    await choose(file('one.png'));
    await tick(0);
    expect(screen.getByTestId('image-upload-item-message')).toHaveTextContent(
      'com_image_upload_code_unknown',
    );
  });

  it('the watch is bounded: after MAX_POLLS it stops and offers "check again", which asks once more', async () => {
    mockUploadImage.mockResolvedValue(accepted(ID_A));
    mockFetchImageStatus.mockResolvedValue(statusRow('pending_scan'));
    renderDialog();
    await choose(file('one.png'));
    await tick((uploadModel.WATCH_BUDGET_MS ?? 0) + 60000);
    expect(uploadModel.MAX_POLLS).toBeGreaterThan(0);
    expect(mockFetchImageStatus).toHaveBeenCalledTimes(uploadModel.MAX_POLLS);
    expect(phases()).toEqual(['watch_stopped']);
    mockFetchImageStatus.mockResolvedValue(statusRow('stored'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('image-upload-check-again'));
    });
    await tick(0);
    expect(phases()).toEqual(['stored']);
  });

  it('a status read that fails (502, then no answer) does not end the watch; the row stays "checking"', async () => {
    mockUploadImage.mockResolvedValue(accepted(ID_A));
    mockFetchImageStatus
      .mockResolvedValueOnce({
        kind: 'refusal',
        status: 502,
        body: { code: 'upstream_unavailable' },
      })
      .mockResolvedValueOnce({ kind: 'no_answer' })
      .mockResolvedValueOnce(statusRow('stored'));
    renderDialog();
    await choose(file('one.png'));
    await tick(uploadModel.pollDelayMs?.(0) ?? 0);
    expect(phases()).toEqual(['checking']);
    await tick(uploadModel.pollDelayMs?.(1) ?? 0);
    expect(phases()).toEqual(['checking']);
    await tick(uploadModel.pollDelayMs?.(2) ?? 0);
    expect(phases()).toEqual(['stored']);
  });

  it('a status read answering 404 ends the watch as image_not_found', async () => {
    mockUploadImage.mockResolvedValue(accepted(ID_A));
    mockFetchImageStatus.mockResolvedValue({
      kind: 'refusal',
      status: 404,
      body: { code: 'image_not_found' },
    });
    renderDialog();
    await choose(file('one.png'));
    await tick(uploadModel.pollDelayMs?.(0) ?? 0);
    expect(phases()).toEqual(['failed']);
    expect(screen.getByTestId('image-upload-item-message')).toHaveTextContent(
      'com_image_upload_code_image_not_found',
    );
  });

  it('closing the dialog stops every watch (no status read after unmount)', async () => {
    mockUploadImage.mockResolvedValue(accepted(ID_A));
    mockFetchImageStatus.mockResolvedValue(statusRow('pending_scan'));
    const view = renderDialog();
    await choose(file('one.png'));
    await tick(uploadModel.pollDelayMs?.(0) ?? 0);
    const before = mockFetchImageStatus.mock.calls.length;
    expect(before).toBeGreaterThan(0);
    view.unmount();
    await tick(uploadModel.WATCH_BUDGET_MS ?? 600000);
    expect(mockFetchImageStatus).toHaveBeenCalledTimes(before);
  });

  it('ADDENDUM-1 B2: each upload gets its own abort signal and a progress callback, in one options object', async () => {
    mockUploadImage.mockResolvedValue(refusedSvg);
    renderDialog();
    await choose(file('1.png'), file('2.png'));
    await tick(0);
    const options = mockUploadImage.mock.calls.map(([, given]) => given);
    expect(options).toHaveLength(2);
    for (const given of options) {
      expect(given.signal).toBeInstanceOf(AbortSignal);
      expect(typeof given.onProgress).toBe('function');
    }
    expect(options[0].signal).not.toBe(options[1].signal);
  });

  it('ADDENDUM-1 B2: closing the dialog aborts the uploads still running, and only those', async () => {
    const pending: Array<(value: unknown) => void> = [];
    mockUploadImage.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const view = renderDialog();
    await choose(file('1.png'), file('2.png'));
    await tick(0);
    const signals = mockUploadImage.mock.calls.map(([, given]) => given.signal as AbortSignal);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
    await act(async () => {
      pending[0](refusedSvg);
    });
    await tick(0);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
    view.unmount();
    expect(signals.map((signal) => signal.aborted)).toEqual([false, true]);
  });

  it('ADDENDUM-1 B2: a file still queued when the dialog closes is never sent', async () => {
    const pending: Array<(value: unknown) => void> = [];
    mockUploadImage.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const view = renderDialog();
    await choose(file('1.png'), file('2.png'), file('3.png'));
    await tick(0);
    view.unmount();
    await act(async () => {
      pending.forEach((resolve) => resolve({ kind: 'no_answer' }));
    });
    await tick(0);
    expect(mockUploadImage).toHaveBeenCalledTimes(2);
  });

  it('ADDENDUM-1 B2: progress reaches the row through the options callback', async () => {
    let report: (percent: number) => void = () => undefined;
    mockUploadImage.mockImplementation((_file, given) => {
      report = given.onProgress;
      return new Promise(() => undefined);
    });
    renderDialog();
    await choose(file('1.png'));
    await tick(0);
    await act(async () => {
      report(42);
    });
    expect(rows()[0]).toHaveTextContent('com_image_upload_progress {"0":42}');
  });

  it('ADDENDUM-1 advisory: a file refused after the scan still shows its trace id', async () => {
    mockUploadImage.mockResolvedValue(accepted(ID_A));
    mockFetchImageStatus.mockResolvedValue(statusRow('rejected_malware'));
    renderDialog();
    await choose(file('one.png'));
    await tick(uploadModel.pollDelayMs?.(0) ?? 0);
    expect(phases()).toEqual(['refused']);
    expect(screen.getByTestId('image-upload-item-trace')).toHaveTextContent(TRACE);
  });

  it('at most two uploads run at once; the third starts when one answers', async () => {
    const pending: Array<(value: unknown) => void> = [];
    mockUploadImage.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    renderDialog();
    await choose(file('1.png'), file('2.png'), file('3.png'));
    await tick(0);
    expect(mockUploadImage).toHaveBeenCalledTimes(2);
    expect(phases()).toEqual(['uploading', 'uploading', 'queued']);
    await act(async () => {
      pending[0](refusedSvg);
    });
    await tick(0);
    expect(mockUploadImage).toHaveBeenCalledTimes(3);
  });

  it('files over MAX_SELECTION are named as not taken, never dropped silently', async () => {
    mockUploadImage.mockResolvedValue(refusedSvg);
    renderDialog();
    await choose(...Array.from({ length: 22 }, (_, i) => file(`${i}.png`)));
    await tick(0);
    expect(rows()).toHaveLength(20);
    expect(screen.getByTestId('image-upload-overflow')).toHaveTextContent('"count":2');
  });

  it('two accepted files are watched by their own ids', async () => {
    mockUploadImage.mockResolvedValueOnce(accepted(ID_A)).mockResolvedValueOnce(accepted(ID_B));
    mockFetchImageStatus.mockImplementation(async (id: string) =>
      statusRow(id === ID_A ? 'stored' : 'refused', {
        image_id: id,
        refusal_code: id === ID_A ? null : 'image_decode_failed',
      }),
    );
    renderDialog();
    await choose(file('a.png'), file('b.png'));
    await tick(uploadModel.pollDelayMs?.(0) ?? 0);
    expect(phases()).toEqual(['stored', 'refused']);
    expect(mockFetchImageStatus.mock.calls.map(([id]) => id).sort()).toEqual([ID_B, ID_A].sort());
  });
});
