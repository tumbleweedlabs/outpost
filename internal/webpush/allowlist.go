package webpush

import (
	"errors"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
)

const MaxEndpointLength = 2048

var (
	ErrInvalidEndpoint    = errors.New("webpush: enter a valid HTTPS push service endpoint")
	ErrDisallowedEndpoint = errors.New("webpush: push service host is not on the allowed browser push service list")
)

var dnsLabelPattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

// Known browser push service hosts (ADR-0026).
// Outbound Web Push requests are sent only to these hosts.
var allowedExactHosts = map[string]struct{}{
	"fcm.googleapis.com":                 {},
	"android.googleapis.com":             {},
	"updates.push.services.mozilla.com":  {},
	"push.services.mozilla.com":          {},
	"web.push.apple.com":                 {},
}

var allowedHostSuffixes = []string{
	".push.services.mozilla.com",
	".notify.windows.com",
	".push.apple.com",
}

// ValidateEndpoint validates that raw is an HTTPS push subscription endpoint
// targeting an allowlisted browser push service host with no credentials,
// non-default port, fragment, or empty path.
func ValidateEndpoint(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > MaxEndpointLength {
		return nil, ErrInvalidEndpoint
	}
	if strings.Contains(trimmed, "#") {
		return nil, ErrInvalidEndpoint
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Opaque != "" || u.User != nil || u.Host == "" {
		return nil, ErrInvalidEndpoint
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return nil, ErrInvalidEndpoint
	}
	if port := u.Port(); port != "" && port != "443" {
		return nil, ErrInvalidEndpoint
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || len(host) > 253 {
		return nil, ErrInvalidEndpoint
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return nil, ErrDisallowedEndpoint
	}
	if !dnsLabelPattern.MatchString(host) {
		return nil, ErrInvalidEndpoint
	}
	if !IsAllowedHost(host) {
		return nil, ErrDisallowedEndpoint
	}
	if u.EscapedPath() == "" || u.EscapedPath() == "/" {
		return nil, ErrInvalidEndpoint
	}
	clean := *u
	clean.Scheme = "https"
	clean.Host = host
	clean.Fragment = ""
	clean.RawFragment = ""
	return &clean, nil
}

// IsAllowedHost reports whether host (normalized lowercase without trailing dot)
// matches a known browser push service.
func IsAllowedHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" || len(h) > 253 || !dnsLabelPattern.MatchString(h) {
		return false
	}
	if _, ok := allowedExactHosts[h]; ok {
		return true
	}
	for _, suffix := range allowedHostSuffixes {
		if strings.HasSuffix(h, suffix) && len(h) > len(suffix) {
			return true
		}
	}
	return false
}

// EndpointOrigin returns the canonical origin ("https://<host>") for a
// validated push service URL, used as the RFC 8292 VAPID JWT audience.
func EndpointOrigin(u *url.URL) string {
	return "https://" + strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
}
