package config

import (
	"fmt"
	netmail "net/mail"
	"net/netip"
	"regexp"
	"strings"
	"unicode"
)

const (
	// SMTPSecurityTLS uses implicit TLS with verified certificates (typically port 465).
	SMTPSecurityTLS = "tls"
	// SMTPSecurityStartTLS upgrades a TCP connection via STARTTLS with verified certificates (typically port 587).
	SMTPSecurityStartTLS = "starttls"
	// SMTPSecurityLocalBridge opens an unencrypted TCP socket strictly to loopback addresses.
	SMTPSecurityLocalBridge = "local_bridge"

	SMTPHostKey        = "smtp.host"
	SMTPPortKey        = "smtp.port"
	SMTPSecurityKey    = "smtp.security"
	SMTPUsernameKey    = "smtp.username"
	SMTPPasswordKey    = "smtp.password"
	SMTPFromAddressKey = "smtp.from_address"

	// SMTPPasswordRecordID is the Instance DEK encryption record ID for smtp.password.
	SMTPPasswordRecordID = "instance_smtp"
)

var smtpHostNamePattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

// SMTPSettings holds the Instance outbound SMTP relay configuration used for
// test emails and operational notices such as storage warnings.
type SMTPSettings struct {
	Host        string
	Port        int
	Security    string
	Username    string
	Password    string
	FromAddress string
}

// Configured reports whether the Instance has enough outbound SMTP settings
// configured (both host and From address) to send mail.
func (s SMTPSettings) Configured() bool {
	return s.Host != "" && s.FromAddress != ""
}

func smtpFields() []FieldSpec {
	return []FieldSpec{
		{
			Key:         SMTPHostKey,
			EnvVar:      "OUTPOST_SMTP_HOST",
			Type:        TypeString,
			Default:     "",
			Scope:       ScopeRuntime,
			Description: "Hostname or IP address of the Instance outbound SMTP server. Leave empty to disable outbound email.",
		},
		{
			Key:         SMTPPortKey,
			EnvVar:      "OUTPOST_SMTP_PORT",
			Type:        TypeInt,
			Default:     587,
			Scope:       ScopeRuntime,
			Description: "TCP port of the Instance outbound SMTP server (1 to 65535; default 587).",
		},
		{
			Key:         SMTPSecurityKey,
			EnvVar:      "OUTPOST_SMTP_SECURITY",
			Type:        TypeString,
			Default:     SMTPSecurityStartTLS,
			Scope:       ScopeRuntime,
			Description: "Connection security for outbound SMTP: tls, starttls, or local_bridge (plain loopback-only relay).",
		},
		{
			Key:         SMTPUsernameKey,
			EnvVar:      "OUTPOST_SMTP_USERNAME",
			Type:        TypeString,
			Default:     "",
			Scope:       ScopeRuntime,
			Description: "Optional authentication username for the outbound SMTP server. Leave empty for unauthenticated relays.",
		},
		{
			Key:         SMTPPasswordKey,
			EnvVar:      "OUTPOST_SMTP_PASSWORD",
			Type:        TypeString,
			Default:     "",
			Scope:       ScopeRuntime,
			Sensitive:   true,
			Description: "Optional authentication password for the outbound SMTP server, encrypted under the Instance key when stored in SQLite.",
		},
		{
			Key:         SMTPFromAddressKey,
			EnvVar:      "OUTPOST_SMTP_FROM_ADDRESS",
			Type:        TypeString,
			Default:     "",
			Scope:       ScopeRuntime,
			Description: "Email address used in the envelope and From header on emails sent by the Instance.",
		},
	}
}

func (s *SMTPSettings) assign(key string, val any) bool {
	switch key {
	case SMTPHostKey:
		s.Host = val.(string)
	case SMTPPortKey:
		s.Port = val.(int)
	case SMTPSecurityKey:
		s.Security = val.(string)
	case SMTPUsernameKey:
		s.Username = val.(string)
	case SMTPPasswordKey:
		s.Password = val.(string)
	case SMTPFromAddressKey:
		s.FromAddress = val.(string)
	default:
		return false
	}
	return true
}

