import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useState } from 'react';
import { APIError } from '../api/result';
import type { components } from '../api/schema';
import { MediaPreview } from '../drive/media-preview';
import { PDFPreview } from '../drive/pdf-preview';
import { MAX_TABLE_ROWS, parseDelimitedTable } from '../drive/preview-parsers';
import { fetchBoundedText } from '../drive/preview-text';
import { fetchThumbnail, thumbnailRetryInterval, useThumbnailURL } from '../drive/thumbnails';

const SharedMarkdown = lazy(() => import('./markdown').then((module) => ({ default: module.SharedMarkdown })));
type PreviewDetails = components['schemas']['PreviewDetails'];
type FolderNote = { token: string; relative: string };

export function SharedFilePreview({ contentURL, thumbnailURL, metadata, reload, folderNote }: {
  contentURL: string;
  thumbnailURL: string;
  metadata: PreviewDetails;
  reload: () => void;
  folderNote?: FolderNote;
}) {
  const versioned = contentURL + (contentURL.includes('?') ? '&' : '?') + 'version=' + encodeURIComponent(metadata.etag);
  const fallback = <p role="status">Preview unavailable. Download the file to open it.</p>;
  switch (metadata.handler) {
    case 'pdf':
      return <PDFPreview href={versioned} etag={metadata.etag} fallback={fallback} />;
    case 'audio':
    case 'video':
      return <MediaPreview href={versioned} metadata={metadata} fallback={fallback} />;
    case 'image':
    case 'svg':
      return <SharedImage href={versioned} thumbnailURL={metadata.thumbnail_supported ? thumbnailURL : undefined}
        name={metadata.name} />;
    case 'text':
    case 'table':
      return <SharedText href={versioned} metadata={metadata} reload={reload} folderNote={folderNote} />;
    default:
      return fallback;
  }
}

function SharedImage({ href, thumbnailURL, name }: { href: string; thumbnailURL?: string; name: string }) {
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const thumb = useQuery({
    queryKey: ['share-thumbnail', thumbnailURL, href],
    enabled: !!thumbnailURL && state !== 'loaded',
    queryFn: ({ signal }) => fetchThumbnail(thumbnailURL!, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: ({ state }) => thumbnailRetryInterval(state.data),
  });
  const thumbnail = useThumbnailURL(state === 'loaded' ? undefined : thumb.data);
  return (
    <>
      <img className="share-preview-image" src={href} alt={name} hidden={state !== 'loaded'}
        onLoad={() => setState('loaded')} onError={() => setState('failed')} />
      {thumbnail && <img className="share-preview-image" src={thumbnail} alt={name} />}
      {state === 'loading' && !thumbnail && <p role="status">Loading image…</p>}
      {state === 'failed' && !thumbnail && <p role="status">Could not display this image. Download the file to open it.</p>}
    </>
  );
}

function SharedText({ href, metadata, reload, folderNote }: {
  href: string; metadata: PreviewDetails; reload: () => void; folderNote?: FolderNote;
}) {
  const query = useQuery({
    queryKey: ['share-preview-text', href, metadata.etag],
    queryFn: ({ signal }) => fetchBoundedText(href, metadata, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (query.isPending) return <p role="status">Loading content…</p>;
  if (query.isError) {
    return (
      <div role="alert">
        <p>{query.error instanceof APIError ? query.error.message : 'Could not load file contents.'}</p>
        <button className="secondary-button" type="button" onClick={() => {
          if (query.error instanceof APIError && query.error.status === 412) reload();
          else void query.refetch();
        }}>Try again</button>
      </div>
    );
  }

  const { text, byteTruncated } = query.data;
  if (!text) return <p>This file is empty.</p>;
  const table = metadata.handler === 'table'
    ? parseDelimitedTable(text, metadata.delimiter === 'tab' ? '\t' : ',', metadata.max_preview_rows ?? MAX_TABLE_ROWS, byteTruncated)
    : undefined;
  return (
    <>
      {(byteTruncated || table?.rowTruncated) && <p role="status">Preview truncated. Download the file to read the full contents.</p>}
      {table ? (
        <div className="drive-preview-table-wrap" role="region" aria-label={metadata.name} tabIndex={0}>
          <table className="drive-preview-table">
            <thead><tr>{table.headers.map((header, index) => <th key={index} scope="col">{header}</th>)}</tr></thead>
            <tbody>{table.rows.map((row, index) => (
              <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      ) : metadata.language === 'markdown' ? (
        <Suspense fallback={<p role="status">Loading Markdown preview…</p>}><SharedMarkdown source={text} folder={folderNote} /></Suspense>
      ) : (
        <div className="drive-preview-code-scroll" role="region" aria-label={metadata.name + ' source'} tabIndex={0}>
          <pre className="drive-preview-code"><code>{text}</code></pre>
        </div>
      )}
    </>
  );
}
