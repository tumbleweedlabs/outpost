import type { MailSignature } from '../api';
import type { MailIdentity } from '../identities';

// The line that starts a signature in plain text: two dashes and a space.
export const signatureSeparator = '-- ';

// A resolved Workspace signature's content, independent of whether it came from
// an identity's new-message default, its reply/forward default, or the composer's
// Insert signature menu.
export interface SignatureContent {
  id: string;
  html: string;
  text: string;
}

export function signatureContent(
  sig: Pick<MailSignature, 'id' | 'body_html' | 'body_text'>,
): SignatureContent {
  return { id: sig.id, html: sig.body_html, text: sig.body_text };
}

// The default signature a message from this identity carries: its new-message
// signature for new drafts, or its reply/forward signature for replies & forwards.
export function signatureOf(
  identity: MailIdentity | undefined,
  reply: boolean,
): SignatureContent | undefined {
  if (!identity) return undefined;
  const id = reply ? identity.reply_signature_id : identity.new_signature_id;
  const html = reply ? identity.reply_signature_html : identity.new_signature_html;
  const text = reply ? identity.reply_signature_text : identity.new_signature_text;
  if (!id || !html) return undefined;
  return { id, html, text };
}

const signatureSelector = 'div[data-signature]';
const blockTags = new Set([
  'P',
  'DIV',
  'H1',
  'H2',
  'H3',
  'LI',
  'BLOCKQUOTE',
  'PRE',
  'UL',
  'OL',
  'HR',
]);
const forwardHeaderPrefix = '---------- Forwarded message ---------';

function parse(html: string) {
  return new DOMParser().parseFromString(html, 'text/html').body;
}

// canonical reduces signature HTML to its words, line breaks, marks and
// links, so the server's cleaned copy and the editor's copy of the same
// signature compare equal while any edit the User makes does not.
function canonical(root: Node): string {
  let out = '';
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.textContent ?? '').replace(/\s+/gu, ' ');
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.tagName === 'BR') {
      if (!node.classList.contains('ProseMirror-trailingBreak')) out += '\n';
      return;
    }
    const block = blockTags.has(node.tagName);
    // A paragraph (the server writes a div as one) is plain; any other block
    // keeps its name, so turning a line into a heading or a list is an edit.
    if (block)
      out +=
        node.tagName === 'P' || node.tagName === 'DIV'
          ? '\n\n'
          : `\n\n<${node.tagName.toLowerCase()}>`;
    const inline = !block ? node.tagName.toLowerCase() : '';
    const attr =
      node.tagName === 'A'
        ? ` ${node.getAttribute('href') ?? ''}`
        : node.tagName === 'IMG'
          ? ` ${node.getAttribute('src') ?? ''}`
          : '';
    if (inline) out += `<${inline}${attr}>`;
    node.childNodes.forEach(walk);
    if (inline) out += `</${inline}>`;
    if (block) out += '\n\n';
  };
  root.childNodes.forEach(walk);
  return out
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function signatureBlock(doc: Document, sig: SignatureContent) {
  const block = doc.createElement('div');
  block.setAttribute('data-signature', '');
  block.innerHTML = sig.html;
  return block;
}

// Finds the element before which a new signature should be inserted so it sits
// above an inline quoted reply ("On ..., ... wrote:" + blockquote) or inline
// forwarded message header, without splitting a user's own blockquote.
function inlineQuoteAnchorHTML(root: Element): Element | undefined {
  const children = Array.from(root.children);
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!;
    if (child.tagName === 'BLOCKQUOTE' && i > 0) {
      const prev = children[i - 1]!;
      if (prev.tagName === 'P' && /wrote:\s*$/u.test(prev.textContent ?? '')) {
        return prev;
      }
    }
    if (
      child.tagName === 'P' &&
      (child.textContent ?? '').trimStart().startsWith(forwardHeaderPrefix)
    ) {
      return child;
    }
  }
  return undefined;
}

function insertSignatureBlockHTML(root: Element, doc: Document, sig: SignatureContent) {
  const quote = inlineQuoteAnchorHTML(root);
  const block = signatureBlock(doc, sig);
  if (quote) {
    if (quote === root.firstElementChild) root.prepend(doc.createElement('p'));
    quote.before(block);
  } else {
    if (!root.lastElementChild) root.append(doc.createElement('p'));
    root.append(block);
  }
}