func (s *SMTPSettings) validate(passwordFromDB bool) error {
	if strings.ContainsFunc(s.Security, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", SMTPSecurityKey)
	}
	s.Security = strings.ToLower(strings.TrimSpace(s.Security))
	switch s.Security {
	case SMTPSecurityTLS, SMTPSecurityStartTLS, SMTPSecurityLocalBridge:
	default:
		return fmt.Errorf("config %s %q must be one of tls, starttls, local_bridge", SMTPSecurityKey, s.Security)
	}
	if s.Port < 1 || s.Port > 65535 {
		return fmt.Errorf("config %s must be between 1 and 65535", SMTPPortKey)
	}
	if len(s.Username) > 320 || strings.ContainsFunc(s.Username, unicode.IsControl) {
		return fmt.Errorf("config %s must be at most 320 bytes without control characters", SMTPUsernameKey)
	}
	s.Username = strings.TrimSpace(s.Username)
	// Encrypted DB values include envelope and base64 overhead; plaintext
	// length is enforced on env/TOML input here and on API writes in auth.
	if !passwordFromDB && len(s.Password) > 4096 {
		return fmt.Errorf("config %s must be at most 4096 bytes", SMTPPasswordKey)
	}
	if strings.ContainsFunc(s.Host, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", SMTPHostKey)
	}
	s.Host = strings.TrimSpace(s.Host)
	if s.Host != "" {
		host, _, err := ValidateSMTPEndpoint(s.Host, s.Port, s.Security)
		if err != nil {
			return fmt.Errorf("config %s: %w", SMTPHostKey, err)
		}
		s.Host = host
	}
	if strings.ContainsFunc(s.FromAddress, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", SMTPFromAddressKey)
	}
	s.FromAddress = strings.TrimSpace(s.FromAddress)
	if s.FromAddress != "" {
		addr, err := ValidateSMTPFromAddress(s.FromAddress)
		if err != nil {
			return fmt.Errorf("config %s: %w", SMTPFromAddressKey, err)
		}
		s.FromAddress = addr
	}
	return nil
}

// ValidateSMTPEndpoint normalizes and checks an outbound SMTP host, port, and
// security mode. Security modes match a Mail Account: tls and starttls allow
// valid public hostnames/IPs (with private DNS names subject to the Instance
// outbound policy at dial time), while local_bridge allows loopback addresses
// only (127.0.0.0/8, ::1, or localhost).
func ValidateSMTPEndpoint(rawHost string, port int, security string) (string, int, error) {
	host := strings.ToLower(strings.TrimSpace(rawHost))
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	host = strings.TrimSuffix(host, ".")
	if host == "" || len(host) > 253 || strings.ContainsAny(host, " \t\r\n/@") || strings.ContainsFunc(host, unicode.IsControl) {
		return "", 0, fmt.Errorf("enter a valid SMTP host name or IP address")
	}
	if port < 1 || port > 65535 {
		return "", 0, fmt.Errorf("port must be between 1 and 65535")
	}
	ip, ipErr := netip.ParseAddr(host)
	if ipErr != nil && strings.Contains(host, ":") {
		return "", 0, fmt.Errorf("enter a valid SMTP host name or IP address")
	}
	switch security {
	case SMTPSecurityTLS, SMTPSecurityStartTLS:
		if ipErr == nil {
			ip = ip.Unmap()
			if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || !ip.IsGlobalUnicast() || ip.Zone() != "" {
				return "", 0, fmt.Errorf("SMTP destination %q is blocked by the Instance outbound policy", host)
			}
			return ip.String(), port, nil
		}
		if !smtpHostNamePattern.MatchString(host) ||
			strings.HasSuffix(host, ".localhost") ||
			strings.HasSuffix(host, ".localdomain") ||
			host == "metadata.google.internal" ||
			host == "instance-data.ec2.internal" {
			return "", 0, fmt.Errorf("SMTP destination %q is blocked by the Instance outbound policy", host)
		}
		return host, port, nil

	case SMTPSecurityLocalBridge:
		if ipErr == nil {
			ip = ip.Unmap()
			if !ip.IsValid() || ip.Zone() != "" || !ip.IsLoopback() {
				return "", 0, fmt.Errorf("local_bridge only allows loopback addresses (127.0.0.1, ::1, or localhost)")
			}
			return ip.String(), port, nil
		}
		if host == "localhost" || (strings.HasSuffix(host, ".localhost") && smtpHostNamePattern.MatchString(host)) {
			return host, port, nil
		}
		return "", 0, fmt.Errorf("local_bridge only allows loopback addresses (127.0.0.1, ::1, or localhost)")

	default:
		return "", 0, fmt.Errorf("choose tls, starttls, or local_bridge")
	}
}

// ValidateSMTPFromAddress verifies raw is a single bare email address safe for
// SMTP MAIL FROM and the RFC 5322 From header.
func ValidateSMTPFromAddress(raw string) (string, error) {
	addr := strings.TrimSpace(raw)
	if addr == "" || len(addr) > 254 {
		return "", fmt.Errorf("enter a valid email address")
	}
	if strings.ContainsFunc(addr, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r) || strings.ContainsRune("<>,;\"", r)
	}) {
		return "", fmt.Errorf("enter a bare email address without spaces or angle brackets")
	}
	at := strings.LastIndexByte(addr, '@')
	if at <= 0 || at == len(addr)-1 {
		return "", fmt.Errorf("enter a valid email address")
	}
	parsed, err := netmail.ParseAddress("<" + addr + ">")
	if err != nil || parsed.Address != addr {
		return "", fmt.Errorf("enter a valid email address")
	}
	return addr, nil
}
