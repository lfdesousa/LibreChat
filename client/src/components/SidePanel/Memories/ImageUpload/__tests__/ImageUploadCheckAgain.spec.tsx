/**
 * IR-1 console upload control: "Check again" is one read per click.
 *
 * After the automatic watch stops, a click reads the row once. It never restarts the watch: a row
 * that is still pending, or a read that fails, goes back to "stopped watching".
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MAX_POLLS, WATCH_BUDGET_MS } from '../imageUploadModel';
import ImageUploadDialog from '../ImageUploadDialog';

const mockUploadImage = jest.fn();
const mockFetchImageStatus = jest.fn();
jest.mock('~/data-provider/ImageLibrary', () => ({
  uploadImage: (...args: unknown[]) => mockUploadImage(...args),
  fetchImageStatus: (...args: unknown[]) => mockFetchImageStatus(...args),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const ID = 'fae18535-dc1f-4559-8e61-dbca2e33a613';
const TRACE = '071686d81cb9d9690c0f7e18173ae779';
const pending = {
  kind: 'answer',
  body: { image_id: ID, state: 'pending_scan', refusal_code: null, trace_id: TRACE },
};
const accepted = {
  kind: 'answer',
  body: { items: [{ image_id: ID, status: 'pending_scan', code: null, message: null }] },
};

const tick = async (ms: number) => {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
};
const phase = () => screen.getByTestId('image-upload-item').getAttribute('data-phase');
const clickCheckAgain = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('image-upload-check-again'));
  });
};

/** One accepted file, watched until the automatic plan runs out. */
const stoppedWatch = async () => {
  mockUploadImage.mockResolvedValue(accepted);
  mockFetchImageStatus.mockResolvedValue(pending);
  render(<ImageUploadDialog open onOpenChange={jest.fn()} />);
  await act(async () => {
    fireEvent.change(screen.getByTestId('image-upload-input'), {
      target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] },
    });
  });
  await tick(WATCH_BUDGET_MS);
  expect(phase()).toBe('watch_stopped');
  expect(mockFetchImageStatus).toHaveBeenCalledTimes(MAX_POLLS);
};

describe('ImageUploadDialog: "Check again"', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockUploadImage.mockReset();
    mockFetchImageStatus.mockReset();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ['the row is still pending', pending],
    ['the read gets a 502', { kind: 'refusal', status: 502, body: {} }],
    ['the read gets no answer', { kind: 'no_answer' }],
  ])(
    'reads exactly once per click and stops again when %s, however long we wait',
    async (_label, result) => {
      await stoppedWatch();
      mockFetchImageStatus.mockResolvedValue(result);
      await clickCheckAgain();
      await tick(10 * WATCH_BUDGET_MS);
      expect(mockFetchImageStatus).toHaveBeenCalledTimes(MAX_POLLS + 1);
      expect(phase()).toBe('watch_stopped');
      expect(screen.getByTestId('image-upload-item-trace')).toBeInTheDocument();
      await clickCheckAgain();
      await tick(10 * WATCH_BUDGET_MS);
      expect(mockFetchImageStatus).toHaveBeenCalledTimes(MAX_POLLS + 2);
    },
  );

  it('offers no second click while the read is running', async () => {
    await stoppedWatch();
    mockFetchImageStatus.mockReturnValue(new Promise(() => undefined));
    await clickCheckAgain();
    expect(phase()).toBe('checking');
    expect(screen.queryByTestId('image-upload-check-again')).not.toBeInTheDocument();
  });

  it('a final row ends the file: no further read and no button', async () => {
    await stoppedWatch();
    mockFetchImageStatus.mockResolvedValue({
      kind: 'answer',
      body: { image_id: ID, state: 'stored', trace_id: TRACE },
    });
    await clickCheckAgain();
    await tick(10 * WATCH_BUDGET_MS);
    expect(phase()).toBe('stored');
    expect(mockFetchImageStatus).toHaveBeenCalledTimes(MAX_POLLS + 1);
    expect(screen.queryByTestId('image-upload-check-again')).not.toBeInTheDocument();
  });
});
