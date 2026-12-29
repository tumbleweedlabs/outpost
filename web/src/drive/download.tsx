import { useEffect, useRef, useState } from 'react';
import { APIError, checkResponse } from '../api/result';

export function downloadItemURL(id: string, showHidden = false) {
  const base = '/api/v1/drive/items/' + encodeURIComponent(id) + '/download';
  return showHidden ? base + '?show_hidden=true' : base;
}

export function contentItemURL(id: string, showHidden = false) {
  const base = '/api/v1/drive/items/' + encodeURIComponent(id) + '/content';
  return showHidden ? base + '?show_hidden=true' : base;
}

export function downloadSelectionURL(ids: string[]) {
  const query = new URLSearchParams(ids.map((id) => ['item_id', id]));
  return '/api/v1/drive/downloads?' + query;
}

export function useDriveDownload(setNotice: (notice: string) => void, href?: string) {
  const request = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => () => request.current?.abort(), [href]);

  async function start(url: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setChecking(true);
    setNotice('');
    const check = new URL(url, window.location.origin);
    check.searchParams.set('check', 'true');
    try {
      const response = await fetch(check, { signal: controller.signal });
      if (!response.ok) {
        checkResponse({ response, error: await response.json().catch(() => undefined) });
      }
      if (response.status !== 204) {
        await response.body?.cancel();
        throw new Error('Unexpected download check response');
      }
      controller.signal.throwIfAborted();

      // Hand the transfer to the browser so large downloads never become JS blobs.
      const link = document.createElement('a');
      link.href = url;
      link.download = '';
      link.click();
    } catch (error) {
      if (!controller.signal.aborted) {
        setNotice(
          error instanceof APIError ? error.message : 'Could not start the download. Try again.',
        );
      }
    } finally {
      request.current = null;
      setChecking(false);
    }
  }

  return { start, checking };
}

export function DriveDownloadButton({
  href,
  label,
  setNotice,
}: {
  href: string;
  label: string;
  setNotice: (notice: string) => void;
}) {
  const { start, checking } = useDriveDownload(setNotice, href);
  return (
    <button
      type="button"
      className="secondary-button"
      aria-disabled={checking}
      onClick={() => void start(href)}
    >
      {label}
    </button>
  );
}
