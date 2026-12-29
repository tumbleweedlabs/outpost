import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeTusMetadata, sendTusUpload } from './tus-upload';
import type { UploadOutcome } from './upload-request';

describe('encodeTusMetadata', () => {
  it('encodes ASCII and UTF-8 values as base64 tus metadata pairs', () => {
    const encoded = encodeTusMetadata({
      filename: 'Café (1).bin',
      parent_id: 'itm_0123',
      collision: undefined,
      empty: '',
    });
    expect(encoded).toBe('filename Q2Fmw6kgKDEpLmJpbg==,parent_id aXRtXzAxMjM=');
  });
});

describe('sendTusUpload', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('recovers offset via HEAD on resume and on 409 upload_offset_mismatch', async () => {
    vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:8080' } });

    const headOffsets = [4, 8];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'HEAD') {
        const nextOffset = headOffsets.shift() ?? 8;
        return new Response(null, {
          status: 200,
          headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': String(nextOffset) },
        });
      }
      if (url.startsWith('/api/v1/drive/items/')) {
        return new Response(
          JSON.stringify({
            id: 'itm_committed',
            name: 'Archive.bin',
            kind: 'file',
            path: 'Files/Archive.bin',
            size_bytes: 12,
            modified_at: '2026-11-27T00:00:00Z',
            starred: false,
            hidden: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error('Unexpected fetch: ' + url);
    });
    vi.stubGlobal('fetch', fetchMock);

    const patchOffsets: string[] = [];
    let patchCall = 0;
    class MockXHR {
      status = 0;
      response: unknown = null;
      responseType = '';
      upload: { onprogress: ((e: { loaded: number }) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private headers: Record<string, string> = {};
      private responseHeaders: Record<string, string> = {};

      open(_method: string, _url: string) {}
      setRequestHeader(name: string, value: string) {
        this.headers[name] = value;
      }
      getResponseHeader(name: string) {
        return this.responseHeaders[name] ?? null;
      }
      abort() {}
      send(_body: Blob) {
        patchOffsets.push(this.headers['Upload-Offset'] ?? '');
        patchCall++;
        if (patchCall === 1) {
          this.status = 409;
          this.response = { code: 'upload_offset_mismatch', detail: 'stale offset' };
        } else {
          this.status = 204;
          this.responseHeaders = {
            'Upload-Offset': '12',
            ETag: '"etag-final"',
            'X-Outpost-Item-Id': 'itm_committed',
          };
        }
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal('XMLHttpRequest', MockXHR);

    const file = new File([new Uint8Array(12)], 'Archive.bin');
    const sessions: Array<[string, number]> = [];
    const outcome = await new Promise<UploadOutcome>((resolve) => {
      sendTusUpload({
        file,
        attempt: { key: '11111111-1111-4111-8111-111111111111' },
        chunkBytes: 4,
        initialURL: '/api/v1/uploads/upl_01',
        initialOffset: 0,
        onSession: (url, offset) => sessions.push([url, offset]),
        onProgress: () => {},
        onOutcome: resolve,
      });
    });

    expect(patchOffsets).toEqual(['4', '8']);
    expect(sessions).toEqual([
      ['/api/v1/uploads/upl_01', 4],
      ['/api/v1/uploads/upl_01', 8],
      ['/api/v1/uploads/upl_01', 12],
    ]);
    expect(outcome).toMatchObject({
      kind: 'success',
      result: { id: 'itm_committed', name: 'Archive.bin', etag: '"etag-final"' },
    });
  });

  it('surfaces collisions on create and resets expired sessions on 404 HEAD', async () => {
    vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:8080' } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              code: 'already_exists',
              existing_name: 'Report.bin',
              etag: '"live-etag"',
            }),
            { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
          );
        }
        return new Response(null, { status: 404 });
      }),
    );

    const file = new File([new Uint8Array(8)], 'Report.bin');
    const collision = await new Promise<UploadOutcome>((resolve) => {
      sendTusUpload({
        file,
        attempt: { key: '22222222-2222-4222-8222-222222222222' },
        chunkBytes: 4,
        onSession: () => {},
        onProgress: () => {},
        onOutcome: resolve,
      });
    });
    expect(collision).toEqual({
      kind: 'collision',
      conflict: { existing_name: 'Report.bin', etag: '"live-etag"', stale: false },
    });

    const expired = await new Promise<UploadOutcome>((resolve) => {
      sendTusUpload({
        file,
        attempt: { key: '22222222-2222-4222-8222-222222222222' },
        chunkBytes: 4,
        initialURL: '/api/v1/uploads/upl_expired',
        initialOffset: 4,
        onSession: () => {},
        onProgress: () => {},
        onOutcome: resolve,
      });
    });
    expect(expired).toMatchObject({ kind: 'error', retryable: true, resetSession: true });
  });

  it('treats HEAD Upload-Offset == file.size with X-Outpost-Item-Id as completed without re-uploading', async () => {
    vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:8080' } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': '8',
            'Upload-Length': '8',
            'X-Outpost-Item-Id': 'itm_already_committed',
            ETag: '"etag-done"',
          },
        });
      }
      if (url === '/api/v1/drive/items/itm_already_committed') {
        return new Response(
          JSON.stringify({
            id: 'itm_already_committed',
            name: 'Done.bin',
            kind: 'file',
            path: 'Files/Done.bin',
            size_bytes: 8,
            modified_at: '2026-11-27T00:00:00Z',
            starred: false,
            hidden: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error('Unexpected fetch: ' + url);
    });
    vi.stubGlobal('fetch', fetchMock);
    const xhrSpy = vi.fn();
    vi.stubGlobal('XMLHttpRequest', xhrSpy);

    const file = new File([new Uint8Array(8)], 'Done.bin');
    const outcome = await new Promise<UploadOutcome>((resolve) => {
      sendTusUpload({
        file,
        attempt: { key: '33333333-3333-4333-8333-333333333333' },
        chunkBytes: 4,
        initialURL: '/api/v1/uploads/upl_done',
        initialOffset: 4,
        onSession: () => {},
        onProgress: () => {},
        onOutcome: resolve,
      });
    });

    expect(xhrSpy).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      kind: 'success',
      result: { id: 'itm_already_committed', name: 'Done.bin', etag: '"etag-done"' },
    });
  });
});
