package outbound

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"time"
)

// LocationSelfHostedURL validates and normalizes an Admin-configured
// self-hosted Photon base URL under Option B destination rules (loopback,
// single-label Docker service hostnames requiring PrivateOrigins approval,
// multi-label LAN/public DNS names, or public IP literals; rejecting raw
// private/CGNAT/metadata IPs, credentials, query strings, and fragments).
func LocationSelfHostedURL(raw string) (*url.URL, error) {
	return AIURL(raw)
}

// IsLocationLoopbackURL reports whether u targets a same-host loopback address
// (127.0.0.0/8, ::1, localhost, or *.localhost).
func IsLocationLoopbackURL(u *url.URL) bool {
	return IsAILoopbackURL(u)
}

// ClassifyLocationSelfHostedBlock inspects why a non-loopback self-hosted
// location provider URL failed with ErrDestination under policy. It reports:
//   - privateOriginBlocked: true when adding origin to Admin PrivateOrigins
//     would allow the connection.
//   - insecurePublicHTTP: true when the URL uses plain http:// to a public
//     (non-private, unapproved) host, which requires HTTPS.
//   - origin: the normalized PrivateOrigin string when privateOriginBlocked is true.
func ClassifyLocationSelfHostedBlock(ctx context.Context, raw string, policy Policy) (privateOriginBlocked bool, insecurePublicHTTP bool, origin string) {
	return ClassifyAIDestinationBlock(ctx, raw, true, policy)
}

// NewLocationPublicClient returns an HTTP client for public outside location
// lookup providers (Photon Public, Google Places, Mapbox). It enforces strict
// public-only HTTPS (blocking plain HTTP, loopback, private/CGNAT/metadata IPs,
// single-label hosts, and DNS rebinding), ignores PrivateOrigins, strips
// Referer, and completely disables HTTP redirects so custom API key headers
// (X-Goog-Api-Key) and query tokens (access_token) can never leak.
func NewLocationPublicClient(network Network) *http.Client {
	rt := &locationPublicTransport{
		policy: Policy{Network: network},
		transport: &http.Transport{
			TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: network.RootCAs},
			DisableKeepAlives:      false,
			MaxIdleConns:           16,
			MaxIdleConnsPerHost:    8,
			IdleConnTimeout:        90 * time.Second,
			MaxResponseHeaderBytes: 32 << 10,
			TLSHandshakeTimeout:    defaultTLSHandshakeTimeout,
		},
	}
	rt.transport.DialContext = func(ctx context.Context, netName, address string) (net.Conn, error) {
		dr, ok := ctx.Value(locationPublicDialCtxKey{}).(locationPublicDialRequest)
		if !ok {
			return nil, ErrDestination
		}
		_, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		ips, err := rt.policy.addresses(ctx, dr.url)
		if err != nil {
			return nil, err
		}
		return rt.policy.dialAddresses(ctx, netName, ips, port, func(ip netip.Addr) bool {
			return allowedIP(ip, false)
		})
	}
	return &http.Client{
		Transport: rt,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return ErrDestination
		},
	}
}

type locationPublicDialCtxKey struct{}

type locationPublicDialRequest struct {
	url *url.URL
}

type locationPublicTransport struct {
	policy    Policy
	transport *http.Transport
}

func (t *locationPublicTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Host != "" && req.Host != req.URL.Host {
		return nil, ErrDestination
	}
	u, err := RequestURL(req.URL)
	if err != nil {
		return nil, err
	}
	if u.Scheme != "https" {
		return nil, ErrDestination
	}
	dialCtx := context.WithValue(req.Context(), locationPublicDialCtxKey{}, locationPublicDialRequest{url: u})
	cloned := req.Clone(dialCtx)
	cloned.URL = u
	cloned.Host = u.Host
	cloned.Header.Del("Referer")
	return t.transport.RoundTrip(cloned)
}

func (t *locationPublicTransport) CloseIdleConnections() {
	t.transport.CloseIdleConnections()
}

