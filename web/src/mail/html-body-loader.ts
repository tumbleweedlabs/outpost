import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { MAIL_HTML_INLINE_CID_CAPABILITY } from './html-body-layout';

type MailMessageHTML = components['schemas']['MailMessageHTMLResource'];

// Raster types an inline image may become. The server already refuses
// anything else; this keeps a data: URL from ever carrying SVG or HTML.
const inlineImageTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
]);

// Most text the inline images may add to one document. A message that
// repeats a large image past this shows it as a broken image instead of
// making the tab build a document hundreds of megabytes long.
const maxInlineDataChars = 48 * 1024 * 1024;

export const mailMessageHTMLQueryKey = (userID: string, messageID: string, loadRemote = false) =>
  ['mail', userID, 'message-html', messageID, loadRemote ? 'remote' : 'blocked'] as const;

export function supportsMailHTMLInlineCid(queryClient: QueryClient, userID: string): boolean {
  const caps = queryClient.getQueryData<{ capabilities?: readonly string[] }>([
    'capabilities',
    userID,
  ]);
  return Boolean(caps?.capabilities?.includes(MAIL_HTML_INLINE_CID_CAPABILITY));
}

function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read inline image'));
    reader.readAsDataURL(blob);
  });
}

// Keep inline cid: images embedded as data: URLs so DefaultCSP keeps
// `img-src data:` with zero network access while remote images are blocked.
// When the server advertises `mail_html_inline_cid`, small raster images
// (<= 128 KiB each, <= 512 KiB total) are already embedded in `doc.html` and
// omitted from `doc.inline_images`, skipping redundant sequential fetches
// while preserving this fallback for oversized inline images.
export async function resolveInlineImages(
  doc: MailMessageHTML,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const images = (doc.inline_images ?? []).filter(
    (image) => doc.html.includes(`"${image.url}"`) || doc.html.includes(`&#34;${image.url}&#34;`),
  );
  if (images.length === 0) return doc.html;
  let html = doc.html;
  const resolved = await Promise.all(
    images.map(async (image) => {
      try {
        const response = await fetchImpl(image.url, { credentials: 'same-origin', signal });
        if (!response.ok) return null;
        const blob = await response.blob();
        if (!inlineImageTypes.has(blob.type)) return null;
        return { url: image.url, dataURL: await blobToDataURL(blob) };
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    }),
  );
  let budget = Math.max(0, maxInlineDataChars - doc.html.length);
  for (const image of resolved) {
    if (!image || !image.dataURL.startsWith('data:image/')) continue;
    // The sanitizer writes each inline URL inside quotes: "…" in src
    // attributes and <style>, &#34;…&#34; in style attributes. Matching the
    // quotes keeps one URL from rewriting another it is a prefix of.
    for (const quote of ['"', '&#34;']) {
      const needle = quote + image.url + quote;
      const parts = html.split(needle);
      const cost = (parts.length - 1) * image.dataURL.length;
      if (parts.length === 1 || cost > budget) continue;
      budget -= cost;
      html = parts.join(quote + image.dataURL + quote);
    }
  }
  return html;
}

export async function fetchMailMessageHTML(
  messageID: string,
  loadRemote: boolean,
  supportsInlineCid: boolean,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<MailMessageHTML> {
  const data = requireData(
    await apiClient.GET('/api/v1/mail/messages/{id}/html', {
      signal,
      params: {
        path: { id: messageID },
        query: {
          ...(loadRemote ? { load_remote: true } : {}),
          ...(supportsInlineCid ? { inline_cid: true } : {}),
        },
      },
    }),
  );
  return { ...data, html: await resolveInlineImages(data, signal, fetchImpl) };
}

export function getSafePlaceholderMailHTML(
  queryClient: QueryClient,
  userID: string,
  messageID: string | null,
  previous?: MailMessageHTML,
): MailMessageHTML | undefined {
  if (!messageID) return undefined;
  if (previous?.id === messageID && !previous.remote_images_loaded) return previous;
  const safe = queryClient.getQueryData<MailMessageHTML>(
    mailMessageHTMLQueryKey(userID, messageID, false),
  );
  return safe && safe.id === messageID && !safe.remote_images_loaded ? safe : undefined;
}
