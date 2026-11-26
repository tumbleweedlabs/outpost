package crypto

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"golang.org/x/crypto/chacha20poly1305"
)

const (
	// EnvelopeVersion1 is the current versioned envelope format.
	EnvelopeVersion1 = 1
	// AlgXChaCha20Poly1305 is the canonical AEAD algorithm identifier.
	AlgXChaCha20Poly1305 = "xchacha20poly1305"
	// KeySize is the required 256-bit key length in bytes for Master Keys and DEKs.
	KeySize = chacha20poly1305.KeySize
	// NonceSize is the 192-bit XChaCha20-Poly1305 nonce size in bytes.
	NonceSize = chacha20poly1305.NonceSizeX
)

var (
	// ErrInvalidEnvelope indicates malformed or unsupported envelope metadata.
	ErrInvalidEnvelope = errors.New("crypto: invalid envelope")
	// ErrDecryptFailed indicates AEAD authentication or key mismatch failure.
	ErrDecryptFailed = errors.New("crypto: decryption failed")
)

// Envelope is the versioned JSON-serialized AEAD ciphertext wrapper stored in SQLite.
type Envelope struct {
	Version    int    `json:"version"`
	Alg        string `json:"alg"`
	KeyID      string `json:"key_id"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

// BuildAAD constructs unambiguous length-prefixed Associated Data binding
// (ownerID, recordID, purpose) so ciphertexts cannot be swapped across Users,
// records, or credential purposes.
func BuildAAD(ownerID, recordID, purpose string) []byte {
	return []byte(fmt.Sprintf(
		"outpost:aad:v1:%d:%s:%d:%s:%d:%s",
		len(ownerID), ownerID,
		len(recordID), recordID,
		len(purpose), purpose,
	))
}

// SealEnvelope encrypts plaintext with key using XChaCha20-Poly1305 and a fresh
// 192-bit CSPRNG nonce, returning a versioned Envelope tagged with keyID.
// Envelope header metadata (version, alg, key_id) is bound into the AEAD AAD
// alongside the caller-supplied aad to prevent header tampering or downgrade.
func SealEnvelope(key []byte, keyID string, plaintext, aad []byte) (Envelope, error) {
	if len(key) != KeySize {
		return Envelope{}, fmt.Errorf("crypto: key must be %d bytes, got %d", KeySize, len(key))
	}
	if keyID == "" {
		return Envelope{}, errors.New("crypto: key_id is required")
	}

	aead, err := chacha20poly1305.NewX(key)
	if err != nil {
		return Envelope{}, fmt.Errorf("crypto: init xchacha20poly1305: %w", err)
	}

	nonce := make([]byte, NonceSize)
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return Envelope{}, fmt.Errorf("crypto: generate nonce: %w", err)
	}

	boundAAD := bindEnvelopeHeaderAAD(EnvelopeVersion1, AlgXChaCha20Poly1305, keyID, aad)
	ciphertext := aead.Seal(nil, nonce, plaintext, boundAAD)
	return Envelope{
		Version:    EnvelopeVersion1,
		Alg:        AlgXChaCha20Poly1305,
		KeyID:      keyID,
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
		Ciphertext: base64.StdEncoding.EncodeToString(ciphertext),
	}, nil
}

// OpenEnvelope verifies envelope metadata and decrypts env with key and aad.
func OpenEnvelope(key []byte, env Envelope, aad []byte) ([]byte, error) {
	if len(key) != KeySize {
		return nil, fmt.Errorf("crypto: key must be %d bytes, got %d", KeySize, len(key))
	}
	if err := validateEnvelope(env); err != nil {
		return nil, err
	}

	nonce, err := base64.StdEncoding.DecodeString(env.Nonce)
	if err != nil || len(nonce) != NonceSize {
		return nil, fmt.Errorf("%w: invalid nonce", ErrInvalidEnvelope)
	}
	ciphertext, err := base64.StdEncoding.DecodeString(env.Ciphertext)
	if err != nil || len(ciphertext) < chacha20poly1305.Overhead {
		return nil, fmt.Errorf("%w: invalid ciphertext", ErrInvalidEnvelope)
	}

	aead, err := chacha20poly1305.NewX(key)
	if err != nil {
		return nil, fmt.Errorf("crypto: init xchacha20poly1305: %w", err)
	}

	boundAAD := bindEnvelopeHeaderAAD(env.Version, env.Alg, env.KeyID, aad)
	plaintext, err := aead.Open(nil, nonce, ciphertext, boundAAD)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrDecryptFailed, err)
	}
	return plaintext, nil
}

func bindEnvelopeHeaderAAD(version int, alg, keyID string, aad []byte) []byte {
	prefix := fmt.Sprintf("outpost:env:v%d:%d:%s:%d:%s:%d:", version, len(alg), alg, len(keyID), keyID, len(aad))
	out := make([]byte, len(prefix)+len(aad))
	copy(out, prefix)
	copy(out[len(prefix):], aad)
	return out
}

// EncodeEnvelope serializes env to compact JSON.
func EncodeEnvelope(env Envelope) (string, error) {
	if err := validateEnvelope(env); err != nil {
		return "", err
	}
	b, err := json.Marshal(env)
	if err != nil {
		return "", fmt.Errorf("crypto: encode envelope: %w", err)
	}
	return string(b), nil
}

// DecodeEnvelope parses and validates a JSON-serialized Envelope.
func DecodeEnvelope(raw string) (Envelope, error) {
	var env Envelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		return Envelope{}, fmt.Errorf("%w: %v", ErrInvalidEnvelope, err)
	}
	if err := validateEnvelope(env); err != nil {
		return Envelope{}, err
	}
	return env, nil
}

func validateEnvelope(env Envelope) error {
	if env.Version != EnvelopeVersion1 {
		return fmt.Errorf("%w: unsupported version %d", ErrInvalidEnvelope, env.Version)
	}
	if env.Alg != AlgXChaCha20Poly1305 {
		return fmt.Errorf("%w: unsupported algorithm %q", ErrInvalidEnvelope, env.Alg)
	}
	if env.KeyID == "" {
		return fmt.Errorf("%w: missing key_id", ErrInvalidEnvelope)
	}
	if env.Nonce == "" || env.Ciphertext == "" {
		return fmt.Errorf("%w: missing nonce or ciphertext", ErrInvalidEnvelope)
	}
	return nil
}
