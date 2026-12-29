package auth

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 6238 TOTP requires HMAC-SHA1 for authenticator app compatibility
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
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

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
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

	totpSecretPurpose        = "totp_secret"
	totpPendingSecretPurpose = "totp_pending_secret"
)

type mfaMethod string

const (
	mfaMethodTOTP         mfaMethod = "totp"
	mfaMethodRecoveryCode mfaMethod = "recovery_code"
)

// TOTPEnrollmentResult holds the pending secret and otpauth URI returned on enroll.
type TOTPEnrollmentResult struct {
	Secret     string
	OTPAuthURI string
}

type preparedMFA struct {
	method       mfaMethod
	matchedStep  int64
	recoveryHash string
}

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

// EnrollTOTP generates a fresh encrypted pending TOTP secret for userID.
// Callers must enforce step-up re-authentication before invoking EnrollTOTP.
func (s *Service) EnrollTOTP(ctx context.Context, userID string) (*TOTPEnrollmentResult, error) {
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if err != nil {
		return nil, ErrNotFound
	}
	if uRow.TotpEnabled != 0 {
		return nil, ErrTOTPAlreadyEnabled
	}

	secret, err := GenerateTOTPSecret()
	if err != nil {
		return nil, err
	}
	encSecret, err := s.crypto.EncryptWithExistingUserDEK(ctx, uRow.ID, uRow.ID, totpPendingSecretPurpose, []byte(secret))
	if err != nil {
		return nil, fmt.Errorf("auth: encrypt pending TOTP secret: %w", err)
	}

	nowStr := db.FormatTime(s.clock.Now())
	if err := s.store.WriteQueries().SetUserPendingTOTPSecret(ctx, sqlcgen.SetUserPendingTOTPSecretParams{
		TotpPendingSecretEncrypted: sql.NullString{String: encSecret, Valid: true},
		UpdatedAt:                  nowStr,
		ID:                         uRow.ID,
	}); err != nil {
		return nil, fmt.Errorf("auth: save pending TOTP secret: %w", err)
	}

	issuer := "Outpost"
	if cfg := s.cfgFn(); cfg != nil && strings.TrimSpace(cfg.InstanceName) != "" {
		issuer = cfg.InstanceName
	}

	return &TOTPEnrollmentResult{
		Secret:     secret,
		OTPAuthURI: FormatOTPAuthURI(issuer, uRow.Email, secret),
	}, nil
}

// ConfirmTOTP verifies a 6-digit code against the User's pending TOTP secret,
// atomically activates TOTP MFA, consumes the enrollment time-step, and returns
// fresh single-use recovery codes once.
func (s *Service) ConfirmTOTP(ctx context.Context, userID, workspaceID, code, clientIP string) ([]string, error) {
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if err != nil {
		return nil, ErrNotFound
	}
	if uRow.TotpEnabled != 0 {
		return nil, ErrTOTPAlreadyEnabled
	}
	if !uRow.TotpPendingSecretEncrypted.Valid || uRow.TotpPendingSecretEncrypted.String == "" {
		return nil, ErrTOTPNotEnrolled
	}

	secretBytes, err := s.crypto.DecryptForUser(ctx, uRow.ID, uRow.ID, totpPendingSecretPurpose, uRow.TotpPendingSecretEncrypted.String)
	if err != nil {
		return nil, fmt.Errorf("auth: decrypt pending TOTP secret: %w", err)
	}
	defer clear(secretBytes)

	matchedStep, ok := VerifyTOTPCode(string(secretBytes), code, s.clock.Now())
	if !ok {
		return nil, ErrInvalidMFACode
	}

	activeEnc, err := s.crypto.EncryptWithExistingUserDEK(ctx, uRow.ID, uRow.ID, totpSecretPurpose, secretBytes)
	if err != nil {
		return nil, fmt.Errorf("auth: encrypt active TOTP secret: %w", err)
	}

	recoveryCodes, err := GenerateRecoveryCodes(DefaultRecoveryCodeCount)
	if err != nil {
		return nil, err
	}

	nowStr := db.FormatTime(s.clock.Now())
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.EnableUserTOTP(ctx, sqlcgen.EnableUserTOTPParams{
			TotpSecretEncrypted: sql.NullString{String: activeEnc, Valid: true},
			TotpLastUsedStep:    sql.NullInt64{Int64: matchedStep, Valid: true},
			UpdatedAt:           nowStr,
			ID:                  uRow.ID,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrTOTPAlreadyEnabled
		}
		if err := replaceRecoveryCodesInTx(ctx, q, uRow.ID, recoveryCodes, nowStr); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     uRow.ID,
			Action:      "auth.totp_enabled",
			TargetType:  "user",
			TargetID:    uRow.ID,
			ClientIP:    clientIP,
		})
	})
	if err != nil {
		return nil, err
	}
	return recoveryCodes, nil
}

