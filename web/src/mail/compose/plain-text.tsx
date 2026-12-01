import type { KeyboardEvent } from 'react';
import { signatureSeparator, signatureTextToHTML } from './signature';

// Block elements end a line in the plain text.
const blockTags = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'LI', 'BLOCKQUOTE', 'PRE', 'UL', 'OL', 'HR']);

// htmlToPlainText turns the editor's HTML into the text a plain-text message
// holds: one line per paragraph, "- " before list items and "> " before
// quoted lines. The HTML is parsed in an inert document, so nothing in it
// loads or runs.
export function htmlToPlainText(html: string): string {
  if (!html.trim()) return '';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const lines: string[] = [];
  let line = '';
  const flush = () => {
    lines.push(line);
    line = '';
  };
  const walk = (node: Node, prefix: string) => {
    if (node.nodeType === Node.TEXT_NODE) {
      line += (node.textContent ?? '').replace(/\s+/gu, ' ');
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.tagName === 'BR') {
      flush();
      line = prefix;
      return;
    }
    if (node.tagName === 'IMG') return;
    if (node.hasAttribute('data-signature')) {
      // A signature starts after its own "-- " line.
      if (line.trim() !== prefix.trim()) flush();
      lines.push(prefix, `${prefix}${signatureSeparator}`);
      line = prefix;
    }
    const block = blockTags.has(node.tagName);
    let inner = prefix;
    if (node.tagName === 'BLOCKQUOTE') inner = `${prefix}> `;
    if (block && line.trim() !== prefix.trim()) flush();
    if (block) line = inner;
    if (node.tagName === 'LI') {
      const ordered = node.parentElement?.tagName === 'OL';
      const index = Array.prototype.indexOf.call(node.parentElement?.children ?? [], node) + 1;
      line += ordered ? `${index}. ` : '- ';
    }
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? '';
      node.childNodes.forEach((child) => walk(child, inner));
      if (href && href !== node.textContent && !href.startsWith('mailto:')) line += ` <${href}>`;
      return;
    }
    node.childNodes.forEach((child) => walk(child, inner));
    if (block) {
      flush();
      line = prefix;
    }
  };
  doc.body.childNodes.forEach((child) => walk(child, ''));
  if (line.trim()) flush();
  const text = lines.map((value) => (value === signatureSeparator ? value : value.trimEnd())).join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  // A message that is only its signature keeps a blank line above it to type on.
  return text.startsWith(`${signatureSeparator}\n`) ? `\n\n${text}` : text;
}

function escapeHTML(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// plainTextToHTML turns plain text back into editor paragraphs when the User
// switches formatting on again.
export function plainTextToHTML(text: string): string {
  return signatureTextToHTML(text, linesToHTML);
}

function linesToHTML(text: string): string {
  if (!text.trim()) return '';
  // The editor writes one paragraph per line, so each line becomes one.
  return text.split('\n').map((line) => (line ? `<p>${escapeHTML(line)}</p>` : '<p></p>')).join('');
}

// hasFormatting reports whether switching to plain text would lose
// something: any mark, list, heading, quote, link or image.
export function hasFormatting(html: string): boolean {
  if (!html.trim()) return false;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.querySelector(':not(p, br, div[data-signature])') !== null;
}

// The Plain text switch in the composer footer.
export function PlainTextSwitch({ checked, onChange, disabled }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="compose-plain-switch">
      <input type="checkbox" role="switch" checked={checked} disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)} />
      <span>Plain text</span>
    </label>
  );
}

// The warning shown before plain text removes the message's formatting.
export function PlainTextWarning({ images, onConfirm, onCancel }: {
  images: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="compose-plain-warning" role="alert" data-testid="compose-plain-warning">
      <p>
        {images
          ? 'Plain text removes the formatting and the images in the message body. Attached files stay.'
          : 'Plain text removes the formatting from this message.'}
      </p>
      <button type="button" className="secondary-button" onClick={onConfirm}>Switch to plain text</button>
      <button type="button" className="secondary-button" autoFocus onClick={onCancel}>Keep formatting</button>
    </div>
  );
}

// The body in plain-text mode: a plain text box, sent as text/plain only.
export function PlainTextBody({ value, onChange, onSubmit, labelledBy, autoFocus }: {
  value: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
  labelledBy: string;
  autoFocus?: boolean;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onSubmit();
    }
  }
  return (
    <textarea className="compose-plain-body" value={value} aria-labelledby={labelledBy} data-testid="compose-plain-body"
      placeholder="Write your message" autoFocus={autoFocus} spellCheck
      onChange={(event) => onChange(event.currentTarget.value)} onKeyDown={onKeyDown} />
  );
}
