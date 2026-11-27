import type { components, operations, paths } from '../api/schema';

const uploadPath = '/api/v1/drive/items/upload' satisfies keyof paths;
type UploadQuery = operations['uploadDriveFile']['parameters']['query'];
type Result = components['schemas']['DriveUploadResult'];
export type Collision = Pick<components['schemas']['DriveUploadConflictProblem'], 'existing_name' | 'etag'> & { stale: boolean };
export type CollisionChoice = 'keep_both' | 'replace' | 'skip';
export type UploadAttempt = { key: string; policy?: Exclude<CollisionChoice, 'skip'>; etag?: string };
export type UploadProgress = { bytes: number; bytesPerSecond: number };

export type UploadOutcome =
  | { kind: 'success'; result: Result }
  | { kind: 'collision'; conflict: Collision }
  | { kind: 'error'; detail: string; retryable: boolean; httpStatus?: number; resetSession?: boolean };

export function uploadAttempt(policy?: UploadAttempt['policy'], etag?: string): UploadAttempt {
  // getRandomValues also works for self-hosted Instances served over HTTP.
  const random = crypto.getRandomValues(new Uint8Array(16));
  random[6] = (random[6]! & 15) | 64;
  random[8] = (random[8]! & 63) | 128;
  const hex = Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const key = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  return { key, policy, etag };
}

export function sendUpload(
  file: File, parentID: string | undefined, attempt: UploadAttempt,
  onProgress: (value: UploadProgress) => void, onOutcome: (value: UploadOutcome) => void,
) {
  const query: UploadQuery = { name: file.name, parent_id: parentID, collision: attempt.policy };
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, value);
  }
  const request = new XMLHttpRequest();
  const start = performance.now();
  request.upload.onprogress = (event) => {
    const seconds = (performance.now() - start) / 1000;
    onProgress({ bytes: event.loaded, bytesPerSecond: seconds > 0 ? event.loaded / seconds : 0 });
  };
  request.upload.onload = () => onProgress({ bytes: file.size, bytesPerSecond: 0 });
  request.onload = () => {
    const response = request.response as (Result & components['schemas']['DriveUploadConflictProblem']) | null;
    if ((request.status === 200 || request.status === 201) && response?.id && response.name) {
      onOutcome({ kind: 'success', result: response });
    } else if (response?.code === 'already_exists' || response?.code === 'version_conflict') {
      onOutcome({
        kind: 'collision',
        conflict: { existing_name: response.existing_name, etag: response.etag, stale: response.code === 'version_conflict' },
      });
    } else {
      onOutcome({
        kind: 'error', detail: response?.detail ?? 'The upload could not be confirmed. Try again.',
        httpStatus: request.status,
        retryable: response?.code !== 'drive_partial_mutation' &&
          (request.status < 400 || request.status >= 500 || request.status === 429),
      });
    }
  };
  request.onerror = () => onOutcome({ kind: 'error', detail: 'Connection lost during upload. Try again.', retryable: true });
  request.open('POST', uploadPath + '?' + params.toString());
  request.responseType = 'json';
  request.setRequestHeader('Content-Type', 'application/octet-stream');
  request.setRequestHeader('Idempotency-Key', attempt.key);
  if (attempt.etag) request.setRequestHeader('If-Match', attempt.etag);
  request.send(file);
  return () => {
    request.onload = null;
    request.onerror = null;
    request.upload.onprogress = null;
    request.upload.onload = null;
    request.abort();
  };
}
