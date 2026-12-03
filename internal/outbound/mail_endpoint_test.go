package outbound

import (
	"errors"
	"testing"
)

func TestMailEndpoint(t *testing.T) {
	t.Parallel()
	good := []struct {
		host, security, want string
		port                 int
	}{
		{"Mail.Example.COM.", SecurityTLS, "mail.example.com", 993},
		{"smtp.example.com", SecurityStartTLS, "smtp.example.com", 587},
		{"[2606:4700::1111]", SecurityTLS, "2606:4700::1111", 465},
		{"::ffff:8.8.8.8", SecurityTLS, "8.8.8.8", 465},
		{"127.0.0.1", SecurityLocalBridge, "127.0.0.1", 1143},
		{"[::1]", SecurityLocalBridge, "::1", 1025},
		{"localhost", SecurityLocalBridge, "localhost", 25},
		{"bridge.localhost", SecurityLocalBridge, "bridge.localhost", 25},
	}
	for _, tc := range good {
		host, port, err := MailEndpoint(tc.host, tc.port, tc.security)
		if err != nil || host != tc.want || port != tc.port {
			t.Errorf("MailEndpoint(%q, %d, %q) = %q, %d, %v; want %q, %d", tc.host, tc.port, tc.security, host, port, err, tc.want, tc.port)
		}
	}

	bad := []struct {
		name, host, security string
		port                 int
		want                 error
	}{
		{"empty host", " ", SecurityTLS, 993, ErrEndpointHost},
		{"host with a space", "mail example.com", SecurityTLS, 993, ErrEndpointHost},
		{"host with a user", "me@mail.example.com", SecurityTLS, 993, ErrEndpointHost},
		{"host with a control character", "mail.example.com\x00", SecurityTLS, 993, ErrEndpointHost},
		{"host with DEL", "mail\x7f.example.com", SecurityLocalBridge, 25, ErrEndpointHost},
		{"bad IPv6", "2606:4700::zz", SecurityTLS, 993, ErrEndpointHost},
		{"port zero", "mail.example.com", SecurityTLS, 0, ErrEndpointPort},
		{"port too high", "mail.example.com", SecurityTLS, 65536, ErrEndpointPort},
		{"private IP over TLS", "10.0.0.5", SecurityTLS, 993, ErrEndpointBlocked},
		{"loopback over STARTTLS", "127.0.0.1", SecurityStartTLS, 587, ErrEndpointBlocked},
		{"cloud metadata name", "metadata.google.internal", SecurityTLS, 993, ErrEndpointBlocked},
		{"localhost over TLS", "mail.localhost", SecurityTLS, 993, ErrEndpointBlocked},
		{"single-label name over TLS", "mail", SecurityTLS, 993, ErrEndpointBlocked},
		{"remote name over Local bridge", "mail.example.com", SecurityLocalBridge, 25, ErrEndpointNotLoopback},
		{"private IP over Local bridge", "192.168.1.10", SecurityLocalBridge, 25, ErrEndpointNotLoopback},
		{"unknown security", "mail.example.com", "plain", 25, ErrEndpointSecurity},
	}
	for _, tc := range bad {
		if host, _, err := MailEndpoint(tc.host, tc.port, tc.security); !errors.Is(err, tc.want) {
			t.Errorf("%s: MailEndpoint(%q, %d, %q) = %q, %v; want %v", tc.name, tc.host, tc.port, tc.security, host, err, tc.want)
		}
	}
}

func TestMailEndpointNamesTheBlockedHost(t *testing.T) {
	t.Parallel()
	host, _, err := MailEndpoint(" Metadata.Google.Internal. ", 993, SecurityTLS)
	if !errors.Is(err, ErrEndpointBlocked) || host != "metadata.google.internal" {
		t.Fatalf("MailEndpoint = %q, %v; want the normalized host with ErrEndpointBlocked", host, err)
	}
}
