import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronLeft, ChevronRight, Code2, File, FileArchive, FileSpreadsheet, Info, Table2, X,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { contentItemURL, downloadItemURL, DriveDownloadButton } from './download';
import type { Item } from './listing';
import { MediaPreview } from './media-preview';
import { PDFPreview } from './pdf-preview';
import {
  decodeBoundedText, MAX_PREVIEW_BYTES, MAX_TABLE_ROWS, parseContentRangeTotal, parseDelimitedTable, tokenizeSource,
} from './preview-parsers';
import { formatSize, modifiedTime } from './views';

type PreviewMetadata = components['schemas']['PreviewMetadata'];

interface BoundedTextResult {
  text: string;
  byteTruncated: boolean;
  totalBytes: number;
  loadedBytes: number;
}

async function fetchBoundedText(
  id: string,
  showHidden: boolean,
  meta: PreviewMetadata,
  signal: AbortSignal,
): Promise<BoundedTextResult> {
  const cap = meta.max_preview_bytes ?? MAX_PREVIEW_BYTES;
  if (meta.size_bytes === 0) {
    return { text: '', byteTruncated: false, totalBytes: 0, loadedBytes: 0 };
  }
  const headers: Record<string, string> = {
    Range: `bytes=0-${cap - 1}`,
    'If-Match': meta.etag,
  };
  const response = await fetch(contentItemURL(id, showHidden), { headers, signal });
  if (response.status === 416) {
    const total = parseContentRangeTotal(response.headers.get('Content-Range'));
    await response.body?.cancel();
    if (total === 0) {
      return { text: '', byteTruncated: false, totalBytes: 0, loadedBytes: 0 };
    }
  }
  if (!response.ok) {
    checkResponse({ response, error: await response.json().catch(() => undefined) });
  }

  // Enforce the preview byte cap on the client stream as defense in depth.
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  let streamCapped = false;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (loaded + value.byteLength > cap) {
          const remaining = cap - loaded;
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            loaded += remaining;
          }
          streamCapped = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
        loaded += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const buf = new Uint8Array(await response.arrayBuffer());
    const slice = buf.byteLength > cap ? buf.subarray(0, cap) : buf;
    streamCapped = buf.byteLength > cap;
    chunks.push(slice);
    loaded = slice.byteLength;
  }

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const rangeTotal = parseContentRangeTotal(response.headers.get('Content-Range'));
  const totalBytes = rangeTotal ?? meta.size_bytes;
  const byteTruncated = streamCapped || meta.truncated || totalBytes > loaded;
  return {
    text: decodeBoundedText(combined, byteTruncated),
    byteTruncated,
    totalBytes,
    loadedBytes: loaded,
  };
}

function isEditableElement(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (
    target.isContentEditable ||
    !!target.closest('input, textarea, select, [role="textbox"], [role="combobox"]')
  );
}

function isHorizontalScrollTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const scroller = target.closest('.drive-preview-table-wrap, .drive-preview-code-scroll');
  return scroller instanceof HTMLElement && scroller.scrollWidth > scroller.clientWidth;
}

function fallbackCopy(meta: PreviewMetadata): { heading: string; detail: string; icon: 'office' | 'archive' | 'file' } {
  if (meta.handler === 'pdf') {
    return {
      heading: 'Could not open this PDF',
      detail: 'Download the original to open it in a PDF reader.',
      icon: 'file',
    };
  }
  if (meta.handler === 'audio' || meta.handler === 'video') {
    return {
      heading: 'Cannot play this file in the browser',
      detail: 'Download the original to open it in a media player.',
      icon: 'file',
    };
  }
  switch (meta.fallback_reason) {
    case 'office':
      return {
        heading: 'Office document preview unavailable',
        detail: 'Office documents are not rendered in the browser. Download the original file to open it.',
        icon: 'office',
      };
    case 'archive':
      return {
        heading: 'Archive preview unavailable',
        detail: 'Archive contents are not browsable in the browser. Download the original file to extract it.',
        icon: 'archive',
      };
    default:
      return {
        heading: 'Preview unavailable for this file',
        detail: 'This file format cannot be previewed in the browser. Download the original file to open it.',
        icon: 'file',
      };
  }
}

