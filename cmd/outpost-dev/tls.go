package main

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"time"
)

const (
	authorityLifetime = 10 * 365 * 24 * time.Hour
	// Apple devices refuse a server certificate that is valid for more than
	// 825 days, even from an authority the user trusts. Stay well under it.
	serverCertLifetime = 397 * 24 * time.Hour
	// A server certificate this close to its end is issued again.
	serverCertRenewBefore = 30 * 24 * time.Hour
)

// The live Instance is served over HTTPS with a certificate the runner signs
// itself. The certificate authority is made once and kept with the runner's
// state, outside what snapshots cover, so a device that trusts it keeps
// trusting the Instance across restarts, restores and address changes.
func (s settings) tlsDir() string            { return filepath.Join(s.stateDir(), "tls") }
func (s settings) authorityCertPath() string { return filepath.Join(s.tlsDir(), "ca.crt") }
func (s settings) authorityKeyPath() string  { return filepath.Join(s.tlsDir(), "ca.key") }
func (s settings) serverCertPath() string    { return filepath.Join(s.tlsDir(), "server.crt") }
func (s settings) serverKeyPath() string     { return filepath.Join(s.tlsDir(), "server.key") }

// ensureCertificate makes sure the server certificate on disk is signed by the
// runner's authority, names host and is not close to expiring, issuing a new
// one when it is not. It returns when the certificate is next due for renewal.
func ensureCertificate(cfg settings, host string, now time.Time) (time.Time, error) {
	if err := os.MkdirAll(cfg.tlsDir(), 0o700); err != nil {
		return time.Time{}, err
	}
	authority, authorityKey, err := loadOrCreateAuthority(cfg, now)
	if err != nil {
		return time.Time{}, err
	}
	names := serverNames(host)
	if current := loadServerCert(cfg); current != nil && now.Before(renewalDue(current, authority)) &&
		verifyServerCert(current, authority, names, now) == nil {
		return renewalDue(current, authority), nil
	}

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return time.Time{}, err
	}
	template := &x509.Certificate{
		Subject:               pkix.Name{CommonName: host},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(serverCertLifetime),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	if template.NotAfter.After(authority.NotAfter) {
		template.NotAfter = authority.NotAfter
	}
	for _, name := range names {
		if ip := net.ParseIP(name); ip != nil {
			template.IPAddresses = append(template.IPAddresses, ip)
		} else {
			template.DNSNames = append(template.DNSNames, name)
		}
	}
	der, err := signCertificate(template, authority, key.Public(), authorityKey)
	if err != nil {
		return time.Time{}, fmt.Errorf("issue the server certificate: %w", err)
	}
	issued, err := x509.ParseCertificate(der)
	if err != nil {
		return time.Time{}, err
	}
	// Check the new certificate the way a browser will before Vite is handed
	// it. An authority that cannot sign for a server fails here, by name.
	if err := verifyServerCert(issued, authority, names, now); err != nil {
		return time.Time{}, fmt.Errorf("the certificate authority in %s cannot issue a certificate that browsers accept: %w", cfg.tlsDir(), err)
	}
	keyPEM, err := encodeKey(key)
	if err != nil {
		return time.Time{}, err
	}
	// The key goes first. A certificate left beside a key that does not match
	// it fails the check above on the next start and is issued again.
	if err := writeFileAtomic(cfg.serverKeyPath(), keyPEM, 0o600); err != nil {
		return time.Time{}, err
	}
	chain := append(encodeCert(der), encodeCert(authority.Raw)...)
	if err := writeFileAtomic(cfg.serverCertPath(), chain, 0o644); err != nil {
		return time.Time{}, err
	}
	return renewalDue(issued, authority), nil
}

// renewalDue is when a server certificate is issued again: a while before it
// expires. A certificate that already lasts as long as its authority is kept
// to the end, because a new one could last no longer.
func renewalDue(cert, authority *x509.Certificate) time.Time {
	if !cert.NotAfter.Before(authority.NotAfter) {
		return cert.NotAfter
	}
	return cert.NotAfter.Add(-serverCertRenewBefore)
}

// serverNames lists what the server certificate has to cover: the host in the
// address, and this machine by its loopback names.
func serverNames(host string) []string {
	names := []string{host}
	for _, name := range []string{"localhost", "127.0.0.1", "::1"} {
		if name != host {
			names = append(names, name)
		}
	}
	return names
}

