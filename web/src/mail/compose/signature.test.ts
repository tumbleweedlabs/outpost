import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailIdentity } from '../identities';
import {
  applySignatureHTML,
  applySignatureText,
  matchingSignatureIDHTML,
  matchingSignatureIDText,
  signatureOf,
  signatureTextToHTML,
  swapSignatureHTML,
  swapSignatureText,
  type SignatureContent,
} from './signature';

const VOID_TAGS = new Set(['BR', 'HR', 'IMG']);

class FakeNode {
  static readonly TEXT_NODE = 3;
  static readonly ELEMENT_NODE = 1;
  nodeType: number;
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  private _textContent: string | null = null;

  constructor(nodeType: number, textContent: string | null = null) {
    this.nodeType = nodeType;
    this._textContent = textContent;
  }

  get textContent(): string | null {
    if (this.nodeType === FakeNode.TEXT_NODE) return this._textContent;
    return this.childNodes.map((child) => child.textContent ?? '').join('');
  }

  set textContent(value: string | null) {
    this._textContent = value;
  }

  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.childNodes.indexOf(this);
    if (index >= 0) this.parentNode.childNodes.splice(index, 1);
    this.parentNode = null;
  }

  replaceWith(next: FakeNode) {
    if (!this.parentNode) return;
    const index = this.parentNode.childNodes.indexOf(this);
    if (index < 0) return;
    next.parentNode = this.parentNode;
    this.parentNode.childNodes.splice(index, 1, next);
    this.parentNode = null;
  }

  before(next: FakeNode) {
    if (!this.parentNode) return;
    const index = this.parentNode.childNodes.indexOf(this);
    if (index < 0) return;
    next.parentNode = this.parentNode;
    this.parentNode.childNodes.splice(index, 0, next);
  }
}

class FakeDocument {
  body: FakeElement;

  constructor(body: FakeElement) {
    this.body = body;
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, new Map(), this);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attrs: Map<string, string>;
  ownerDocument: FakeDocument;

