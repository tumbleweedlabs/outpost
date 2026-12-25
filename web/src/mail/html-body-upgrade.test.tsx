import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { MailHTMLBody, mailMessageHTMLKey, type MailMessageHTML } from './html-body';
import {
  fetchMailMessageHTML,
  getSafePlaceholderMailHTML,
  resolveInlineImages,
  supportsMailHTMLInlineCid,
} from './html-body-loader';
import {
  captureScrollUpgradeAnchor,
  computePreservedScrollTop,
  computeStageHeight,
  hasPendingFrameImages,
  MAIL_HTML_INLINE_CID_CAPABILITY,
  stripRemoteImagesForSafePreview,
} from './html-body-layout';

const BLOCKED_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'; " +
  "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
  "media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

const PROXY_CSP =
  "default-src 'none'; img-src data: 'self'; style-src 'unsafe-inline'; font-src 'none'; " +
  "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
  "media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

const SMALL_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeHTMLDoc(overrides: Partial<MailMessageHTML> = {}): MailMessageHTML {
  return {
    id: 'msg_1',
    html: `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="${BLOCKED_CSP}"></head><body><p>Hello world</p></body></html>`,
    content_security_policy: BLOCKED_CSP,
    remote_content_blocked: true,
    blocked_remote_count: 1,
    inline_images: [],
    remote_images_loaded: false,
    remote_image_count: 1,
    sender_address: 'samira@studio.example',
    sender_always_loads: false,
    ...overrides,
  };
}

function jsonOK<T>(data: T) {
  return {
    data,
    error: undefined,
    response: new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  };
}

