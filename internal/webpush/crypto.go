package webpush

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"strings"
	"time"

	"golang.org/x/crypto/hkdf"
)

const (
	vapidPrivateKeySize  = 32
	p256UncompressedSize = 65
	authSecretSize       = 16
	aes128GCMRecordSize  = 4096
	maxPlaintextSize     = 3900
	vapidTokenTTL        = 12 * time.Hour
)

var (
	ErrInvalidKeys = errors.New("webpush: invalid push subscription encryption keys")
)

// VAPIDKeyPair holds the Instance's P-256 ECDSA signing key for RFC 8292 VAPID.
type VAPIDKeyPair struct {
	PrivateKey      *ecdsa.PrivateKey
	PrivateKeyRaw   []byte
	PublicKeyRaw    []byte
	PublicKeyBase64 string
}

// Zeroize clears private key material from memory.
func (kp *VAPIDKeyPair) Zeroize() {
	if kp == nil {
		return
	}
	clear(kp.PrivateKeyRaw)
	if kp.PrivateKey != nil && kp.PrivateKey.D != nil {
		clear(kp.PrivateKey.D.Bits())
		kp.PrivateKey.D.SetInt64(0)
	}
}

// GenerateVAPIDKeyPair generates a fresh P-256 keypair for VAPID signing.
func GenerateVAPIDKeyPair() (*VAPIDKeyPair, error) {
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("webpush: generate VAPID key: %w", err)
	}
	raw := priv.Bytes()
	defer clear(raw)
	return ParseVAPIDKeyPair(raw)
}

// ParseVAPIDKeyPair reconstructs a P-256 VAPIDKeyPair from a raw 32-byte scalar.
func ParseVAPIDKeyPair(privRaw []byte) (*VAPIDKeyPair, error) {
	if len(privRaw) != vapidPrivateKeySize {
		return nil, fmt.Errorf("webpush: invalid VAPID private key length %d", len(privRaw))
	}
	ecdhPriv, err := ecdh.P256().NewPrivateKey(privRaw)
	if err != nil {
		return nil, fmt.Errorf("webpush: invalid VAPID private key: %w", err)
	}
	pubRaw := ecdhPriv.PublicKey().Bytes()
	if len(pubRaw) != p256UncompressedSize || pubRaw[0] != 0x04 {
		return nil, errors.New("webpush: unexpected P-256 public key encoding")
	}
	x := new(big.Int).SetBytes(pubRaw[1:33])
	y := new(big.Int).SetBytes(pubRaw[33:65])
	d := new(big.Int).SetBytes(privRaw)

	privCopy := make([]byte, vapidPrivateKeySize)
	copy(privCopy, privRaw)
	pubCopy := make([]byte, p256UncompressedSize)
	copy(pubCopy, pubRaw)

	ecdsaPriv := &ecdsa.PrivateKey{
		PublicKey: ecdsa.PublicKey{
			Curve: elliptic.P256(),
			X:     x,
			Y:     y,
		},
		D: d,
	}
	return &VAPIDKeyPair{
		PrivateKey:      ecdsaPriv,
		PrivateKeyRaw:   privCopy,
		PublicKeyRaw:    pubCopy,
		PublicKeyBase64: base64.RawURLEncoding.EncodeToString(pubCopy),
	}, nil
}

type vapidClaims struct {
	Aud string `json:"aud"`
	Exp int64  `json:"exp"`
	Sub string `json:"sub"`
}

// SignVAPIDHeader builds the RFC 8292 Authorization header value:
// "vapid t=<es256-jwt>, k=<base64url-uncompressed-public-key>".
func SignVAPIDHeader(kp *VAPIDKeyPair, audience, subject string, now time.Time) (string, error) {
	if kp == nil || kp.PrivateKey == nil {
		return "", errors.New("webpush: VAPID key pair is required")
	}
	if audience == "" || subject == "" {
		return "", errors.New("webpush: VAPID audience and subject are required")
	}
	headerJSON := `{"typ":"JWT","alg":"ES256"}`
	claimsJSON, err := json.Marshal(vapidClaims{
		Aud: audience,
		Exp: now.UTC().Add(vapidTokenTTL).Unix(),
		Sub: subject,
	})
	if err != nil {
		return "", fmt.Errorf("webpush: marshal VAPID claims: %w", err)
	}
	signingInput := base64.RawURLEncoding.EncodeToString([]byte(headerJSON)) + "." +
		base64.RawURLEncoding.EncodeToString(claimsJSON)

	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, kp.PrivateKey, digest[:])
	if err != nil {
		return "", fmt.Errorf("webpush: sign VAPID token: %w", err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])

	jwt := signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
	return "vapid t=" + jwt + ", k=" + kp.PublicKeyBase64, nil
}

func decodeBase64URL(raw string) ([]byte, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, ErrInvalidKeys
	}
	// Accept standard unpadded base64url as well as padded base64url.
	s = strings.TrimRight(s, "=")
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, ErrInvalidKeys
	}
	return b, nil
}

