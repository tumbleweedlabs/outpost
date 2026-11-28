import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Item } from './listing';

type ThumbnailResult = Blob | { retryAfter: number } | null;

const maxConcurrentRequests = 3;
let activeRequests = 0;
const waitingRequests: Array<() => void> = [];

export async function fetchThumbnail(href: string, signal: AbortSignal): Promise<ThumbnailResult> {
  // Leave HTTP/1.1 connections available for SSE, navigation, and mutations.
  await new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    function start() {
      signal.removeEventListener('abort', cancel);
      activeRequests += 1;
      resolve();
    }
    function cancel() {
      const index = waitingRequests.indexOf(start);
      if (index >= 0) waitingRequests.splice(index, 1);
      reject(signal.reason);
    }
    if (activeRequests < maxConcurrentRequests) start();
    else {
      waitingRequests.push(start);
      signal.addEventListener('abort', cancel, { once: true });
    }
  });
  try {
    const response = await fetch(href, { signal });
    if (response.status === 200) return await response.blob();
    await response.body?.cancel();
    const retryAfter = response.headers.get('Retry-After');
    if (response.status === 202 || (response.status === 503 && retryAfter)) {
      const seconds = Number(retryAfter);
      return { retryAfter: Number.isFinite(seconds) ? Math.max(1, seconds) : 1 };
    }
    return null;
  } finally {
    activeRequests -= 1;
    waitingRequests.shift()?.();
  }
}

export function DriveThumbnail({ userID, item, fallback }: {
  userID: string; item: Item; fallback?: ReactNode;
}) {
  const frame = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (visible || !frame.current || item.kind !== 'file') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [item.kind, visible]);

  const href = '/api/v1/drive/items/' + encodeURIComponent(item.id) + '/thumbnail' + (item.hidden ? '?show_hidden=true' : '');
  const thumbnail = useQuery({
    queryKey: ['drive', 'thumbnail', userID, item.id, item.hidden, item.modified_at, item.size_bytes],
    enabled: visible && item.kind === 'file',
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) => fetchThumbnail(href, signal),
    refetchInterval: ({ state }) => thumbnailRetryInterval(state.data),
  });

  const imageURL = useThumbnailURL(thumbnail.data);

  return (
    <span className="drive-thumbnail" ref={frame} aria-hidden="true">
      {imageURL ? <img src={imageURL} alt="" decoding="async" draggable={false} /> : fallback}
    </span>
  );
}

export function thumbnailRetryInterval(result: ThumbnailResult | undefined) {
  return result && 'retryAfter' in result ? result.retryAfter * 1000 : false;
}

export function useThumbnailURL(result: ThumbnailResult | undefined) {
  const blob = result instanceof Blob ? result : undefined;
  const [image, setImage] = useState<{ blob: Blob; url: string }>();
  useEffect(() => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    setImage({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);

  return image?.blob === blob ? image?.url : undefined;
}
