import type { components, paths } from '../api/schema';
import type { UploadAttempt, UploadOutcome, UploadProgress } from './upload-request';

const tusUploadsPath = '/api/v1/uploads' satisfies keyof paths;
const tusVersion = '1.0.0';
const tusPatchContentType = 'application/offset+octet-stream';
const tusItemIDHeader = 'X-Outpost-Item-Id';

type ProblemPayload = components['schemas']['DriveUploadConflictProblem'];
type DriveItem = components['schemas']['Item'];
type Result = components['schemas']['DriveUploadResult'];

export function encodeTusMetadata(entries: Record<string, string | undefined>): string {
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === '') continue;
    pairs.push(key + ' ' + toBase64UTF8(value));
  }
  return pairs.join(',');
}

function toBase64UTF8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function parseNonNegativeInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function resolveSameOriginPath(location: string | null): string | undefined {
  if (!location) return undefined;
  try {
    const resolved = new URL(location, window.location.origin);
    if (resolved.origin !== window.location.origin) return undefined;
    return resolved.pathname;
  } catch {
    return undefined;
  }
}

async function readProblem(response: Response): Promise<ProblemPayload | null> {
  try {
    return (await response.json()) as ProblemPayload;
  } catch {
    return null;
  }
}

function outcomeFromProblem(status: number, problem: ProblemPayload | null): UploadOutcome {
  if (problem?.code === 'already_exists' || problem?.code === 'version_conflict') {
    return {
      kind: 'collision',
      conflict: {
        existing_name: problem.existing_name,
        etag: problem.etag,
        stale: problem.code === 'version_conflict',
      },
    };
  }
  return {
    kind: 'error',
    detail: problem?.detail ?? 'The upload could not be confirmed. Try again.',
    httpStatus: status,
    retryable:
      problem?.code !== 'drive_partial_mutation' &&
      (status < 400 || status >= 500 || status === 429),
  };
}

export function terminateTusUpload(url: string) {
  void fetch(url, {
    method: 'DELETE',
    headers: { 'Tus-Resumable': tusVersion },
    credentials: 'same-origin',
  }).catch(() => {});
}

export type TusUploadOptions = {
  file: File;
  parentID?: string;
  attempt: UploadAttempt;
  chunkBytes: number;
  initialURL?: string;
  initialOffset?: number;
  onSession: (url: string, offset: number) => void;
  onProgress: (value: UploadProgress) => void;
  onOutcome: (value: UploadOutcome) => void;
};

