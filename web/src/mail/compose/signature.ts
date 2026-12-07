import type { MailIdentity } from '../identities';

// The line that starts a signature in plain text: two dashes and a space.
export const signatureSeparator = '-- ';

// The signature a message from this identity carries: on every new message,
// and on replies and forwards only when the identity asks for it.
export function signatureOf(identity: MailIdentity | undefined, reply: boolean): MailIdentity | undefined {
  if (!identity?.signature_html || (reply && !identity.signature_on_replies)) return undefined;
  return identity;
}

const signatureSelector = 'div[data-signature]';
const blockTags = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'LI', 'BLOCKQUOTE', 'PRE', 'UL', 'OL', 'HR']);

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
    if (block) out += node.tagName === 'P' || node.tagName === 'DIV' ? '\n\n' : `\n\n<${node.tagName.toLowerCase()}>`;
    const inline = !block ? node.tagName.toLowerCase() : '';
    const attr = node.tagName === 'A'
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
  return out.replace(/ *\n */gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
}

function signatureBlock(doc: Document, identity: MailIdentity) {
  const block = doc.createElement('div');
  block.setAttribute('data-signature', '');
  block.innerHTML = identity.signature_html;
  return block;
}

// swapSignatureHTML changes the signature in an HTML body from the one the
// old identity added to the new identity's. A signature the User has edited
// (its words, marks or links no longer match the old identity's) or removed
// is theirs, and stays as it is. A body with no signature, from an identity
// that had none, gains the new one above any quote typed into it.
export function swapSignatureHTML(body: string, old: MailIdentity | undefined, next: MailIdentity | undefined): string {
  const root = parse(body);
  const doc = root.ownerDocument;
  const current = root.querySelector(signatureSelector);
  if (current) {
    if (!old || canonical(current) !== canonical(parse(old.signature_html))) return body;
    if (next) current.replaceWith(signatureBlock(doc, next));
    else current.remove();
    return root.innerHTML;
  }
  if (old || !next) return body;
  const quote = Array.from(root.children).find((child) => child.tagName === 'BLOCKQUOTE');
  const block = signatureBlock(doc, next);
  if (quote) {
    quote.before(block);
  } else {
    if (!root.lastElementChild) root.append(doc.createElement('p'));
    root.append(block);
  }
  return root.innerHTML;
}

function plainSignature(identity: MailIdentity) {
  return `${signatureSeparator}\n${identity.signature_text}`;
}

// A signature's words line by line, without blank lines: the editor and the
// server space paragraphs differently, and that is not an edit.
function lineWords(text: string) {
  return text.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim() !== '').join('\n');
}

// textSignature finds the signature in a plain-text body: the lines after the
// "-- " line, up to the quote or the end, without the blank lines that follow.
function textSignature(lines: readonly string[]) {
  const start = lines.indexOf(signatureSeparator);
  if (start < 0) return undefined;
  let end = lines.findIndex((line, index) => index > start && line.startsWith('>'));
  if (end < 0) end = lines.length;
  while (end > start + 1 && lines[end - 1]!.trim() === '') end -= 1;
  return { start, end, text: lines.slice(start + 1, end).join('\n') };
}

function untouchedText(lines: readonly string[], identity: MailIdentity | undefined) {
  const found = textSignature(lines);
  if (!found || !identity) return undefined;
  return lineWords(found.text) === lineWords(identity.signature_text) ? found : undefined;
}

// swapSignatureText does the same for a plain-text body, where the signature
// is the old identity's text after a "-- " line. It is swapped only while
// every line of it is still there as it was, and nothing was added to it.
export function swapSignatureText(body: string, old: MailIdentity | undefined, next: MailIdentity | undefined): string {
  const lines = body.split('\n');
  if (textSignature(lines)) {
    const found = untouchedText(lines, old);
    if (!found) return body;
    const head = lines.slice(0, found.start);
    const tail = lines.slice(found.end);
    if (next) return [...head, ...plainSignature(next).split('\n'), ...tail].join('\n');
    while (head.length > 0 && head[head.length - 1]!.trim() === '') head.pop();
    return [...head, ...tail].join('\n').replace(/^\n+/u, '');
  }
  if (old || !next) return body;
  const quote = lines.findIndex((line) => line.startsWith('>'));
  if (quote < 0) return `${body.trimEnd()}\n\n${plainSignature(next)}`;
  const before = lines.slice(0, quote).join('\n').trimEnd();
  return `${before}\n\n${plainSignature(next)}\n\n${lines.slice(quote).join('\n')}`;
}

// withoutSignature is the body with the identity's untouched signature taken
// out, to tell whether the User has written anything. A signature they typed
// into counts as writing.
export function withoutSignatureHTML(body: string, identity: MailIdentity | undefined): string {
  if (!identity || !body.includes('data-signature')) return body;
  const root = parse(body);
  const block = root.querySelector(signatureSelector);
  if (!block || canonical(block) !== canonical(parse(identity.signature_html))) return body;
  block.remove();
  return root.innerHTML;
}

export function withoutSignatureText(body: string, identity: MailIdentity | undefined): string {
  const lines = body.split('\n');
  const found = untouchedText(lines, identity);
  return found ? [...lines.slice(0, found.start), ...lines.slice(found.end)].join('\n') : body;
}

// Plain text to HTML and back keep the signature a signature: the HTML block
// becomes a "-- " line and the text below it, and the other way round.
export function signatureTextToHTML(text: string, toHTML: (text: string) => string): string {
  const lines = text.split('\n');
  const separator = lines.lastIndexOf(signatureSeparator);
  if (separator < 0) return toHTML(text);
  let end = lines.findIndex((line, index) => index > separator && line.startsWith('>'));
  if (end < 0) end = lines.length;
  const signature = lines.slice(separator + 1, end).join('\n').trim();
  const before = toHTML(lines.slice(0, separator).join('\n').trimEnd());
  const after = toHTML(lines.slice(end).join('\n').trim());
  if (!signature) return before + after;
  return `${before || '<p></p>'}<div data-signature="">${toHTML(signature)}</div>${after}`;
}