function stubFileReader() {
  vi.stubGlobal(
    'FileReader',
    class {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(blob: Blob) {
        void blob.arrayBuffer().then((buf) => {
          this.result = `data:${blob.type};base64,${Buffer.from(buf).toString('base64')}`;
          this.onload?.();
        });
      }
    },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Web Email Reader cid: server-inlining and oversized fallback (#1396)', () => {
  it('checks mail_html_inline_cid capability from cached capabilities', () => {
    const qc = new QueryClient();
    expect(supportsMailHTMLInlineCid(qc, 'usr_1')).toBe(false);

    qc.setQueryData(['capabilities', 'usr_1'], { capabilities: ['other_cap'] });
    expect(supportsMailHTMLInlineCid(qc, 'usr_1')).toBe(false);

    qc.setQueryData(['capabilities', 'usr_1'], {
      capabilities: ['other_cap', MAIL_HTML_INLINE_CID_CAPABILITY],
    });
    expect(supportsMailHTMLInlineCid(qc, 'usr_1')).toBe(true);
  });

  it('requests inline_cid=true when advertised and skips all cid: fetches when server inlined all small images', async () => {
    const serverInlinedHTML = `<!DOCTYPE html><html><body><img src="${SMALL_PNG_DATA_URL}" alt="Logo"></body></html>`;
    const getSpy = vi.spyOn(apiClient, 'GET').mockResolvedValue(
      jsonOK(
        makeHTMLDoc({
          html: serverInlinedHTML,
          inline_images: [],
        }),
      ) as never,
    );
    const fetchSpy = vi.fn<typeof fetch>();

    const controller = new AbortController();
    const result = await fetchMailMessageHTML(
      'msg_1',
      false,
      true,
      controller.signal,
      fetchSpy,
    );

    expect(getSpy).toHaveBeenCalledWith(
      '/api/v1/mail/messages/{id}/html',
      expect.objectContaining({
        params: { path: { id: 'msg_1' }, query: { inline_cid: true } },
      }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.html).toBe(serverInlinedHTML);
  });

  it('requests both load_remote=true and inline_cid=true when loading remote images on capable servers', async () => {
    const getSpy = vi.spyOn(apiClient, 'GET').mockResolvedValue(
      jsonOK(
        makeHTMLDoc({
          html: `<!DOCTYPE html><html><body><img src="${SMALL_PNG_DATA_URL}"><img src="/api/v1/mail/remote-image?u=1"></body></html>`,
          content_security_policy: PROXY_CSP,
          remote_content_blocked: false,
          remote_images_loaded: true,
          inline_images: [],
        }),
      ) as never,
    );
    const fetchSpy = vi.fn<typeof fetch>();

    await fetchMailMessageHTML(
      'msg_remote',
      true,
      true,
      new AbortController().signal,
      fetchSpy,
    );

    expect(getSpy).toHaveBeenCalledWith(
      '/api/v1/mail/messages/{id}/html',
      expect.objectContaining({
        params: { path: { id: 'msg_remote' }, query: { load_remote: true, inline_cid: true } },
      }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('preserves fetch fallback for oversized cid: images (> 128 KiB or over 512 KiB cap) while skipping already-inlined ones', async () => {
    const bigURL = '/api/v1/mail/messages/msg_mix/inline?cid=oversized-banner';
    const unreferencedURL = '/api/v1/mail/messages/msg_mix/inline?cid=unused';
    const doc = makeHTMLDoc({
      id: 'msg_mix',
      html:
        `<!DOCTYPE html><html><body>` +
        `<img src="${SMALL_PNG_DATA_URL}" alt="Small icon">` +
        `<img src="${bigURL}" alt="Oversized banner">` +
        `<div style="background:url(&#34;${bigURL}&#34;)"></div>` +
        `</body></html>`,
      inline_images: [
        { content_id: 'oversized-banner', url: bigURL },
        { content_id: 'unused', url: unreferencedURL },
      ],
    });

    const bigBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(bigBytes, { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );
    stubFileReader();

    const outHTML = await resolveInlineImages(doc, new AbortController().signal, fetchSpy);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      bigURL,
      expect.objectContaining({ credentials: 'same-origin' }),
    );
    // Small server-inlined image stays untouched.
    expect(outHTML).toContain(`src="${SMALL_PNG_DATA_URL}"`);
    // Oversized image substituted in both src="..." and style="...&#34;...&#34;".
    expect(outHTML).not.toContain(bigURL);
    expect(outHTML).toContain('src="data:image/png;base64,iVBORw=="');
    expect(outHTML).toContain('url(&#34;data:image/png;base64,iVBORw==&#34;)');
  });

  it('rejects non-raster MIME types like image/svg+xml on the inline fallback path', async () => {
    const svgURL = '/api/v1/mail/messages/msg_svg/inline?cid=bad-svg';
    const doc = makeHTMLDoc({
      id: 'msg_svg',
      html: `<!DOCTYPE html><html><body><img src="${svgURL}"></body></html>`,
      inline_images: [{ content_id: 'bad-svg', url: svgURL }],
    });
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('<svg onload="alert(1)"/>', {
        status: 200,
        headers: { 'Content-Type': 'image/svg+xml' },
      }),
    );

    const outHTML = await resolveInlineImages(doc, new AbortController().signal, fetchSpy);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(outHTML).not.toContain('data:image/svg');
    expect(outHTML).toContain(svgURL);
  });

  it('omits inline_cid on older servers without mail_html_inline_cid and falls back to /inline fetches', async () => {
    const legacyURL = '/api/v1/mail/messages/msg_legacy/inline?cid=logo';
    const getSpy = vi.spyOn(apiClient, 'GET').mockResolvedValue(
      jsonOK(
        makeHTMLDoc({
          id: 'msg_legacy',
          html: `<!DOCTYPE html><html><body><img src="${legacyURL}"></body></html>`,
          inline_images: [{ content_id: 'logo', url: legacyURL }],
        }),
      ) as never,
    );
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      }),
    );
    stubFileReader();

    const result = await fetchMailMessageHTML(
      'msg_legacy',
      false,
      false,
      new AbortController().signal,
      fetchSpy,
    );

    expect(getSpy).toHaveBeenCalledWith(
      '/api/v1/mail/messages/{id}/html',
      expect.objectContaining({
        params: { path: { id: 'msg_legacy' }, query: {} },
      }),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.html).toContain('src="data:image/png;base64,iVBORw=="');
  });
});

describe('Web Email Reader frame-1 safe-HTML paint and remote-image upgrade stability (#1396)', () => {
  it('paints prewarmed load_remote=false safe HTML on frame 1 for both ordinary blocked and always-allowed senders', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const safeDoc = makeHTMLDoc({
      id: 'msg_warm',
      html: '<!DOCTYPE html><html><body><p>Prewarmed safe HTML body</p></body></html>',
      remote_content_blocked: true,
      remote_images_loaded: false,
      remote_image_count: 2,
      sender_always_loads: false,
    });
    qc.setQueryData(mailMessageHTMLKey('usr_1', 'msg_warm', false), safeDoc);

    // Placeholder lookup resolves prewarmed safe HTML for load_remote=true upgrades and never leaks another message.
    expect(getSafePlaceholderMailHTML(qc, 'usr_1', 'msg_warm')).toEqual(safeDoc);
    expect(getSafePlaceholderMailHTML(qc, 'usr_1', 'msg_other', safeDoc)).toBeUndefined();

    // Ordinary blocked prewarmed message paints safe HTML + blocked notice immediately on frame 1 (no loading flash).
    const blockedMarkup = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MailHTMLBody userID="usr_1" messageID="msg_warm" subject="Digest" />
      </QueryClientProvider>,
    );
    expect(blockedMarkup).toContain('data-testid="mail-html-frame"');
    expect(blockedMarkup).toContain('Prewarmed safe HTML body');
    expect(blockedMarkup).toContain('data-testid="mail-remote-notice"');
    expect(blockedMarkup).not.toContain('Loading message');

    // Always-allowed sender with prewarmed safe HTML (e.g. after allowing sender): paints safe HTML on frame 1
    // with NO "Remote images blocked" banner flash while remote HTML resolves.
    const allowedSafeDoc = makeHTMLDoc({
      id: 'msg_allowed',
      html: '<!DOCTYPE html><html><body><p>Always-allowed safe HTML body</p></body></html>',
      remote_content_blocked: true,
      remote_images_loaded: false,
      remote_image_count: 2,
      sender_always_loads: true,
    });
    qc.setQueryData(mailMessageHTMLKey('usr_1', 'msg_allowed', false), allowedSafeDoc);

    const allowedMarkup = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MailHTMLBody userID="usr_1" messageID="msg_allowed" subject="Studio" />
      </QueryClientProvider>,
    );
    expect(allowedMarkup).toContain('data-testid="mail-html-frame"');
    expect(allowedMarkup).toContain('Always-allowed safe HTML body');
    expect(allowedMarkup).not.toContain('Loading message');
    expect(allowedMarkup).not.toContain('data-testid="mail-remote-notice"');
  });

  it('never leaks unverified remote URLs when a cached remote doc fails post-mount verification', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const cachedRemote = makeHTMLDoc({
      id: 'msg_stale_remote',
      html: '<!DOCTYPE html><html><body><img src="https://photos.example/direct.png"></body></html>',
      content_security_policy: PROXY_CSP,
      remote_content_blocked: false,
      remote_images_loaded: true,
      sender_always_loads: true,
    });
    qc.setQueryData(mailMessageHTMLKey('usr_1', 'msg_stale_remote', false), cachedRemote);

    // Without DOMParser (SSR) and with no safe blocked doc, fails closed to Loading instead of exposing direct URLs.
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MailHTMLBody userID="usr_1" messageID="msg_stale_remote" subject="Direct" />
      </QueryClientProvider>,
    );
    expect(markup).not.toContain('https://photos.example/direct.png');
    expect(markup).not.toContain('data-testid="mail-remote-notice"');

    // When a CSP lacks img-src, stripRemoteImagesForSafePreview fails closed (returns null).
    expect(
      stripRemoteImagesForSafePreview({
        html: '<html><body><img src="https://x.test/a.png"></body></html>',
        content_security_policy: "default-src 'none'",
        remote_images_loaded: true,
      }),
    ).toBeNull();
  });

  it('strips remote image URLs and locks CSP to img-src data: when deriving a safe frame-1 preview from cached remote HTML', () => {
    const attrs = new Map<string, string>([
      ['src', 'https://photos.example/hero.png'],
      ['background', 'https://photos.example/bg.png'],
      ['style', `background: #fff url("https://photos.example/css.png") no-repeat; background-image: url("${SMALL_PNG_DATA_URL}")`],
    ]);
    const inlineImgAttrs = new Map<string, string>([['src', SMALL_PNG_DATA_URL]]);
    const metaAttrs = new Map<string, string>([
      ['http-equiv', 'Content-Security-Policy'],
      ['content', PROXY_CSP],
    ]);
    const styleEl = {
      textContent: `.hero { background-image: url("https://photos.example/sheet.png"); } .ok { background: url("${SMALL_PNG_DATA_URL}"); }`,
    };
    const makeEl = (tagName: string, map: Map<string, string>) => ({
      tagName,
      getAttribute: (name: string) => map.get(name) ?? null,
      setAttribute: (name: string, val: string) => {
        map.set(name, val);
      },
      removeAttribute: (name: string) => {
        map.delete(name);
      },
      hasAttribute: (name: string) => map.has(name),
    });
    const remoteEl = makeEl('IMG', attrs);
    const inlineImgEl = makeEl('IMG', inlineImgAttrs);
    const metaEl = makeEl('META', metaAttrs);
    const styleNode = {
      tagName: 'STYLE',
      get textContent() {
        return styleEl.textContent;
      },
      set textContent(v: string) {
        styleEl.textContent = v;
      },
      getAttribute: () => null,
      setAttribute: () => {},
      removeAttribute: () => {},
    };

    vi.stubGlobal(
      'DOMParser',
      class {
        parseFromString() {
          return {
            querySelectorAll() {
              return [remoteEl, inlineImgEl, styleNode, metaEl];
            },
            documentElement: {
              get outerHTML() {
                return (
                  `<html><head><meta http-equiv="Content-Security-Policy" content="${metaAttrs.get('content')}"><style>${styleEl.textContent}</style></head>` +
                  `<body><img src="${inlineImgAttrs.get('src') ?? ''}"><img ${attrs.has('src') ? `src="${attrs.get('src')}"` : ''} style="${attrs.get('style') ?? ''}"></body></html>`
                );
              },
            },
          };
        }
      },
    );

    const cachedRemote = makeHTMLDoc({
      content_security_policy: PROXY_CSP,
      remote_images_loaded: true,
      sender_always_loads: true,
    });
    const preview = stripRemoteImagesForSafePreview(cachedRemote);
    expect(preview).not.toBeNull();
    expect(preview!.remote_images_loaded).toBe(false);
    expect(preview!.content_security_policy).toBe(BLOCKED_CSP);
    expect(attrs.has('src')).toBe(false);
    expect(attrs.has('background')).toBe(false);
    expect(inlineImgAttrs.get('src')).toBe(SMALL_PNG_DATA_URL);
    expect(attrs.get('style')).not.toContain('photos.example');
    expect(attrs.get('style')).toContain(SMALL_PNG_DATA_URL);
    expect(styleEl.textContent).not.toContain('photos.example');
    expect(styleEl.textContent).toContain(SMALL_PNG_DATA_URL);
    expect(metaAttrs.get('content')).toBe(BLOCKED_CSP);
  });

  it('preserves stage height floor and reader scroll position without jumping across safe-HTML -> remote-HTML upgrades', () => {
    const scrollEl = {
      scrollTop: 420,
      getBoundingClientRect: () => ({ top: 100 }) as DOMRect,
    };
    const stageBefore = {
      clientHeight: 1180,
      getBoundingClientRect: () => ({ top: -144 }) as DOMRect, // stageTopInScroll = -144 - 100 + 420 = 176
    };

    const anchor = captureScrollUpgradeAnchor(scrollEl, stageBefore, 1180);
    expect(anchor).toEqual({
      scrollTop: 420,
      stageTopInScroll: 176,
      minStageHeight: 1180,
    });

    // While upgraded remote-image document is still decoding images and temporarily
    // measures shorter (680px), the stage floor holds 1180px so the scrollport cannot clamp.
    expect(Math.max(computeStageHeight(680, 1), anchor.minStageHeight)).toBe(1180);
    // Once images expand the email taller than the floor, it grows smoothly.
    expect(Math.max(computeStageHeight(1420, 1), anchor.minStageHeight)).toBe(1420);
    // Once images finish loading (floor released to 0), natural height applies cleanly.
    expect(Math.max(computeStageHeight(940, 1), 0)).toBe(940);

    // Case 1: No banner shift (stageTopInScroll unchanged at 176) -> scrollTop stays exact 420.
    expect(computePreservedScrollTop(anchor, 176)).toBe(420);

    // Case 2: Remote-images notice (36px) unmounts above the stage while scrolled into the body
    // -> stageTopInScroll shifts 176 -> 140 -> scrollTop compensates 420 -> 384 (0px visual jump).
    expect(computePreservedScrollTop(anchor, 140)).toBe(384);

    // Case 3: Reader at top (scrollTop === 0) stays pinned at 0.
    expect(
      computePreservedScrollTop({ scrollTop: 0, stageTopInScroll: 176, minStageHeight: 1180 }, 140),
    ).toBe(0);

    // Case 4: Multi-message thread where an email below the viewport updates
    // (stageTopInScroll 1500 > scrollTop 200) -> does NOT disturb the user's viewport scroll.
    expect(
      computePreservedScrollTop({ scrollTop: 200, stageTopInScroll: 1500, minStageHeight: 800 }, 1464),
    ).toBe(200);

    // Pending image detection inside iframe documents.
    const docLoading = {
      querySelectorAll: () => [{ complete: true }, { complete: false }],
    } as unknown as Document;
    const docDone = {
      querySelectorAll: () => [{ complete: true }, { complete: true }],
    } as unknown as Document;
    expect(hasPendingFrameImages(docLoading)).toBe(true);
    expect(hasPendingFrameImages(docDone)).toBe(false);
  });
});
