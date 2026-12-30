import { useCallback, useEffect, useRef, useState } from 'react';
import { OGDialog, OGDialogTitle, OGDialogContent, OGDialogDescription } from '@librechat/client';
import type { ChangeEvent } from 'react';
import type { ItemView } from './imageUploadModel';
import {
  MAX_SELECTION,
  pollDelayMs,
  isTerminal,
  queuedView,
  checkingView,
  uploadingView,
  splitSelection,
  watchStoppedView,
  fromUploadResult,
  fromStatusResult,
} from './imageUploadModel';
import { uploadImage, fetchImageStatus } from '~/data-provider/ImageLibrary';
import { useLocalize } from '~/hooks';

type ImageUploadDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

type Row = { key: number; name: string; file: File; view: ItemView; percent: number | null };

/** Uploads that may run at once; the rest wait their turn. */
const MAX_PARALLEL_UPLOADS = 2;

/**
 * "Upload images": one row per chosen file, each sent in its own request and watched until the
 * memory server settles it. Renders, never stores: unmounting forgets the rows (the images
 * themselves stay in the library), stops every watch and aborts every upload still running.
 */
export default function ImageUploadDialog({ open, onOpenChange }: ImageUploadDialogProps) {
  const localize = useLocalize();
  const [rows, setRows] = useState<Row[]>([]);
  const [left, setLeft] = useState(0);
  const rowsRef = useRef<Row[]>([]);
  const nextKey = useRef(0);
  const alive = useRef(true);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const uploads = useRef(new Set<AbortController>());

  useEffect(() => {
    alive.current = true;
    const pending = timers.current;
    const running = uploads.current;
    return () => {
      alive.current = false;
      pending.forEach((timer) => clearTimeout(timer));
      pending.clear();
      running.forEach((controller) => controller.abort());
      running.clear();
    };
  }, []);

  const commit = useCallback((next: Row[]) => {
    rowsRef.current = next;
    setRows(next);
  }, []);

  const patch = useCallback(
    (key: number, change: Partial<Row>) => {
      commit(rowsRef.current.map((row) => (row.key === key ? { ...row, ...change } : row)));
    },
    [commit],
  );

  /** The automatic watch: a bounded plan of status reads, then it stops. */
  const watch = useCallback(
    (key: number, attempt: number) => {
      const current = rowsRef.current.find((row) => row.key === key);
      const imageId = current?.view.imageId;
      if (!current || imageId == null) {
        return;
      }
      const delay = pollDelayMs(attempt);
      if (delay === null) {
        patch(key, { view: watchStoppedView(current.view) });
        return;
      }
      const timer = setTimeout(async () => {
        timers.current.delete(timer);
        const next = fromStatusResult(await fetchImageStatus(imageId));
        if (!alive.current) {
          return;
        }
        if (next !== null) {
          patch(key, { view: next });
        }
        if (next === null || !isTerminal(next)) {
          watch(key, attempt + 1);
        }
      }, delay);
      timers.current.add(timer);
    },
    [patch],
  );

  /** "Check again": a person's act, so exactly ONE read; it never restarts the watch. */
  const checkAgain = async ({ key, view }: Row) => {
    const { imageId } = view;
    if (imageId === null) {
      return;
    }
    patch(key, { view: checkingView(view) });
    const next = fromStatusResult(await fetchImageStatus(imageId));
    patch(key, { view: isTerminal(next) ? (next as ItemView) : watchStoppedView(next ?? view) });
  };

  const pump = useCallback(() => {
    const running = rowsRef.current.filter((row) => row.view.phase === 'uploading').length;
    const waiting = rowsRef.current.filter((row) => row.view.phase === 'queued');
    for (const row of waiting.slice(0, Math.max(0, MAX_PARALLEL_UPLOADS - running))) {
      patch(row.key, { view: uploadingView(), percent: 0 });
      const controller = new AbortController();
      uploads.current.add(controller);
      void uploadImage(row.file, {
        onProgress: (percent) => alive.current && patch(row.key, { percent }),
        signal: controller.signal,
      }).then((result) => {
        uploads.current.delete(controller);
        if (!alive.current) {
          return;
        }
        const view = fromUploadResult(result);
        patch(row.key, { view, percent: null });
        if (view.phase === 'checking') {
          watch(row.key, 0);
        }
        pump();
      });
    }
  }, [patch, watch]);

  const onChoose = (event: ChangeEvent<HTMLInputElement>) => {
    const { taken, left: notTaken } = splitSelection(Array.from(event.target.files ?? []));
    setLeft(notTaken);
    const added = taken.map((file) => {
      nextKey.current += 1;
      return { key: nextKey.current, name: file.name, file, view: queuedView(), percent: null };
    });
    commit([...rowsRef.current, ...added]);
    event.target.value = '';
    pump();
  };

  const sentence = (view: ItemView): string =>
    view.serverMessage ?? localize(view.messageKey, { 0: view.code ?? '' });

  const stateLabel = ({ view, percent }: Row): string | null => {
    if (view.phase === 'uploading' && percent !== null) {
      return localize('com_image_upload_progress', { 0: percent });
    }
    const hasSentence =
      view.phase === 'refused' || view.phase === 'failed' || view.phase === 'watch_stopped';
    return hasSentence ? null : localize(view.messageKey);
  };

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <OGDialogContent className="max-h-[85vh] w-11/12 max-w-xl overflow-y-auto rounded-2xl">
        <OGDialogTitle className="text-base font-semibold leading-6 text-text-primary">
          {localize('com_image_upload_title')}
        </OGDialogTitle>
        <OGDialogDescription className="text-sm text-text-secondary">
          {localize('com_image_upload_description')}
        </OGDialogDescription>
        <label className="mt-2 block text-sm text-text-primary">
          <span className="mb-1 block">{localize('com_image_upload_choose')}</span>
          <input
            type="file"
            multiple
            accept="image/*"
            data-testid="image-upload-input"
            onChange={onChoose}
          />
        </label>
        <p className="text-xs text-text-secondary">{localize('com_image_upload_formats')}</p>
        {left > 0 && (
          <p
            role="status"
            data-testid="image-upload-overflow"
            className="text-sm text-text-primary"
          >
            {localize('com_image_upload_overflow', { count: left, max: MAX_SELECTION })}
          </p>
        )}
        <ul aria-live="polite" className="mt-2 space-y-2">
          {rows.map((row) => {
            const { view } = row;
            const label = stateLabel(row);
            return (
              <li
                key={row.key}
                data-testid="image-upload-item"
                data-phase={view.phase}
                className="rounded-lg border border-border-light p-2 text-sm"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-text-primary">{row.name}</span>
                  <span className="shrink-0 text-text-secondary">{label}</span>
                </div>
                {label === null && (
                  <p data-testid="image-upload-item-message" className="mt-1 text-text-primary">
                    {sentence(view)}
                  </p>
                )}
                {view.phase === 'watch_stopped' && (
                  <button
                    type="button"
                    data-testid="image-upload-check-again"
                    className="mt-1 underline"
                    onClick={() => void checkAgain(row)}
                  >
                    {localize('com_image_upload_check_again')}
                  </button>
                )}
                {view.traceId !== null && (
                  <p
                    data-testid="image-upload-item-trace"
                    className="mt-1 text-xs text-text-secondary"
                  >
                    {localize('com_image_upload_trace', { 0: view.traceId })}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </OGDialogContent>
    </OGDialog>
  );
}