// swapSignatureHTML changes the signature in an HTML body from the one the
// old identity added to the new identity's. A signature the User has edited
// (its words, marks or links no longer match the old identity's) or removed
// is theirs, and stays as it is. A body with no signature, from an identity
// that had none, gains the new one above any quote typed into it.
export function swapSignatureHTML(
  body: string,
  old: SignatureContent | undefined,
  next: SignatureContent | undefined,
): string {
  if (old && next && old.id === next.id && old.html === next.html) return body;
  const root = parse(body);
  const doc = root.ownerDocument;
  const current = root.querySelector(signatureSelector);
  if (current) {
    if (!old || canonical(current) !== canonical(parse(old.html))) return body;
    if (next && next.html) current.replaceWith(signatureBlock(doc, next));
    else current.remove();
    return root.innerHTML;
  }
  if (old || !next || !next.html) return body;
  insertSignatureBlockHTML(root, doc, next);
  return root.innerHTML;
}

// applySignatureHTML explicitly inserts, replaces, or removes the signature
// block in an HTML body (invoked from the composer's Insert signature menu).
// Unlike swapSignatureHTML, it replaces an existing signature block in place
// even if the User had edited it, and removes it when next is null.
export function applySignatureHTML(body: string, next: SignatureContent | null): string {
  const root = parse(body);
  const doc = root.ownerDocument;
  const blocks = Array.from(root.querySelectorAll(signatureSelector));
  if (blocks.length > 0) {
    const [first, ...extras] = blocks;
    for (const extra of extras) extra.remove();
    if (next && next.html) {
      first!.replaceWith(signatureBlock(doc, next));
    } else {
      first!.remove();
    }
    return root.innerHTML;
  }
  if (!next || !next.html) return body;
  insertSignatureBlockHTML(root, doc, next);
  return root.innerHTML;
}

// matchingSignatureIDHTML returns the Workspace signature ID matching the
// body's current div[data-signature], '' when no signature block is present
// ("No signature"), or null when a signature block exists that does not match
// any saved signature (e.g. edited by the User).
export function matchingSignatureIDHTML(
  body: string,
  signatures: readonly Pick<MailSignature, 'id' | 'body_html'>[],
  preferredID?: string,
): string | null {
  const root = parse(body);
  const block = root.querySelector(signatureSelector);
  if (!block) return '';
  const bodyCanon = canonical(block);
  if (preferredID) {
    const preferred = signatures.find((sig) => sig.id === preferredID && sig.body_html !== '');
    if (preferred && canonical(parse(preferred.body_html)) === bodyCanon) return preferred.id;
  }
  const matched = signatures.find(
    (sig) => sig.body_html !== '' && canonical(parse(sig.body_html)) === bodyCanon,
  );
  return matched ? matched.id : null;
}

function plainSignature(sig: SignatureContent) {
  return `${signatureSeparator}\n${sig.text}`;
}

// A signature's words line by line, without blank lines: the editor and the
// server space paragraphs differently, and that is not an edit.
function lineWords(text: string) {
  return text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
    .join('\n');
}

// True at the start of an inline reply attribution ("... wrote:" followed by a
// ">" line) or an inline forwarded message header, so inserting a signature
// places it above quoted originals without splitting a user's own ">" quote.
function isReplyQuoteStart(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  if (line.startsWith(forwardHeaderPrefix)) return true;
  if (/wrote:\s*$/u.test(line) && (lines[index + 1] ?? '').startsWith('>')) return true;
  return false;
}

function isSignatureEndBoundary(lines: readonly string[], index: number): boolean {
  return isReplyQuoteStart(lines, index) || (lines[index] ?? '').startsWith('>');
}

// textSignature finds the signature in a plain-text body: the lines after the
// "-- " line, up to the quote or the end, without the blank lines that follow.
function textSignature(lines: readonly string[]) {
  const start = lines.indexOf(signatureSeparator);
  if (start < 0) return undefined;
  let end = lines.findIndex((_, index) => index > start && isSignatureEndBoundary(lines, index));
  if (end < 0) end = lines.length;
  while (end > start + 1 && lines[end - 1]!.trim() === '') end -= 1;
  return { start, end, text: lines.slice(start + 1, end).join('\n') };
}

function untouchedText(lines: readonly string[], sig: SignatureContent | undefined) {
  const found = textSignature(lines);
  if (!found || !sig) return undefined;
  return lineWords(found.text) === lineWords(sig.text) ? found : undefined;
}

function removeTextSignature(
  lines: readonly string[],
  found: { start: number; end: number },
): string {
  const head = lines.slice(0, found.start);
  const tail = lines.slice(found.end);
  while (head.length > 0 && head[head.length - 1]!.trim() === '') head.pop();
  while (tail.length > 0 && tail[0]!.trim() === '') tail.shift();
  if (head.length === 0) return tail.join('\n');
  if (tail.length === 0) return head.join('\n');
  return `${head.join('\n')}\n\n${tail.join('\n')}`;
}