// DisableTOTP disables TOTP MFA and removes stored secrets and recovery codes.
func (s *Service) DisableTOTP(ctx context.Context, userID, workspaceID, clientIP string) error {
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if err != nil {
		return ErrNotFound
	}
	if uRow.TotpEnabled == 0 {
		return ErrTOTPNotEnabled
	}

	nowStr := db.FormatTime(s.clock.Now())
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.DisableUserTOTP(ctx, sqlcgen.DisableUserTOTPParams{
			UpdatedAt: nowStr,
			ID:        uRow.ID,
		}); err != nil {
			return err
		}
		if err := q.DeleteUserRecoveryCodes(ctx, uRow.ID); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     uRow.ID,
			Action:      "auth.totp_disabled",
			TargetType:  "user",
			TargetID:    uRow.ID,
			ClientIP:    clientIP,
		})
	})
}

// RegenerateRecoveryCodes replaces all existing recovery codes with fresh single-use codes.
func (s *Service) RegenerateRecoveryCodes(ctx context.Context, userID, workspaceID, clientIP string) ([]string, error) {
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if err != nil {
		return nil, ErrNotFound
	}
	if uRow.TotpEnabled == 0 {
		return nil, ErrTOTPNotEnabled
	}

	recoveryCodes, err := GenerateRecoveryCodes(DefaultRecoveryCodeCount)
	if err != nil {
		return nil, err
	}

	nowStr := db.FormatTime(s.clock.Now())
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := replaceRecoveryCodesInTx(ctx, q, uRow.ID, recoveryCodes, nowStr); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     uRow.ID,
			Action:      "auth.totp_recovery_regenerated",
			TargetType:  "user",
			TargetID:    uRow.ID,
			ClientIP:    clientIP,
		})
	})
	if err != nil {
		return nil, err
	}
	return recoveryCodes, nil
}

func (s *Service) prepareMFAVerification(ctx context.Context, userRec userRecord, totpCode, recoveryCode string) (preparedMFA, error) {
	if strings.TrimSpace(totpCode) != "" {
		if !userRec.TOTPSecretEncrypted.Valid || userRec.TOTPSecretEncrypted.String == "" {
			return preparedMFA{}, ErrInvalidMFACode
		}
		secretBytes, derr := s.crypto.DecryptForUser(ctx, userRec.ID, userRec.ID, totpSecretPurpose, userRec.TOTPSecretEncrypted.String)
		if derr != nil {
			return preparedMFA{}, fmt.Errorf("auth: decrypt TOTP secret: %w", derr)
		}
		defer clear(secretBytes)

		step, ok := VerifyTOTPCode(string(secretBytes), totpCode, s.clock.Now())
		if !ok {
			return preparedMFA{}, ErrInvalidMFACode
		}
		if userRec.TOTPLastUsedStep.Valid && step <= userRec.TOTPLastUsedStep.Int64 {
			return preparedMFA{}, ErrInvalidMFACode
		}
		return preparedMFA{method: mfaMethodTOTP, matchedStep: step}, nil
	}

	if strings.TrimSpace(recoveryCode) != "" {
		norm := NormalizeRecoveryCode(recoveryCode)
		if norm == "" {
			return preparedMFA{}, ErrInvalidMFACode
		}
		return preparedMFA{method: mfaMethodRecoveryCode, recoveryHash: HashRecoveryCode(userRec.ID, norm)}, nil
	}

	return preparedMFA{}, ErrInvalidMFACode
}

func consumeMFAInTx(ctx context.Context, q *sqlcgen.Queries, userRec userRecord, mfa preparedMFA, nowStr, clientIP string) error {
	if mfa.method == mfaMethodTOTP {
		n, err := q.ConsumeUserTOTPStep(ctx, sqlcgen.ConsumeUserTOTPStepParams{
			TotpLastUsedStep:   sql.NullInt64{Int64: mfa.matchedStep, Valid: true},
			UpdatedAt:          nowStr,
			ID:                 userRec.ID,
			TotpLastUsedStep_2: sql.NullInt64{Int64: mfa.matchedStep, Valid: true},
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrInvalidMFACode
		}
		return nil
	}

	n, err := q.ConsumeUserRecoveryCode(ctx, sqlcgen.ConsumeUserRecoveryCodeParams{
		UsedAt:   sql.NullString{String: nowStr, Valid: true},
		UserID:   userRec.ID,
		CodeHash: mfa.recoveryHash,
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrInvalidMFACode
	}
	return insertAuditLog(ctx, q, nowStr, auditEntry{
		WorkspaceID: userRec.WorkspaceID,
		ActorType:   "user",
		ActorID:     userRec.ID,
		Action:      "auth.recovery_code_used",
		TargetType:  "user",
		TargetID:    userRec.ID,
		ClientIP:    clientIP,
	})
}

func replaceRecoveryCodesInTx(ctx context.Context, q *sqlcgen.Queries, userID string, codes []string, nowStr string) error {
	if err := q.DeleteUserRecoveryCodes(ctx, userID); err != nil {
		return err
	}
	for _, rc := range codes {
		rcID, err := newInternalID("rcd")
		if err != nil {
			return err
		}
		if err := q.InsertUserRecoveryCode(ctx, sqlcgen.InsertUserRecoveryCodeParams{
			ID:        rcID,
			UserID:    userID,
			CodeHash:  HashRecoveryCode(userID, rc),
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
	}
	return nil
}
