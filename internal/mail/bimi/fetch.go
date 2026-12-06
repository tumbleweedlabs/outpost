package bimi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// Fetch limits and security headers for BIMI assets.
const (
	// DefaultFetchTimeout bounds one outbound BIMI HTTPS fetch (including redirects).
	DefaultFetchTimeout = 10 * time.Second
	// MaxRedirects is the maximum number of HTTPS redirects followed per fetch.
	MaxRedirects = 3
	// MaxURLBytes caps BIMI logo and certificate URL lengths.
	MaxURLBytes = 2048
	// MaxCertBytes caps the PEM certificate chain downloaded from a BIMI a= URL.
	MaxCertBytes = 256 * 1024
	// LogoCSP is the strict sandboxing Content-Security-Policy for serving a
	// verified BIMI SVG logo from Outpost's own origin.
	LogoCSP = "default-src 'none'; sandbox"
)

var (
	// ErrFetchBlocked means the BIMI URL or a redirect target is disallowed by
	// the outbound SSRF policy or is not HTTPS.
	ErrFetchBlocked = errors.New("bimi: remote address is blocked by outbound policy")
	// ErrFetchTooLarge means the remote SVG or certificate exceeded its byte limit.
	ErrFetchTooLarge = errors.New("bimi: remote asset exceeds maximum size")
	// ErrFetchRedirects means the remote server redirected more than MaxRedirects times.
	ErrFetchRedirects = errors.New("bimi: remote asset redirected too many times")
	// ErrFetchTimeout means the remote fetch timed out.
	ErrFetchTimeout = errors.New("bimi: remote fetch timed out")
	// ErrFetchUnavailable covers non-200 HTTP responses and transport failures.
	ErrFetchUnavailable = errors.New("bimi: remote asset could not be loaded")
)

// Fetcher downloads a BIMI asset (SVG logo or VMC/CMC PEM chain) from an HTTPS
// URL, enforcing a hard byte limit.
type Fetcher interface {
	Fetch(ctx context.Context, rawURL string, maxBytes int64) (body []byte, contentType string, err error)
}

// HTTPFetcher fetches BIMI assets through Outpost's SSRF-hardened outbound
// policy with no private origins approved and strict HTTPS enforcement.
type HTTPFetcher struct {
	// Policy is the outbound policy. PrivateOrigins and PrivateHosts are
	// ignored (stripped) so BIMI fetches can never reach private networks.
	Policy outbound.Policy
	// Timeout bounds each fetch including redirects and body reads. Zero uses
	// DefaultFetchTimeout.
	Timeout time.Duration
}

// Fetch downloads rawURL over HTTPS with SSRF protection, redirect bounds, and
// a strict maxBytes cap. No user headers, cookies, or referrers are sent.
func (f HTTPFetcher) Fetch(ctx context.Context, rawURL string, maxBytes int64) ([]byte, string, error) {
	cleanURL, err := validateHTTPSURL(rawURL)
	if err != nil {
		return nil, "", fmt.Errorf("%w: %v", ErrFetchBlocked, err)
	}
	if maxBytes <= 0 {
		return nil, "", fmt.Errorf("%w: non-positive maxBytes", ErrFetchTooLarge)
	}

	timeout := f.Timeout
	if timeout <= 0 {
		timeout = DefaultFetchTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Strip any private origin/host approvals: BIMI assets are public internet
	// resources and must never reach loopback, RFC 1918, link-local, CGNAT, or
	// cloud metadata addresses.
	policy := outbound.Policy{Network: f.Policy.Network}
	client := policy.Client()
	client.Timeout = timeout
	policyRedirect := client.CheckRedirect
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > MaxRedirects {
			return ErrFetchRedirects
		}
		if req.URL.Scheme != "https" {
			return ErrFetchBlocked
		}
		// Fragments are never sent over HTTP; drop any fragment from a
		// redirect Location header the same way outbound.RequestURL does.
		cleanTarget := *req.URL
		cleanTarget.Fragment, cleanTarget.RawFragment = "", ""
		if _, err := validateHTTPSURL(cleanTarget.String()); err != nil {
			return ErrFetchBlocked
		}
		if err := policyRedirect(req, via); err != nil {
			return ErrFetchBlocked
		}
		return nil
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, cleanURL, nil)
	if err != nil {
		return nil, "", fmt.Errorf("%w: %v", ErrFetchBlocked, err)
	}
	req.Header = http.Header{
		"Accept":     {"image/svg+xml, application/x-pem-file, application/pkix-cert;q=0.9, */*;q=0.1"},
		"User-Agent": {"Outpost-BIMI/1"},
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, "", classifyFetchError(ctx, err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("%w: HTTP %d", ErrFetchUnavailable, resp.StatusCode)
	}
	if resp.ContentLength > maxBytes {
		return nil, "", ErrFetchTooLarge
	}

	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return nil, "", classifyFetchError(ctx, err)
	}
	if int64(len(data)) > maxBytes {
		return nil, "", ErrFetchTooLarge
	}
	return data, resp.Header.Get("Content-Type"), nil
}

func classifyFetchError(ctx context.Context, err error) error {
	var netErr net.Error
	switch {
	case errors.Is(err, ErrFetchRedirects):
		return ErrFetchRedirects
	case errors.Is(err, ErrFetchBlocked), errors.Is(err, outbound.ErrDestination), errors.Is(err, outbound.ErrURL):
		return ErrFetchBlocked
	case errors.Is(ctx.Err(), context.DeadlineExceeded), errors.Is(err, context.DeadlineExceeded),
		errors.As(err, &netErr) && netErr.Timeout():
		return ErrFetchTimeout
	case errors.Is(ctx.Err(), context.Canceled), errors.Is(err, context.Canceled):
		return context.Canceled
	default:
		return fmt.Errorf("%w: %v", ErrFetchUnavailable, err)
	}
}