function insertTextSignature(
  body: string,
  lines: readonly string[],
  next: SignatureContent,
): string {
  const quote = lines.findIndex((_, index) => isReplyQuoteStart(lines, index));
  if (quote < 0) return `${body.trimEnd()}\n\n${plainSignature(next)}`;
  const before = lines.slice(0, quote).join('\n').trimEnd();
  return `${before}\n\n${plainSignature(next)}\n\n${lines.slice(quote).join('\n')}`;
}

// swapSignatureText does the same for a plain-text body, where the signature
// is the old identity's text after a "-- " line. It is swapped only while
// every line of it is still there as it was, and nothing was added to it.
export function swapSignatureText(
  body: string,
  old: SignatureContent | undefined,
  next: SignatureContent | undefined,
): string {
  if (old && next && old.id === next.id && old.text === next.text) return body;
  const lines = body.split('\n');
  if (textSignature(lines)) {
    const found = untouchedText(lines, old);
    if (!found) return body;
    if (next && next.text) {
      const head = lines.slice(0, found.start);
      const tail = lines.slice(found.end);
      return [...head, ...plainSignature(next).split('\n'), ...tail].join('\n');
    }
    return removeTextSignature(lines, found);
  }
  if (old || !next || !next.text) return body;
  return insertTextSignature(body, lines, next);
}

// applySignatureText explicitly inserts, swaps, or removes the plain-text
// signature block ("-- \n...") from the composer's Insert signature menu.
export function applySignatureText(body: string, next: SignatureContent | null): string {
  const lines = body.split('\n');
  const found = textSignature(lines);
  if (found) {
    if (next && next.text) {
      const head = lines.slice(0, found.start);
      const tail = lines.slice(found.end);
      return [...head, ...plainSignature(next).split('\n'), ...tail].join('\n');
    }
    return removeTextSignature(lines, found);
  }
  if (!next || !next.text) return body;
  return insertTextSignature(body, lines, next);
}

// matchingSignatureIDText reports which Workspace signature matches the
// plain-text signature block, '' when no "-- " block exists ("No signature"),
// or null when a "-- " block exists that does not match any saved signature.
export function matchingSignatureIDText(
  body: string,
  signatures: readonly Pick<MailSignature, 'id' | 'body_text'>[],
  preferredID?: string,
): string | null {
  const found = textSignature(body.split('\n'));
  if (!found) return '';
  const foundWords = lineWords(found.text);
  if (preferredID) {
    const preferred = signatures.find((sig) => sig.id === preferredID && sig.body_text !== '');
    if (preferred && lineWords(preferred.body_text) === foundWords) return preferred.id;
  }
  const matched = signatures.find(
    (sig) => sig.body_text !== '' && lineWords(sig.body_text) === foundWords,
  );
  return matched ? matched.id : null;
}

// withoutSignature is the body with the identity's untouched signature taken
// out, to tell whether the User has written anything. A signature they typed
// into counts as writing.
export function withoutSignatureHTML(body: string, sig: SignatureContent | undefined): string {
  if (!sig || !sig.html || !body.includes('data-signature')) return body;
  const root = parse(body);
  const block = root.querySelector(signatureSelector);
  if (!block || canonical(block) !== canonical(parse(sig.html))) return body;
  block.remove();
  return root.innerHTML;
}

export function withoutSignatureText(body: string, sig: SignatureContent | undefined): string {
  const lines = body.split('\n');
  const found = untouchedText(lines, sig);
  return found ? [...lines.slice(0, found.start), ...lines.slice(found.end)].join('\n') : body;
}

// Plain text to HTML and back keep the signature a signature: the HTML block
// becomes a "-- " line and the text below it, and the other way round.
export function signatureTextToHTML(text: string, toHTML: (text: string) => string): string {
  const lines = text.split('\n');
  const separator = lines.lastIndexOf(signatureSeparator);
  if (separator < 0) return toHTML(text);
  let end = lines.findIndex(
    (_, index) => index > separator && isSignatureEndBoundary(lines, index),
  );
  if (end < 0) end = lines.length;
  const signature = lines
    .slice(separator + 1, end)
    .join('\n')
    .trim();
  const before = toHTML(lines.slice(0, separator).join('\n').trimEnd());
  const after = toHTML(lines.slice(end).join('\n').trim());
  if (!signature) return before + after;
  return `${before || '<p></p>'}<div data-signature="">${toHTML(signature)}</div>${after}`;
}