  constructor(tagName: string, attrs: Map<string, string>, doc?: FakeDocument) {
    super(FakeNode.ELEMENT_NODE, null);
    this.tagName = tagName.toUpperCase();
    this.attrs = attrs;
    this.ownerDocument = doc!;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((child): child is FakeElement => child instanceof FakeElement);
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get lastElementChild(): FakeElement | null {
    const list = this.children;
    return list[list.length - 1] ?? null;
  }

  get classList() {
    const tokens = (this.attrs.get('class') ?? '').split(/\s+/u).filter(Boolean);
    return {
      contains: (name: string) => tokens.includes(name),
    };
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name.toLowerCase(), value);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  append(child: FakeNode) {
    child.parentNode = this;
    this.childNodes.push(child);
  }

  prepend(child: FakeNode) {
    child.parentNode = this;
    this.childNodes.unshift(child);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matchSignature = selector === 'div[data-signature]';
    const out: FakeElement[] = [];
    for (const child of this.childNodes) {
      if (!(child instanceof FakeElement)) continue;
      if (matchSignature && child.tagName === 'DIV' && child.hasAttribute('data-signature')) {
        out.push(child);
      }
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  serialize(): string {
    const tag = this.tagName.toLowerCase();
    const attrText = Array.from(this.attrs.entries())
      .map(([k, v]) => ` ${k}="${v}"`)
      .join('');
    if (VOID_TAGS.has(this.tagName)) return `<${tag}${attrText}>`;
    return `<${tag}${attrText}>${this.innerHTML}</${tag}>`;
  }

  get innerHTML(): string {
    return this.childNodes
      .map((child) =>
        child instanceof FakeElement ? child.serialize() : (child.textContent ?? ''),
      )
      .join('');
  }

  set innerHTML(html: string) {
    this.childNodes = [];
    const parsed = parseFragment(html, this.ownerDocument);
    for (const child of parsed.childNodes) {
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }
}

function parseFragment(html: string, doc: FakeDocument): FakeElement {
  const body = new FakeElement('body', new Map(), doc);
  const stack: FakeElement[] = [body];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>|([^<]+)/gu;
  for (const match of html.matchAll(tokenRe)) {
    const [, closing, tagName, rawAttrs, selfClosing, text] = match;
    const parent = stack[stack.length - 1]!;
    if (text !== undefined) {
      parent.append(new FakeNode(FakeNode.TEXT_NODE, text));
      continue;
    }
    const upper = tagName!.toUpperCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i]!.tagName === upper) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const attrs = new Map<string, string>();
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu;
    for (const attrMatch of (rawAttrs ?? '').matchAll(attrRe)) {
      const name = attrMatch[1]!.toLowerCase();
      const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
      attrs.set(name, value);
    }
    const el = new FakeElement(upper, attrs, doc);
    parent.append(el);
    if (!selfClosing && !VOID_TAGS.has(upper)) {
      stack.push(el);
    }
  }
  return body;
}

function parseHTML(html: string): FakeDocument {
  const doc = new FakeDocument(new FakeElement('body', new Map()));
  doc.body = parseFragment(html, doc);
  return doc;
}

class FakeDOMParser {
  parseFromString(html: string) {
    return parseHTML(html);
  }
}

const workSig: SignatureContent = {
  id: 'sig_work',
  html: '<p>Best,<br><strong>Alice</strong></p>',
  text: 'Best,\nAlice',
};

const shortSig: SignatureContent = {
  id: 'sig_short',
  html: '<p>Thanks, Alice</p>',
  text: 'Thanks, Alice',
};

const identityWithDistinctDefaults: MailIdentity = {
  id: 'sid_1',
  account_id: 'mac_1',
  email: 'alice@example.test',
  display_name: 'Alice',
  reply_to: '',
  is_primary: true,
  new_signature_id: workSig.id,
  new_signature_html: workSig.html,
  new_signature_text: workSig.text,
  reply_signature_id: shortSig.id,
  reply_signature_html: shortSig.html,
  reply_signature_text: shortSig.text,
  etag: '"sid_1-1"',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
};

beforeEach(() => {
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('DOMParser', FakeDOMParser);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('signatureOf', () => {
  it('picks new_signature for new messages and reply_signature for replies/forwards', () => {
    expect(signatureOf(identityWithDistinctDefaults, false)).toEqual(workSig);
    expect(signatureOf(identityWithDistinctDefaults, true)).toEqual(shortSig);
  });

  it('returns undefined when the relevant default signature is empty or missing', () => {
    const newOnly: MailIdentity = {
      ...identityWithDistinctDefaults,
      reply_signature_id: '',
      reply_signature_html: '',
      reply_signature_text: '',
    };
    expect(signatureOf(newOnly, false)).toEqual(workSig);
    expect(signatureOf(newOnly, true)).toBeUndefined();

    const emptyBody: MailIdentity = {
      ...identityWithDistinctDefaults,
      new_signature_html: '',
      new_signature_text: '',
    };
    expect(signatureOf(emptyBody, false)).toBeUndefined();
    expect(signatureOf(undefined, false)).toBeUndefined();
  });
});

describe('swapSignatureHTML and applySignatureHTML', () => {
  it('swaps an untouched signature on From change and leaves an edited signature alone', () => {
    const untouched =
      '<p>Hi Bob</p><div data-signature=""><p>Best,<br><strong>Alice</strong></p></div>';
    expect(swapSignatureHTML(untouched, workSig, shortSig)).toBe(
      '<p>Hi Bob</p><div data-signature=""><p>Thanks, Alice</p></div>',
    );
    expect(swapSignatureHTML(untouched, workSig, undefined)).toBe('<p>Hi Bob</p>');

    const edited =
      '<p>Hi Bob</p><div data-signature=""><p>Best,<br><strong>Alice!</strong></p></div>';
    expect(swapSignatureHTML(edited, workSig, shortSig)).toBe(edited);
  });

  it('replaces an existing signature in place (even if edited) or removes it via applySignatureHTML', () => {
    const edited =
      '<p>Hi Bob</p><div data-signature=""><p>Custom edited sig</p></div><p>On Mon, Bob wrote:</p><blockquote><p>Hi</p></blockquote>';
    expect(applySignatureHTML(edited, shortSig)).toBe(
      '<p>Hi Bob</p><div data-signature=""><p>Thanks, Alice</p></div><p>On Mon, Bob wrote:</p><blockquote><p>Hi</p></blockquote>',
    );
    expect(applySignatureHTML(edited, null)).toBe(
      '<p>Hi Bob</p><p>On Mon, Bob wrote:</p><blockquote><p>Hi</p></blockquote>',
    );
  });

  it('inserts a signature above inline reply quotes and forwarded headers when none exists', () => {
    const inlineReply =
      '<p>Sounds good.</p><p>On Mon, Bob wrote:</p><blockquote><p>Dinner?</p></blockquote>';
    expect(applySignatureHTML(inlineReply, workSig)).toBe(
      '<p>Sounds good.</p><div data-signature=""><p>Best,<br><strong>Alice</strong></p></div><p>On Mon, Bob wrote:</p><blockquote><p>Dinner?</p></blockquote>',
    );

    const inlineForward =
      '<p>FYI</p><p>---------- Forwarded message ---------<br>From: Bob</p><p>Details</p>';
    expect(applySignatureHTML(inlineForward, shortSig)).toBe(
      '<p>FYI</p><div data-signature=""><p>Thanks, Alice</p></div><p>---------- Forwarded message ---------<br>From: Bob</p><p>Details</p>',
    );

    // A user's own blockquote without a "wrote:" header stays above the inserted signature.
    const ownBlockquote =
      '<p>As noted:</p><blockquote><p>Keep it simple.</p></blockquote><p>Thoughts?</p>';
    expect(applySignatureHTML(ownBlockquote, shortSig)).toBe(
      '<p>As noted:</p><blockquote><p>Keep it simple.</p></blockquote><p>Thoughts?</p><div data-signature=""><p>Thanks, Alice</p></div>',
    );

    expect(applySignatureHTML('', shortSig)).toBe(
      '<p></p><div data-signature=""><p>Thanks, Alice</p></div>',
    );
  });
});

describe('swapSignatureText and applySignatureText', () => {
  it('swaps untouched plain-text signatures on From change and leaves edited ones alone', () => {
    const untouched = 'Hi Bob\n\n-- \nBest,\nAlice';
    expect(swapSignatureText(untouched, workSig, shortSig)).toBe('Hi Bob\n\n-- \nThanks, Alice');
    expect(swapSignatureText(untouched, workSig, undefined)).toBe('Hi Bob');

    const edited = 'Hi Bob\n\n-- \nBest,\nAlice\nPS: call me';
    expect(swapSignatureText(edited, workSig, shortSig)).toBe(edited);
  });

  it('replaces, inserts above inline quotes, and removes plain-text signatures via applySignatureText', () => {
    const withQuote = 'Sounds good.\n\n-- \nEdited sig\n\nOn Mon, Bob wrote:\n> Dinner?';
    expect(applySignatureText(withQuote, shortSig)).toBe(
      'Sounds good.\n\n-- \nThanks, Alice\n\nOn Mon, Bob wrote:\n> Dinner?',
    );
    expect(applySignatureText(withQuote, null)).toBe(
      'Sounds good.\n\nOn Mon, Bob wrote:\n> Dinner?',
    );

    const noSigWithQuote = 'Sounds good.\n\nOn Mon, Bob wrote:\n> Dinner?';
    expect(applySignatureText(noSigWithQuote, workSig)).toBe(
      'Sounds good.\n\n-- \nBest,\nAlice\n\nOn Mon, Bob wrote:\n> Dinner?',
    );

    // A user's own ">" quote without a "wrote:" line stays above the inserted signature.
    const ownQuote = 'As noted:\n> Keep it simple.\nThoughts?';
    expect(applySignatureText(ownQuote, shortSig)).toBe(
      'As noted:\n> Keep it simple.\nThoughts?\n\n-- \nThanks, Alice',
    );

    expect(applySignatureText('', shortSig)).toBe('\n\n-- \nThanks, Alice');
    expect(applySignatureText('\n\n-- \nThanks, Alice', null)).toBe('');
  });
});

describe('matchingSignatureIDHTML and matchingSignatureIDText', () => {
  const library = [
    { id: 'sig_work', body_html: workSig.html, body_text: workSig.text },
    { id: 'sig_short', body_html: shortSig.html, body_text: shortSig.text },
    { id: 'sig_dup', body_html: shortSig.html, body_text: shortSig.text },
  ];

  it('identifies active, none, edited, and preferred duplicate signatures in HTML', () => {
    expect(matchingSignatureIDHTML('<p>Hello</p>', library)).toBe('');
    expect(
      matchingSignatureIDHTML(
        '<p>Hello</p><div data-signature=""><p>Best,<br><strong>Alice</strong></p></div>',
        library,
      ),
    ).toBe('sig_work');
    expect(
      matchingSignatureIDHTML(
        '<p>Hello</p><div data-signature=""><p>Thanks, Alice</p></div>',
        library,
        'sig_dup',
      ),
    ).toBe('sig_dup');
    expect(
      matchingSignatureIDHTML('<p>Hello</p><div data-signature=""><p>Edited</p></div>', library),
    ).toBeNull();
  });

  it('identifies active, none, edited, and preferred duplicate signatures in plain text', () => {
    expect(matchingSignatureIDText('Hello', library)).toBe('');
    expect(matchingSignatureIDText('Hello\n\n-- \nBest,\nAlice', library)).toBe('sig_work');
    expect(
      matchingSignatureIDText(
        'Hello\n\n-- \nThanks, Alice\n\nOn Mon, Bob wrote:\n> Hi',
        library,
        'sig_dup',
      ),
    ).toBe('sig_dup');
    expect(matchingSignatureIDText('Hello\n\n-- \nCustom', library)).toBeNull();
  });
});

describe('signatureTextToHTML', () => {
  it('keeps the inline quote attribution outside the signature block', () => {
    const toHTML = (text: string) =>
      text
        .split('\n')
        .filter(Boolean)
        .map((l) => `<p>${l}</p>`)
        .join('');
    const converted = signatureTextToHTML(
      'Hello\n\n-- \nThanks, Alice\n\nOn Mon, Bob wrote:\n> Hi',
      toHTML,
    );
    expect(converted).toBe(
      '<p>Hello</p><div data-signature=""><p>Thanks, Alice</p></div><p>On Mon, Bob wrote:</p><p>> Hi</p>',
    );
  });
});
