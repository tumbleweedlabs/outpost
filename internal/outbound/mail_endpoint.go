package outbound

import (
	"errors"
	"net/netip"
	"strings"
	"unicode"
)

// Security modes for a mail server connection, shared by Mail Accounts and the
// Instance SMTP settings.
const (
	SecurityTLS         = "tls"
	SecurityStartTLS    = "starttls"
	SecurityLocalBridge = "local_bridge"
)

// Errors from MailEndpoint. Callers wrap them in their own wording.
var (
	ErrEndpointHost        = errors.New("enter a valid host name or IP address")
	ErrEndpointPort        = errors.New("port must be between 1 and 65535")
	ErrEndpointBlocked     = errors.New("the destination is blocked by the Instance outbound policy")
	ErrEndpointNotLoopback = errors.New("Local bridge only allows loopback addresses (127.0.0.1, ::1, or localhost)")
	ErrEndpointSecurity    = errors.New("choose tls, starttls, or local_bridge")
)

// MailEndpoint normalizes and checks a mail server host, port and security
// mode. tls and starttls allow public host names and IP addresses (private DNS
// names are checked again by the Policy at dial time). local_bridge allows
// loopback addresses only: 127.0.0.0/8, ::1, localhost or *.localhost.
//
// With ErrEndpointBlocked, the returned host is the normalized host, so the
// caller can name it.
func MailEndpoint(rawHost string, port int, security string) (string, int, error) {
	host := strings.ToLower(strings.TrimSpace(rawHost))
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	host = strings.TrimSuffix(host, ".")
	if host == "" || len(host) > 253 || strings.ContainsAny(host, " \t\r\n/@") || strings.ContainsFunc(host, unicode.IsControl) {
		return "", 0, ErrEndpointHost
	}
	if port < 1 || port > 65535 {
		return "", 0, ErrEndpointPort
	}
	ip, ipErr := netip.ParseAddr(host)
	if ipErr != nil && strings.Contains(host, ":") {
		return "", 0, ErrEndpointHost
	}
	switch security {
	case SecurityTLS, SecurityStartTLS:
		if ipErr == nil {
			ip = ip.Unmap()
			if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || !ip.IsGlobalUnicast() || ip.Zone() != "" {
				return host, 0, ErrEndpointBlocked
			}
			return ip.String(), port, nil
		}
		if !dnsName.MatchString(host) ||
			strings.HasSuffix(host, ".localhost") ||
			strings.HasSuffix(host, ".localdomain") ||
			host == "metadata.google.internal" ||
			host == "instance-data.ec2.internal" {
			return host, 0, ErrEndpointBlocked
		}
		return host, port, nil

	case SecurityLocalBridge:
		if ipErr == nil {
			ip = ip.Unmap()
			if !ip.IsValid() || ip.Zone() != "" || !ip.IsLoopback() {
				return "", 0, ErrEndpointNotLoopback
			}
			return ip.String(), port, nil
		}
		if host == "localhost" || (strings.HasSuffix(host, ".localhost") && dnsName.MatchString(host)) {
			return host, port, nil
		}
		return "", 0, ErrEndpointNotLoopback

	default:
		return "", 0, ErrEndpointSecurity
	}
}