export function DriveLightbox({ items, active, onSelect, close }: {
  items: Item[];
  active: Item;
  onSelect: (id: string) => void;
  close: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const titleID = useId();
  const metadataID = useId();
  const tableCaptionID = useId();
  const queryClient = useQueryClient();

  const [metadataOpen, setMetadataOpen] = useState(false);
  const [tableModeByItem, setTableModeByItem] = useState<{ id: string; mode: 'table' | 'raw' }>({ id: active.id, mode: 'table' });
  const [downloadNotice, setDownloadNotice] = useState('');
  const [imageErrorFor, setImageErrorFor] = useState<string>();
  const [naturalSize, setNaturalSize] = useState<{ id: string; width: number; height: number }>();

  const tableMode = tableModeByItem.id === active.id ? tableModeByItem.mode : 'table';
  const index = items.findIndex((candidate) => candidate.id === active.id);
  const prevItem = index > 0 ? items[index - 1] : undefined;
  const nextItem = index >= 0 && index < items.length - 1 ? items[index + 1] : undefined;

  // Open the native <dialog> modally in the top layer and register the
  // lightweight light-dismiss fallback only where closedby is unsupported.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      dialog.showModal();
    }
    closeButtonRef.current?.focus();

    const onClose = () => closeRef.current();
    dialog.addEventListener('close', onClose);

    let cleanupFallback: (() => void) | undefined;
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (event: PointerEvent) => {
        const rect = dialog.getBoundingClientRect();
        return event.clientX < rect.left || event.clientX > rect.right ||
          event.clientY < rect.top || event.clientY > rect.bottom;
      };
      let pressedOutside = false;
      const onPointerDown = (event: PointerEvent) => { pressedOutside = outside(event); };
      const onPointerUp = (event: PointerEvent) => {
        if (pressedOutside && outside(event)) dialog.close();
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      cleanupFallback = () => {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', onClose);
      cleanupFallback?.();
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    setDownloadNotice('');
  }, [active.id]);

  const metaQuery = useQuery({
    queryKey: ['drive', 'preview-metadata', active.id, active.hidden],
    retry: 0,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/drive/items/{id}/metadata', {
      signal,
      params: { path: { id: active.id }, query: active.hidden ? { show_hidden: true } : undefined },
    })),
  });

  const meta = metaQuery.data;
  const needsTextFetch = !!meta && (meta.handler === 'text' || meta.handler === 'table');

  const textQuery = useQuery({
    queryKey: ['drive', 'preview-content', active.id, meta?.etag, active.hidden],
    enabled: needsTextFetch,
    retry: (failureCount, error) => {
      if (error instanceof APIError && error.status === 412) {
        void queryClient.invalidateQueries({ queryKey: ['drive', 'preview-metadata', active.id, active.hidden] });
        return false;
      }
      return failureCount < 1;
    },
    queryFn: ({ signal }) => fetchBoundedText(active.id, active.hidden, meta!, signal),
  });

  const parsedTable = useMemo(() => {
    if (!meta || meta.handler !== 'table' || !textQuery.data) return undefined;
    const delimiter = meta.delimiter === 'tab' ? '\t' : ',';
    return parseDelimitedTable(
      textQuery.data.text,
      delimiter,
      meta.max_preview_rows ?? MAX_TABLE_ROWS,
      textQuery.data.byteTruncated,
    );
  }, [meta, textQuery.data]);

  const tokenizedLines = useMemo(() => {
    if (!meta || !textQuery.data) return undefined;
    if (meta.handler === 'text') {
      return tokenizeSource(textQuery.data.text, meta.language);
    }
    if (meta.handler === 'table' && tableMode === 'raw') {
      return tokenizeSource(textQuery.data.text);
    }
    return undefined;
  }, [meta, textQuery.data, tableMode]);

  function dismiss() {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else close();
  }

  function step(target?: Item) {
    if (target) onSelect(target.id);
  }

  function onDialogKeyDown(event: React.KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target instanceof HTMLMediaElement) return;
    if (isEditableElement(event.target)) return;
    if (event.key === 'ArrowLeft' && !isHorizontalScrollTarget(event.target)) {
      if (prevItem) {
        event.preventDefault();
        step(prevItem);
      }
    } else if (event.key === 'ArrowRight' && !isHorizontalScrollTarget(event.target)) {
      if (nextItem) {
        event.preventDefault();
        step(nextItem);
      }
    } else if (event.key.toLowerCase() === 'i' && !event.shiftKey) {
      event.preventDefault();
      setMetadataOpen((open) => !open);
    }
  }

  const downloadHref = downloadItemURL(active.id, active.hidden);
  const contentHref = meta
    ? contentItemURL(active.id, active.hidden) + (active.hidden ? '&' : '?') + 'v=' + encodeURIComponent(meta.etag)
    : contentItemURL(active.id, active.hidden);
  const mediaHref = meta
    ? contentItemURL(active.id, active.hidden) + (active.hidden ? '&' : '?') + 'version=' + encodeURIComponent(meta.etag)
    : contentHref;
  const previewKey = active.id + ':' + meta?.etag;
  const canReloadPreview = meta?.handler === 'pdf' || meta?.handler === 'audio' || meta?.handler === 'video';
  const fallback = meta && (
    <PreviewFallback
      meta={meta}
      href={downloadHref}
      setNotice={setDownloadNotice}
      versionCheckURL={canReloadPreview ? contentHref : undefined}
      reload={() => void metaQuery.refetch()}
    />
  );
  const displayWidth = meta?.width ?? (naturalSize?.id === active.id ? naturalSize.width : undefined);
  const displayHeight = meta?.height ?? (naturalSize?.id === active.id ? naturalSize.height : undefined);

  return (
    <dialog
      ref={dialogRef}
      className="drive-lightbox"
      data-testid="drive-lightbox"
      aria-labelledby={titleID}
      onKeyDown={onDialogKeyDown}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <header className="drive-lightbox-header">
        <div className="drive-lightbox-title">
          <h1 id={titleID}><bdi>{active.name}</bdi></h1>
          {items.length > 1 && index >= 0 && (
            <span className="drive-lightbox-position" aria-live="polite">
              {index + 1} of {items.length}
            </span>
          )}
          {meta?.language === 'html' && (
            <span className="drive-lightbox-badge">HTML source</span>
          )}
        </div>
        <div className="drive-lightbox-controls">
          {items.length > 1 && (
            <div className="drive-lightbox-nav" role="group" aria-label="Navigate files">
              <button
                type="button"
                className="icon-button"
                aria-label="Previous file"
                aria-disabled={!prevItem}
                onClick={() => step(prevItem)}
              >
                <ChevronLeft size={18} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="Next file"
                aria-disabled={!nextItem}
                onClick={() => step(nextItem)}
              >
                <ChevronRight size={18} aria-hidden="true" />
              </button>
            </div>
          )}
          {meta?.handler === 'table' && (
            <div className="drive-lightbox-mode" role="group" aria-label="Tabular view mode">
              <button
                type="button"
                className="secondary-button"
                aria-pressed={tableMode === 'table'}
                onClick={() => setTableModeByItem({ id: active.id, mode: 'table' })}
              >
                <Table2 size={15} aria-hidden="true" />Table
              </button>
              <button
                type="button"
                className="secondary-button"
                aria-pressed={tableMode === 'raw'}
                onClick={() => setTableModeByItem({ id: active.id, mode: 'raw' })}
              >
                <Code2 size={15} aria-hidden="true" />Raw
              </button>
            </div>
          )}
          <button
            type="button"
            className="secondary-button"
            aria-expanded={metadataOpen}
            aria-controls={metadataOpen ? metadataID : undefined}
            onClick={() => setMetadataOpen((open) => !open)}
          >
            <Info size={16} aria-hidden="true" />Metadata
          </button>
          <DriveDownloadButton href={downloadHref} label="Download original" setNotice={setDownloadNotice} />
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button"
            aria-label="Close preview"
            onClick={dismiss}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </header>

      {downloadNotice && <p className="drive-lightbox-banner drive-error" role="alert">{downloadNotice}</p>}

      <div className="drive-lightbox-body" data-metadata={metadataOpen || undefined}>
        <div className="drive-lightbox-stage">
          {metaQuery.isPending && <p className="drive-lightbox-status">Loading preview…</p>}
          {metaQuery.isError && (
            <div className="drive-lightbox-fallback">
              <p role="alert">{metaQuery.error instanceof APIError ? metaQuery.error.message : 'Could not inspect this file.'}</p>
              <div className="drive-lightbox-fallback-actions">
                <button type="button" className="secondary-button" onClick={() => void metaQuery.refetch()}>Try again</button>
                <DriveDownloadButton href={downloadHref} label="Download original" setNotice={setDownloadNotice} />
              </div>
            </div>
          )}

          {meta && (meta.handler === 'image' || meta.handler === 'svg') && (
            <div className="drive-lightbox-media">
              {imageErrorFor === active.id + meta.etag ? (
                <div className="drive-lightbox-fallback">
                  <p role="alert">Could not display this image in the browser.</p>
                  <DriveDownloadButton href={downloadHref} label="Download original" setNotice={setDownloadNotice} />
                </div>
              ) : (
                <figure className="drive-lightbox-figure">
                  {/* Rendering SVG as an image disables scripts and external subresources. */}
                  <img
                    key={active.id + meta.etag}
                    src={contentHref}
                    alt={active.name}
                    className={meta.handler === 'svg' ? 'drive-lightbox-image drive-lightbox-svg' : 'drive-lightbox-image'}
                    onLoad={(event) => {
                      const img = event.currentTarget;
                      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                        setNaturalSize({ id: active.id, width: img.naturalWidth, height: img.naturalHeight });
                      }
                    }}
                    onError={() => setImageErrorFor(active.id + meta.etag)}
                  />
                  {meta.handler === 'svg' && (
                    <figcaption className="drive-lightbox-caption">
                      Rendered safely as a static image with scripts disabled.
                    </figcaption>
                  )}
                </figure>
              )}
            </div>
          )}

          {meta && meta.handler === 'text' && (
            <div className="drive-lightbox-text-view">
              {textQuery.isPending && <p className="drive-lightbox-status">Loading content…</p>}
              {textQuery.isError && (
                <div className="drive-lightbox-fallback">
                  <p role="alert">{textQuery.error instanceof APIError ? textQuery.error.message : 'Could not load file contents.'}</p>
                  <div className="drive-lightbox-fallback-actions">
                    <button type="button" className="secondary-button" onClick={() => void textQuery.refetch()}>Try again</button>
                    <DriveDownloadButton href={downloadHref} label="Download original" setNotice={setDownloadNotice} />
                  </div>
                </div>
              )}
              {textQuery.data && (
                <>
                  {textQuery.data.byteTruncated && (
                    <div className="drive-lightbox-truncation" role="status">
                      <span>
                        Truncated preview: showing first {formatSize(textQuery.data.loadedBytes)} of {formatSize(textQuery.data.totalBytes)}.
                        Download the original file to view the full contents.
                      </span>
                      <DriveDownloadButton href={downloadHref} label="Download original" setNotice={setDownloadNotice} />
                    </div>
                  )}
                  {textQuery.data.text.length === 0 ? (
                    <p className="drive-lightbox-status">This file is empty.</p>
                  ) : (
                    <div
                      className="drive-preview-code-scroll"
                      role="region"
                      aria-label={active.name + ' source'}
                      tabIndex={0}
                    >
                      <pre className="drive-preview-code" data-language={meta.language || 'plain'}>
                        <code>
                          {tokenizedLines ? tokenizedLines.map((tokens, lineIndex) => (
                            <span key={lineIndex} className="drive-code-line">
                              <span className="drive-code-gutter" aria-hidden="true">{lineIndex + 1}</span>
                              <span className="drive-code-text">
                                {tokens.map((token, tokenIndex) =>
                                  token.kind === 'plain'
                                    ? token.text
                                    : <span key={tokenIndex} data-token={token.kind}>{token.text}</span>,
                                )}
                              </span>
                            </span>
                          )) : textQuery.data.text}
                        </code>
                      </pre>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {meta && meta.handler === 'table' && (
            <div className="drive-lightbox-text-view">
              {textQuery.isPending && <p className="drive-lightbox-status">Loading table…</p>}
              {textQuery.isError && (
                <div className="drive-lightbox-fallback">
                  <p role="alert">{textQuery.error instanceof APIError ? textQuery.error.message : 'Could not load tabular data.'}</p>
                  <div className="drive-lightbox-fallback-actions">
                    <button type="button" className="secondary-button" onClick={() => void textQuery.refetch()}>Try again</button>
                    <DriveDownloadButton href={downloadHref} label="Download original" setNotice={setDownloadNotice} />
                  </div>
                </div>
              )}
              {textQuery.data && parsedTable && (
                <>
                  {(parsedTable.rowTruncated || parsedTable.byteTruncated) && (
                    <div className="drive-lightbox-truncation" role="status">
                      <span>
                        {parsedTable.rowTruncated && parsedTable.byteTruncated
                          ? `Truncated preview: showing first ${parsedTable.shownRows.toLocaleString()} rows within ${formatSize(textQuery.data.loadedBytes)} of ${formatSize(textQuery.data.totalBytes)}. Download the original file for all rows.`
                          : parsedTable.rowTruncated
                            ? `Truncated preview: showing first ${parsedTable.shownRows.toLocaleString()} rows. Download the original file for all rows.`
                            : `Truncated preview: showing first ${formatSize(textQuery.data.loadedBytes)} of ${formatSize(textQuery.data.totalBytes)}. Download the original file for all rows.`}
                      </span>
                      <DriveDownloadButton href={downloadHref} label="Download original" setNotice={setDownloadNotice} />
                    </div>
                  )}
                  {textQuery.data.text.length === 0 ? (
                    <p className="drive-lightbox-status">This table file is empty.</p>
                  ) : tableMode === 'table' ? (
                    <div
                      className="drive-preview-table-wrap"
                      role="region"
                      aria-labelledby={tableCaptionID}
                      tabIndex={0}
                    >
                      <table className="drive-preview-table">
                        <caption id={tableCaptionID} className="sr-only">
                          {active.name} ({meta.delimiter === 'tab' ? 'TSV' : 'CSV'} table)
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col" className="drive-preview-row-col">#</th>
                            {parsedTable.headers.map((header, colIndex) => (
                              <th key={colIndex} scope="col">{header}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {parsedTable.rows.map((row, rowIndex) => (
                            <tr key={rowIndex}>
                              <th scope="row" className="drive-preview-row-col">{rowIndex + 1}</th>
                              {row.map((cell, colIndex) => (
                                <td key={colIndex} data-label={parsedTable.headers[colIndex]}>{cell}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div
                      className="drive-preview-code-scroll"
                      role="region"
                      aria-label={active.name + ' raw text'}
                      tabIndex={0}
                    >
                      <pre className="drive-preview-code" data-language="plain">
                        <code>
                          {tokenizedLines ? tokenizedLines.map((tokens, lineIndex) => (
                            <span key={lineIndex} className="drive-code-line">
                              <span className="drive-code-gutter" aria-hidden="true">{lineIndex + 1}</span>
                              <span className="drive-code-text">
                                {tokens.map((token) => token.text).join('')}
                              </span>
                            </span>
                          )) : textQuery.data.text}
                        </code>
                      </pre>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {meta?.handler === 'pdf' && <PDFPreview key={previewKey} href={contentHref} etag={meta.etag} fallback={fallback} />}
          {(meta?.handler === 'audio' || meta?.handler === 'video') && (
            <MediaPreview key={previewKey} href={mediaHref} metadata={meta} fallback={fallback} />
          )}
          {meta?.handler === 'fallback' && fallback}
        </div>

        {metadataOpen && (
          <aside id={metadataID} className="drive-lightbox-meta" aria-label="File metadata">
            <header>
              <h2>Metadata</h2>
              <button type="button" className="icon-button" aria-label="Close metadata" onClick={() => setMetadataOpen(false)}>
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <dl>
              <div><dt>Name</dt><dd><bdi>{meta?.name ?? active.name}</bdi></dd></div>
              <div><dt>Path</dt><dd><bdi>/{meta?.path ?? active.path}</bdi></dd></div>
              <div><dt>Detected type</dt><dd>{meta?.media_type ?? 'Inspecting…'}</dd></div>
              <div><dt>Size</dt><dd>{formatSize(meta?.size_bytes ?? active.size_bytes)}</dd></div>
              <div><dt>Modified</dt><dd>{modifiedTime(meta?.modified_at ?? active.modified_at)}</dd></div>
              {displayWidth !== undefined && displayHeight !== undefined && (
                <div><dt>Dimensions</dt><dd>{displayWidth} × {displayHeight} px</dd></div>
              )}
              {meta?.language && <div><dt>Language</dt><dd>{meta.language}</dd></div>}
              {meta?.delimiter && <div><dt>Delimiter</dt><dd>{meta.delimiter === 'tab' ? 'Tab (TSV)' : 'Comma (CSV)'}</dd></div>}
              {parsedTable && <div><dt>Rows shown</dt><dd>{parsedTable.shownRows.toLocaleString()}</dd></div>}
              <AudioTagRows audio={meta?.audio} />
              {meta?.handler === 'svg' && <div><dt>Sandbox</dt><dd>Static image rendering; scripts disabled</dd></div>}
            </dl>
          </aside>
        )}
      </div>

      <footer className="drive-lightbox-footer">
        <span>{meta?.media_type ?? 'Inspecting…'}</span>
        <span>{formatSize(meta?.size_bytes ?? active.size_bytes)}</span>
        {displayWidth !== undefined && displayHeight !== undefined && (
          <span>{displayWidth} × {displayHeight}</span>
        )}
        {meta?.modified_at && <span>Modified {modifiedTime(meta.modified_at)}</span>}
      </footer>
    </dialog>
  );
}

function AudioTagRows({ audio }: { audio: PreviewMetadata['audio'] }) {
  return (
    <>
      {audio?.title && <div><dt>Title</dt><dd><bdi>{audio.title}</bdi></dd></div>}
      {audio?.artist && <div><dt>Artist</dt><dd><bdi>{audio.artist}</bdi></dd></div>}
      {audio?.album && <div><dt>Album</dt><dd><bdi>{audio.album}</bdi></dd></div>}
    </>
  );
}

function PreviewFallback({ meta, href, setNotice, versionCheckURL, reload }: {
  meta: PreviewMetadata;
  href: string;
  setNotice: (notice: string) => void;
  versionCheckURL?: string;
  reload: () => void;
}) {
  const copy = fallbackCopy(meta);
  const versionCheck = useQuery({
    queryKey: ['drive', 'preview-version-check', versionCheckURL, meta.etag],
    enabled: !!versionCheckURL,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(versionCheckURL!, {
        method: 'HEAD',
        headers: { 'If-Match': meta.etag },
        signal,
      });
      return response.status === 412;
    },
  });
  const changed = versionCheck.data === true;
  return (
    <div className="drive-lightbox-fallback" data-fallback={meta.fallback_reason ?? 'unsupported'}>
      <div className="drive-lightbox-fallback-icon" aria-hidden="true">
        {copy.icon === 'archive' ? <FileArchive size={36} /> : copy.icon === 'office' ? <FileSpreadsheet size={36} /> : <File size={36} />}
      </div>
      <h2 aria-live={versionCheckURL ? 'polite' : undefined}>{changed ? 'This file changed' : copy.heading}</h2>
      <p>{changed ? 'Reload the preview to open the latest version.' : copy.detail}</p>
      <dl className="drive-lightbox-fallback-meta">
        <div><dt>File</dt><dd><bdi>{meta.name}</bdi></dd></div>
        <div><dt>Path</dt><dd><bdi>/{meta.path}</bdi></dd></div>
        <div><dt>Type</dt><dd>{meta.media_type}</dd></div>
        <div><dt>Size</dt><dd>{formatSize(meta.size_bytes)}</dd></div>
        <div><dt>Modified</dt><dd>{modifiedTime(meta.modified_at)}</dd></div>
        <AudioTagRows audio={meta.audio} />
      </dl>
      <div className="drive-lightbox-fallback-actions">
        {changed && <button type="button" className="secondary-button" onClick={reload}>Reload preview</button>}
        <DriveDownloadButton href={href} label="Download original" setNotice={setNotice} />
      </div>
    </div>
  );
}
