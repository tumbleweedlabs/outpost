package updates

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
)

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
