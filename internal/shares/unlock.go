package shares

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

const UnlockLifetime = 30 * time.Minute

type unlockState struct {
	key       string
	verifying chan struct{}
	mu        sync.RWMutex
	epoch     uint64
}

// ApplyConfig publishes a runtime configuration and invalidates unlock cookies
// across sharing policy changes, including changes loaded from outpost.toml.
func (s *Service) ApplyConfig(next *config.Config, publish func(*config.Config)) {
	s.unlocks.mu.Lock()
	defer s.unlocks.mu.Unlock()
	if previous := s.cfgFn(); previous != nil && previous.SharesEnabled != next.SharesEnabled {
		s.unlocks.epoch++
	}
	publish(next)
}

func (s *Service) hashOptionalPassword(password *string) (sql.NullString, error) {
	if password == nil {
		return sql.NullString{}, nil
	}
	if err := auth.ValidatePassword(*password); err != nil {
		return sql.NullString{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}
	hash, err := auth.HashPassword(*password, s.argon2)
	return sql.NullString{String: hash, Valid: err == nil}, err
}

// UnlockPublic verifies a link password and returns a short-lived signed grant.
// All public operations still verify the link and live item independently.
func (s *Service) UnlockPublic(ctx context.Context, token, ip, password string) (string, error) {
	resolved, err := s.resolveLivePublic(ctx, token, ip)
	if err != nil {
		return "", err
	}
	if !resolved.PasswordProtected {
		return "", ErrUnavailable
	}
	if err := s.limiter.allowPasswordAttempt(ip, resolved.ShareID); err != nil {
		return "", err
	}
	if password == "" || len(password) > auth.MaxPasswordByteCount {
		return "", ErrLocked
	}
	select {
	case s.unlocks.verifying <- struct{}{}:
		defer func() { <-s.unlocks.verifying }()
	default:
		return "", &RateLimitedError{RetryAfter: time.Second}
	}
	valid, err := auth.VerifyPassword(password, resolved.passwordHash.String)
	if err != nil || !valid {
		return "", ErrLocked
	}

	// Recheck after hashing so a concurrent owner or policy change cannot
	// issue a grant from a password or policy that no longer applies.
	current, err := s.lookupPublic(ctx, token)
	if err != nil {
		return "", err
	}
	if !current.PasswordProtected || current.passwordVersion != resolved.passwordVersion ||
		current.unlockEpoch != resolved.unlockEpoch {
		return "", ErrLocked
	}
	expires := strconv.FormatInt(s.clock.Now().Add(UnlockLifetime).Unix(), 10)
	return expires + "." + base64.RawURLEncoding.EncodeToString(s.unlockSignature(resolved, expires)), nil
}

func (s *Service) validUnlock(resolved ResolvedPublic, cookie string) bool {
	return s.validUnlockAt(resolved, cookie, s.clock.Now())
}

// The request start time keeps ordinary cookie expiration from interrupting
// an authorized ZIP. The signature still binds the current password and policy.
func (s *Service) validUnlockAt(resolved ResolvedPublic, cookie string, now time.Time) bool {
	expires, signature, ok := strings.Cut(cookie, ".")
	if !ok || len(signature) != base64.RawURLEncoding.EncodedLen(sha256.Size) {
		return false
	}
	exp, err := strconv.ParseInt(expires, 10, 64)
	if err != nil || !time.Unix(exp, 0).After(now) {
		return false
	}
	provided, err := base64.RawURLEncoding.DecodeString(signature)
	return err == nil && hmac.Equal(provided, s.unlockSignature(resolved, expires))
}

func (s *Service) unlockSignature(resolved ResolvedPublic, expires string) []byte {
	mac := hmac.New(sha256.New, []byte(s.unlocks.key))
	fmt.Fprintf(mac, "%s:%d:%d:%s", resolved.ShareID, resolved.passwordVersion, resolved.unlockEpoch, expires)
	return mac.Sum(nil)
}
