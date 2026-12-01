// Package imageproxy fetches the remote images of HTML mail on the reader's
// behalf, so the sender sees the Instance instead of the reader's IP address
// and browser.
//
// A proxy URL carries the remote address, an expiry and an HMAC signature, so
// the sandboxed message frame (which has no origin of its own and sends no
// session cookie) can load it, and nobody can turn the proxy into an open
// fetcher for addresses Outpost did not put in a message.
//
// Every fetch goes through the Instance outbound policy with no private
// origins approved: each resolved address is checked at dial time, so
// loopback, private, link-local, CGNAT and cloud-metadata addresses are
// refused even when a host name changes its answer between lookups. The
// fetch sends none of the reader's headers and enforces size, time, redirect
// and image-type limits.
package imageproxy

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// Path is where the proxy is mounted.
const Path = "/api/v1/mail/remote-image"

// Limits on one proxied image.
const (
	DefaultTimeout = 15 * time.Second
	MaxBytes       = 8 << 20
	MaxRedirects   = 3
	// MaxURLBytes bounds the remote address a proxy URL may carry.
	MaxURLBytes = 4096
)

// URLLifetime is how long a signed proxy URL stays valid. Expiry is rounded
// up to the hour so one image keeps the same URL, and the browser's cache
// entry, while a message is read again and again.
const URLLifetime = 24 * time.Hour

var (
	// ErrSignature means the proxy URL was not signed by this Instance, was
	// altered, or has expired.
	ErrSignature = errors.New("The image link is invalid or has expired.")
	// ErrBlocked means the image's address, or an address it redirected to,
	// is not allowed: a private, loopback, link-local, CGNAT or metadata
	// address, or a URL the outbound policy refuses.
	ErrBlocked = errors.New("The image address is blocked by the Instance outbound policy.")
	// ErrTooLarge means the image is larger than MaxBytes.
	ErrTooLarge = errors.New("The remote image is too large.")
	// ErrNotImage means the response was not a PNG, JPEG, GIF, WebP, AVIF
	// or BMP image.
	ErrNotImage = errors.New("The remote address did not return a supported image.")
	// ErrRedirects means the image redirected more than MaxRedirects times.
	ErrRedirects = errors.New("The remote image redirected too many times.")
	// ErrTimeout means the remote server took too long.
	ErrTimeout = errors.New("The remote image took too long to load.")
	// ErrUnavailable covers every other failure: a refused connection, an
	// unknown host or a status other than 200.
	ErrUnavailable = errors.New("The remote image could not be loaded.")
)

// Signer makes and checks proxy URLs.
type Signer struct {
	key []byte
}

// NewSigner returns a Signer for a secret key of at least 32 bytes.
func NewSigner(key []byte) (Signer, error) {
	if len(key) < 32 {
		return Signer{}, errors.New("imageproxy: signing key must be at least 32 bytes")
	}
	return Signer{key: append([]byte(nil), key...)}, nil
}

// CleanURL returns the address the proxy would fetch for a remote image
// reference, or false when the outbound policy refuses it outright (an IP
// literal in a blocked range, credentials, a reserved host name). A fragment
// is dropped, since it is never sent.
func CleanURL(raw string) (string, bool) {
	if raw == "" || len(raw) > MaxURLBytes {
		return "", false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", false
	}
	clean, err := outbound.RequestURL(u)
	if err != nil {
		return "", false
	}
	return clean.String(), true
}

// URL returns the relative proxy URL for remote, valid until at least
// URLLifetime after now. remote should come from CleanURL.
func (s Signer) URL(remote string, now time.Time) string {
	exp := now.Add(URLLifetime).Truncate(time.Hour).Add(time.Hour).Unix()
	q := url.Values{}
	q.Set("url", remote)
	q.Set("exp", strconv.FormatInt(exp, 10))
	q.Set("sig", s.sign(remote, exp))
	return Path + "?" + q.Encode()
}