// loadOrCreateAuthority returns the runner's certificate authority, making it
// on first use. An authority already in the folder is used as it is, whoever
// made it. Half of one is an error: writing a new authority over it would
// silently end the trust that devices have in the old one.
func loadOrCreateAuthority(cfg settings, now time.Time) (*x509.Certificate, crypto.Signer, error) {
	certPEM, certErr := os.ReadFile(cfg.authorityCertPath())
	keyPEM, keyErr := os.ReadFile(cfg.authorityKeyPath())
	if errors.Is(certErr, os.ErrNotExist) && errors.Is(keyErr, os.ErrNotExist) {
		return createAuthority(cfg, now)
	}
	broken := func(problem string) error {
		return fmt.Errorf("the certificate authority in %s %s; fix it, or delete that folder to make a new one (devices then have to trust the new one)", cfg.tlsDir(), problem)
	}
	if certErr != nil || keyErr != nil {
		return nil, nil, broken("is incomplete: it needs both ca.crt and ca.key")
	}
	cert, err := decodeCert(certPEM)
	if err != nil {
		return nil, nil, broken("has a ca.crt that cannot be read")
	}
	key, err := decodeKey(keyPEM)
	if err != nil {
		return nil, nil, broken("has a ca.key that cannot be read")
	}
	if !publicKeysEqual(cert.PublicKey, key.Public()) {
		return nil, nil, broken("has a ca.key that does not belong to ca.crt")
	}
	if !cert.IsCA {
		return nil, nil, broken("has a ca.crt that is not a certificate authority")
	}
	if cert.KeyUsage != 0 && cert.KeyUsage&x509.KeyUsageCertSign == 0 {
		return nil, nil, broken("has a ca.crt that is not allowed to sign certificates")
	}
	if now.Before(cert.NotBefore) {
		return nil, nil, broken("is not valid until " + cert.NotBefore.Format("2006-01-02"))
	}
	if !now.Before(cert.NotAfter) {
		return nil, nil, broken("expired on " + cert.NotAfter.Format("2006-01-02"))
	}
	return cert, key, nil
}

func createAuthority(cfg settings, now time.Time) (*x509.Certificate, crypto.Signer, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	template := &x509.Certificate{
		Subject:               pkix.Name{CommonName: "Outpost Dev Local CA", Organization: []string{"Outpost Dev"}},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(authorityLifetime),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLenZero:        true,
	}
	der, err := signCertificate(template, template, key.Public(), key)
	if err != nil {
		return nil, nil, fmt.Errorf("make the certificate authority: %w", err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, nil, err
	}
	keyPEM, err := encodeKey(key)
	if err != nil {
		return nil, nil, err
	}
	// The certificate goes last: its presence is what marks the authority as
	// complete, and the key beside it is already there by then.
	if err := writeFileAtomic(cfg.authorityKeyPath(), keyPEM, 0o600); err != nil {
		return nil, nil, err
	}
	if err := writeFileAtomic(cfg.authorityCertPath(), encodeCert(der), 0o644); err != nil {
		_ = os.Remove(cfg.authorityKeyPath())
		return nil, nil, err
	}
	return cert, key, nil
}

func signCertificate(template, parent *x509.Certificate, public crypto.PublicKey, signer crypto.Signer) ([]byte, error) {
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return nil, err
	}
	template.SerialNumber = serial
	return x509.CreateCertificate(rand.Reader, template, parent, public, signer)
}

// loadServerCert reads the server certificate when it and its key are on disk
// and belong together. Anything else reads as no certificate.
func loadServerCert(cfg settings) *x509.Certificate {
	certPEM, err := os.ReadFile(cfg.serverCertPath())
	if err != nil {
		return nil
	}
	cert, err := decodeCert(certPEM)
	if err != nil {
		return nil
	}
	keyPEM, err := os.ReadFile(cfg.serverKeyPath())
	if err != nil {
		return nil
	}
	key, err := decodeKey(keyPEM)
	if err != nil || !publicKeysEqual(cert.PublicKey, key.Public()) {
		return nil
	}
	return cert
}

// verifyServerCert checks a server certificate the way a browser that trusts
// the authority does: the chain, the dates, its use for a server, each name.
func verifyServerCert(cert, authority *x509.Certificate, names []string, now time.Time) error {
	roots := x509.NewCertPool()
	roots.AddCert(authority)
	for _, name := range names {
		_, err := cert.Verify(x509.VerifyOptions{
			Roots:       roots,
			DNSName:     name,
			CurrentTime: now,
			KeyUsages:   []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func publicKeysEqual(a, b crypto.PublicKey) bool {
	comparable, ok := a.(interface{ Equal(crypto.PublicKey) bool })
	return ok && comparable.Equal(b)
}

func encodeCert(der []byte) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func encodeKey(key crypto.Signer) ([]byte, error) {
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

// decodeCert reads the first certificate in a PEM file.
func decodeCert(data []byte) (*x509.Certificate, error) {
	for {
		var block *pem.Block
		block, data = pem.Decode(data)
		if block == nil {
			return nil, errors.New("no certificate found")
		}
		if block.Type == "CERTIFICATE" {
			return x509.ParseCertificate(block.Bytes)
		}
	}
}

// decodeKey reads a private key in any of the forms OpenSSL writes, so an
// authority made with it can be dropped into the folder.
func decodeKey(data []byte) (crypto.Signer, error) {
	for {
		var block *pem.Block
		block, data = pem.Decode(data)
		if block == nil {
			return nil, errors.New("no private key found")
		}
		var key any
		var err error
		switch block.Type {
		case "PRIVATE KEY":
			key, err = x509.ParsePKCS8PrivateKey(block.Bytes)
		case "RSA PRIVATE KEY":
			key, err = x509.ParsePKCS1PrivateKey(block.Bytes)
		case "EC PRIVATE KEY":
			key, err = x509.ParseECPrivateKey(block.Bytes)
		default:
			continue
		}
		if err != nil {
			return nil, err
		}
		signer, ok := key.(crypto.Signer)
		if !ok {
			return nil, errors.New("the private key cannot sign")
		}
		return signer, nil
	}
}

// writeFileAtomic replaces path in one step, so a reader never sees half a file.
func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	temp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Chmod(mode); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return os.Rename(temp.Name(), path)
}
