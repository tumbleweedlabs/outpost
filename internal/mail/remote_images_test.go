package mail

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestNormalizeSenderAddress(t *testing.T) {
	for raw, want := range map[string]string{
		"Samira@Example.TEST":           "samira@example.test",
		"  samira@example.test ":        "samira@example.test",
		"Samira <samira@example.test>":  "",
		"<samira@example.test>":         "",
		"not-an-address":                "",
		"samira@":                       "",
		"":                              "",
		"a@b.test, c@d.test":            "",
		strings.Repeat("a", 320) + "@x": "",
	} {
		if got := normalizeSenderAddress(raw); got != want {
			t.Fatalf("normalizeSenderAddress(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestSanitizeMessageHTMLCountsAndRewritesRemoteImages(t *testing.T) {
	raw := []byte("From: samira@example.test\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" +
		`<img src="https://cdn.example.com/a.png"><img src="http://127.0.0.1/b.png">` +
		`<img src="https://cdn.example.com/c.png"><link rel="stylesheet" href="https://cdn.example.com/s.css">`)

	blocked, err := sanitizeMessageHTML(raw, "msg_1", remoteImages{}, false)
	if err != nil {
		t.Fatal(err)
	}
	if blocked.RemoteImagesLoaded || blocked.RemoteImageCount != 2 || !blocked.RemoteContentBlocked ||
		strings.Contains(blocked.HTML, "cdn.example.com") {
		t.Fatalf("blocked: loaded=%v count=%d blocked=%v html=%s",
			blocked.RemoteImagesLoaded, blocked.RemoteImageCount, blocked.RemoteContentBlocked, blocked.HTML)
	}

	loaded, err := sanitizeMessageHTML(raw, "msg_1", remoteImages{
		rewrite: func(u string) (string, bool) {
			if strings.Contains(u, "127.0.0.1") {
				return "", false
			}
			return "/proxied?u=" + u[len(u)-5:], true
		},
		csp: proxyCSP,
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if !loaded.RemoteImagesLoaded || loaded.RemoteImageCount != 2 || loaded.ContentSecurityPolicy != proxyCSP ||
		!strings.Contains(loaded.HTML, `src="/proxied?u=a.png"`) || !strings.Contains(loaded.HTML, `src="/proxied?u=c.png"`) ||
		strings.Contains(loaded.HTML, "127.0.0.1") || strings.Contains(loaded.HTML, "s.css") {
		t.Fatalf("loaded: loaded=%v count=%d csp=%q html=%s",
			loaded.RemoteImagesLoaded, loaded.RemoteImageCount, loaded.ContentSecurityPolicy, loaded.HTML)
	}
}

func TestAcquireImageSlotCapsImagesHeldAtOnce(t *testing.T) {
	s := &Service{imageSlots: make(chan struct{}, remoteImageSlots)}
	releases := make([]func(), 0, remoteImageSlots)
	for range remoteImageSlots {
		release, err := s.acquireImageSlot(context.Background())
		if err != nil {
			t.Fatalf("acquire within the cap: %v", err)
		}
		releases = append(releases, release)
	}

	// Every slot is taken: a request waits until its reader leaves.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := s.acquireImageSlot(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("acquire past the cap = %v, want context.Canceled", err)
	}

	// A released slot is free for the next image.
	releases[0]()
	release, err := s.acquireImageSlot(context.Background())
	if err != nil {
		t.Fatalf("acquire after a release: %v", err)
	}
	release()
	for _, release := range releases[1:] {
		release()
	}
	if n := len(s.imageSlots); n != 0 {
		t.Fatalf("%d slots still held after every release", n)
	}
}
