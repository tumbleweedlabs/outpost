// Package outbound applies the Instance destination policy to provider HTTP.
package outbound

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var ErrDestination = errors.New("The provider destination is blocked by the Instance outbound policy.")
var ErrURL = errors.New("Enter an absolute HTTP or HTTPS URL without credentials or a fragment.")

var dnsName = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

// Network allows integration tests to supply deterministic DNS and a local
// socket for a vetted address. Production always uses the system network.
type Network struct {
	LookupIP func(context.Context, string, string) ([]netip.Addr, error)
	Dial     func(context.Context, string, string) (net.Conn, error)
}

func URL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || (u.Scheme != "http" && u.Scheme != "https") ||
		u.User != nil || u.Host == "" || strings.Contains(raw, "#") {
		return nil, ErrURL
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	ip, ipErr := netip.ParseAddr(host)
	if ipErr == nil {
		if !allowedIP(ip, false) {
			return nil, ErrDestination
		}
		host = ip.Unmap().String()
	} else if len(host) > 253 || !dnsName.MatchString(host) ||
		strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".localdomain") ||
		host == "metadata.google.internal" || host == "instance-data.ec2.internal" {
		return nil, ErrDestination
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return nil, ErrURL
		}
		port = strconv.FormatUint(n, 10)
	}
	if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
		port = ""
	}
	u.Host = host
	if port != "" {
		u.Host = net.JoinHostPort(host, port)
	} else if ipErr == nil && ip.Unmap().Is6() {
		u.Host = "[" + host + "]"
	}
	return u, nil
}

// RequestURL vets the URL of an outgoing request. A fragment is never sent,
// so one in a redirect Location is dropped rather than rejected.
func RequestURL(u *url.URL) (*url.URL, error) {
	clean := *u
	clean.Fragment, clean.RawFragment = "", ""
	return URL(clean.String())
}

// FeedURL accepts the webcal:// and webcals:// links that "Subscribe" buttons
// hand out and fetches them over HTTPS.
func FeedURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	for _, scheme := range []string{"webcals://", "webcal://"} {
		if len(raw) > len(scheme) && strings.EqualFold(raw[:len(scheme)], scheme) {
			raw = "https://" + raw[len(scheme):]
			break
		}
	}
	return URL(raw)
}

func Origin(u *url.URL) string { return u.Scheme + "://" + u.Host }

// PrivateOrigin accepts a named, exact origin, including scheme and port.
func PrivateOrigin(raw string) (string, error) {
	u, err := URL(raw)
	if err != nil {
		return "", err
	}
	if _, err := netip.ParseAddr(u.Hostname()); err == nil || u.RawQuery != "" || u.ForceQuery ||
		(u.EscapedPath() != "" && u.EscapedPath() != "/") {
		return "", errors.New("Approved private origins must use a DNS name and may include a port.")
	}
	return Origin(u), nil
}

// Special-use address blocks that can otherwise pass IsGlobalUnicast.
// https://www.iana.org/assignments/iana-ipv4-special-registry/
// https://www.iana.org/assignments/iana-ipv6-special-registry/
var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.100.100.200/32"), // Alibaba Cloud metadata inside CGNAT space
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.31.196.0/24"),
	netip.MustParsePrefix("192.52.193.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("192.175.48.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("168.63.129.16/32"), // Azure platform virtual IP
	netip.MustParsePrefix("fd00:ec2::254/128"),
	netip.MustParsePrefix("fd20:ce::254/128"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("2620:4f:8000::/48"),
	netip.MustParsePrefix("3fff::/20"),
}

var globalIPv6 = netip.MustParsePrefix("2000::/3")

// sharedAddressSpace (RFC 6598) carries Tailscale and other overlay networks,
// so an Admin can approve it like a private LAN address.
var sharedAddressSpace = netip.MustParsePrefix("100.64.0.0/10")

func allowedIP(ip netip.Addr, allowPrivate bool) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.Zone() != "" {
		return false
	}
	for _, blocked := range blockedPrefixes {
		if blocked.Contains(ip) {
			return false
		}
	}
	if ip.IsPrivate() || sharedAddressSpace.Contains(ip) {
		return allowPrivate
	}
	return ip.Is4() || globalIPv6.Contains(ip)
}

