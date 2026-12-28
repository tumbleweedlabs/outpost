package updates_test

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"math/big"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/updates"
)

func signManifestForTest(t *testing.T, priv *rsa.PrivateKey, manifestBytes []byte, keyID, alg string) string {
	t.Helper()
	sum := sha256.Sum256(manifestBytes)
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatalf("sign manifest: %v", err)
	}
	return fmt.Sprintf(`sig="%s", keyid="%s", alg="%s"`, base64.StdEncoding.EncodeToString(sig), keyID, alg)
}

func TestVerifyManifestSignature(t *testing.T) {
	t.Parallel()
	priv, certPEM := newTestCertAndKey(t)
	pub, err := updates.ParseRSAPublicKeyFromCertPEM(certPEM)
	if err != nil {
		t.Fatalf("parse pub key: %v", err)
	}
	_, otherCertPEM := newTestCertAndKey(t)
	otherPub, err := updates.ParseRSAPublicKeyFromCertPEM(otherCertPEM)
	if err != nil {
		t.Fatalf("parse other pub key: %v", err)
	}

	manifestBytes := []byte(`{"id":"550e8400-e29b-41d4-a716-446655440000","runtimeVersion":"fp-1"}`)
	validHeader := signManifestForTest(t, priv, manifestBytes, "main", "rsa-v1_5-sha256")

	canonical, err := updates.VerifyManifestSignature(pub, "main", validHeader, manifestBytes)
	if err != nil {
		t.Fatalf("expected valid signature to verify: %v", err)
	}
	if canonical != validHeader {
		t.Fatalf("canonical header = %q, want %q", canonical, validHeader)
	}

	sum := sha256.Sum256(manifestBytes)
	rawSig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	b64Sig := base64.StdEncoding.EncodeToString(rawSig)

	badCases := []struct {
		name   string
		pub    *rsa.PublicKey
		header string
		body   []byte
	}{
		{
			name:   "tampered manifest bytes",
			pub:    pub,
			header: validHeader,
			body:   []byte(`{"id":"550e8400-e29b-41d4-a716-446655440000","runtimeVersion":"fp-2"}`),
		},
		{
			name:   "wrong public key",
			pub:    otherPub,
			header: validHeader,
			body:   manifestBytes,
		},
		{
			name:   "SFV byte sequence syntax rejected",
			pub:    pub,
			header: fmt.Sprintf(`sig=:%s:, keyid="main", alg="rsa-v1_5-sha256"`, b64Sig),
			body:   manifestBytes,
		},
		{
			name:   "wrong keyid",
			pub:    pub,
			header: fmt.Sprintf(`sig="%s", keyid="backup", alg="rsa-v1_5-sha256"`, b64Sig),
			body:   manifestBytes,
		},
		{
			name:   "wrong alg",
			pub:    pub,
			header: fmt.Sprintf(`sig="%s", keyid="main", alg="rsa-v1_5-sha512"`, b64Sig),
			body:   manifestBytes,
		},
		{
			name:   "missing keyid",
			pub:    pub,
			header: fmt.Sprintf(`sig="%s", alg="rsa-v1_5-sha256"`, b64Sig),
			body:   manifestBytes,
		},
		{
			name:   "missing alg",
			pub:    pub,
			header: fmt.Sprintf(`sig="%s", keyid="main"`, b64Sig),
			body:   manifestBytes,
		},
		{
			name:   "duplicate key",
			pub:    pub,
			header: fmt.Sprintf(`sig="%s", keyid="other", keyid="main", alg="rsa-v1_5-sha256"`, b64Sig),
			body:   manifestBytes,
		},
		{
			name:   "unknown extra key",
			pub:    pub,
			header: fmt.Sprintf(`sig="%s", keyid="main", alg="rsa-v1_5-sha256", extra="1"`, b64Sig),
			body:   manifestBytes,
		},
		{
			name:   "base64url instead of standard base64 rejected when invalid",
			pub:    pub,
			header: `sig="not-valid-base64!!!", keyid="main", alg="rsa-v1_5-sha256"`,
			body:   manifestBytes,
		},
	}

	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := updates.VerifyManifestSignature(tc.pub, "main", tc.header, tc.body); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

func TestParseRSAPublicKeyFromCertPEMRejectsInvalidInputs(t *testing.T) {
	t.Parallel()

	priv, certPEM := newTestCertAndKey(t)

	// Reject private key PEM.
	privPEM := pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(priv),
	})
	if _, err := updates.ParseRSAPublicKeyFromCertPEM(privPEM); err == nil {
		t.Fatalf("expected private key PEM to be rejected")
	}

	// Reject ECDSA certificate.
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ecdsa key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: "ec-test"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
	}
	ecDER, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &ecKey.PublicKey, ecKey)
	if err != nil {
		t.Fatalf("create ec cert: %v", err)
	}
	ecPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ecDER})
	if _, err := updates.ParseRSAPublicKeyFromCertPEM(ecPEM); err == nil {
		t.Fatalf("expected ECDSA certificate to be rejected")
	}

	// Reject concatenated duplicate certificates.
	doubled := append(append([]byte(nil), certPEM...), certPEM...)
	if _, err := updates.ParseRSAPublicKeyFromCertPEM(doubled); err == nil {
		t.Fatalf("expected multi-cert PEM to be rejected")
	}

	// Reject RSA certificate missing DigitalSignature key usage.
	noDigitalSigTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(3),
		Subject:      pkix.Name{CommonName: "no-digitalsig"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageCodeSigning},
	}
	noDigitalSigDER, err := x509.CreateCertificate(rand.Reader, noDigitalSigTmpl, noDigitalSigTmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create no-digitalsig cert: %v", err)
	}
	noDigitalSigPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: noDigitalSigDER})
	if _, err := updates.ParseRSAPublicKeyFromCertPEM(noDigitalSigPEM); err == nil {
		t.Fatalf("expected cert without DigitalSignature key usage to be rejected")
	}

	// Reject RSA certificate missing CodeSigning EKU.
	noCodeSignTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(4),
		Subject:      pkix.Name{CommonName: "no-codesign"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	noCodeSignDER, err := x509.CreateCertificate(rand.Reader, noCodeSignTmpl, noCodeSignTmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create no-codesign cert: %v", err)
	}
	noCodeSignPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: noCodeSignDER})
	if _, err := updates.ParseRSAPublicKeyFromCertPEM(noCodeSignPEM); err == nil {
		t.Fatalf("expected cert without CodeSigning EKU to be rejected")
	}
}