export function sendTusUpload(options: TusUploadOptions): () => void {
  const { file, parentID, attempt, onSession, onProgress, onOutcome } = options;
  const chunkBytes = Math.max(1, options.chunkBytes);
  let aborted = false;
  const controller = new AbortController();
  let activeXHR: XMLHttpRequest | undefined;

  const finish = (outcome: UploadOutcome) => {
    if (!aborted) onOutcome(outcome);
  };

  async function headOffset(
    url: string,
  ): Promise<
    | { ok: true; offset: number; itemID: string | null; etag: string | null }
    | { ok: false; outcome: UploadOutcome }
  > {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'HEAD',
        headers: { 'Tus-Resumable': tusVersion },
        credentials: 'same-origin',
        signal: controller.signal,
      });
    } catch {
      return {
        ok: false,
        outcome: {
          kind: 'error',
          detail: 'Connection lost while checking upload progress. Try again.',
          retryable: true,
        },
      };
    }
    if (response.status === 404 || response.status === 410) {
      return {
        ok: false,
        outcome: {
          kind: 'error',
          detail: 'This upload session expired. Retry to start a new upload.',
          retryable: true,
          resetSession: true,
        },
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        outcome: {
          kind: 'error',
          detail: 'Could not recover the saved upload offset. Try again.',
          retryable: response.status >= 500 || response.status === 429,
        },
      };
    }
    const offset = parseNonNegativeInt(response.headers.get('Upload-Offset'));
    if (offset === undefined || offset > file.size) {
      return {
        ok: false,
        outcome: {
          kind: 'error',
          detail: 'The server returned an invalid upload offset.',
          retryable: false,
        },
      };
    }
    return {
      ok: true,
      offset,
      itemID: response.headers.get(tusItemIDHeader),
      etag: response.headers.get('ETag'),
    };
  }

  function patchChunk(
    url: string,
    offset: number,
    chunk: Blob,
    resumeStart: number,
    resumeBaseBytes: number,
  ): Promise<{
    status: number;
    offsetHeader: string | null;
    etagHeader: string | null;
    itemIDHeader: string | null;
    body: ProblemPayload | null;
    networkError?: boolean;
  }> {
    return new Promise((resolve) => {
      const request = new XMLHttpRequest();
      activeXHR = request;
      request.upload.onprogress = (event) => {
        if (aborted) return;
        const loaded = Math.min(chunk.size, event.loaded);
        const bytes = Math.min(file.size, offset + loaded);
        const seconds = (performance.now() - resumeStart) / 1000;
        const rate = seconds > 0 ? Math.max(0, bytes - resumeBaseBytes) / seconds : 0;
        onProgress({ bytes, bytesPerSecond: rate });
      };
      request.onload = () => {
        activeXHR = undefined;
        resolve({
          status: request.status,
          offsetHeader: request.getResponseHeader('Upload-Offset'),
          etagHeader: request.getResponseHeader('ETag'),
          itemIDHeader: request.getResponseHeader(tusItemIDHeader),
          body: request.response as ProblemPayload | null,
        });
      };
      request.onerror = () => {
        activeXHR = undefined;
        resolve({
          status: 0,
          offsetHeader: null,
          etagHeader: null,
          itemIDHeader: null,
          body: null,
          networkError: true,
        });
      };
      request.open('PATCH', url);
      request.responseType = 'json';
      request.setRequestHeader('Tus-Resumable', tusVersion);
      request.setRequestHeader('Content-Type', tusPatchContentType);
      request.setRequestHeader('Upload-Offset', String(offset));
      request.send(chunk);
    });
  }

  async function resolveCommittedResult(
    itemID: string | null,
    etag: string | null,
  ): Promise<Result> {
    if (itemID) {
      try {
        const response = await fetch('/api/v1/drive/items/' + encodeURIComponent(itemID), {
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (response.ok) {
          const item = (await response.json()) as DriveItem;
          return { ...item, etag: etag ?? '' };
        }
      } catch {
        // Fall back to known file details if the follow-up lookup fails after commit.
      }
    }
    return {
      id: itemID ?? '',
      name: file.name,
      kind: 'file',
      path: file.name,
      size_bytes: file.size,
      modified_at: new Date().toISOString(),
      starred: false,
      hidden: file.name.startsWith('.'),
      etag: etag ?? '',
    };
  }

  async function run() {
    let url = options.initialURL;
    let offset = options.initialOffset ?? 0;
    let needsHead = Boolean(url);

    if (!url) {
      const headers: Record<string, string> = {
        'Tus-Resumable': tusVersion,
        'Upload-Length': String(file.size),
        'Upload-Metadata': encodeTusMetadata({
          filename: file.name,
          parent_id: parentID,
          collision: attempt.policy,
        }),
        'Idempotency-Key': attempt.key,
      };
      if (attempt.etag) headers['If-Match'] = attempt.etag;

      let response: Response;
      try {
        response = await fetch(tusUploadsPath, {
          method: 'POST',
          headers,
          credentials: 'same-origin',
          signal: controller.signal,
        });
      } catch {
        finish({
          kind: 'error',
          detail: 'Connection lost while starting the upload. Try again.',
          retryable: true,
        });
        return;
      }
      if (aborted) return;

      if (response.status !== 201) {
        const problem = await readProblem(response);
        finish(outcomeFromProblem(response.status, problem));
        return;
      }
      const resolved = resolveSameOriginPath(response.headers.get('Location'));
      if (!resolved) {
        finish({
          kind: 'error',
          detail: 'The server did not return a valid upload location.',
          retryable: false,
        });
        return;
      }
      url = resolved;
      const reportedOffset = parseNonNegativeInt(response.headers.get('Upload-Offset'));
      if (reportedOffset === undefined) {
        // Idempotent replay of an existing session: recover live offset via HEAD.
        needsHead = true;
      } else {
        offset = reportedOffset;
        onSession(url, offset);
        onProgress({ bytes: offset, bytesPerSecond: 0 });
      }
    }

    if (needsHead) {
      const recovered = await headOffset(url);
      if (aborted) return;
      if (!recovered.ok) {
        finish(recovered.outcome);
        return;
      }
      offset = recovered.offset;
      onSession(url, offset);
      onProgress({ bytes: offset, bytesPerSecond: 0 });
      if (offset >= file.size && recovered.itemID) {
        const result = await resolveCommittedResult(recovered.itemID, recovered.etag);
        if (aborted) return;
        finish({ kind: 'success', result });
        return;
      }
    }

    const resumeStart = performance.now();
    const resumeBaseBytes = offset;
    let offsetRetries = 0;

    while (!aborted) {
      const end = Math.min(file.size, offset + chunkBytes);
      const chunk = file.slice(offset, end);
      const patched = await patchChunk(url, offset, chunk, resumeStart, resumeBaseBytes);
      if (aborted) return;

      if (patched.networkError) {
        finish({
          kind: 'error',
          detail: 'Connection lost during upload. Retry to resume from the saved offset.',
          retryable: true,
        });
        return;
      }

      if (patched.status === 204) {
        const nextOffset = parseNonNegativeInt(patched.offsetHeader) ?? end;
        offset = nextOffset;
        offsetRetries = 0;
        onSession(url, offset);
        const seconds = (performance.now() - resumeStart) / 1000;
        const rate = seconds > 0 ? Math.max(0, offset - resumeBaseBytes) / seconds : 0;
        onProgress({ bytes: offset, bytesPerSecond: rate });

        if (offset >= file.size) {
          const result = await resolveCommittedResult(patched.itemIDHeader, patched.etagHeader);
          if (aborted) return;
          finish({ kind: 'success', result });
          return;
        }
        continue;
      }

      if (
        patched.status === 409 &&
        patched.body?.code === 'upload_offset_mismatch' &&
        offsetRetries < 2
      ) {
        offsetRetries++;
        const recovered = await headOffset(url);
        if (aborted) return;
        if (!recovered.ok) {
          finish(recovered.outcome);
          return;
        }
        offset = recovered.offset;
        onSession(url, offset);
        onProgress({ bytes: offset, bytesPerSecond: 0 });
        if (offset >= file.size && recovered.itemID) {
          const result = await resolveCommittedResult(recovered.itemID, recovered.etag);
          if (aborted) return;
          finish({ kind: 'success', result });
          return;
        }
        continue;
      }

      if (patched.status === 404 || patched.status === 410) {
        finish({
          kind: 'error',
          detail: 'This upload session expired. Retry to start a new upload.',
          retryable: true,
          resetSession: true,
        });
        return;
      }

      finish(outcomeFromProblem(patched.status, patched.body));
      return;
    }
  }

  void run();

  return () => {
    aborted = true;
    controller.abort();
    if (activeXHR) {
      activeXHR.onload = null;
      activeXHR.onerror = null;
      activeXHR.upload.onprogress = null;
      activeXHR.abort();
      activeXHR = undefined;
    }
  };
}
