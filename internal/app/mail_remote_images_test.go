package app_test

import (
	"bytes"
	"context"
	"errors"
	"html"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/imageproxy"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// remoteImageNet is a fake internet for the image proxy: a fake DNS that
// answers with public, private, loopback, link-local, CGNAT and metadata
// addresses, and one local HTTP server that every public address dials.
type remoteImageNet struct {
	srv *httptest.Server
	// rebound flips rebind.example.test from a public answer to a private one.
	rebound atomic.Bool
	// flipLookups counts lookups of flip.example.test, which answers with a
	// public address the first time and a private one after that.
	flipLookups atomic.Int32
	// refusedDials counts dials to anything but the fixture's public address.
	// The proxy must refuse those before it connects.
	refusedDials atomic.Int32

	mu      sync.Mutex
	headers []http.Header
}

func (n *remoteImageNet) seen() []http.Header {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]http.Header(nil), n.headers...)
}

func newRemoteImageNet(t *testing.T) *remoteImageNet {
	t.Helper()
	n := &remoteImageNet{}
	pngBytes := htmlMailLogoPNG(t)
	huge := append(append([]byte(nil), pngBytes...), bytes.Repeat([]byte{0}, imageproxy.MaxBytes)...)

	n.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.mu.Lock()
		n.headers = append(n.headers, r.Header.Clone())
		n.mu.Unlock()
		switch r.URL.Path {
		case "/ok.png":
			// A server that lies about the type and tries to set a cookie.
			w.Header().Set("Content-Type", "text/html")
			w.Header().Set("Set-Cookie", "tracker=1")
			_, _ = w.Write(pngBytes)
		case "/hop":
			left, _ := strconv.Atoi(r.URL.Query().Get("n"))
			if left == 0 {
				_, _ = w.Write(pngBytes)
				return
			}
			http.Redirect(w, r, "http://img.example.test/hop?n="+strconv.Itoa(left-1), http.StatusFound)
		case "/to-private":
			http.Redirect(w, r, "http://lan.example.test/x.png", http.StatusFound)
		case "/to-loopback-literal":
			http.Redirect(w, r, "http://127.0.0.1/x.png", http.StatusFound)
		case "/to-rebind":
			http.Redirect(w, r, "http://rebind.example.test/ok.png", http.StatusFound)
		case "/declared-huge":
			w.Header().Set("Content-Length", strconv.Itoa(len(huge)))
			_, _ = w.Write(huge)
		case "/streamed-huge":
			// Flushing before the body is known sends it chunked, with no
			// Content-Length for the proxy to check up front.
			_, _ = w.Write(pngBytes)
			w.(http.Flusher).Flush()
			_, _ = w.Write(huge)
		case "/vector.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`))
		case "/page.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte("<!DOCTYPE html><script>alert(1)</script>"))
		case "/slow.png":
			// Answers only when the proxy gives up.
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(n.srv.Close)
	return n
}

func (n *remoteImageNet) network() outbound.Network {
	addr := func(s string) []netip.Addr { return []netip.Addr{netip.MustParseAddr(s)} }
	return outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "img.example.test.":
				return addr(fixturePublicIP), nil
			case "lan.example.test.":
				return addr(fixturePrivateIP), nil
			case "loop.example.test.":
				return addr("127.0.0.1"), nil
			case "v6loop.example.test.":
				return addr("::1"), nil
			case "linklocal.example.test.":
				return addr("169.254.10.20"), nil
			case "metadata.example.test.":
				return addr("169.254.169.254"), nil
			case "cgnat.example.test.":
				return addr("100.64.1.1"), nil
			case "alibaba-metadata.example.test.":
				return addr("100.100.100.200"), nil
			case "mixed.example.test.":
				return []netip.Addr{netip.MustParseAddr(fixturePublicIP), netip.MustParseAddr(fixturePrivateIP)}, nil
			case "flip.example.test.":
				if n.flipLookups.Add(1) == 1 {
					return addr(fixturePublicIP), nil
				}
				return addr(fixturePrivateIP), nil
			case "rebind.example.test.":
				if n.rebound.Load() {
					return addr(fixturePrivateIP), nil
				}
				return addr(fixturePublicIP), nil
			default:
				return nil, errors.New("unknown host: " + host)
			}
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			if host != fixturePublicIP {
				n.refusedDials.Add(1)
				return nil, errors.New("test dialed a refused address " + address)
			}
			return (&net.Dialer{}).DialContext(ctx, network, n.srv.Listener.Addr().String())
		},
	}
}

