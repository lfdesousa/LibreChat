/* IR-1 console upload control: the browser's one data path, the fork API. */
import { useQuery } from '@tanstack/react-query';
import { request, apiBaseUrl } from 'librechat-data-provider';
import type { QueryObserverResult } from '@tanstack/react-query';
import type { DataResult } from '~/components/SidePanel/Memories/ImageUpload/imageUploadModel';

/** The memory server's image id: a lower-case UUID. No `m` flag, so a trailing line feed fails. */
const IMAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const IMAGE_CAPABILITY_QUERY_KEY = 'imageUploadCapability';

export const imageUploadPath = (): string => `${apiBaseUrl()}/api/audittrace/images`;
export const imageCapabilityPath = (): string => `${imageUploadPath()}/capability`;
export const imageStatusPath = (imageId: string): string | null =>
  IMAGE_ID_PATTERN.test(imageId) ? `${imageUploadPath()}/${imageId}` : null;

type Refused = { response?: { status?: unknown; data?: unknown } };

/** An axios failure as a result: an HTTP answer is a refusal, anything else is no answer. */
const failed = (error: unknown): DataResult => {
  const response = (error as Refused | null)?.response;
  return typeof response?.status === 'number'
    ? { kind: 'refusal', status: response.status, body: response.data }
    : { kind: 'no_answer' };
};

export type UploadOptions = {
  /** Whole percent, while the total is known. */
  onProgress?: (percent: number) => void;
  /** Aborting it stops the request; the result is then `no_answer`. */
  signal?: AbortSignal;
};

/** Upload ONE file. Never rejects, not even when aborted. */
export async function uploadImage(
  file: File,
  { onProgress, signal }: UploadOptions = {},
): Promise<DataResult> {
  const form = new FormData();
  form.append('file', file);
  try {
    const body = await request.postMultiPart(imageUploadPath(), form, {
      signal,
      onUploadProgress: (event: { loaded: number; total?: number }) => {
        if (onProgress && typeof event.total === 'number' && event.total > 0) {
          onProgress(Math.min(100, Math.floor((event.loaded / event.total) * 100)));
        }
      },
    });
    return { kind: 'answer', body };
  } catch (error) {
    return failed(error);
  }
}

/** Read one item's row. Never rejects; an id that is not an image id asks nothing. */
export async function fetchImageStatus(imageId: string): Promise<DataResult> {
  const path = imageStatusPath(imageId);
  if (path === null) {
    return { kind: 'refusal', status: 400, body: { code: 'image_request_invalid' } };
  }
  try {
    const response = await request.getResponse(path);
    return { kind: 'answer', body: response.data };
  } catch (error) {
    return failed(error);
  }
}

/** Is the control offered on this console at all. One read, no retry. */
export const useImageUploadCapabilityQuery = (): QueryObserverResult<{ upload?: unknown }> =>
  useQuery<{ upload?: unknown }>(
    [IMAGE_CAPABILITY_QUERY_KEY],
    () => request.get(imageCapabilityPath()) as Promise<{ upload?: unknown }>,
    { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, staleTime: Infinity },
  );