// NewLocationSelfHostedClient returns an Option B HTTP client for Admin-configured
// self-hosted Photon endpoints. It allows:
//   - Same-host loopback endpoints (127.0.0.0/8, ::1, localhost, *.localhost)
//   - Admin-approved PrivateOrigins (including Docker single-label hostnames and
//     private LAN/Tailscale hosts, loaded dynamically via loadPrivateOrigins)
//   - Public HTTPS endpoints
//
// It blocks unapproved private/CGNAT/Docker/metadata targets, plain HTTP to
// unapproved public hosts, DNS rebinding, and all cross-origin redirects.
func NewLocationSelfHostedClient(network Network, loadPrivateOrigins func(context.Context) ([]string, error)) *http.Client {
	loopbackBase := &http.Transport{
		TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: network.RootCAs},
		DisableKeepAlives:      false,
		MaxIdleConns:           16,
		MaxIdleConnsPerHost:    8,
		IdleConnTimeout:        90 * time.Second,
		MaxResponseHeaderBytes: 32 << 10,
		TLSHandshakeTimeout:    defaultTLSHandshakeTimeout,
		DialContext:            (Policy{Network: network}).DialAILoopback,
	}
	external := &aiExternalTransport{
		network:            network,
		loadPrivateOrigins: loadPrivateOrigins,
	}
	external.transport = external.newTransport()

	rt := &locationSelfHostedTransport{
		loopback: &aiLoopbackTransport{transport: loopbackBase},
		external: external,
	}
	return &http.Client{
		Transport: rt,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 {
				return errors.New("The location provider redirected too many times.")
			}
			previous := via[len(via)-1].URL
			if previous.Scheme == "https" && req.URL.Scheme != "https" {
				return ErrDestination
			}
			initial, err := rt.vetRedirectURL(req.Context(), via[0].URL)
			if err != nil {
				return err
			}
			target, err := rt.vetRedirectURL(req.Context(), req.URL)
			if err != nil {
				return err
			}
			if Origin(initial) != Origin(target) {
				return ErrDestination
			}
			return nil
		},
	}
}

type locationSelfHostedTransport struct {
	loopback *aiLoopbackTransport
	external *aiExternalTransport
}

func (t *locationSelfHostedTransport) vetRedirectURL(ctx context.Context, raw *url.URL) (*url.URL, error) {
	if raw == nil {
		return nil, ErrURL
	}
	if u, err := aiLoopbackRequestURL(raw); err == nil {
		return u, nil
	}
	policy, _, err := t.external.policyForRequest(ctx)
	if err != nil {
		return nil, err
	}
	u, err := policy.requestURL(raw)
	if err != nil {
		return nil, err
	}
	if u.Scheme != "https" && !policy.allowsPrivateOrigin(u) {
		return nil, ErrDestination
	}
	return u, nil
}

func (t *locationSelfHostedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Host != "" && req.Host != req.URL.Host {
		return nil, ErrDestination
	}
	if _, err := aiLoopbackRequestURL(req.URL); err == nil {
		return t.loopback.RoundTrip(req)
	}
	policy, tr, err := t.external.policyForRequest(req.Context())
	if err != nil {
		return nil, err
	}
	u, err := policy.requestURL(req.URL)
	if err != nil {
		return nil, err
	}
	allowPrivate := policy.allowsPrivateOrigin(u)
	// Require HTTPS for unapproved public remote hosts; allow HTTP only for
	// Admin-approved PrivateOrigins (or loopback handled above).
	if u.Scheme != "https" && !allowPrivate {
		return nil, ErrDestination
	}
	dialCtx := context.WithValue(req.Context(), aiDialCtxKey{}, aiDialRequest{
		policy:       policy,
		url:          u,
		allowPrivate: allowPrivate,
	})
	cloned := req.Clone(dialCtx)
	cloned.URL = u
	cloned.Host = u.Host
	cloned.Header.Del("Referer")
	return tr.RoundTrip(cloned)
}

func (t *locationSelfHostedTransport) CloseIdleConnections() {
	t.loopback.CloseIdleConnections()
	t.external.CloseIdleConnections()
}
