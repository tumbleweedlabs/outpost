package imageproxy

import (
	"bytes"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

var testKey = bytes.Repeat([]byte{7}, 32)

func testSigner(t *testing.T) Signer {
	t.Helper()
	s, err := NewSigner(testKey)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func signedQuery(t *testing.T, s Signer, remote string, now time.Time) url.Values {
	t.Helper()
	raw := s.URL(remote, now)
	rest, ok := strings.CutPrefix(raw, Path+"?")
	if !ok {
		t.Fatalf("URL %q does not start with %s?", raw, Path)
	}
	q, err := url.ParseQuery(rest)
	if err != nil {
		t.Fatal(err)
	}
	return q
}

func TestNewSignerRejectsShortKeys(t *testing.T) {
	if _, err := NewSigner(make([]byte, 31)); err == nil {
		t.Fatal("NewSigner accepted a 31-byte key")
	}
}

func TestSignerRoundTripAndStableURL(t *testing.T) {
	s := testSigner(t)
	now := time.Date(2026, 12, 1, 10, 15, 0, 0, time.UTC)
	const remote = "https://cdn.example.com/a.png?x=1&y=2"

	got, err := s.Verify(signedQuery(t, s, remote, now), now)
	if err != nil || got != remote {
		t.Fatalf("Verify = %q, %v; want %q", got, err, remote)
	}
	// Within the same hour the URL stays the same, so the browser cache
	// keeps serving it.
	if a, b := s.URL(remote, now), s.URL(remote, now.Add(40*time.Minute)); a != b {
		t.Fatalf("URL changed within the hour:\n%s\n%s", a, b)
	}
	// It stays valid for at least URLLifetime.
	if _, err := s.Verify(signedQuery(t, s, remote, now), now.Add(URLLifetime)); err != nil {
		t.Fatalf("Verify after URLLifetime: %v", err)
	}
}

func TestSignerRefusesTamperedExpiredAndForeignURLs(t *testing.T) {
	s := testSigner(t)
	other, err := NewSigner(bytes.Repeat([]byte{8}, 32))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	const remote = "https://cdn.example.com/a.png"
	good := signedQuery(t, s, remote, now)
	exp, _ := strconv.ParseInt(good.Get("exp"), 10, 64)

	cases := map[string]func(q url.Values){
		"changed url":         func(q url.Values) { q.Set("url", "https://cdn.example.com/b.png") },
		"later expiry":        func(q url.Values) { q.Set("exp", strconv.FormatInt(exp+3600, 10)) },
		"padded expiry":       func(q url.Values) { q.Set("exp", "0"+q.Get("exp")) },
		"signed by another":   func(q url.Values) { q.Set("sig", other.sign(remote, exp)) },
		"missing signature":   func(q url.Values) { q.Del("sig") },
		"missing url":         func(q url.Values) { q.Del("url") },
		"missing expiry":      func(q url.Values) { q.Del("exp") },
		"truncated signature": func(q url.Values) { q.Set("sig", q.Get("sig")[:10]) },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			q := url.Values{}
			for k, v := range good {
				q[k] = append([]string(nil), v...)
			}
			mutate(q)
			if _, err := s.Verify(q, now); !errors.Is(err, ErrSignature) {
				t.Fatalf("Verify = %v, want ErrSignature", err)
			}
		})
	}
	if _, err := s.Verify(good, time.Unix(exp, 0)); !errors.Is(err, ErrSignature) {
		t.Fatalf("Verify at expiry = %v, want ErrSignature", err)
	}
}

func TestCleanURL(t *testing.T) {
	for raw, want := range map[string]string{
		"https://CDN.Example.com/a.png":    "https://cdn.example.com/a.png",
		"http://cdn.example.com/a.gif?x=1": "http://cdn.example.com/a.gif?x=1",
	} {
		if got, ok := CleanURL(raw); !ok || got != want {
			t.Fatalf("CleanURL(%q) = %q, %v; want %q", raw, got, ok, want)
		}
	}
	for _, raw := range []string{
		"",
		"ftp://cdn.example.com/a.png",
		"https://user:pass@cdn.example.com/a.png",
		"https://127.0.0.1/a.png",
		"https://10.0.0.5/a.png",
		"https://169.254.169.254/latest/meta-data",
		"https://100.64.0.1/a.png",
		"https://[::1]/a.png",
		"https://localhost/a.png",
		"https://printer.localhost/a.png",
		"https://metadata.google.internal/a.png",
		"https://cdn.example.com/" + strings.Repeat("a", MaxURLBytes),
	} {
		if got, ok := CleanURL(raw); ok {
			t.Fatalf("CleanURL(%q) = %q, want refused", raw, got)
		}
	}
}

func TestSniffImage(t *testing.T) {
	for name, tc := range map[string]struct {
		data []byte
		want string
	}{
		"png":  {[]byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"), "image/png"},
		"jpeg": {[]byte("\xff\xd8\xff\xe0\x00\x10JFIF"), "image/jpeg"},
		"gif":  {[]byte("GIF89a\x01\x00\x01\x00"), "image/gif"},
		"webp": {[]byte("RIFF\x00\x00\x00\x00WEBPVP8 "), "image/webp"},
		"avif": {[]byte("\x00\x00\x00\x1cftypavif\x00\x00\x00\x00"), "image/avif"},
		"bmp":  {[]byte("BM\x00\x00\x00\x00\x00\x00\x00\x00"), "image/bmp"},
		"svg":  {[]byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`), ""},
		"html": {[]byte("<!DOCTYPE html><script>alert(1)</script>"), ""},
		"text": {[]byte("just text"), ""},
		"none": {nil, ""},
	} {
		if got := SniffImage(tc.data); got != tc.want {
			t.Fatalf("%s: SniffImage = %q, want %q", name, got, tc.want)
		}
	}
}
