package mail

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"
	"time"
)

const maxPinnedCertPEMBytes = 16 * 1024

var errPinnedCertMismatch = errors.New("server certificate does not match the pinned custom certificate")

// ParsedPinnedCert holds a validated single X.509 certificate pinned to one Mail Account.
type ParsedPinnedCert struct {
	PEM       string
	SHA256    string
	Subject   string
	NotBefore time.Time
	NotAfter  time.Time
	Cert      *x509.Certificate
}

// ParsePinnedCertPEM parses and validates a single PEM-encoded X.509 certificate.
// It rejects empty input, oversized payloads, non-certificate PEM blocks,
// trailing data or multiple certificates, and malformed DER bytes.
func ParsePinnedCertPEM(raw string) (ParsedPinnedCert, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ParsedPinnedCert{}, fmt.Errorf("%w: paste a PEM-encoded X.509 certificate", ErrInvalidAccount)
	}
	if len(trimmed) > maxPinnedCertPEMBytes {
		return ParsedPinnedCert{}, fmt.Errorf("%w: custom TLS certificate must be at most 16 KB", ErrInvalidAccount)
	}

	block, rest := pem.Decode([]byte(trimmed))
	if block == nil {
		return ParsedPinnedCert{}, fmt.Errorf("%w: custom TLS certificate must be in PEM format (-----BEGIN CERTIFICATE-----)", ErrInvalidAccount)
	}
	if block.Type != "CERTIFICATE" {
		return ParsedPinnedCert{}, fmt.Errorf("%w: custom TLS certificate PEM block must be CERTIFICATE, not %s", ErrInvalidAccount, block.Type)
	}
	if strings.TrimSpace(string(rest)) != "" {
		return ParsedPinnedCert{}, fmt.Errorf("%w: supply exactly one PEM certificate with no extra trailing data", ErrInvalidAccount)
	}

	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return ParsedPinnedCert{}, fmt.Errorf("%w: invalid X.509 certificate: %v", ErrInvalidAccount, err)
	}

	canonicalPEM := strings.TrimSpace(string(pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: cert.Raw,
	})))
	sum := sha256.Sum256(cert.Raw)
	subject := strings.TrimSpace(cert.Subject.CommonName)
	if subject == "" {
		subject = strings.TrimSpace(cert.Subject.String())
	}

	return ParsedPinnedCert{
		PEM:       canonicalPEM,
		SHA256:    hex.EncodeToString(sum[:]),
		Subject:   subject,
		NotBefore: cert.NotBefore.UTC(),
		NotAfter:  cert.NotAfter.UTC(),
		Cert:      cert,
	}, nil
}

// PinnedTLSConfig returns a *tls.Config that exclusively trusts pinned for one
// account and refuses any certificate that neither matches pinned byte-for-byte
// nor chains to pinned (when pinned is a custom CA certificate). System roots
// and ProviderNetwork.RootCAs are never consulted when a certificate is pinned.
func PinnedTLSConfig(serverName string, pinned ParsedPinnedCert) *tls.Config {
	normHost := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(serverName), "."))
	roots := x509.NewCertPool()
	roots.AddCert(pinned.Cert)
	pinnedRaw := append([]byte(nil), pinned.Cert.Raw...)

	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		ServerName: normHost,
		// Standard Go pattern: disable default system-root verification so
		// VerifyConnection enforces strict pinning against pinned only.
		InsecureSkipVerify: true, //nolint:gosec // Verified strictly by VerifyConnection below.
		RootCAs:            roots,
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 {
				return errPinnedCertMismatch
			}
			leaf := cs.PeerCertificates[0]
			now := time.Now().UTC()

			// 1. Exact leaf certificate match: server proved possession of the
			// private key for the exact certificate pinned by the user.
			if len(leaf.Raw) == len(pinnedRaw) && subtle.ConstantTimeCompare(leaf.Raw, pinnedRaw) == 1 {
				if now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
					return x509.CertificateInvalidError{Cert: leaf, Reason: x509.Expired}
				}
				return nil
			}

			// 2. Pinned custom CA certificate: allow a leaf certificate that
			// chains strictly to the pinned CA and matches the dialed server name.
			if pinned.Cert.IsCA {
				intermediates := x509.NewCertPool()
				for _, cert := range cs.PeerCertificates[1:] {
					intermediates.AddCert(cert)
				}
				if _, err := leaf.Verify(x509.VerifyOptions{
					DNSName:       normHost,
					Roots:         roots,
					Intermediates: intermediates,
					CurrentTime:   now,
					KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
				}); err == nil {
					return nil
				}
			}

			return errPinnedCertMismatch
		},
	}
}

// TLSConfigWithPinnedCert parses pinnedCertPEM (when non-empty) and returns a
// strict pinned *tls.Config for serverName. When pinnedCertPEM is empty it
// returns (nil, nil), signalling callers to use normal verified TLS.
// Outgoing SMTP delivery and POP3 sync should pass mail_accounts.tls_pinned_cert_pem
// through this helper so one account's pinned certificate applies across all its connections.
func TLSConfigWithPinnedCert(serverName, pinnedCertPEM string) (*tls.Config, error) {
	if strings.TrimSpace(pinnedCertPEM) == "" {
		return nil, nil
	}
	parsed, err := ParsePinnedCertPEM(pinnedCertPEM)
	if err != nil {
		return nil, err
	}
	return PinnedTLSConfig(serverName, parsed), nil
}
