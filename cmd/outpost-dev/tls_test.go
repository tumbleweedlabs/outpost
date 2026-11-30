package main

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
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

// verifyServerCert checks the certificate on disk the way a browser that
// trusts the authority would, for each name, at the given time.
func verifyServerCert(t *testing.T, cfg settings, at time.Time, names ...string) {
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
	verifyServerCert(t, cfg, certTime, "192.168.1.20", "localhost", "127.0.0.1", "::1")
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
	verifyServerCert(t, cfg, certTime, "10.0.0.7", "localhost")
	if readFile(t, cfg.authorityCertPath()) != authority {
		t.Error("a new address made a new authority")
	}

	// A host name is covered as a name.
	if _, err := ensureCertificate(cfg, "dev.example", certTime); err != nil {
		t.Fatal(err)
	}
	verifyServerCert(t, cfg, certTime, "dev.example", "127.0.0.1")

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
	verifyServerCert(t, cfg, renewAt, "192.168.1.20")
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
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		Subject:               pkix.Name{CommonName: "Earlier Local CA"},
		NotBefore:             certTime.Add(-time.Hour),
		NotAfter:              certTime.Add(200 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := signCertificate(template, template, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	certPEM := string(encodeCert(der))
	keyPEM := string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)}))
	writeFile(t, cfg.authorityCertPath(), certPEM)
	writeFile(t, cfg.authorityKeyPath(), keyPEM)

	renewAt, err := ensureCertificate(cfg, "192.168.1.20", certTime)
	if err != nil {
		t.Fatal(err)
	}
	if readFile(t, cfg.authorityCertPath()) != certPEM || readFile(t, cfg.authorityKeyPath()) != keyPEM {
		t.Fatal("the authority in the folder was replaced")
	}
	verifyServerCert(t, cfg, certTime, "192.168.1.20")
	// The server certificate never outlives the authority that signed it.
	if want := template.NotAfter.Add(-serverCertRenewBefore); !renewAt.Equal(want) {
		t.Errorf("renewal due %s, want %s", renewAt, want)
	}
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