// remoteImageMailRaw is an HTML message whose images point at every case
// the proxy must handle.
func remoteImageMailRaw(images ...string) []byte {
	var body strings.Builder
	body.WriteString(`<html><body><p>Trail photos</p>`)
	for _, src := range images {
		body.WriteString(`<img src="` + src + `" alt="">`)
	}
	body.WriteString(`<img src="http://127.0.0.1/literal.png" alt=""></body></html>`)
	return []byte(strings.Join([]string{
		"From: Samira <Samira@Example.test>",
		"To: alice@example.test",
		"Subject: Trail photos",
		"Date: Mon, 30 Nov 2026 12:00:00 +0000",
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=utf-8",
		"",
		body.String(),
		"",
	}, "\r\n"))
}

var imgSrcPattern = regexp.MustCompile(`src="([^"]*)"`)

// proxiedImages maps each remote address in a loaded message to the proxy
// URL the document loads it through.
func proxiedImages(t *testing.T, doc mail.MailMessageHTMLResource) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, m := range imgSrcPattern.FindAllStringSubmatch(doc.HTML, -1) {
		src := html.UnescapeString(m[1])
		rest, ok := strings.CutPrefix(src, imageproxy.Path+"?")
		if !ok {
			t.Fatalf("image src %q is not a proxy URL", src)
		}
		q, err := url.ParseQuery(rest)
		if err != nil {
			t.Fatal(err)
		}
		out[q.Get("url")] = src
	}
	return out
}

