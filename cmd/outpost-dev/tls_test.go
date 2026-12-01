package main

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

var certTime = time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)

func authorityPool(t *testing.T, cfg settings) *x509.CertPool {
	t.Helper()
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM([]byte(readFile(t, cfg.authorityCertPath()))) {
		t.Fatal("the authority certificate is not a PEM certificate")
	}
	return pool
}

// checkServerCert checks the certificate on disk the way a browser that
// trusts the authority would, for each name, at the given time.
func checkServerCert(t *testing.T, cfg settings, at time.Time, names ...string) {
	t.Helper()
	cert := loadServerCert(cfg)
	if cert == nil {
		t.Fatal("no usable server certificate on disk")
	}
	for _, name := range names {
		_, err := cert.Verify(x509.VerifyOptions{
			Roots:       authorityPool(t, cfg),
			DNSName:     name,
			CurrentTime: at,
			KeyUsages:   []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		})
		if err != nil {
			t.Errorf("the certificate is not valid for %s: %v", name, err)
		}
	}
}

func TestCertificateAuthorityIsMadeOnceAndKept(t *testing.T) {
	cfg := testSettings(t, nil)
	renewAt, err := ensureCertificate(cfg, "192.168.1.20", certTime)
	if err != nil {
		t.Fatal(err)
	}
	if want := certTime.Add(serverCertLifetime - serverCertRenewBefore); !renewAt.Equal(want) {
		t.Fatalf("renewal due %s, want %s", renewAt, want)
	}
	checkServerCert(t, cfg, certTime, "192.168.1.20", "localhost", "127.0.0.1", "::1")
	for _, key := range []string{cfg.authorityKeyPath(), cfg.serverKeyPath()} {
		info, err := os.Stat(key)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Errorf("%s has mode %v, want 0600", key, info.Mode().Perm())
		}
	}

	authority := readFile(t, cfg.authorityCertPath())
	server := readFile(t, cfg.serverCertPath())
	again, err := ensureCertificate(cfg, "192.168.1.20", certTime.Add(24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !again.Equal(renewAt) {
		t.Errorf("renewal due %s on the second start, want %s", again, renewAt)
	}
	if readFile(t, cfg.authorityCertPath()) != authority {
		t.Error("the second start made a new authority")
	}
	if readFile(t, cfg.serverCertPath()) != server {
		t.Error("the second start issued a new server certificate for the same address")
	}
}

func TestServerCertificateFollowsTheAddress(t *testing.T) {
	cfg := testSettings(t, nil)
	if _, err := ensureCertificate(cfg, "192.168.1.20", certTime); err != nil {
		t.Fatal(err)
	}
	authority := readFile(t, cfg.authorityCertPath())
	if err := loadServerCert(cfg).VerifyHostname("10.0.0.7"); err == nil {
		t.Fatal("the first certificate already covers the second address")
	}

	if _, err := ensureCertificate(cfg, "10.0.0.7", certTime); err != nil {
		t.Fatal(err)
	}
	checkServerCert(t, cfg, certTime, "10.0.0.7", "localhost")
	if readFile(t, cfg.authorityCertPath()) != authority {
		t.Error("a new address made a new authority")
	}

	// A host name is covered as a name.
	if _, err := ensureCertificate(cfg, "dev.example", certTime); err != nil {
		t.Fatal(err)
	}
	checkServerCert(t, cfg, certTime, "dev.example", "127.0.0.1")

	// Going offline moves the address to localhost, which every certificate
	// already covers, so the one on disk stays.
	named := readFile(t, cfg.serverCertPath())
	if _, err := ensureCertificate(cfg, "localhost", certTime); err != nil {
		t.Fatal(err)
	}
	if readFile(t, cfg.serverCertPath()) != named {
		t.Error("a certificate that covers localhost was issued again for localhost")
	}
}

func TestServerCertificateListsLocalhostOnce(t *testing.T) {
	cfg := testSettings(t, nil)
	if _, err := ensureCertificate(cfg, "localhost", certTime); err != nil {
		t.Fatal(err)
	}
	if names := loadServerCert(cfg).DNSNames; len(names) != 1 || names[0] != "localhost" {
		t.Errorf("DNS names = %v", names)
	}
}

func TestServerCertificateIsRenewedBeforeItExpires(t *testing.T) {
	cfg := testSettings(t, nil)
	renewAt, err := ensureCertificate(cfg, "192.168.1.20", certTime)
	if err != nil {
		t.Fatal(err)
	}
	first := readFile(t, cfg.serverCertPath())

	if _, err := ensureCertificate(cfg, "192.168.1.20", renewAt.Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}
	if readFile(t, cfg.serverCertPath()) != first {
		t.Fatal("the certificate was issued again before it was due")
	}

	next, err := ensureCertificate(cfg, "192.168.1.20", renewAt)
	if err != nil {
		t.Fatal(err)
	}
	if readFile(t, cfg.serverCertPath()) == first {
		t.Fatal("the certificate was not issued again when it was due")
	}
	if !next.After(renewAt) {
		t.Fatalf("next renewal %s is not after %s", next, renewAt)
	}
	checkServerCert(t, cfg, renewAt, "192.168.1.20")
}

func TestServerCertificateIsIssuedAgainWhenItsKeyIsGone(t *testing.T) {
	cfg := testSettings(t, nil)
	if _, err := ensureCertificate(cfg, "192.168.1.20", certTime); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(cfg.serverKeyPath()); err != nil {
		t.Fatal(err)
	}
	if _, err := ensureCertificate(cfg, "192.168.1.20", certTime); err != nil {
		t.Fatal(err)
	}
	if _, err := tls.LoadX509KeyPair(cfg.serverCertPath(), cfg.serverKeyPath()); err != nil {
		t.Fatalf("the certificate and key do not belong together: %v", err)
	}
}

// An authority made elsewhere, for example with OpenSSL for an earlier test
// Instance, is used as it is, so devices that trust it need nothing new.
func TestAnAuthorityAlreadyInTheFolderIsUsed(t *testing.T) {
	cfg := testSettings(t, nil)
	template := authorityTemplate(certTime.Add(-time.Hour), certTime.Add(3*365*24*time.Hour))
	certPEM, keyPEM := writeAuthority(t, cfg, template)

	renewAt, err := ensureCertificate(cfg, "192.168.1.20", certTime)
	if err != nil {
		t.Fatal(err)
	}
	if readFile(t, cfg.authorityCertPath()) != certPEM || readFile(t, cfg.authorityKeyPath()) != keyPEM {
		t.Fatal("the authority in the folder was replaced")
	}
	checkServerCert(t, cfg, certTime, "192.168.1.20")
	if want := certTime.Add(serverCertLifetime - serverCertRenewBefore); !renewAt.Equal(want) {
		t.Errorf("renewal due %s, want %s", renewAt, want)
	}
}

// An authority close to its end can only sign a certificate that ends with
// it. That certificate is kept to the end instead of being issued again on
// every check.
func TestAnAuthorityNearItsEndIssuesOneLastCertificate(t *testing.T) {
	cfg := testSettings(t, nil)
	template := authorityTemplate(certTime.Add(-time.Hour), certTime.Add(20*24*time.Hour))
	writeAuthority(t, cfg, template)

	renewAt, err := ensureCertificate(cfg, "192.168.1.20", certTime)
	if err != nil {
		t.Fatal(err)
	}
	if !renewAt.Equal(template.NotAfter) {
		t.Fatalf("renewal due %s, want the authority's end %s", renewAt, template.NotAfter)
	}
	checkServerCert(t, cfg, certTime, "192.168.1.20")
	server := readFile(t, cfg.serverCertPath())
	again, err := ensureCertificate(cfg, "192.168.1.20", certTime.Add(24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !again.Equal(renewAt) || readFile(t, cfg.serverCertPath()) != server {
		t.Error("the last certificate was issued again before the authority ended")
	}
	if _, err := ensureCertificate(cfg, "192.168.1.20", template.NotAfter); err == nil || !strings.Contains(err.Error(), "expired") {
		t.Fatalf("error at the authority's end = %v, want one that says it expired", err)
	}
}

// A certificate from the authority that a browser would refuse for a server
// is not reused.
func TestServerCertificateForAnotherUseIsReplaced(t *testing.T) {
	cfg := testSettings(t, nil)
	if _, err := ensureCertificate(cfg, "192.168.1.20", certTime); err != nil {
		t.Fatal(err)
	}
	authority, authorityKey, err := loadOrCreateAuthority(cfg, certTime)
	if err != nil {
		t.Fatal(err)
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		Subject:     pkix.Name{CommonName: "192.168.1.20"},
		NotBefore:   certTime.Add(-time.Hour),
		NotAfter:    certTime.Add(serverCertLifetime),
		KeyUsage:    x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		IPAddresses: []net.IP{net.ParseIP("192.168.1.20"), net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
		DNSNames:    []string{"localhost"},
	}
	der, err := signCertificate(template, authority, key.Public(), authorityKey)
	if err != nil {
		t.Fatal(err)
	}
	keyPEM, err := encodeKey(key)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, cfg.serverKeyPath(), string(keyPEM))
	writeFile(t, cfg.serverCertPath(), string(encodeCert(der)))

	if _, err := ensureCertificate(cfg, "192.168.1.20", certTime); err != nil {
		t.Fatal(err)
	}
	checkServerCert(t, cfg, certTime, "192.168.1.20", "localhost")
}

func authorityTemplate(notBefore, notAfter time.Time) *x509.Certificate {
	return &x509.Certificate{
		Subject:               pkix.Name{CommonName: "Earlier Local CA"},
		NotBefore:             notBefore,
		NotAfter:              notAfter,
		KeyUsage:              x509.KeyUsageCertSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
}

// writeAuthority puts an authority in the folder the way OpenSSL writes one,
// with an RSA key in its older form, and returns the two files' text.
func writeAuthority(t *testing.T, cfg settings, template *x509.Certificate) (certPEM, keyPEM string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := signCertificate(template, template, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	certPEM = string(encodeCert(der))
	keyPEM = string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)}))
	writeFile(t, cfg.authorityCertPath(), certPEM)
	writeFile(t, cfg.authorityKeyPath(), keyPEM)
	return certPEM, keyPEM
}

func TestABrokenAuthorityIsLeftAlone(t *testing.T) {
	other := testSettings(t, nil)
	if _, err := ensureCertificate(other, "localhost", certTime); err != nil {
		t.Fatal(err)
	}
	for name, breakIt := range map[string]func(t *testing.T, cfg settings){
		"the key is missing": func(t *testing.T, cfg settings) {
			if err := os.Remove(cfg.authorityKeyPath()); err != nil {
				t.Fatal(err)
			}
		},
		"the certificate is missing": func(t *testing.T, cfg settings) {
			if err := os.Remove(cfg.authorityCertPath()); err != nil {
				t.Fatal(err)
			}
		},
		"the key belongs to another authority": func(t *testing.T, cfg settings) {
			writeFile(t, cfg.authorityKeyPath(), readFile(t, other.authorityKeyPath()))
		},
		"the certificate is not a certificate": func(t *testing.T, cfg settings) {
			writeFile(t, cfg.authorityCertPath(), "not a certificate\n")
		},
		"it is not valid yet": func(t *testing.T, cfg settings) {
			writeAuthority(t, cfg, authorityTemplate(certTime.Add(24*time.Hour), certTime.Add(365*24*time.Hour)))
		},
		"it is not allowed to sign certificates": func(t *testing.T, cfg settings) {
			template := authorityTemplate(certTime.Add(-time.Hour), certTime.Add(365*24*time.Hour))
			template.KeyUsage = x509.KeyUsageDigitalSignature
			writeAuthority(t, cfg, template)
		},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := testSettings(t, nil)
			if _, err := ensureCertificate(cfg, "localhost", certTime); err != nil {
				t.Fatal(err)
			}
			breakIt(t, cfg)
			before, _ := os.ReadFile(cfg.authorityCertPath())
			_, err := ensureCertificate(cfg, "localhost", certTime)
			if err == nil || !strings.Contains(err.Error(), cfg.tlsDir()) {
				t.Fatalf("error = %v, want one that names %s", err, cfg.tlsDir())
			}
			if after, _ := os.ReadFile(cfg.authorityCertPath()); string(after) != string(before) {
				t.Error("the broken authority was overwritten")
			}
		})
	}

	t.Run("it has expired", func(t *testing.T) {
		cfg := testSettings(t, nil)
		if _, err := ensureCertificate(cfg, "localhost", certTime); err != nil {
			t.Fatal(err)
		}
		_, err := ensureCertificate(cfg, "localhost", certTime.Add(authorityLifetime))
		if err == nil || !strings.Contains(err.Error(), "expired") {
			t.Fatalf("error = %v, want one that says it expired", err)
		}
	})
}

// A client that trusts only the runner's authority completes a real HTTPS
// request against a server using the files Vite is handed.
func TestServerCertificateWorksOverHTTPS(t *testing.T) {
	cfg := testSettings(t, nil)
	if _, err := ensureCertificate(cfg, "192.168.1.20", time.Now()); err != nil {
		t.Fatal(err)
	}
	pair, err := tls.LoadX509KeyPair(cfg.serverCertPath(), cfg.serverKeyPath())
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "live")
	}))
	server.TLS = &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12}
	server.StartTLS()
	defer server.Close()

	client := &http.Client{Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: authorityPool(t, cfg), MinVersion: tls.VersionTLS12},
	}}
	defer client.CloseIdleConnections()
	// httptest listens on 127.0.0.1, which the certificate covers.
	response, err := client.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || string(body) != "live" {
		t.Fatalf("body = %q, err = %v", body, err)
	}
	if len(response.TLS.PeerCertificates) != 2 {
		t.Errorf("the server sent %d certificates, want its own and the authority's", len(response.TLS.PeerCertificates))
	}
}