// Verify checks a proxy URL's query and returns the remote address it
// carries.
func (s Signer) Verify(q url.Values, now time.Time) (string, error) {
	remote, rawExp, sig := q.Get("url"), q.Get("exp"), q.Get("sig")
	if remote == "" || rawExp == "" || sig == "" || len(remote) > MaxURLBytes {
		return "", ErrSignature
	}
	exp, err := strconv.ParseInt(rawExp, 10, 64)
	if err != nil || strconv.FormatInt(exp, 10) != rawExp {
		return "", ErrSignature
	}
	want := s.sign(remote, exp)
	if !hmac.Equal([]byte(sig), []byte(want)) {
		return "", ErrSignature
	}
	if now.Unix() >= exp {
		return "", ErrSignature
	}
	return remote, nil
}

func (s Signer) sign(remote string, exp int64) string {
	mac := hmac.New(sha256.New, s.key)
	_, _ = fmt.Fprintf(mac, "outpost-mail-image-proxy-v1\n%d\n%s", exp, remote)
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// Image is a fetched remote image.
type Image struct {
	ContentType string
	Data        []byte
}

// Fetcher fetches remote images through an outbound policy.
type Fetcher struct {
	// Policy is the outbound policy for the fetch. It should approve no
	// private origins, so the proxy can never reach the private network.
	Policy outbound.Policy
	// Timeout bounds the whole fetch, redirects and body included. Zero
	// means DefaultTimeout.
	Timeout time.Duration
}

// Fetch downloads the image at remote. It sends no cookies, credentials,
// referrer or header from the reader's browser.
func (f Fetcher) Fetch(ctx context.Context, remote string) (Image, error) {
	clean, ok := CleanURL(remote)
	if !ok {
		return Image{}, ErrBlocked
	}
	timeout := f.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	client := f.Policy.Client()
	client.Timeout = timeout
	policyRedirect := client.CheckRedirect
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > MaxRedirects {
			return ErrRedirects
		}
		if err := policyRedirect(req, via); err != nil {
			return ErrBlocked
		}
		return nil
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, clean, nil)
	if err != nil {
		return Image{}, ErrBlocked
	}
	req.Header = http.Header{
		"Accept":     {"image/avif,image/webp,image/png,image/jpeg,image/gif,image/bmp;q=0.9,*/*;q=0.1"},
		"User-Agent": {"Outpost-Image-Proxy/1"},
	}
	resp, err := client.Do(req)
	if err != nil {
		return Image{}, classify(ctx, err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return Image{}, ErrUnavailable
	}
	if resp.ContentLength > MaxBytes {
		return Image{}, ErrTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, MaxBytes+1))
	if err != nil {
		return Image{}, classify(ctx, err)
	}
	if len(data) > MaxBytes {
		return Image{}, ErrTooLarge
	}
	ct := SniffImage(data)
	if ct == "" {
		return Image{}, ErrNotImage
	}
	return Image{ContentType: ct, Data: data}, nil
}

func classify(ctx context.Context, err error) error {
	var netErr net.Error
	switch {
	case errors.Is(err, ErrRedirects):
		return ErrRedirects
	case errors.Is(err, ErrBlocked), errors.Is(err, outbound.ErrDestination), errors.Is(err, outbound.ErrURL):
		return ErrBlocked
	case errors.Is(ctx.Err(), context.DeadlineExceeded), errors.Is(err, context.DeadlineExceeded),
		errors.As(err, &netErr) && netErr.Timeout():
		return ErrTimeout
	default:
		return ErrUnavailable
	}
}

// imageTypes are the raster types an image may be served as. Anything else,
// SVG above all, which can carry script, is refused.
var imageTypes = map[string]bool{
	"image/png":  true,
	"image/jpeg": true,
	"image/gif":  true,
	"image/webp": true,
	"image/avif": true,
	"image/bmp":  true,
}

// SniffImage returns the raster type the bytes really are, whatever a header
// claims, or "" when they are not an allowed image.
func SniffImage(data []byte) string {
	if len(data) >= 12 && string(data[4:8]) == "ftyp" && (string(data[8:12]) == "avif" || string(data[8:12]) == "avis") {
		return "image/avif"
	}
	ct := http.DetectContentType(data)
	if i := strings.IndexByte(ct, ';'); i >= 0 {
		ct = ct[:i]
	}
	if imageTypes[ct] {
		return ct
	}
	return ""
}