func getMessageHTML(t *testing.T, f isolationFixture, cookie *http.Cookie, msgID string, loadRemote bool) mail.MailMessageHTMLResource {
	t.Helper()
	path := mailMessagesPath + "/" + msgID + "/html"
	if loadRemote {
		path += "?load_remote=true"
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[mail.MailMessageHTMLResource](t, body)
}

func TestMailRemoteImageProxyHTTP(t *testing.T) {
	t.Parallel()
	inet := newRemoteImageNet(t)
	f := newIsolationFixture(t, testutil.WithProviderNetwork(inet.network()))

	refused := []string{
		"http://lan.example.test/x.png",
		"http://loop.example.test/x.png",
		"http://v6loop.example.test/x.png",
		"http://linklocal.example.test/x.png",
		"http://metadata.example.test/latest/meta-data",
		"http://cgnat.example.test/x.png",
		"http://alibaba-metadata.example.test/x.png",
		"http://mixed.example.test/x.png",
		"http://img.example.test/to-private",
		"http://img.example.test/to-loopback-literal",
	}
	limits := map[string]string{
		"http://img.example.test/hop?n=4":       "remote_image_redirects",
		"http://img.example.test/declared-huge": "remote_image_too_large",
		"http://img.example.test/streamed-huge": "remote_image_too_large",
		"http://img.example.test/vector.png":    "remote_image_not_image",
		"http://img.example.test/page.png":      "remote_image_not_image",
		"http://img.example.test/missing.png":   "remote_image_unavailable",
	}
	images := []string{"http://img.example.test/ok.png", "http://img.example.test/hop?n=3",
		"http://rebind.example.test/ok.png", "http://img.example.test/to-rebind", "http://flip.example.test/ok.png"}
	images = append(images, refused...)
	for remote := range limits {
		images = append(images, remote)
	}
	msgID := seedAliceRawMailMessage(t, f, remoteImageMailRaw(images...), "Trail photos", true)

	// Blocked by default, with the sender named for "always load".
	doc := getMessageHTML(t, f, f.aliceCookie, msgID, false)
	if !doc.RemoteContentBlocked || doc.RemoteImagesLoaded || doc.RemoteImageCount != len(images) ||
		doc.SenderAddress != "samira@example.test" || doc.SenderAlwaysLoads {
		t.Fatalf("blocked doc: blocked=%v loaded=%v count=%d sender=%q always=%v, want true false %d samira@example.test false",
			doc.RemoteContentBlocked, doc.RemoteImagesLoaded, doc.RemoteImageCount, doc.SenderAddress, doc.SenderAlwaysLoads, len(images))
	}
	if strings.Contains(doc.HTML, "example.test/") || strings.Contains(doc.HTML, imageproxy.Path) {
		t.Fatalf("blocked document still references remote images: %s", doc.HTML)
	}

	// Loading rewrites every image to a signed proxy URL. The loopback IP
	// literal is refused before it ever gets one.
	doc = getMessageHTML(t, f, f.aliceCookie, msgID, true)
	if !doc.RemoteImagesLoaded || !strings.Contains(doc.ContentSecurityPolicy, "img-src data: 'self';") ||
		!strings.Contains(doc.HTML, "img-src data: &#39;self&#39;") && !strings.Contains(doc.HTML, "img-src data: 'self'") {
		t.Fatalf("loaded doc: loaded=%v csp=%q", doc.RemoteImagesLoaded, doc.ContentSecurityPolicy)
	}
	proxied := proxiedImages(t, doc)
	if len(proxied) != len(images) || strings.Contains(doc.HTML, "127.0.0.1") {
		t.Fatalf("proxied %d images, want %d without the IP literal: %s", len(proxied), len(images), doc.HTML)
	}

	fetch := func(t *testing.T, path string, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
		t.Helper()
		return doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, headers)
	}

	// The image loads with no session. A cookie and referrer the browser
	// sends never reach the sender, and the sender's cookie never comes back.
	resp, body := fetch(t, proxied["http://img.example.test/ok.png"], f.aliceCookie, map[string]string{
		"Referer": f.ti.URL + "/mail", "Authorization": "Bearer secret", "X-Forwarded-For": "203.0.113.9",
		"User-Agent": "Reader-Browser/1", "Accept-Language": "nb-NO",
	})
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !bytes.Equal(body, htmlMailLogoPNG(t)) {
		t.Fatalf("proxied body is %d bytes, want the PNG", len(body))
	}
	for header, want := range map[string]string{
		"Content-Type":                 "image/png",
		"Cache-Control":                "private, max-age=3600",
		"X-Content-Type-Options":       "nosniff",
		"Cross-Origin-Resource-Policy": "cross-origin",
		"Content-Disposition":          "inline",
		"Content-Security-Policy":      "default-src 'none'; sandbox",
		"Referrer-Policy":              "no-referrer",
		"Set-Cookie":                   "",
	} {
		if got := resp.Header.Get(header); got != want {
			t.Fatalf("%s = %q, want %q", header, got, want)
		}
	}
	seen := inet.seen()
	if len(seen) != 1 {
		t.Fatalf("image server saw %d requests, want 1", len(seen))
	}
	for name, values := range seen[0] {
		switch name {
		case "Accept", "User-Agent", "Accept-Encoding", "Connection":
		default:
			t.Fatalf("proxy forwarded header %s: %q", name, values)
		}
	}
	if got := seen[0].Get("User-Agent"); got != "Outpost-Image-Proxy/1" {
		t.Fatalf("proxy User-Agent = %q", got)
	}
	resp, body = fetch(t, proxied["http://img.example.test/ok.png"], nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Three redirects are followed; a fourth is one too many.
	resp, body = fetch(t, proxied["http://img.example.test/hop?n=3"], nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	for remote, code := range limits {
		resp, body = fetch(t, proxied[remote], nil, nil)
		status := http.StatusBadGateway
		assertAccountStatus(t, resp, body, status, code)
		if resp.Header.Get("Cache-Control") != "private, no-store" || resp.Header.Get("Content-Type") != "application/problem+json" {
			t.Fatalf("%s: error headers %v", remote, resp.Header)
		}
	}

	// Private, loopback, link-local, CGNAT and metadata answers are refused
	// at dial time, directly and after a redirect, and nothing connects.
	for _, remote := range refused {
		resp, body = fetch(t, proxied[remote], nil, nil)
		assertAccountStatus(t, resp, body, http.StatusBadGateway, "remote_image_blocked")
	}

	// DNS rebinding: a name that answered with a public address and now
	// answers with a private one is refused, directly and after a redirect.
	resp, body = fetch(t, proxied["http://rebind.example.test/ok.png"], nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = fetch(t, proxied["http://img.example.test/to-rebind"], nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	inet.rebound.Store(true)
	resp, body = fetch(t, proxied["http://rebind.example.test/ok.png"], nil, nil)
	assertAccountStatus(t, resp, body, http.StatusBadGateway, "remote_image_blocked")
	resp, body = fetch(t, proxied["http://img.example.test/to-rebind"], nil, nil)
	assertAccountStatus(t, resp, body, http.StatusBadGateway, "remote_image_blocked")
	// A name whose answer changes between two lookups in one fetch: the
	// proxy looks it up once and connects to the address it checked, so a
	// second, private answer never gets the chance to be dialed.
	resp, body = fetch(t, proxied["http://flip.example.test/ok.png"], nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if n := inet.flipLookups.Load(); n != 1 {
		t.Fatalf("one fetch looked up flip.example.test %d times, want 1", n)
	}
	resp, body = fetch(t, proxied["http://flip.example.test/ok.png"], nil, nil)
	assertAccountStatus(t, resp, body, http.StatusBadGateway, "remote_image_blocked")
	if n := inet.refusedDials.Load(); n != 0 {
		t.Fatalf("the proxy dialed a refused address %d times", n)
	}

	// Signatures: an altered address, a forged signature, a missing one, or
	// a URL this Instance never issued is refused before any fetch.
	okURL, err := url.Parse(proxied["http://img.example.test/ok.png"])
	if err != nil {
		t.Fatal(err)
	}
	before := len(inet.seen())
	for name, mutate := range map[string]func(url.Values){
		"other address":  func(q url.Values) { q.Set("url", "http://img.example.test/hop?n=0") },
		"private target": func(q url.Values) { q.Set("url", "http://lan.example.test/x.png") },
		"later expiry":   func(q url.Values) { q.Set("exp", q.Get("exp")+"0") },
		"forged":         func(q url.Values) { q.Set("sig", strings.Repeat("A", 43)) },
		"unsigned":       func(q url.Values) { q.Del("sig") },
	} {
		q := okURL.Query()
		mutate(q)
		resp, body = fetch(t, imageproxy.Path+"?"+q.Encode(), nil, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s: status %d %s, want 403", name, resp.StatusCode, body)
		}
		assertAccountStatus(t, resp, body, http.StatusForbidden, "invalid_signature")
	}
	if after := len(inet.seen()); after != before {
		t.Fatalf("refused signatures still reached the image server (%d requests)", after-before)
	}

	// Signed URLs expire.
	f.ti.Clock.Advance(imageproxy.URLLifetime + 2*time.Hour)
	resp, body = fetch(t, proxied["http://img.example.test/ok.png"], nil, nil)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "invalid_signature")
}

func TestMailRemoteImageProxyTimeoutHTTP(t *testing.T) {
	t.Parallel()
	inet := newRemoteImageNet(t)
	f := newIsolationFixture(t, testutil.WithProviderNetwork(inet.network()), testutil.WithMailRemoteImageTimeout(200*time.Millisecond))
	msgID := seedAliceRawMailMessage(t, f, remoteImageMailRaw("http://img.example.test/slow.png"), "Trail photos", true)

	proxied := proxiedImages(t, getMessageHTML(t, f, f.aliceCookie, msgID, true))
	resp, body := doJSONReq(t, f.ti, http.MethodGet, proxied["http://img.example.test/slow.png"], nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusGatewayTimeout, "remote_image_timeout")
}

func TestMailRemoteImageSendersHTTP(t *testing.T) {
	t.Parallel()
	inet := newRemoteImageNet(t)
	f := newIsolationFixture(t, testutil.WithProviderNetwork(inet.network()))
	msgID := seedAliceRawMailMessage(t, f, remoteImageMailRaw("http://img.example.test/ok.png"), "Trail photos", true)

	// Only a bare address can be allowed.
	for _, bad := range []string{"Samira <samira@example.test>", "not-an-address", "samira@"} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailRemoteImageSendersPath,
			map[string]string{"address": bad}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	}

	// Allowing a sender is case-insensitive and idempotent.
	sender := allowRemoteImageSenderHTTP(t, f, f.aliceCookie, "Samira@Example.TEST", http.StatusCreated)
	if !strings.HasPrefix(sender.ID, "msa_") || sender.Address != "samira@example.test" || sender.CreatedAt == "" {
		t.Fatalf("allowed sender = %+v", sender)
	}
	if again := allowRemoteImageSenderHTTP(t, f, f.aliceCookie, "samira@example.test", http.StatusOK); again.ID != sender.ID {
		t.Fatalf("allowing again made a new entry %s, want %s", again.ID, sender.ID)
	}

	// The sender's mail now loads its images without asking.
	doc := getMessageHTML(t, f, f.aliceCookie, msgID, false)
	if !doc.SenderAlwaysLoads || !doc.RemoteImagesLoaded {
		t.Fatalf("always=%v loaded=%v, want both true", doc.SenderAlwaysLoads, doc.RemoteImagesLoaded)
	}
	proxied := proxiedImages(t, doc)
	resp, body := doJSONReq(t, f.ti, http.MethodGet, proxied["http://img.example.test/ok.png"], nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// The list belongs to Alice's Workspace. Bob and the Admin see their
	// own, empty lists, and Bob's own entry does not load Alice's images.
	if !listsRemoteImageSender(t, f, f.aliceCookie, sender.ID) {
		t.Fatal("Alice's list lacks her allowed sender")
	}
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		if listsRemoteImageSender(t, f, cookie, sender.ID) {
			t.Fatal("another Workspace lists Alice's allowed sender")
		}
	}
	bobs := allowRemoteImageSenderHTTP(t, f, f.bobCookie, "samira@example.test", http.StatusCreated)
	if bobs.ID == sender.ID {
		t.Fatal("Bob's entry reused Alice's")
	}

	// Removing the sender blocks the images again.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, mailRemoteImageSendersPath+"/"+sender.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, mailRemoteImageSendersPath+"/"+sender.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	doc = getMessageHTML(t, f, f.aliceCookie, msgID, false)
	if doc.SenderAlwaysLoads || doc.RemoteImagesLoaded || !doc.RemoteContentBlocked {
		t.Fatalf("after removal: always=%v loaded=%v blocked=%v", doc.SenderAlwaysLoads, doc.RemoteImagesLoaded, doc.RemoteContentBlocked)
	}
	if !listsRemoteImageSender(t, f, f.bobCookie, bobs.ID) {
		t.Fatal("removing Alice's entry touched Bob's")
	}
}

func TestMailRemoteImageProxySwitchedOffHTTP(t *testing.T) {
	t.Parallel()
	inet := newRemoteImageNet(t)
	f := newIsolationFixture(t, testutil.WithProviderNetwork(inet.network()))
	msgID := seedAliceRawMailMessage(t, f, remoteImageMailRaw("https://img.example.test/ok.png"), "Trail photos", true)
	proxied := proxiedImages(t, getMessageHTML(t, f, f.aliceCookie, msgID, true))

	resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"mail_remote_image_proxy": false}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Loading now points the frame straight at the sender, still with no
	// referrer and still without the refused IP literal.
	doc := getMessageHTML(t, f, f.aliceCookie, msgID, true)
	if !doc.RemoteImagesLoaded || !strings.Contains(doc.ContentSecurityPolicy, "img-src data: https: http:;") {
		t.Fatalf("direct doc: loaded=%v csp=%q", doc.RemoteImagesLoaded, doc.ContentSecurityPolicy)
	}
	for _, want := range []string{`src="https://img.example.test/ok.png"`, `name="referrer" content="no-referrer"`} {
		if !strings.Contains(doc.HTML, want) {
			t.Fatalf("direct document lacks %s: %s", want, doc.HTML)
		}
	}
	if strings.Contains(doc.HTML, imageproxy.Path) || strings.Contains(doc.HTML, "127.0.0.1") {
		t.Fatalf("direct document: %s", doc.HTML)
	}

	// The proxy itself is gone, even for URLs it signed earlier.
	before := len(inet.seen())
	resp, body = doJSONReq(t, f.ti, http.MethodGet, proxied["https://img.example.test/ok.png"], nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if len(inet.seen()) != before {
		t.Fatal("the switched-off proxy still fetched the image")
	}

	// Switched back on, loading goes through the proxy again.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"mail_remote_image_proxy": true}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := proxiedImages(t, getMessageHTML(t, f, f.aliceCookie, msgID, true)); len(got) != 1 {
		t.Fatalf("proxied images after switching back on: %v", got)
	}
}
