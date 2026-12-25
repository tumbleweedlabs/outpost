import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import { ThemeProvider } from '@/theme';

import { MailHtmlReader } from './MailHtmlReader';
import { prepareMailHtmlDocument, type PreparedMailHtml } from './html-pipeline';

function createPreparedSample(
  overrides: Partial<{ id: string; html: string; mode: 'blocked' | 'proxy' | 'direct' }> = {},
): PreparedMailHtml {
  const mode = overrides.mode ?? 'blocked';
  const isRemote = mode === 'proxy' || mode === 'direct';
  const csp =
    mode === 'proxy'
      ? "default-src 'none'; img-src data: 'self'; script-src 'none'"
      : mode === 'direct'
        ? "default-src 'none'; img-src data: https: http:; script-src 'none'"
        : "default-src 'none'; img-src data:; script-src 'none'";
  return prepareMailHtmlDocument(
    {
      id: overrides.id ?? 'msg_reader_1',
      html:
        overrides.html ??
        '<!DOCTYPE html><html><head></head><body><p>Hello from Outpost!</p></body></html>',
      content_security_policy: csp,
      remote_content_blocked: !isRemote,
      blocked_remote_count: isRemote ? 0 : 1,
      inline_images: [],
      remote_images_loaded: isRemote,
      remote_image_count: 1,
      sender_address: 'sender@example.com',
      sender_always_loads: false,
    },
    { instanceUrl: 'https://mail.outpost.test' },
  );
}