type Policy struct {
	PrivateOrigins []string
	Network        Network
}

func (p Policy) addresses(ctx context.Context, u *url.URL) ([]netip.Addr, error) {
	host := u.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil {
		if !allowedIP(ip, false) {
			return nil, ErrDestination
		}
		return []netip.Addr{ip}, nil
	}
	allowPrivate := false
	for _, origin := range p.PrivateOrigins {
		allowPrivate = allowPrivate || origin == Origin(u)
	}
	lookup := p.Network.LookupIP
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	ips, err := lookup(ctx, "ip", host+".")
	if err != nil || len(ips) == 0 {
		return nil, errors.New("Could not resolve the provider host.")
	}
	for _, ip := range ips {
		if !allowedIP(ip, allowPrivate) {
			return nil, ErrDestination
		}
	}
	return ips, nil
}

// Client vets the URL and all DNS results immediately before each connection.
// It dials a vetted literal while retaining the original Host and TLS name.
func (p Policy) Client() *http.Client {
	transport := &http.Transport{
		// RoundTrip clones this transport per request. Clone fills in "h2"
		// for TLS protocol negotiation but leaves out the HTTP/2 handler, so
		// a server that picks HTTP/2 (iCloud does) gets HTTP/1.1 and the
		// reply can't be read. Offer only HTTP/1.1.
		TLSClientConfig:        &tls.Config{NextProtos: []string{"http/1.1"}},
		DisableKeepAlives:      true,
		MaxResponseHeaderBytes: 32 << 10,
		TLSHandshakeTimeout:    5 * time.Second,
		ResponseHeaderTimeout:  10 * time.Second,
	}
	client := &http.Client{
		Timeout: 15 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 {
				return errors.New("The provider redirected too many times.")
			}
			previous := via[len(via)-1].URL
			if previous.Scheme == "https" && req.URL.Scheme != "https" {
				return ErrDestination
			}
			initial, err := RequestURL(via[0].URL)
			if err != nil {
				return err
			}
			target, err := RequestURL(req.URL)
			if err != nil {
				return err
			}
			if Origin(initial) != Origin(target) {
				if req.Method != http.MethodGet && req.Method != http.MethodHead {
					return ErrDestination
				}
				req.Header.Del("Authorization")
				req.Header.Del("Cookie")
				req.Header.Del("Cookie2")
			}
			return nil
		},
	}
	client.Transport = policyTransport{policy: p, transport: transport}
	return client
}

type policyTransport struct {
	policy    Policy
	transport *http.Transport
}

func (t policyTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Host != "" && req.Host != req.URL.Host {
		return nil, ErrDestination
	}
	u, err := RequestURL(req.URL)
	if err != nil {
		return nil, err
	}
	ips, err := t.policy.addresses(req.Context(), u)
	if err != nil {
		return nil, err
	}
	dial := t.policy.Network.Dial
	if dial == nil {
		dial = (&net.Dialer{Timeout: 5 * time.Second}).DialContext
	}
	transport := t.transport.Clone()
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		_, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		var lastErr error
		for _, ip := range ips {
			conn, err := dial(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
			if err == nil {
				return conn, nil
			}
			lastErr = err
		}
		return nil, lastErr
	}
	cloned := req.Clone(req.Context())
	cloned.URL = u
	cloned.Host = u.Host
	// Send Referer neither to an unrelated redirect target nor to a service
	// handling another credential-bearing URL of the same origin.
	cloned.Header.Del("Referer")
	return transport.RoundTrip(cloned)
}
