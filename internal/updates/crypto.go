package updates

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"time"
)

// ParseCodeSigningCertificatePEM parses a single PEM-encoded public X.509
// code-signing certificate matching Expo Updates' certificate requirements:
//   - Exactly one CERTIFICATE PEM block (private keys are rejected)
//   - RSA public key with at least 2048 bits
//   - KeyUsageDigitalSignature set
//   - ExtKeyUsageCodeSigning (1.3.6.1.5.5.7.3.3) set
func ParseCodeSigningCertificatePEM(certPEM []byte) (*x509.Certificate, *rsa.PublicKey, error) {
	block, rest := pem.Decode(certPEM)
	if block == nil {
		return nil, nil, fmt.Errorf("updates: invalid certificate PEM")
	}
	if block.Type != "CERTIFICATE" {
		return nil, nil, fmt.Errorf("updates: expected CERTIFICATE PEM block, got %q", block.Type)
	}
	if extra, _ := pem.Decode(rest); extra != nil {
		return nil, nil, fmt.Errorf("updates: certificate PEM must contain exactly one CERTIFICATE block")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, nil, fmt.Errorf("updates: parse X.509 certificate: %w", err)
	}
	pub, ok := cert.PublicKey.(*rsa.PublicKey)
	if !ok {
		return nil, nil, fmt.Errorf("updates: certificate public key must be RSA")
	}
	if pub.N.BitLen() < 2048 {
		return nil, nil, fmt.Errorf("updates: RSA public key must be at least 2048 bits (got %d)", pub.N.BitLen())
	}
	if cert.KeyUsage&x509.KeyUsageDigitalSignature == 0 {
		return nil, nil, fmt.Errorf("updates: certificate must include digitalSignature key usage")
	}
	hasCodeSigning := false
	for _, eku := range cert.ExtKeyUsage {
		if eku == x509.ExtKeyUsageCodeSigning {
			hasCodeSigning = true
			break
		}
	}
	if !hasCodeSigning {
		return nil, nil, fmt.Errorf("updates: certificate must include codeSigning extended key usage (1.3.6.1.5.5.7.3.3)")
	}
	return cert, pub, nil
}

// ParseRSAPublicKeyFromCertPEM parses a single PEM-encoded public X.509
// code-signing certificate and extracts its >=2048-bit RSA public key.
func ParseRSAPublicKeyFromCertPEM(certPEM []byte) (*rsa.PublicKey, error) {
	_, pub, err := ParseCodeSigningCertificatePEM(certPEM)
	return pub, err
}

func validateCertificateValidity(cert *x509.Certificate, now time.Time) error {
	if now.Before(cert.NotBefore) {
		return fmt.Errorf("updates: code-signing certificate is not valid until %s", cert.NotBefore.UTC().Format(time.RFC3339))
	}
	if now.After(cert.NotAfter) {
		return fmt.Errorf("updates: code-signing certificate expired at %s", cert.NotAfter.UTC().Format(time.RFC3339))
	}
	return nil
}

// ParsedSignature holds the strictly parsed RFC 8941 SFV fields of an expo-signature header.
type ParsedSignature struct {
	SignatureBytes []byte
	SignatureB64   string
	KeyID          string
	Alg            string
}

// ParseSignatureHeader strictly parses an Expo Updates Protocol v1 expo-signature
// SFV dictionary header requiring SFV String encoding for sig, keyid, and alg:
//
//	sig="<base64>", keyid="main", alg="rsa-v1_5-sha256"
//
// SFV Byte Sequences (sig=:...:) and unknown/duplicate keys are strictly rejected.
func ParseSignatureHeader(raw string) (ParsedSignature, error) {
	dict, err := parseSFVDict(raw)
	if err != nil {
		return ParsedSignature{}, err
	}

	var parsed ParsedSignature
	for k, v := range dict {
		if v.kind != sfvString {
			return ParsedSignature{}, fmt.Errorf("updates: expo-signature field %q must be an SFV quoted string", k)
		}
		switch k {
		case "sig":
			parsed.SignatureB64 = v.str
		case "keyid":
			parsed.KeyID = v.str
		case "alg":
			parsed.Alg = v.str
		default:
			return ParsedSignature{}, fmt.Errorf("updates: unsupported key %q in expo-signature", k)
		}
	}

	if parsed.SignatureB64 == "" {
		return ParsedSignature{}, fmt.Errorf("updates: expo-signature missing sig")
	}
	if parsed.KeyID == "" {
		return ParsedSignature{}, fmt.Errorf("updates: expo-signature missing keyid")
	}
	if parsed.Alg == "" {
		return ParsedSignature{}, fmt.Errorf("updates: expo-signature missing alg")
	}

	sigBytes, err := base64.StdEncoding.Strict().DecodeString(parsed.SignatureB64)
	if err != nil {
		return ParsedSignature{}, fmt.Errorf("updates: invalid base64 in expo-signature sig: %w", err)
	}
	parsed.SignatureBytes = sigBytes
	return parsed, nil
}

// FormatSignatureHeader formats a canonical Expo Updates Protocol v1 expo-signature header.
func FormatSignatureHeader(sigB64, keyID, alg string) string {
	return fmt.Sprintf("sig=%s, keyid=%s, alg=%s",
		quoteSFVString(sigB64),
		quoteSFVString(keyID),
		quoteSFVString(alg),
	)
}

// VerifyManifestSignature parses and verifies an expo-signature header against
// pub (extracted from the server's public X.509 certificate) and the exact raw
// manifest bytes using RSASSA-PKCS1-v1_5 with SHA-256.
//
// On success, it returns the canonicalized SFV expo-signature header string.
func VerifyManifestSignature(pub *rsa.PublicKey, expectedKeyID, signatureHeader string, manifestBytes []byte) (string, error) {
	if pub == nil {
		return "", fmt.Errorf("updates: RSA public key is nil")
	}
	if expectedKeyID == "" {
		expectedKeyID = DefaultKeyID
	}

	parsed, err := ParseSignatureHeader(signatureHeader)
	if err != nil {
		return "", err
	}
	if parsed.KeyID != expectedKeyID {
		return "", fmt.Errorf("updates: signature keyid %q does not match expected %q", parsed.KeyID, expectedKeyID)
	}
	if parsed.Alg != SignatureAlgorithm {
		return "", fmt.Errorf("updates: unsupported signature algorithm %q", parsed.Alg)
	}
	if len(parsed.SignatureBytes) != pub.Size() {
		return "", fmt.Errorf("updates: signature length %d does not match RSA key size %d", len(parsed.SignatureBytes), pub.Size())
	}

	digest := sha256.Sum256(manifestBytes)
	if err := rsa.VerifyPKCS1v15(pub, crypto.SHA256, digest[:], parsed.SignatureBytes); err != nil {
		return "", fmt.Errorf("updates: RSA-SHA256 signature verification failed: %w", err)
	}

	canonicalB64 := base64.StdEncoding.EncodeToString(parsed.SignatureBytes)
	return FormatSignatureHeader(canonicalB64, parsed.KeyID, parsed.Alg), nil
}