describe('MailHtmlReader', () => {
  it('sizes inline WebView to full measured content height with scrollable=false and keeps fixed #FFFFFF canvas in Dark mode', async () => {
    const doc = createPreparedSample();

    await render(
      <ThemeProvider initialMode="dark">
        <MailHtmlReader document={doc} subject="Dark mode test" />
      </ThemeProvider>,
    );

    const canvas = screen.getByTestId('mail-html-canvas');
    expect(StyleSheet.flatten(canvas.props.style).backgroundColor).toBe('#FFFFFF');

    const webView = screen.getByTestId('mail-html-webview');
    expect(webView.props.scrollable).toBe(false);
    expect(webView.props.policyMode).toBe('blocked');
    expect(StyleSheet.flatten(webView.props.style).height).toBe(64);

    await fireEvent(webView, 'contentSizeChange', {
      nativeEvent: {
        width: 393,
        height: 1420,
        naturalWidth: 800,
        naturalHeight: 2890,
        baseScale: 0.49125,
        isPotentiallyClipped: false,
      },
    });

    expect(StyleSheet.flatten(screen.getByTestId('mail-html-webview').props.style).height).toBe(
      1420,
    );
    expect(screen.queryByTestId('mail-html-cutoff-bar')).toBeNull();
  });

  it('shows floating "Reset zoom" chip when zoomed and dispatches native reset when tapped', async () => {
    const doc = createPreparedSample();

    await render(
      <ThemeProvider initialMode="light">
        <MailHtmlReader document={doc} subject="Zoom test" />
      </ThemeProvider>,
    );

    expect(screen.queryByTestId('mail-html-reset-zoom')).toBeNull();

    const webView = screen.getByTestId('mail-html-webview');
    expect(webView.props.resetZoomToken).toBe(0);

    await fireEvent(webView, 'zoomChange', {
      nativeEvent: { zoomScale: 1.75, isZoomed: true },
    });

    const resetChip = screen.getByTestId('mail-html-reset-zoom');
    expect(resetChip).toBeTruthy();
    expect(screen.getByText('Reset zoom')).toBeTruthy();

    await fireEvent.press(resetChip);

    expect(screen.getByTestId('mail-html-webview').props.resetZoomToken).toBe(1);
    expect(screen.queryByTestId('mail-html-reset-zoom')).toBeNull();
  });

  it('shows "This message may be cut off. View full message." fallback and opens an in-app full-screen modal sheet under the identical zero-script sandbox', async () => {
    const doc = createPreparedSample({ mode: 'proxy' });

    await render(
      <ThemeProvider initialMode="dark">
        <MailHtmlReader document={doc} subject="Tall newsletter" />
      </ThemeProvider>,
    );

    const inlineWebView = screen.getByTestId('mail-html-webview');
    await fireEvent(inlineWebView, 'contentSizeChange', {
      nativeEvent: {
        width: 393,
        height: 4000,
        naturalWidth: 393,
        naturalHeight: 70000,
        baseScale: 1,
        isPotentiallyClipped: true,
        clippedReason: 'overflow',
      },
    });

    expect(screen.getByTestId('mail-html-cutoff-bar')).toBeTruthy();
    expect(screen.getByText('This message may be cut off.')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('mail-html-view-full-button'));

    const modalWebView = screen.getByTestId('mail-html-full-modal-webview');
    expect(modalWebView.props.scrollable).toBe(true);
    expect(modalWebView.props.html).toBe(doc.html);
    expect(modalWebView.props.policyMode).toBe(doc.securityPolicy.mode);
    expect(modalWebView.props.iosContentRuleListJson).toBe(
      doc.securityPolicy.iosContentRuleListJson,
    );
    expect(modalWebView.props.allowedLinkSchemes).toEqual(doc.securityPolicy.allowedLinkSchemes);

    await fireEvent.press(screen.getByTestId('mail-html-full-modal-close'));
    expect(screen.queryByTestId('mail-html-full-modal-webview')).toBeNull();
  });

  it('routes allowed link schemes to browser, composer, and dialer while dropping unsafe schemes', async () => {
    const doc = createPreparedSample();
    const onOpenExternalUrl = jest.fn();
    const onComposeMailto = jest.fn();
    const onDialTel = jest.fn();

    await render(
      <ThemeProvider initialMode="light">
        <MailHtmlReader
          document={doc}
          onOpenExternalUrl={onOpenExternalUrl}
          onComposeMailto={onComposeMailto}
          onDialTel={onDialTel}
        />
      </ThemeProvider>,
    );

    const webView = screen.getByTestId('mail-html-webview');

    await fireEvent(webView, 'linkPress', {
      nativeEvent: { url: 'https://outpost.example/docs', scheme: 'https' },
    });
    await fireEvent(webView, 'linkPress', {
      nativeEvent: { url: 'mailto:alice@example.com', scheme: 'mailto' },
    });
    await fireEvent(webView, 'linkPress', {
      nativeEvent: { url: 'tel:+15550199', scheme: 'tel' },
    });
    // Unsafe schemes must never invoke any handler even if native ever emitted one.
    await fireEvent(webView, 'linkPress', {
      nativeEvent: { url: 'javascript:alert(1)', scheme: 'javascript' },
    });
    await fireEvent(webView, 'linkPress', {
      nativeEvent: { url: 'file:///etc/passwd', scheme: 'file' },
    });
    await fireEvent(webView, 'linkPress', {
      nativeEvent: { url: 'data:text/html,hi', scheme: 'data' },
    });

    expect(onOpenExternalUrl).toHaveBeenCalledTimes(1);
    expect(onOpenExternalUrl).toHaveBeenCalledWith('https://outpost.example/docs');
    expect(onComposeMailto).toHaveBeenCalledTimes(1);
    expect(onComposeMailto).toHaveBeenCalledWith('mailto:alice@example.com');
    expect(onDialTel).toHaveBeenCalledTimes(1);
    expect(onDialTel).toHaveBeenCalledWith('tel:+15550199');
  });

  it('preserves measuredHeight without remount-collapsing across blocked -> proxy and blocked -> direct upgrades and resets only when messageId changes (#1403)', async () => {
    const blockedDoc = createPreparedSample({
      id: 'msg_upgrade_1',
      mode: 'blocked',
      html: '<!DOCTYPE html><html><head></head><body><p>Safe cached body</p></body></html>',
    });
    const proxyDoc = createPreparedSample({
      id: 'msg_upgrade_1',
      mode: 'proxy',
      html:
        '<!DOCTYPE html><html><head></head><body><p>Safe cached body</p>' +
        '<img src="/api/v1/mail/remote-image?u=a&amp;sig=signed"/></body></html>',
    });
    const directDoc = createPreparedSample({
      id: 'msg_upgrade_1',
      mode: 'direct',
      html:
        '<!DOCTYPE html><html><head></head><body><p>Safe cached body</p>' +
        '<img src="https://cdn.example/hero.jpg"/></body></html>',
    });
    const otherMessageDoc = createPreparedSample({
      id: 'msg_other_2',
      mode: 'blocked',
      html: '<!DOCTYPE html><html><head></head><body><p>Different email</p></body></html>',
    });

    const view = await render(
      <ThemeProvider initialMode="light">
        <MailHtmlReader document={blockedDoc} subject="Upgrade height test" />
      </ThemeProvider>,
    );

    const initialWebView = screen.getByTestId('mail-html-webview');
    const blockedDocumentId = initialWebView.props.documentId as string;
    expect(initialWebView.props.policyMode).toBe('blocked');

    await fireEvent(initialWebView, 'contentSizeChange', {
      nativeEvent: {
        width: 393,
        height: 1280,
        naturalWidth: 393,
        naturalHeight: 1280,
        baseScale: 1,
        isPotentiallyClipped: false,
      },
    });
    await fireEvent(initialWebView, 'zoomChange', {
      nativeEvent: { zoomScale: 1.5, isZoomed: true },
    });
    expect(StyleSheet.flatten(screen.getByTestId('mail-html-webview').props.style).height).toBe(
      1280,
    );
    expect(screen.getByTestId('mail-html-reset-zoom')).toBeTruthy();

    // Upgrade same messageId blocked -> proxy: height MUST remain 1280 (never collapse to 64)
    // while the upgraded document loads in-place, and zoom state resets with native loadDocument.
    await view.rerender(
      <ThemeProvider initialMode="light">
        <MailHtmlReader document={proxyDoc} subject="Upgrade height test" />
      </ThemeProvider>,
    );

    const proxyWebView = screen.getByTestId('mail-html-webview');
    expect(proxyWebView.props.policyMode).toBe('proxy');
    expect(proxyWebView.props.documentId).not.toBe(blockedDocumentId);
    expect(StyleSheet.flatten(proxyWebView.props.style).height).toBe(1280);
    expect(screen.queryByTestId('mail-html-reset-zoom')).toBeNull();

    await fireEvent(proxyWebView, 'contentSizeChange', {
      nativeEvent: {
        width: 393,
        height: 1640,
        naturalWidth: 393,
        naturalHeight: 1640,
        baseScale: 1,
        isPotentiallyClipped: false,
      },
    });
    expect(StyleSheet.flatten(screen.getByTestId('mail-html-webview').props.style).height).toBe(
      1640,
    );

    // Upgrade same messageId -> direct: height MUST remain 1640 until native reports new size.
    await view.rerender(
      <ThemeProvider initialMode="light">
        <MailHtmlReader document={directDoc} subject="Upgrade height test" />
      </ThemeProvider>,
    );

    const directWebView = screen.getByTestId('mail-html-webview');
    expect(directWebView.props.policyMode).toBe('direct');
    expect(StyleSheet.flatten(directWebView.props.style).height).toBe(1640);

    await fireEvent(directWebView, 'contentSizeChange', {
      nativeEvent: {
        width: 393,
        height: 1720,
        naturalWidth: 393,
        naturalHeight: 1720,
        baseScale: 1,
        isPotentiallyClipped: false,
      },
    });
    expect(StyleSheet.flatten(screen.getByTestId('mail-html-webview').props.style).height).toBe(
      1720,
    );

    // Switching to a different messageId MUST reset measuredHeight cleanly back to MIN_MAIL_HTML_HEIGHT (64).
    await view.rerender(
      <ThemeProvider initialMode="light">
        <MailHtmlReader document={otherMessageDoc} subject="Different email" />
      </ThemeProvider>,
    );

    const otherWebView = screen.getByTestId('mail-html-webview');
    expect(otherWebView.props.policyMode).toBe('blocked');
    expect(StyleSheet.flatten(otherWebView.props.style).height).toBe(64);
  });
});
