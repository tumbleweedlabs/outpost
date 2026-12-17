# Research: Expo DOM Components for Sandboxed HTML Mail (ADR-0034) and Notes CodeMirror 6 on iOS and Android

- **Tracking issue:** [#976](https://github.com/tumbleweedlabs/outpost/issues/976) (parent map [#975](https://github.com/tumbleweedlabs/outpost/issues/975), informs [#985](https://github.com/tumbleweedlabs/outpost/issues/985))
- **Scope:** Primary-source technical verification of Expo DOM components (`"use dom"`), `@expo/dom-webview`, `react-native-webview`, Apple `WKWebView` / WebKit, Android `WebView`, CodeMirror 6, and Outpost's existing `internal/mail/` and `web/src/{mail,notes}/` codebases.

---

## Executive Summary

1. **Do NOT use Expo DOM components (`"use dom"`) for untrusted HTML Mail.** Expo DOM requires JavaScript enabled inside the WebView, runs production bundles from `file://` with `allowFileAccess: true`, `allowFileAccessFromFileURLs: true`, and `allowingReadAccessToURL: "file://"` (and on iOS `@expo/dom-webview` calls `loadFileURL(_:allowingReadAccessTo: URL(fileURLWithPath: "/"))` and injects `window.ReactNativeWebView.postMessage` into *all* child frames with `forMainFrameOnly: false`). Furthermore, WebKit / iOS `WKWebView` does **not** implement `<iframe csp="...">` (CSP Embedded Enforcement), and `@expo/dom-webview` does not expose `onOpenWindow`, `onShouldStartLoadWithRequest`, or `javaScriptEnabled={false}`.
2. **Use a dedicated native WebView for HTML Mail (ideally a thin Expo native module wrapping `WKWebView` + `android.webkit.WebView`), with native-layer `cid:` inlining and network/navigation enforcement.**
   - **iOS (`WKWebView`):** `WKWebsiteDataStore.nonPersistent()`, `defaultWebpagePreferences.allowsContentJavaScript = false` (blocks all email JS while still allowing Outpost's measurement/scale script in the isolated `WKContentWorld.defaultClient`), `WKContentRuleList` network blocking, `loadHTMLString(html, baseURL: nil)`, and `WKNavigationDelegate` + `WKUIDelegate` (`createWebViewWith`) link interception.
   - **Android (`android.webkit.WebView`):** `javaScriptEnabled = false`, `allowFileAccess = false`, `allowFileAccessFromFileURLs = false`, `allowUniversalAccessFromFileURLs = false`, `domStorageEnabled = false`, `setSupportMultipleWindows(true)`, `WebViewClient.shouldInterceptRequest` network firewall, `shouldOverrideUrlLoading` + `WebChromeClient.onCreateWindow` link interception, and native `getContentHeight()` / overview-mode zoom (or a hardened non-Expo-DOM static shell hosting `<iframe srcdoc sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" csp="...">`, since Android WebView *does* support CSPEE).
   - **Critical server/client gap found for mobile Mail:** `internal/mail/remote_images.go:35` emits `proxyCSP` with `img-src data: 'self'` and root-relative `/api/v1/mail/remote-image?...` URLs. Inside a local/opaque mobile WebView, `'self'` does not match the Outpost server origin and root-relative URLs will fail unless either (a) the native layer fetches the HMAC-signed proxy images and inlines them as `data:` URLs (preserving zero WebView network access), or (b) proxy URLs are rewritten to absolute Outpost URLs and the CSP + native firewall allowlist that exact proxy origin/path.
   - **Zero Bearer token exposure:** Native code fetches `GET /api/v1/mail/messages/{id}/html` and each `inline_images[i].url` with the OAuth Bearer token, validates the raster MIME allowlist and 48 MiB budget, and substitutes `data:` URLs before passing HTML into an ephemeral, cookie-less WebView.
3. **Expo DOM (`"use dom"`) IS a strong, pragmatic host for Notes CodeMirror 6** (first-party trusted user Markdown, explicitly endorsed by Expo for rich-text/Markdown editors), provided we:
   - Keep `unstable_useExpoModulesBridge: false` (default) and communicate strictly via typed native actions + `useDOMImperativeHandle`.
   - Hide iOS's native WebView accessory bar (`dom={{ hideKeyboardAccessoryView: true }}`) and render the mobile formatting bar **natively** above the keyboard (`react-native-keyboard-controller` `KeyboardStickyView`), avoiding `WKWebView` `position: fixed` / `visualViewport` jank.
   - Never use `dom={{ matchContents: true }}` for long notes (breaks CodeMirror viewport virtualization and cursor scroll-into-view); give the DOM component `flex: 1` and let CodeMirror's `.cm-scroller` scroll.
   - Keep a pooled/single mounted Notes DOM WebView across note switches to amortize 100–300 ms WebView process cold-start, debounce `onDocChange` over the async bridge, and resolve Outpost palette tokens on native if supporting iOS < 17.5 / Android WebView < 123 (where CSS `light-dark()` is unsupported).
   - Refactor `web/src/notes/markdown-editor.tsx` and **6 transitive extension modules** (`wikilink-editor.ts`, `attachment-widgets.ts`, `attachment-actions.ts`, `table-editor.ts`, `item-link-api.ts`, `resume.ts`/`editor-position.ts`, plus `external-links.ts`) behind host-injected Facet adapters so the CodeMirror 6 core runs cleanly in both `web/` and `mobile/`.

---

## Part 1: Sandboxed HTML Mail (`ADR-0034`) — Expo DOM vs Native WebView

### 1.1 How Expo DOM Components (`"use dom"`) Work Under the Hood

Primary sources:
- [Expo DOM Components guide (`docs/pages/guides/dom-components.mdx`)](https://github.com/expo/expo/blob/main/docs/pages/guides/dom-components.mdx)
- [`packages/expo/src/dom/base.ts`](https://github.com/expo/expo/blob/main/packages/expo/src/dom/base.ts)
- [`packages/expo/src/dom/dom.types.ts`](https://github.com/expo/expo/blob/main/packages/expo/src/dom/dom.types.ts)
- [`packages/expo/src/dom/webview-wrapper.tsx`](https://github.com/expo/expo/blob/main/packages/expo/src/dom/webview-wrapper.tsx)
- [`packages/expo/src/dom/injection.ts`](https://github.com/expo/expo/blob/main/packages/expo/src/dom/injection.ts)
- [`packages/@expo/dom-webview/ios/DomWebView.swift`](https://github.com/expo/expo/blob/main/packages/%40expo/dom-webview/ios/DomWebView.swift)
- [`packages/@expo/dom-webview/android/src/main/java/expo/modules/webview/DomWebView.kt`](https://github.com/expo/expo/blob/main/packages/%40expo/dom-webview/android/src/main/java/expo/modules/webview/DomWebView.kt)
- [`packages/@expo/dom-webview/src/DomWebView.types.ts`](https://github.com/expo/expo/blob/main/packages/%40expo/dom-webview/src/DomWebView.types.ts)

Key verified facts:

| Mechanism | Verified Implementation Detail | Primary Source |
|---|---|---|
| **Bundling & WebView runtime** | Metro compiles every `"use dom"` file into a separate single-page React DOM web bundle. On iOS/Android, Expo wraps it in `@expo/dom-webview` (default in SDK 56+) or `react-native-webview` (SDK ≤ 55, or `dom={{ useExpoDOMWebView: false }}`). | `dom-components.mdx`, `webview-wrapper.tsx:76-78`, `dom.types.ts:28-38` |
| **Origin / URL scheme** | **Dev:** `new URL('/_expo/@dom', devServer.url)` (`http://<metro-host>:8081/_expo/@dom/...`; not a Secure Context unless `--tunnel` HTTPS). **Prod Android:** `file:///android_asset/www.bundle/...`. **Prod iOS:** `www.bundle/...` resolved in app bundle and loaded via `WKWebView.loadFileURL(url, allowingReadAccessTo: URL(fileURLWithPath: "/"))`. **OTA (`expo-updates`):** `.expo-internal` `file://` directory. | `packages/expo/src/dom/base.ts:8-63`, `DomWebView.swift:182-189`, `dom-components.mdx` |
| **Props marshalling** | Must be JSON-serializable (`string`, `number`, `boolean`, `null`, plain objects/arrays; no `children`, no `Date`, no nested functions). Initial props arrive via `injectedJavaScriptObject.initialProps`; subsequent updates call `webviewRef.injectJavaScript(getInjectEventScript({ type: '$$props', data }))`, dispatching `CustomEvent("$$dom_event")` on `window` and re-rendering the DOM React root asynchronously. | `webview-wrapper.tsx:86-114, 152-157`, `injection.ts:9-16`, `dom-components.mdx` |
| **Callbacks ("Native Actions")** | Top-level function props are stripped from `props` and registered by name (`smartActions.names`). Calling them from DOM posts `{ type: '$$native_action', data: { uid, actionId, args } }` through `window.ReactNativeWebView.postMessage`; native invokes the JS function and resolves/rejects back via `injectJavaScript` (`$$native_action_result`). Always async. | `webview-wrapper.tsx:92-108, 192-220`, `injection.ts:3-4`, `dom-components.mdx` |
| **Imperative calls (`useDOMImperativeHandle`)** | DOM registers method names (`$$register_dom_imperative_handle_props`); native calls `webviewRef.injectJavaScript('window._domRefProxy.<fn>(...)')`. | `webview-wrapper.tsx:52-74`, `dom-components.mdx` |
| **`matchContents`** | Injects a `ResizeObserver` on `document.body` that posts `{ width, height }` via `window.ReactNativeWebView.postMessage` (`$$match_contents_event`), updating `containerStyle` on native. | `injection.ts:18-50`, `webview-wrapper.tsx:161, 174-182` |
| **JavaScript requirement** | **Mandatory.** Both `@expo/dom-webview` (`DomWebView.kt:192`: `settings.javaScriptEnabled = true`) and Expo's bridge require JS enabled; React DOM, prop hydration, actions, and `matchContents` cannot run with JS off. | `DomWebView.kt:190-200`, `webview-wrapper.tsx:148-167` |
| **Permissive default security flags** | `webview-wrapper.tsx:121-124` hardcodes `originWhitelist: ['*']`, `allowFileAccess: true`, `allowFileAccessFromFileURLs: true`, `allowingReadAccessToURL: 'file://'`. `@expo/dom-webview` hardcodes `allowingReadAccessTo: URL(fileURLWithPath: "/")` (`DomWebView.swift:185`), `settings.allowFileAccess = true` + `settings.allowFileAccessFromFileURLs = true` (`DomWebView.kt:194-195`), and injects `window.ReactNativeWebView.postMessage` with **`forMainFrameOnly: false`** (`DomWebView.swift:366`). | `webview-wrapper.tsx:121-124`, `DomWebView.swift:185, 207, 216, 366`, `DomWebView.kt:192-198` |
| **Missing navigation/security hooks in `@expo/dom-webview`** | `@expo/dom-webview` does **not** implement `onShouldStartLoadWithRequest`, `onOpenWindow`, `javaScriptEnabled`, `incognito`, `originWhitelist`, or `setSupportMultipleWindows`. On iOS, `DomWebView.swift` implements neither `webView(_:decidePolicyFor:decisionHandler:)` nor `webView(_:createWebViewWith:for:windowFeatures:)` — `originWhitelist`, `allowFileAccess`, and `allowFileAccessFromFileURLs` are typed as `UnsupportedWebViewProps`. | `DomWebView.types.ts:242-255`, `DomWebView.swift:247-259`, `DomWebView.kt:202-246` |
| **`unstable_useExpoModulesBridge`** | Default `false`. Expo's own JSDoc states: *"The proxy forwards calls to the host JS runtime via a bridge that effectively runs arbitrary JavaScript in that runtime, so any third-party script or script-injection vulnerability in the DOM bundle gains the same capability. Leave disabled unless the bundle is fully trusted."* | `packages/expo/src/dom/dom.types.ts:40-63` |

---

### 1.2 Verification of `ADR-0034` Security Boundaries on iOS `WKWebView` and Android `WebView`

Outpost's web mail reader (`docs/adr/0034-mail-html-auto-sizing-and-scale-to-fit.md:11-26`, `web/src/mail/html-body.tsx:727-763`, `internal/mail/mailhtml/sanitize.go:24-26, 79-83`) relies on four defense-in-depth layers:
1. Server-side allowlist HTML/CSS sanitization (`mailhtml.Sanitize`, stripping `<script>`, `<iframe>`, `<svg>`, `<math>`, `<form>`, event handlers, `javascript:` URLs, remote CSS/media).
2. `<meta http-equiv="Content-Security-Policy" content="...">` embedded in the sanitized document (`sanitize.go:80-82`).
3. `<iframe sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox">` with `allow-scripts` strictly **OFF** (`html-body.tsx:756`).
4. `<iframe csp="...">` (CSP Embedded Enforcement, `html-body.tsx:729, 762`).

How each layer holds on iOS and Android:

#### A. `<iframe csp="...">` (CSP Embedded Enforcement / CSPEE)
- **iOS `WKWebView` / WebKit: NOT SUPPORTED.** Per [MDN Browser Compatibility Data (`html/elements/iframe.json`)](https://github.com/mdn/browser-compat-data/blob/main/html/elements/iframe.json) and the [W3C CSPEE draft](https://w3c.github.io/webappsec-cspee/#element-attrdef-iframe-csp):
  - `safari`: `false`, `safari_ios`: `false`, `webview_ios`: `false` (and `firefox`: `false`).
  - `chrome`: `61`, `chrome_android`: `61`, `webview_android`: `61`.
- **Consequence:** On iOS `WKWebView`, the `csp` attribute on `<iframe>` is silently ignored. CSP enforcement cannot rely on `<iframe csp="...">` on iOS; it must be enforced via `<meta http-equiv="Content-Security-Policy">` **plus** native WebKit controls (`WKWebpagePreferences.allowsContentJavaScript = false`, `WKContentRuleList`, `WKNavigationDelegate`).

#### B. `<meta http-equiv="Content-Security-Policy">`
- **Supported on both iOS `WKWebView` and Android `WebView`.**
- Per [W3C CSP Level 3 §4.1 (`<meta>` element delivery)](https://w3c.github.io/webappsec-csp/#meta-element), browsers ignore only `frame-ancestors`, `report-uri`, and `sandbox` in `<meta>` tags.
- Every directive in Outpost's `DefaultCSP` (`internal/mail/mailhtml/sanitize.go:24-26`) — `default-src 'none'`, `img-src data:`, `style-src 'unsafe-inline'`, `font-src 'none'`, `script-src 'none'`, `object-src 'none'`, `frame-src 'none'`, `child-src 'none'`, `connect-src 'none'`, `media-src 'none'`, `manifest-src 'none'`, `worker-src 'none'`, `form-action 'none'`, `base-uri 'none'` — is honored in `<meta>` by both WebKit and Chromium.
- **Caveat:** `<meta>` CSP is parsed inside the document rather than enforced externally by the container. Pairing it with native network blocking (`WKContentRuleList` on iOS, `WebViewClient.shouldInterceptRequest` on Android) restores an independent out-of-document enforcement layer stronger than CSPEE.

#### C. Nested `<iframe srcdoc sandbox="allow-same-origin ...">` inside Expo DOM vs Dedicated WebView
Hosting `<iframe srcdoc sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox">` inside an Expo `"use dom"` component fails or weakens `ADR-0034` on mobile for four concrete reasons:

1. **Privileged parent origin (`file://` + root read access + active JS bridge):** Expo DOM production bundles run on `file://` with `allowFileAccess: true`, `allowFileAccessFromFileURLs: true`, and `allowingReadAccessTo: "/"` (`DomWebView.swift:185`, `DomWebView.kt:194-195`, `webview-wrapper.tsx:121-124`). Worse, `@expo/dom-webview` injects `window.ReactNativeWebView.postMessage` into **every subframe** (`forMainFrameOnly: false`, `DomWebView.swift:366`). Giving an untrusted email `allow-same-origin` inside a `file://` WebView with root filesystem read access and a live JS bridge dramatically increases blast radius compared to a dedicated WebView with `javaScriptEnabled = false`, `allowFileAccess = false`, and an ephemeral `about:blank` origin.
2. **`file://` + `srcdoc` + `allow-same-origin` SOP fragility:** WebKit treats `file://` origins with stricter cross-origin isolation rules than HTTP(S) origins; `iframe.contentDocument` access under `file://` with `sandbox="allow-same-origin"` is historically brittle across WebKit/Android WebView versions (forcing fallback to the cutoff notice) and differs between dev (`http://localhost:8081/_expo/@dom`) and production (`file://`).
3. **Broken `target="_blank"` external links:** `mailhtml.Sanitize` (`internal/mail/mailhtml/sanitize.go:311-317`) adds `target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"` to external links. `@expo/dom-webview` does not implement `WKUIDelegate.createWebViewWith` (`DomWebView.swift`) or `WebChromeClient.onCreateWindow` (`DomWebView.kt`), so clicking links inside an Expo DOM mail frame silently drops the click on iOS. And if using `react-native-webview` on Android, setting `setSupportMultipleWindows={false}` with an untrusted `<iframe>` is explicitly warned against in [`react-native-webview` Reference.md:1600-1601](https://github.com/react-native-webview/react-native-webview/blob/master/docs/Reference.md) due to **CVE-2020-6506** (iframe UXSS escape into top-level DOM).
4. **Unnecessary React DOM + Metro SPA overhead:** Mounting a full React DOM bundle inside a JS-enabled WebView solely to wrap a zero-script `<iframe>` adds bundle parse time and renderer memory overhead to every message view.

#### D. Critical Finding: `proxyCSP` and Root-Relative Remote Image Proxy URLs on Mobile
- When remote images are enabled and the Instance image proxy is ON, `internal/mail/remote_images.go:35, 196-214` rewrites image `src` attributes to root-relative `/api/v1/mail/remote-image?url=...&exp=...&sig=...` and sets `proxyCSP` to `img-src data: 'self'; ...`.
- The image proxy endpoint (`internal/mail/routes_remote_images.go:130-135, 178`, `internal/mail/imageproxy/imageproxy.go:5-8`) requires **no session cookie and no Bearer token** — the HMAC signature is the sole credential, and responses already include `Cross-Origin-Resource-Policy: cross-origin` and `Content-Security-Policy: default-src 'none'; sandbox`.
- **Why this breaks in a mobile WebView as-is:** A mobile WebView loaded with `loadHTMLString(html, baseURL: nil)` (opaque `about:blank`) or `file://` does **not** share the Outpost server's origin. Root-relative `/api/v1/mail/remote-image?...` URLs cannot resolve, and even if rewritten to `https://<outpost-host>/api/v1/mail/remote-image?...` (as `web/src/mail/html-body-layout.ts:248-258` does for standalone `blob:` tabs), `<meta http-equiv="Content-Security-Policy" content="... img-src data: 'self' ...">` will **block** `https://<outpost-host>` because `'self'` is the WebView's opaque/local origin!
- **Two clean mobile resolutions:**
  1. **Native-fetched `data:` inlining for proxied remote images (strictest):** Native layer fetches each signed `/api/v1/mail/remote-image?...` URL (no auth header needed, or through the app HTTP client), validates raster MIME type & byte budget, and replaces them with `data:` URLs (just like `cid:` images), keeping `DefaultCSP` (`img-src data:`) and **zero** WebView outbound network access! (Trade-off: delays render until images finish unless streamed/re-injected, and uses more HTML string memory for newsletter-heavy emails.)
  2. **Absolute proxy URL + origin-scoped CSP & native firewall:** Rewrite `/api/v1/mail/remote-image?` to `https://<outpost-host>/api/v1/mail/remote-image?` AND rewrite `img-src data: 'self'` to `img-src data: https://<outpost-host>` in the `<meta>` CSP (or set `baseURL` to `https://<outpost-host>` on an ephemeral cookie-less WebView), backed by `WKContentRuleList` (iOS) / `shouldInterceptRequest` (Android) allowing *only* `GET https://<outpost-host>/api/v1/mail/remote-image?*` (and nothing else on the Outpost origin).

---

### 1.3 Comparing Mail HTML Rendering Architectures on Mobile (Security + `ADR-0034` UX)

| Capability / Requirement | Option A: Expo DOM (`"use dom"`) + `<iframe srcdoc>` | Option B: `react-native-webview` direct HTML (`javaScriptEnabled={false}`) | Option C: Thin Expo Native Module (`MailHtmlWebView`: `WKWebView` + `android.webkit.WebView`) |
|---|---|---|---|
| **Email JS execution blocked at engine level** | Relies only on iframe `sandbox` + `<meta>` CSP; parent WebView has JS ON. | **Yes** — iOS uses deprecated `WKPreferences.javaScriptEnabled = NO` (`RNCWebViewImpl.m:421`); Android uses `WebSettings.setJavaScriptEnabled(false)` (`RNCWebViewManager.kt:523`). | **Yes (strongest)** — iOS uses modern `WKWebpagePreferences.allowsContentJavaScript = false` ([Apple Docs](https://developer.apple.com/documentation/webkit/wkwebpagepreferences/allowscontentjavascript)); Android uses `WebSettings.setJavaScriptEnabled(false)` ([Android Docs](https://developer.android.com/reference/android/webkit/WebSettings#setJavaScriptEnabled(boolean))). |
| **Out-of-document network firewall (compensates for no `<iframe csp>` on iOS)** | No (`@expo/dom-webview` has no `shouldInterceptRequest` / `WKContentRuleList`). | Partial (`onShouldStartLoadWithRequest` intercepts navigations, **not** subresource `<img>`/`<link>` requests). | **Yes** — iOS [`WKContentRuleList`](https://developer.apple.com/documentation/webkit/wkcontentrulelist) + Android [`WebViewClient.shouldInterceptRequest`](https://developer.android.com/reference/android/webkit/WebViewClient#shouldInterceptRequest(android.webkit.WebView,%20android.webkit.WebResourceRequest)) block all disallowed subresource loads at the engine layer. |
| **Origin & filesystem isolation** | Weak (`file://`, `allowFileAccessFromFileURLs: true`, `allowingReadAccessTo: "/"`, `forMainFrameOnly: false` bridge injection). | Good (`incognito={true}`, `allowFileAccess={false}`, `allowFileAccessFromFileURLs={false}`, `allowUniversalAccessFromFileURLs={false}`, `sharedCookiesEnabled={false}`). | **Best** — iOS `WKWebsiteDataStore.nonPersistent()` + `loadHTMLString(html, baseURL: nil)`; Android `loadDataWithBaseURL("about:blank", html, "text/html", "utf-8", null)` + all file/DOM storage flags `false`. |
| **External link clicks (`target="_blank"` & plain `<a>`)** | Broken on iOS in `@expo/dom-webview` (no `createWebViewWith` / `onOpenWindow`). | Works with `setSupportMultipleWindows={true}` + `onOpenWindow` + `onShouldStartLoadWithRequest` (`RNCWebViewImpl.m:1319-1330`, `RNCWebChromeClient.java:86-98`). | **Works cleanly** via `WKNavigationDelegate.decidePolicyFor` + `WKUIDelegate.createWebViewWith` (iOS) and `shouldOverrideUrlLoading` + `onCreateWindow` (Android) → `expo-web-browser` / `Linking.openURL`. |
| **`ADR-0034` single-scroll auto-sizing (no nested scrollbars)** | Works via `html-body-layout.ts` if `file://` SOP permits `contentDocument` access. | **Blocked when `javaScriptEnabled={false}`:** `RNCWebView.java:382` skips `injectedJavaScript` when JS is disabled, and `android.webkit.WebView.evaluateJavascript` is a no-op with `javaScriptEnabled=false`; RNW does not expose native `scrollView.contentSize` KVO or `getContentHeight()`. | **Supported without enabling email JS:** iOS runs `html-body-layout.ts` measurement in isolated [`WKContentWorld.defaultClient`](https://developer.apple.com/documentation/webkit/wkcontentworld/defaultclient) (which Apple explicitly permits even when `allowsContentJavaScript = false`) *and/or* KVO on `scrollView.contentSize`. Android observes native [`WebView.getContentHeight()`](https://developer.android.com/reference/android/webkit/WebView#getContentHeight()) / `computeVerticalScrollRange()` across layout/load events (or, if exact CSS-transform parity is required on Android, uses an isolated non-Expo-DOM static shell + Chromium-supported `<iframe srcdoc sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" csp="...">` with `allowFileAccess = false` + `shouldInterceptRequest`). |
| **`ADR-0034` scale-to-fit wide emails + in-pane pinch-to-zoom** | Custom JS touch pinch (`html-body.tsx:444-610`) — can fight native scroll/gestures. | Full-pane only (Android `scalesPageToFit` / built-in zoom; iOS native `UIScrollView` zoom); cannot auto-height in multi-message thread without JS. | **Native-quality:** iOS can use `WKContentWorld.defaultClient` initial scale-to-fit + native `UIScrollView` pinch-to-zoom (`minimumZoomScale`/`maximumZoomScale`) or `react-native-gesture-handler` pinch on the native stage while keeping header/bottom bar at 1×; Android uses `setUseWideViewPort(true)` + `setLoadWithOverviewMode(true)` + `setBuiltInZoomControls(true)` + `setDisplayZoomControls(false)` ([Android WebSettings](https://developer.android.com/reference/android/webkit/WebSettings)). |

#### Summary Recommendation for HTML Mail (`#985`)
- **Reject Option A (Expo DOM)** for HTML Mail due to `file://` root read access, required JS execution, subframe bridge injection (`forMainFrameOnly: false`), missing `onOpenWindow` / navigation delegates, and no iOS CSPEE.
- **Prefer Option C (thin Expo Module `MailHtmlWebView`)** as the target architecture: ~150–250 lines of Swift (`WKWebView`) + Kotlin (`android.webkit.WebView`) via Expo Modules API gives true zero-script email rendering (`allowsContentJavaScript = false` / `javaScriptEnabled = false`), out-of-document network firewalling (`WKContentRuleList` / `shouldInterceptRequest`), guaranteed external link interception, and `ADR-0034` single-scroll auto-sizing + scale-to-fit + native pinch-to-zoom.
- If shipping an MVP before writing a native module, **Option B (`react-native-webview` with `javaScriptEnabled={false}`, `incognito={true}`, `allowFileAccess={false}`, `setSupportMultipleWindows={true}`, `onOpenWindow`, `onShouldStartLoadWithRequest`)** is safe for a full-pane single-message viewer (accepting native WebView scrolling inside the body pane until Option C lands for multi-message single-scroll threads).

---

### 1.4 Secure Inline `cid:` Images and External Links (Zero Bearer Token Exposure)

1. **Inline `cid:` images (matching `web/src/mail/html-body.tsx:32-83` and `internal/mail/message_html.go:42, 68-70, 266-281`):**
   - Native code fetches `GET /api/v1/mail/messages/{id}/html` using the mobile OAuth Bearer token.
   - Native code iterates `doc.inline_images` (capped server-side at 32 parts / 25 MiB raw), fetches each `image.url` (`/api/v1/mail/messages/{id}/inline?cid=...`) with the Bearer token in the **native** HTTP client, verifies the response `Content-Type` against the raster allowlist (`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `image/bmp` — never SVG/HTML), base64-encodes to `data:<mime>;base64,...`, enforces the 48 MiB total expanded string budget (`html-body.tsx:37`), and performs exact quoted replacement for both `"` and `&#34;` (`html-body.tsx:73-80`).
   - Only the resulting self-contained HTML string is handed to the WebView. The WebView holds **no** OAuth token, **no** cookies (`WKWebsiteDataStore.nonPersistent()` / Android incognito), and **no** API client.
2. **External link clicks:**
   - `mailhtml.Sanitize` (`internal/mail/mailhtml/sanitize.go:290-318`) restricts `href` schemes to safe external URLs (`http:`, `https:`, `mailto:`) and emits `target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"`.
   - Native delegates (`decidePolicyFor` + `createWebViewWith` on iOS; `shouldOverrideUrlLoading` + `onCreateWindow` on Android) must:
     1. Cancel the WebView navigation (never allow untrusted email links to navigate the mail WebView itself).
     2. Re-validate the URL scheme natively (allow only `https:`, `http:`, `mailto:`; drop `javascript:`, `file:`, `data:`, `tel:` or unknown custom app schemes unless explicitly confirmed).
     3. Open `http:` / `https:` via [`expo-web-browser` `WebBrowser.openBrowserAsync`](https://docs.expo.dev/versions/latest/sdk/webbrowser/) (`SFSafariViewController` on iOS, Chrome Custom Tabs on Android — note `SFSafariViewController` does not share cookies with Safari on iOS 11+ and never exposes Outpost's Bearer tokens) or `Linking.openURL` for the system browser, and route `mailto:` to Outpost's native composer (or `Linking.openURL`).

---

## Part 2: Notes CodeMirror 6 Editor (`web/src/notes/markdown-editor.tsx`) in Expo DOM Components

Unlike untrusted email HTML, Notes Markdown is first-party user content edited inside Outpost's own trusted CodeMirror 6 bundle (currently `@codemirror/view` `6.44.2`, `@codemirror/state` `6.7.6`, `@codemirror/lang-markdown` `6.5.2`, `web/package.json:22-29`). Expo's own documentation ([`dom-components.mdx`](https://github.com/expo/expo/blob/main/docs/pages/guides/dom-components.mdx)) specifically highlights rich-text and Markdown editors as the intended use case for `"use dom"`.

### 2.1 Real-World Constraints on iOS (`WKWebView`) and Android (`WebView`)

#### 1. Soft-Keyboard Avoidance & Sticky Formatting Bar Above the iOS Keyboard
- **Default iOS WebView accessory bar:** Focusing CodeMirror's `contenteditable` `.cm-content` node inside `WKWebView` triggers iOS's gray WebView accessory bar (`< > Done`). Both `@expo/dom-webview` ([`DomWebView.swift:92-94`](https://github.com/expo/expo/blob/main/packages/%40expo/dom-webview/ios/DomWebView.swift), [`DomWebView.types.ts:39-44`](https://github.com/expo/expo/blob/main/packages/%40expo/dom-webview/src/DomWebView.types.ts)) and `react-native-webview` ([`RNCWebViewImpl.m:938`](https://github.com/react-native-webview/react-native-webview/blob/master/packages/react-native-webview/apple/RNCWebViewImpl.m)) support `hideKeyboardAccessoryView={true}` to suppress it.
- **Why NOT an HTML `position: fixed; bottom: 0` formatting bar inside `WKWebView`:** On iOS `WKWebView`, `position: fixed` elements do not track the keyboard frame smoothly during open/close animations or interactive scroll-to-dismiss; relying on `window.visualViewport` resize/scroll events produces visible lag and rubber-band jumping.
- **Recommended mobile formatting bar architecture:**
  - Pass `dom={{ hideKeyboardAccessoryView: true }}` to the Notes DOM component.
  - Render the mobile formatting toolbar **natively** using [`react-native-keyboard-controller`'s `<KeyboardStickyView>`](https://kirillzyusko.github.io/react-native-keyboard-controller/docs/api/components/keyboard-sticky-view) (synchronized to native keyboard frame animations on both iOS and Android without resizing the WebView container on every animation frame).
  - Sync `FormatState` (`{ bold, italic, strike, block }`, `web/src/notes/format-bar.tsx:57-72`) from CodeMirror to native via a deduped native action (only fired when `!sameFormatState(prev, next)`).
  - Dispatch formatting actions from native toolbar taps into CodeMirror via `useDOMImperativeHandle` (`ref.current?.execFormat('bold')`, etc.). Because tapping a native `Pressable` (non-`TextInput`) does not take first-responder focus away from `WKWebView` / Android `WebView`, the software keyboard stays open and the caret stays intact (mirroring `onMouseDown={keepFocus}` in `web/src/notes/format-bar.tsx:350`).
- **Disable desktop floating selection tooltip on mobile:** `web/src/notes/styled-actions.ts:22-35` renders an inline `showTooltip` formatting bar above text selections, and `web/src/notes/markdown-editor.tsx:546` configures `tooltips({ position: 'fixed' })`. On mobile, this collides with iOS's native Cut/Copy/Paste callout and Android's floating `ActionMode` toolbar, and `position: fixed` tooltips misalign when `visualViewport` shrinks under the soft keyboard.
- **Prevent iOS auto-zoom on focus:** iOS `WKWebView` automatically zooms in when focusing an editable element with `font-size < 16px` unless disabled in the viewport meta tag (`width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no`). All three of Outpost's CodeMirror font sizes are currently `< 16px`: `0.96875rem` / 15.5px (`editor-buffer.ts:297`), `0.875rem` / 14px (`editor-buffer.ts:303`), and `0.84375rem` / 13.5px (`markdown-editor.tsx:411`). Either set `maximum-scale=1.0, user-scalable=no` in the DOM component viewport or bump mobile editor base font size to `1rem` (16px).
- **Keyboard avoidance for the editor scroll area:** Resize the native container above the keyboard (Android `windowSoftInputMode="adjustResize"` / `react-native-keyboard-controller` `KeyboardAvoidingView` or passing keyboard height as bottom padding inside `.cm-scroller`) so CodeMirror's `EditorView.scrollIntoView` keeps the active caret above both the keyboard and the native `<KeyboardStickyView>` formatting bar.

#### 2. Text Selection & IME Composition on Android and iOS
Primary sources: [`codemirror/view/src/draw-selection.ts`](https://github.com/codemirror/view/blob/main/src/draw-selection.ts), [`codemirror/view/src/input.ts`](https://github.com/codemirror/view/blob/main/src/input.ts).

- **Android IME composition (`input.ts:139-143, 833-836, 880-894`):**
  - Chrome/Android WebView (Gboard, Samsung Keyboard, CJK IMEs) rarely emits clean `keydown` events during composition and often emits contradictory DOM mutations at `compositionend`. CodeMirror 6 explicitly delays Android `Enter`/`Backspace` handling (`delayAndroidKey`) and flushes asynchronously (`flushSoon()`).
  - **Atomic widgets + Backspace keyboard dismissal (`input.ts:882-893`):** On Android WebView, backspacing adjacent to `contenteditable="false"` replacement widgets (which Outpost uses extensively: `WikilinkWidget`, `AttachmentWidget`, `ExternalLinkWidget`, `ItemLinkWidget`, `TableWidget`, `TaskWidget`, `ListMarkWidget`) can cause Android to unexpectedly close the virtual keyboard. CodeMirror 6 includes a `window.visualViewport?.height` check (`input.ts:883-892`) that blurs and refocuses `.cm-content` to bring the keyboard back — this workaround **only works if the Android host properly updates `visualViewport.height` when the soft keyboard toggles** (requires `adjustResize`, not `adjustPan`).
  - **Rule for Outpost extensions:** Never dispatch synchronous state/DOM rewrites on `onDocChange` back into CodeMirror (`liveContent` prop echo!) while `view.composing` is true. Guard `syncEditorDoc` (`editor-buffer.ts:152`) against echoing the DOM editor's own edits back across the async native bridge (using `editorOrigin` / monotonic revision counter) — otherwise an async prop round-trip arriving mid-IME-composition will abort Gboard/CJK composition and corrupt text!
- **iOS `Enter` auto-capitalization workaround (`input.ts:144-155`):** CodeMirror avoids calling `event.preventDefault()` on iOS `Enter` so iOS's keyboard shift state does not stick in lowercase; list-continuation keymaps (`web/src/notes/list-editing.ts`) must be tested on real iOS `WKWebView` to verify they fire properly through CodeMirror's deferred `PendingKeys` path.
- **`drawSelection()` (`draw-selection.ts:15-48, 127-143`):**
  - Outpost currently enables `drawSelection()` unconditionally (`editor-buffer.ts:393`, `markdown-editor.tsx:528`).
  - `drawSelection()` sets `caretColor: transparent !important` and `::selection { backgroundColor: transparent !important }`, draws custom cursor/selection layers (which requires an extra DOM layout cycle per update per `draw-selection.ts:45-48`), and on iOS draws synthetic `.cm-selectionHandle` elements (`iosSelectionHandles: true`) because hiding the native caret hides iOS's native selection handles.
  - On mobile WebViews, synthetic selection handles can feel non-native or lag during drag/loupe selection; keep `drawSelection()` configurable per platform so mobile can evaluate native selection vs `drawSelection({ iosSelectionHandles: true })` on real hardware.

#### 3. Scroll Syncing
- **Do NOT use `dom={{ matchContents: true }}` for Notes.**
  - `matchContents` observes `document.body` via `ResizeObserver` (`packages/expo/src/dom/injection.ts:27-44`) and resizes the native WebView to the full document height. Inside a native `ScrollView`, this disables CodeMirror 6's DOM viewport virtualization (forcing every line and widget of a long note to stay mounted in the DOM), breaks `EditorView.scrollIntoView`, and breaks CodeMirror's `visualViewport` keyboard-collapse detection.
- **Correct layout:** Give the DOM component `style={{ flex: 1 }}` (with `dom={{ scrollEnabled: true, nestedScrollEnabled: true }}` and `bounces: true` on iOS) and constrain `.cm-editor` / `.cm-scroller` to `height: 100%; overflow: auto` as the single vertical scroll container.
- **Resume/scroll persistence (`web/src/notes/editor-position.ts:30-32`):** `isPageScrollEditor(view)` checks `.notes-workspace[data-phone-screen="note"]`, which is absent inside a mobile DOM component, so `readEditorScroll`/`writeEditorScroll` will automatically target `view.scrollDOM`. However, `resume.ts:88, 155, 251, 259` writes to browser `localStorage`; on mobile, scroll/caret persistence should be injected via a host adapter (or synced debounced to native storage) so positions survive WebView process eviction and sync cleanly with native state.

#### 4. Dark/Light Theme & Palette Syncing
- Outpost's web stylesheets (`web/src/appearance/palettes.css:1-60`, `web/src/styles.css:21-24`) define semantic tokens using CSS `light-dark(...)` keyed by `:root[data-mode="light"|"dark"]` and `:root[data-theme="<palette>"]`, and CodeMirror's `outpostHighlightStyle` / `styledTheme` / `rawTheme` (`web/src/notes/editor-buffer.ts:207-331`) consume `var(--accent)`, `var(--accent-text)`, `var(--text-primary)`, `var(--text-secondary)`, `var(--text-muted)`, `var(--bg-hover)`, `var(--status-ok)`, `var(--status-warn)`, `var(--font-sans)`, and `var(--font-mono)`.
- **Browser compatibility constraint for `light-dark()`:** Verified via [MDN Browser Compatibility Data (`css/types/color.json`)](https://github.com/mdn/browser-compat-data/blob/main/css/types/color.json):
  - iOS `WKWebView` / Safari: **iOS 17.5+** (`webkit.org/b/262914`).
  - Android `WebView` / Chrome: **Chromium 123+** (`crbug.com/40284803`).
- **Actionable guidance:**
  - If mobile's minimum deployment target is iOS < 17.5 or older Android System WebView, do **not** rely on CSS `light-dark()` inside the DOM bundle; pass resolved flat hex/rgba CSS token values (`theme: { mode: 'light' | 'dark', tokens: Record<string, string> }`) as a marshalled prop from native and apply them on `document.documentElement.style` (plus `color-scheme`).
  - Set the native container & WebView background (`dom={{ style: { backgroundColor: resolvedBgCanvas } }}`) and `<style>html, body { background: var(--bg-canvas); }</style>` to prevent white flashes when opening notes in dark mode.
  - Bundle or reference the Inter / JetBrains Mono fonts cleanly via Metro (`@fontsource-variable/inter` / `@fontsource-variable/jetbrains-mono` or system native SF Pro / Roboto fallback) so `document.fonts` does not stall layout measurement.

#### 5. Cold-Start Latency & Memory Overhead
- **Process startup & bundle cost:** Spawning the first `WKWebView` / Android `WebView` renderer process typically adds ~100–300 ms before HTML/JS evaluation begins, plus parsing the Expo DOM React + CodeMirror 6 + Lezer Markdown/YAML bundle. Each mounted DOM component is an isolated WebView instance that does not share JS state or memory with other DOM components ([`dom-components.mdx`](https://github.com/expo/expo/blob/main/docs/pages/guides/dom-components.mdx)).
- **Mitigations:**
  1. **Keep a single mounted/warm Notes editor DOM component** while in the Notes tab and swap documents by updating `docKey` + `initialContent` (CodeMirror's `view.setState(...)` swap in `markdown-editor.tsx:1384-1420` already supports zero-remount document switching!). Never unmount/remount the WebView on every note tap.
  2. **Debounce `onDocChange` across the async bridge** (e.g., 150–300 ms, plus immediate flush on blur/background/navigation) so rapid typing does not serialize the full Markdown document over `postMessage` on every keystroke.
  3. **Handle OS renderer kills (`onContentProcessDidTerminate` / `onRenderProcessGone`):** Expo's `webview-wrapper.tsx:127-140` auto-reloads the WebView when iOS/Android evicts the renderer process in the background. Because the DOM component's JS memory is wiped on reload, keep the latest debounced draft in native state/SQLite and pass it as `initialContent` (along with last saved caret/scroll anchor) so reloads recover seamlessly without data loss.

---

### 2.2 Concrete Refactoring Seams in `web/src/notes/markdown-editor.tsx` (and Transitive Extensions)

Auditing `web/src/notes/markdown-editor.tsx` and every module imported by `web/src/notes/editor-buffer.ts` reveals that web-app coupling lives in **both** `markdown-editor.tsx` **and six transitive CodeMirror extension files**.

#### Exact Web-Coupled Inventory

| File & Lines | Current Web-Only Coupling | Why It Breaks in Mobile `"use dom"` |
|---|---|---|
| `web/src/notes/markdown-editor.tsx:22-36, 90, 98` | Imports `@tanstack/react-query` (`QueryObserver`, `useQueryClient`), `@tanstack/react-router` (`useNavigate`, `useSearch`), `apiClient`, `capabilitiesQuery`, `preferencesQuery`, `useDriveUploads`, `readRecentItems`, `searchWorkspaceLinks`, `fetchSharedTags`, `react-dom` `createPortal`, and web shell components (`NoteProperties`, `NoteOutline`, `RelatedNotes`, `NoteLinkedTasks`, `AttachmentPicker`, `Popover`, `IconButton`, `FormatBar`). | Mobile DOM component runs in a separate WebView without TanStack Router, without a shared authenticated `QueryClient` / cookie-auth `apiClient`, and without host DOM portal targets (`infoSlot`, `formatSlot`). |
| `web/src/notes/wikilink-editor.ts:6-11, 37, 92-120` | Directly imports `QueryObserver`/`QueryClient` (`@tanstack/react-query`), `downloadItemURL` (`../drive/download`), and `createWikilinkNote`/`resolveWikilink`/`suggestWikilinks` (`./link-api` → `apiClient`). Imported by `editor-buffer.ts:31`. | Transitive hard dependency on `QueryClient` + cookie-authenticated `apiClient` + browser download URLs. |
| `web/src/notes/attachment-widgets.ts:4-6, 71-100` | Directly imports `QueryObserver`/`QueryClient`, `contentItemURL`/`downloadItemURL` (`../drive/download`), and `resolveAttachment` (`./attachment-api` → `apiClient`). Imported by `editor-buffer.ts:26`. | `<img src="/api/v1/drive/items/{id}/content">` fails inside a `file://` mobile WebView (no session cookie, wrong origin; Bearer tokens must not be put in URLs). |
| `web/src/notes/attachment-actions.ts:5` | Imports `searchAttachmentImages` from `./attachment-api` (`apiClient`). Imported by `editor-buffer.ts:25` and `styled-actions.ts:9`. | Direct `apiClient` call inside `completeAttachment` autocomplete source. |
| `web/src/notes/table-editor.ts:20-23` | Imports `downloadItemURL` (`../drive/download`) and `createWikilinkNote`/`resolveWikilink` (`./link-api` → `apiClient`). Imported by `editor-buffer.ts:29`. | Direct `apiClient` + browser download URLs inside interactive table cells. |
| `web/src/notes/item-link-api.ts:1-3, 66` | Imports `QueryClient`, `UseNavigateResult`, `apiClient`. | Couples `item-links` resolution/navigation to web router + `apiClient` (note: `item-links.ts:15-21` and `item-link-autocomplete.ts:99` *already* use clean callback Facets!). |
| `web/src/notes/external-links.ts:490-496` | Renders `<a target="_blank" rel="noopener noreferrer">` without a click-interception callback Facet. Imported by `styled-markdown.ts:5`. | `@expo/dom-webview` on iOS does not implement `createWebViewWith`, so `<a target="_blank">` clicks silently fail unless intercepted and forwarded to a native action. |
| `web/src/notes/resume.ts:6, 88, 155, 251, 259, 293, 311` & `editor-position.ts:30-32` | `resume.ts` uses `localStorage` and `apiClient`; `editor-position.ts` queries `.notes-workspace[data-phone-screen="note"]`. | Needs a pluggable position-store interface and explicit scroll-mode option. |
| `web/src/notes/styled-actions.ts:22-35` | Always enables desktop floating selection `showTooltip` toolbar (`cm-styled-toolbar`). | Collides with iOS/Android native text-selection callouts; must be opt-out via config. |
| `web/src/notes/notes.css:1` | Starts with `@reference "../styles.css"` (Tailwind v4 web app entrypoint). | Pulling web Tailwind shell styles into the `"use dom"` Metro bundle bloats bundle size and couples editor CSS to web shell layers. |

#### Already Clean / Directly Reusable Modules
These modules contain pure CodeMirror 6 / Lezer / DOM logic with zero router, query, or `apiClient` imports and can move directly into a shared core:
- `obsidian-syntax.ts`, `styled-markdown.ts` (once `external-links.ts` gets an optional click Facet), `styled-widgets.ts`, `format-commands.ts`, `list-editing.ts`, `list-paste.ts`, `idle-source.ts`, `line-markers.ts`, `frontmatter.ts`, `inline-tags.ts`, `item-link-uri.ts`, `item-links.ts`, `tag-autocomplete.ts`, `search-highlight.ts`, `styled-clipboard.ts`, `table-model.ts`, `table-cell-markdown.ts`, `markdown-text.ts`, `emojiShortcodeExtension` (data-only `emojibase-data`).

#### Concrete Refactoring Seams for Dual `web/` + `mobile/` Support

1. **Seam 1 — Pure Host Adapter Facets (remove `QueryClient` / `apiClient` / `useNavigate` from CM6 extensions):**
   - Replace `QueryObserver` + `apiClient` inside `wikilink-editor.ts`, `attachment-widgets.ts`, `attachment-actions.ts`, `table-editor.ts`, and `StandaloneWikilinkWidget` (`markdown-editor.tsx:272-383`) with plain async callback + optional subscription/cache interfaces supplied via CM6 `Facet`s:
     - `WikilinkHostAdapter`: `{ suggest(query, signal), resolve(target, signal), create?(target), openNote(id, line?), openFile?(id, name), openTask?(ref), announce(msg) }`.
     - `AttachmentHostAdapter`: `{ resolve(req, signal), searchImages(query, signal), loadImageSrc(itemId, signal) -> Promise<string> }` — on web, `loadImageSrc` returns `contentItemURL(itemId)`; on mobile, a native action fetches the image with the Bearer token (or serves from local disk cache) and returns a `data:` URL or readable local file URI, keeping Bearer tokens out of the WebView!
     - `ExternalLinkHostAdapter`: `{ open(href: string): void }` — on web, optional (falls back to `<a target="_blank">`); on mobile, calls `event.preventDefault()` and invokes the native `openExternalURL` action (`expo-web-browser` / `Linking.openURL`).
     - `ItemLinkHostAdapter` & `TagAutocompleteAdapter`: reuse existing `itemLinkScope`, `itemLinkAutocompleteScope`, and `noteTagAutocompleteScope` Facets; web wires them to `QueryClient`/`apiClient`/`useNavigate`, mobile wires them to native actions backed by mobile TanStack Query / SQLite cache.
     - `PositionStoreAdapter`: `{ read(key), write(key, pos) }` — web uses `localStorage`, mobile uses native action / MMKV / SQLite.
   - Web keeps full TanStack Query caching by implementing these adapters with `queryClient.fetchQuery` / `QueryObserver` inside the **web wrapper** (`web/src/notes/markdown-editor.tsx`), while the editor core never imports `@tanstack/react-query` or `@tanstack/react-router`.

2. **Seam 2 — Split `MarkdownEditorCanvas` (headless CM6 React component) from `NoteMarkdownEditor` (web shell):**
   - Extract a focused `MarkdownEditorCanvas` component owning only:
     - `EditorView` mount/unmount, `docKey` state replacement, `liveContent`/`editorOrigin` echo-safe `syncEditorDoc` (with `view.composing` guard for mobile IME safety), `mode` (`styled`/`raw`) `Compartment` reconfiguration, `readOnly` `Compartment`, `highlight` `Compartment`, `onDocChange`, `onFormatStateChange`, `onLeadingHeading`, and an imperative handle (`MarkdownEditorHandle`).
   - Keep `NoteProperties`, `NoteOutline`, `RelatedNotes`, `NoteLinkedTasks`, `AttachmentPicker`, `Popover`, `FormatBar`, `createPortal(infoSlot/formatSlot)`, `useSearch`, and `useDriveUploads` in the web wrapper (`web/src/notes/markdown-editor.tsx`). On mobile, these panels are native sheets/modals (Info sheet, native `KeyboardStickyView` FormatBar, native `expo-image-picker` / document picker).

3. **Seam 3 — Imperative Formatting & Navigation Handle (`MarkdownEditorHandle`):**
   - Expose a serializable command surface (compatible with Expo's `useDOMImperativeHandle` JSON-only argument constraint, `packages/expo/src/dom/dom.types.ts:18-20`):
     - `execFormat(kind: 'bold' | 'italic' | 'strike' | 'link' | 'hr' | 'table' | 'item-link')`
     - `setBlockStyle(style: BlockStyle)`
     - `insertEmoji(emoji: string)` / `insertMarkdown(snippet: string)`
     - `undo()` / `redo()`
     - `focus()` / `blur()` / `revealLine(line: number)`
   - Both web `FormatBar` and mobile native `KeyboardStickyView` call the exact same `format-commands.ts` / `table-editor.ts` logic without duplicating Markdown syntax manipulation in React Native.

4. **Seam 4 — Platform Profile & Standalone Editor CSS:**
   - Add an `editorProfile: 'web' | 'mobile'` option to `createMarkdownEditorState` / `createStyledExtension`:
     - `'mobile'` disables desktop floating selection toolbar (`styled-actions.ts`), disables desktop `Escape`-to-pane blur (`createEditorEscapeExtension`), configures `drawSelection` according to mobile testing, and avoids `tooltips({ position: 'fixed' })` collision with `visualViewport`.
   - Split CodeMirror editor CSS (`notes-editor-core.css` + `table-editor.css` + `external-links.css` + `item-links.css`, pure CSS variables with no `@reference "../styles.css"` Tailwind shell dependency) so the mobile `"use dom"` bundle imports only editor CSS + injected theme variables.

---

## Primary Sources Cited

### Outpost Repository
- `docs/adr/0034-mail-html-auto-sizing-and-scale-to-fit.md:7-27` — Sandboxed `allow-same-origin` mail iframe decision, single-scroll auto-sizing, scale-to-fit, pinch-to-zoom, and no-`allow-scripts` invariant.
- `internal/mail/mailhtml/sanitize.go:24-26, 79-93, 290-318, 353-372` — `DefaultCSP`, `<meta http-equiv="Content-Security-Policy">` injection, external link `target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"`, allowlist/drop-list.
- `internal/mail/message_html.go:29-70, 124-166, 266-281` — `MailMessageHTMLResource`, `inlineImageURL`, raster MIME allowlist, 32-image / 25 MiB caps.
- `internal/mail/remote_images.go:32-43, 196-214` — `proxyCSP` (`img-src data: 'self'`), `directCSP`, HMAC proxy rewrite.
- `internal/mail/routes_remote_images.go:130-135, 178-180` — Unauthenticated HMAC-signed `/api/v1/mail/remote-image` route with `Cross-Origin-Resource-Policy: cross-origin`.
- `internal/mail/imageproxy/imageproxy.go:1-15, 37-51` — Signed image proxy design.
- `web/src/mail/html-body.tsx:32-83, 277-790` — `inlineImages` `data:` URL replacement (48 MiB budget), `MailHTMLBody` measurement/pinch-to-zoom, `<iframe sandbox="..." csp="...">`.
- `web/src/mail/html-body-layout.ts:136-264` — `measureHTMLFrame`, `computePinchTransform`, `prepareFullMessageHTML`.
- `web/src/notes/markdown-editor.tsx:1-1581` — `NoteMarkdownEditor`, `StandaloneMarkdownEditor`, web router/query/API/portal couplings.
- `web/src/notes/editor-buffer.ts:1-454` — `createMarkdownEditorState`, `createStyledExtension`, `createRawExtension`, `syncEditorDoc`, themes, font sizes.
- `web/src/notes/format-bar.tsx:57-72, 315-353` — `FormatState`, `sameFormatState`, `keepFocus`, command dispatch.
- `web/src/notes/wikilink-editor.ts:6-120`, `web/src/notes/attachment-widgets.ts:4-100`, `web/src/notes/attachment-actions.ts:5`, `web/src/notes/table-editor.ts:20-23`, `web/src/notes/item-link-api.ts:1-66`, `web/src/notes/external-links.ts:490-496`, `web/src/notes/editor-position.ts:30-58`, `web/src/notes/resume.ts:6, 88-311`, `web/src/notes/styled-actions.ts:22-35` — Transitive extension couplings.
- `web/src/appearance/palettes.css:1-60`, `web/package.json:22-29` — CSS `light-dark()` theme tokens and CodeMirror 6 versions.

### External Primary Specifications & Source Code
- Expo DOM Components docs: https://github.com/expo/expo/blob/main/docs/pages/guides/dom-components.mdx
- Expo DOM wrapper & bridge source:
  - https://github.com/expo/expo/blob/main/packages/expo/src/dom/base.ts
  - https://github.com/expo/expo/blob/main/packages/expo/src/dom/dom.types.ts
  - https://github.com/expo/expo/blob/main/packages/expo/src/dom/webview-wrapper.tsx
  - https://github.com/expo/expo/blob/main/packages/expo/src/dom/injection.ts
  - https://github.com/expo/expo/blob/main/packages/%40expo/dom-webview/ios/DomWebView.swift
  - https://github.com/expo/expo/blob/main/packages/%40expo/dom-webview/android/src/main/java/expo/modules/webview/DomWebView.kt
  - https://github.com/expo/expo/blob/main/packages/%40expo/dom-webview/src/DomWebView.types.ts
- Expo WebBrowser docs: https://docs.expo.dev/versions/latest/sdk/webbrowser/
- `react-native-webview` docs & native source:
  - https://github.com/react-native-webview/react-native-webview/blob/master/docs/Reference.md
  - https://github.com/react-native-webview/react-native-webview/blob/master/packages/react-native-webview/apple/RNCWebViewImpl.m
  - https://github.com/react-native-webview/react-native-webview/blob/master/packages/react-native-webview/android/src/main/java/com/reactnativecommunity/webview/RNCWebViewManager.kt
  - https://github.com/react-native-webview/react-native-webview/blob/master/packages/react-native-webview/android/src/main/java/com/reactnativecommunity/webview/RNCWebView.java
  - https://github.com/react-native-webview/react-native-webview/blob/master/packages/react-native-webview/android/src/main/java/com/reactnativecommunity/webview/RNCWebViewClient.java
  - https://github.com/react-native-webview/react-native-webview/blob/master/packages/react-native-webview/android/src/main/java/com/reactnativecommunity/webview/RNCWebChromeClient.java
- Web standards & browser compatibility:
  - W3C CSP Embedded Enforcement (`<iframe csp>`): https://w3c.github.io/webappsec-cspee/#element-attrdef-iframe-csp
  - W3C CSP Level 3 (`<meta>` delivery): https://w3c.github.io/webappsec-csp/#meta-element
  - MDN Browser Compat Data — `iframe.csp` & `iframe.sandbox`: https://github.com/mdn/browser-compat-data/blob/main/html/elements/iframe.json
  - MDN Browser Compat Data — CSS `light-dark()`: https://github.com/mdn/browser-compat-data/blob/main/css/types/color.json
- Apple WebKit (`WKWebView`) docs:
  - `WKWebpagePreferences.allowsContentJavaScript`: https://developer.apple.com/documentation/webkit/wkwebpagepreferences/allowscontentjavascript
  - `WKContentWorld.defaultClient`: https://developer.apple.com/documentation/webkit/wkcontentworld/defaultclient
  - `WKContentRuleList` / `WKContentRuleListStore`: https://developer.apple.com/documentation/webkit/wkcontentrulelist
  - `WKWebsiteDataStore.nonPersistent()`: https://developer.apple.com/documentation/webkit/wkwebsitedatastore/nonpersistent()
  - `WKWebView.loadHTMLString(_:baseURL:)`: https://developer.apple.com/documentation/webkit/wkwebview/loadhtmlstring(_:baseurl:)
- Android `WebView` docs:
  - `WebSettings` (`setJavaScriptEnabled`, `setUseWideViewPort`, `setLoadWithOverviewMode`, `setBuiltInZoomControls`, `setSupportMultipleWindows`): https://developer.android.com/reference/android/webkit/WebSettings
  - `WebView.evaluateJavascript` & `getContentHeight`: https://developer.android.com/reference/android/webkit/WebView
  - `WebViewClient.shouldInterceptRequest`: https://developer.android.com/reference/android/webkit/WebViewClient#shouldInterceptRequest(android.webkit.WebView,%20android.webkit.WebResourceRequest)
- CodeMirror 6 (`@codemirror/view`) primary source:
  - `drawSelection` & iOS selection handles: https://github.com/codemirror/view/blob/main/src/draw-selection.ts
  - Android IME composition, keyboard-dismissal workaround, and iOS Enter handling: https://github.com/codemirror/view/blob/main/src/input.ts
- React Native Keyboard Controller (`KeyboardStickyView`): https://kirillzyusko.github.io/react-native-keyboard-controller/docs/api/components/keyboard-sticky-view