// ValidateSubscriptionKeys decodes and validates a subscriber's P-256 public
// key (p256dh) and 16-byte authentication secret (auth).
func ValidateSubscriptionKeys(p256dhB64, authB64 string) (*ecdh.PublicKey, []byte, string, string, error) {
	pubBytes, err := decodeBase64URL(p256dhB64)
	if err != nil || len(pubBytes) != p256UncompressedSize || pubBytes[0] != 0x04 {
		return nil, nil, "", "", ErrInvalidKeys
	}
	uaPub, err := ecdh.P256().NewPublicKey(pubBytes)
	if err != nil {
		return nil, nil, "", "", ErrInvalidKeys
	}
	authSecret, err := decodeBase64URL(authB64)
	if err != nil || len(authSecret) != authSecretSize {
		return nil, nil, "", "", ErrInvalidKeys
	}
	return uaPub, authSecret,
		base64.RawURLEncoding.EncodeToString(pubBytes),
		base64.RawURLEncoding.EncodeToString(authSecret),
		nil
}

// EncryptPayload encrypts plaintext according to RFC 8291 (aes128gcm content
// encoding) for the subscriber's P-256 public key and 16-byte auth secret.
func EncryptPayload(uaPub *ecdh.PublicKey, authSecret, plaintext []byte) ([]byte, error) {
	asPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("webpush: generate ephemeral key: %w", err)
	}
	salt := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return nil, fmt.Errorf("webpush: generate salt: %w", err)
	}
	return encryptPayloadWithParams(uaPub, authSecret, plaintext, asPriv, salt, aes128GCMRecordSize)
}

// encryptPayloadWithParams allows deterministic RFC 8291 test-vector checks.
func encryptPayloadWithParams(uaPub *ecdh.PublicKey, authSecret, plaintext []byte, asPriv *ecdh.PrivateKey, salt []byte, recordSize uint32) ([]byte, error) {
	if uaPub == nil || len(authSecret) != authSecretSize {
		return nil, ErrInvalidKeys
	}
	if len(salt) != 16 {
		return nil, errors.New("webpush: salt must be 16 bytes")
	}
	if len(plaintext) > maxPlaintextSize {
		return nil, errors.New("webpush: payload exceeds maximum size")
	}

	uaPubBytes := uaPub.Bytes()
	asPubBytes := asPriv.PublicKey().Bytes()
	if len(uaPubBytes) != p256UncompressedSize || len(asPubBytes) != p256UncompressedSize {
		return nil, ErrInvalidKeys
	}

	ecdhSecret, err := asPriv.ECDH(uaPub)
	if err != nil {
		return nil, fmt.Errorf("webpush: ECDH key agreement: %w", err)
	}
	defer clear(ecdhSecret)

	// RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, IKM=ecdh_secret, info="WebPush: info\x00" || ua_public || as_public, L=32)
	keyInfo := make([]byte, 0, len("WebPush: info\x00")+len(uaPubBytes)+len(asPubBytes))
	keyInfo = append(keyInfo, "WebPush: info\x00"...)
	keyInfo = append(keyInfo, uaPubBytes...)
	keyInfo = append(keyInfo, asPubBytes...)

	ikm := make([]byte, 32)
	defer clear(ikm)
	if _, err := io.ReadFull(hkdf.New(sha256.New, ecdhSecret, authSecret, keyInfo), ikm); err != nil {
		return nil, fmt.Errorf("webpush: derive IKM: %w", err)
	}

	// RFC 8291 §3.4 / RFC 8188 §2.2-2.3: derive 16-byte CEK and 12-byte nonce.
	prk := hkdf.Extract(sha256.New, ikm, salt)
	defer clear(prk)

	cek := make([]byte, 16)
	defer clear(cek)
	if _, err := io.ReadFull(hkdf.Expand(sha256.New, prk, []byte("Content-Encoding: aes128gcm\x00")), cek); err != nil {
		return nil, fmt.Errorf("webpush: derive CEK: %w", err)
	}

	nonce := make([]byte, 12)
	defer clear(nonce)
	if _, err := io.ReadFull(hkdf.Expand(sha256.New, prk, []byte("Content-Encoding: nonce\x00")), nonce); err != nil {
		return nil, fmt.Errorf("webpush: derive nonce: %w", err)
	}

	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, fmt.Errorf("webpush: create AES cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("webpush: create GCM: %w", err)
	}

	// Single final record: plaintext || 0x02 delimiter (RFC 8188 §2).
	padded := make([]byte, len(plaintext)+1)
	copy(padded, plaintext)
	padded[len(plaintext)] = 0x02

	ciphertext := gcm.Seal(nil, nonce, padded, nil)

	// RFC 8188 §2.1 header: salt (16) || rs (4) || idlen (1) || keyid (65)
	headerLen := 16 + 4 + 1 + len(asPubBytes)
	out := make([]byte, headerLen+len(ciphertext))
	copy(out[0:16], salt)
	binary.BigEndian.PutUint32(out[16:20], recordSize)
	out[20] = byte(len(asPubBytes))
	copy(out[21:headerLen], asPubBytes)
	copy(out[headerLen:], ciphertext)
	return out, nil
}
