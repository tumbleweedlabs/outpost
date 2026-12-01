import { useQuery } from '@tanstack/react-query';
import { ImageOff } from 'lucide-react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import './html-body.css';

export type MailMessageHTML = components['schemas']['MailMessageHTMLResource'];

export const mailMessageHTMLKey = (userID: string, messageID: string) =>
  ['mail', userID, 'message-html', messageID] as const;

// Raster types an inline image may become. The server already refuses
// anything else; this keeps a data: URL from ever carrying SVG or HTML.
const inlineImageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);

// Most text the inline images may add to one document. A message that
// repeats a large image past this shows it as a broken image instead of
// making the tab build a document hundreds of megabytes long.
const maxInlineDataChars = 48 * 1024 * 1024;

function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read inline image'));
    reader.readAsDataURL(blob);
  });
}

// The frame has no origin of its own, so it can't send the session cookie
// to fetch /inline URLs. Fetch each inline image here, with the session, and
// swap its URL in the document for a data: URL the frame's CSP allows.
async function inlineImages(doc: MailMessageHTML, signal: AbortSignal): Promise<string> {
  let html = doc.html;
  const images = doc.inline_images ?? [];
  const resolved = await Promise.all(
    images.map(async (image) => {
      try {
        const response = await fetch(image.url, { credentials: 'same-origin', signal });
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
  let budget = maxInlineDataChars;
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

export function useMailMessageHTML(userID: string, messageID: string | null, enabled = true) {
  return useQuery({
    queryKey: mailMessageHTMLKey(userID, messageID ?? ''),
    enabled: enabled && Boolean(messageID),
    queryFn: async ({ signal }) => {
      const data = requireData(
        await apiClient.GET('/api/v1/mail/messages/{id}/html', {
          signal,
          params: { path: { id: messageID as string } },
        }),
      );
      return { ...data, html: await inlineImages(data, signal) };
    },
  });
}

interface MailHTMLBodyProps {
  userID: string;
  messageID: string;
  subject: string;
  /** Plain-text alternative, shown when the HTML can't be loaded. */
  textBody?: string;
}

/**
 * Shows a message's sanitized HTML in a frame that can't run script, reach
 * the app's origin, submit forms or load anything remote. Links open in a new
 * tab with no referrer.
 */
export function MailHTMLBody({ userID, messageID, subject, textBody }: MailHTMLBodyProps) {
  const query = useMailMessageHTML(userID, messageID);

  if (query.isPending) {
    return (
      <div className="mail-html-status" role="status" data-testid="mail-message-body">
        <p className="muted">Loading message…</p>
      </div>
    );
  }
  if (query.isError) {
    return textBody ? (
      <div className="mail-message-prose" data-testid="mail-message-body">
        {textBody}
      </div>
    ) : (
      <div className="mail-html-status" role="alert" data-testid="mail-message-body">
        <p className="inline-error">Could not show this message.</p>
      </div>
    );
  }

  const doc = query.data;
  // `csp` is CSP Embedded Enforcement: the browser holds the frame to this
  // policy as well as the one in the document's own meta tag.
  const frameCSP = { csp: doc.content_security_policy } as Record<string, string>;
  return (
    <div className="mail-html-body" data-testid="mail-message-body">
      {doc.remote_content_blocked && (
        <p className="mail-remote-notice" role="status" data-testid="mail-remote-blocked">
          <ImageOff size={15} aria-hidden="true" />
          <span>Remote images in this message are blocked to protect your privacy.</span>
        </p>
      )}
      <iframe
        key={messageID}
        className="mail-html-frame"
        title={subject ? `Message: ${subject}` : 'Message content'}
        data-testid="mail-html-frame"
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        allow=""
        srcDoc={doc.html}
        {...frameCSP}
      />
    </div>
  );
}
