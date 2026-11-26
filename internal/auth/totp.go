package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/url"
	"strings"
	"time"
)

const (
	// TOTPPeriodSeconds is the standard RFC 6238 30-second step size.
	TOTPPeriodSeconds = 30
	// TOTPDigits is the standard 6-digit TOTP code length.
	TOTPDigits = 6
	// TOTPSkewSteps allows ±1 step clock skew during verification.
	TOTPSkewSteps = 1
	// DefaultRecoveryCodeCount is the number of single-use recovery codes issued on TOTP enrollment.
	DefaultRecoveryCodeCount = 10

	totpSecretBytes      = 20
	recoveryCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
)

var base32NoPad = base32.StdEncoding.WithPadding(base32.NoPadding)

// GenerateTOTPSecret generates a fresh 160-bit base32-encoded TOTP secret.
func GenerateTOTPSecret() (string, error) {
	raw := make([]byte, totpSecretBytes)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		return "", fmt.Errorf("auth: generate TOTP secret: %w", err)
	}
	defer clear(raw)
	return base32NoPad.EncodeToString(raw), nil
}

// FormatOTPAuthURI builds a standard otpauth://totp/ URI for authenticator apps.
func FormatOTPAuthURI(issuer, accountName, secret string) string {
	issuer = strings.TrimSpace(issuer)
	if issuer == "" {
		issuer = "Outpost"
	}
	label := url.PathEscape(issuer) + ":" + url.PathEscape(accountName)
	q := url.Values{}
	q.Set("secret", secret)
	q.Set("issuer", issuer)
	q.Set("algorithm", "SHA1")
	q.Set("digits", fmt.Sprintf("%d", TOTPDigits))
	q.Set("period", fmt.Sprintf("%d", TOTPPeriodSeconds))
	return fmt.Sprintf("otpauth://totp/%s?%s", label, q.Encode())
}

// ComputeTOTPCode calculates the 6-digit RFC 6238 TOTP code for secret at timestamp at.
func ComputeTOTPCode(secret string, at time.Time) (string, error) {
	key, err := decodeTOTPSecret(secret)
	if err != nil {
		return "", err
	}
	defer clear(key)
	step := at.UTC().Unix() / TOTPPeriodSeconds
	return computeHOTP(key, uint64(step)), nil
}

// VerifyTOTPCode checks code against secret at timestamp now allowing ±TOTPSkewSteps.
// On success it returns the exact matched time-step counter so callers can enforce
// single-use TOTP code consumption atomically in SQLite.
func VerifyTOTPCode(secret, code string, now time.Time) (int64, bool) {
	code = normalizeTOTPCode(code)
	if len(code) != TOTPDigits {
		return 0, false
	}
	for i := 0; i < len(code); i++ {
		if code[i] < '0' || code[i] > '9' {
			return 0, false
		}
	}

	key, err := decodeTOTPSecret(secret)
	if err != nil {
		return 0, false
	}
	defer clear(key)

	curStep := now.UTC().Unix() / TOTPPeriodSeconds
	matched := false
	var matchedStep int64
	for offset := int64(-TOTPSkewSteps); offset <= TOTPSkewSteps; offset++ {
		candidateStep := curStep + offset
		if candidateStep < 0 {
			continue
		}
		expected := computeHOTP(key, uint64(candidateStep))
		if subtle.ConstantTimeCompare([]byte(code), []byte(expected)) == 1 && !matched {
			matched = true
			matchedStep = candidateStep
		}
	}
	return matchedStep, matched
}

func decodeTOTPSecret(secret string) ([]byte, error) {
	norm := strings.ToUpper(strings.TrimSpace(strings.ReplaceAll(secret, " ", "")))
	norm = strings.TrimRight(norm, "=")
	if norm == "" {
		return nil, errors.New("auth: empty TOTP secret")
	}
	key, err := base32NoPad.DecodeString(norm)
	if err != nil {
		return nil, fmt.Errorf("auth: decode TOTP secret: %w", err)
	}
	return key, nil
}

func normalizeTOTPCode(code string) string {
	code = strings.TrimSpace(code)
	code = strings.ReplaceAll(code, " ", "")
	code = strings.ReplaceAll(code, "-", "")
	return code
}

func computeHOTP(key []byte, counter uint64) string {
	var buf [8]byte
	binary.BigEndian.PutUint64(buf[:], counter)

	mac := hmac.New(sha1.New, key)
	mac.Write(buf[:])
	sum := mac.Sum(nil)

	offset := sum[len(sum)-1] & 0x0f
	binCode := (uint32(sum[offset]&0x7f) << 24) |
		(uint32(sum[offset+1]) << 16) |
		(uint32(sum[offset+2]) << 8) |
		uint32(sum[offset+3])

	otp := binCode % 1_000_000
	return fmt.Sprintf("%06d", otp)
}

// GenerateRecoveryCodes generates count human-friendly single-use recovery codes (XXXX-XXXX).
func GenerateRecoveryCodes(count int) ([]string, error) {
	if count <= 0 {
		count = DefaultRecoveryCodeCount
	}
	maxIdx := big.NewInt(int64(len(recoveryCodeAlphabet)))
	codes := make([]string, 0, count)
	seen := make(map[string]struct{}, count)

	for len(codes) < count {
		var raw [8]byte
		for i := range raw {
			n, err := rand.Int(rand.Reader, maxIdx)
			if err != nil {
				return nil, fmt.Errorf("auth: generate recovery code: %w", err)
			}
			raw[i] = recoveryCodeAlphabet[n.Int64()]
		}
		code := string(raw[:4]) + "-" + string(raw[4:])
		if _, dup := seen[code]; dup {
			continue
		}
		seen[code] = struct{}{}
		codes = append(codes, code)
	}
	return codes, nil
}

// NormalizeRecoveryCode canonicalizes user-entered recovery codes (uppercase, no spaces/dashes).
func NormalizeRecoveryCode(code string) string {
	code = strings.ToUpper(strings.TrimSpace(code))
	code = strings.ReplaceAll(code, "-", "")
	code = strings.ReplaceAll(code, " ", "")
	return code
}

// HashRecoveryCode produces a domain-separated SHA-256 hex digest bound to userID.
func HashRecoveryCode(userID, code string) string {
	norm := NormalizeRecoveryCode(code)
	h := sha256.New()
	h.Write([]byte("outpost:v1:recovery-code:"))
	h.Write([]byte(userID))
	h.Write([]byte(":"))
	h.Write([]byte(norm))
	return hex.EncodeToString(h.Sum(nil))
}
