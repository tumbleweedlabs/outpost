package auth_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/clock"
)

func TestArgon2idHashAndVerify(t *testing.T) {
	t.Parallel()

	params := auth.Argon2Params{Memory: 8 * 1024, Iterations: 1, Parallelism: 1, SaltLength: 16, KeyLength: 32}
	hash, err := auth.HashPassword("correct-horse-battery-staple", params)
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	if !strings.HasPrefix(hash, "$argon2id$v=19$") {
		t.Fatalf("unexpected PHC hash prefix: %s", hash)
	}

	ok, err := auth.VerifyPassword("correct-horse-battery-staple", hash)
	if err != nil || !ok {
		t.Fatalf("VerifyPassword(right) = (%v, %v), want (true, nil)", ok, err)
	}

	ok, err = auth.VerifyPassword("wrong-password", hash)
	if err != nil || ok {
		t.Fatalf("VerifyPassword(wrong) = (%v, %v), want (false, nil)", ok, err)
	}
}

func TestTOTPCodeRFC6238AndRecoveryCodes(t *testing.T) {
	t.Parallel()

	// RFC 6238 Appendix B SHA-1 test vector:
	// secret = "12345678901234567890" -> base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
	// T = 59s -> 8-digit 94287082 -> 6-digit 287082
	const rfcSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
	code, err := auth.ComputeTOTPCode(rfcSecret, time.Unix(59, 0).UTC())
	if err != nil {
		t.Fatalf("ComputeTOTPCode(RFC vector): %v", err)
	}
	if code != "287082" {
		t.Fatalf("RFC 6238 T=59 code = %q, want 287082", code)
	}

	step, ok := auth.VerifyTOTPCode(rfcSecret, "287082", time.Unix(59, 0).UTC())
	if !ok || step != 1 {
		t.Fatalf("VerifyTOTPCode(T=59) = (%d, %v), want (1, true)", step, ok)
	}
	// Adjacent skew ±1 step (+30s -> T=89s, step 2) still verifies step 1.
	stepSkew, ok := auth.VerifyTOTPCode(rfcSecret, "287082", time.Unix(89, 0).UTC())
	if !ok || stepSkew != 1 {
		t.Fatalf("VerifyTOTPCode(T=89 skew) = (%d, %v), want (1, true)", stepSkew, ok)
	}
	// Outside skew (+60s -> T=119s, step 3) must reject step 1.
	if _, ok := auth.VerifyTOTPCode(rfcSecret, "287082", time.Unix(119, 0).UTC()); ok {
		t.Fatal("expected TOTP code from 2 steps ago to be rejected")
	}

	uri := auth.FormatOTPAuthURI("My Outpost", "alice@example.com", rfcSecret)
	if !strings.HasPrefix(uri, "otpauth://totp/") || !strings.Contains(uri, "secret="+rfcSecret) {
		t.Fatalf("unexpected otpauth URI: %s", uri)
	}

	codes, err := auth.GenerateRecoveryCodes(10)
	if err != nil || len(codes) != 10 {
		t.Fatalf("GenerateRecoveryCodes(10) = (%d, %v)", len(codes), err)
	}
	h1 := auth.HashRecoveryCode("usr_1", codes[0])
	h2 := auth.HashRecoveryCode("usr_1", strings.ToLower(strings.ReplaceAll(codes[0], "-", " ")))
	if h1 != h2 {
		t.Fatal("expected recovery code normalization to match regardless of case/dashes")
	}
}

func TestValidateNextRedirect(t *testing.T) {
	t.Parallel()

	valid := map[string]string{
		"":                               "/",
		"/":                              "/",
		"/drive":                         "/drive",
		"/notes/itm_123?tab=edit#header": "/notes/itm_123?tab=edit#header",
		"/settings/security":             "/settings/security",
	}
	for in, want := range valid {
		got, err := auth.ValidateNextRedirect(in)
		if err != nil || got != want {
			t.Fatalf("ValidateNextRedirect(%q) = (%q, %v), want (%q, nil)", in, got, err, want)
		}
	}

	invalid := []string{
		"//evil.com",
		"//evil.com/path",
		"///evil.com",
		"http://evil.com",
		"https://evil.com/login",
		"javascript:alert(1)",
		"data:text/html,hi",
		`/\evil.com`,
		`/foo\bar`,
		`\evil.com`,
		" /drive",
		"/drive ",
		"/drive\r\nSet-Cookie: a=b",
		"relative/no-leading-slash",
	}
	for _, in := range invalid {
		if got, err := auth.ValidateNextRedirect(in); !errors.Is(err, auth.ErrInvalidRedirect) {
			t.Fatalf("ValidateNextRedirect(%q) = (%q, %v), want ErrInvalidRedirect", in, got, err)
		}
	}
}

func TestLoginRateLimiterDeterministicFakeClock(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	rl := auth.NewLoginRateLimiter(fc, auth.RateLimitConfig{
		MaxUserAttempts: 3,
		MaxIPAttempts:   10,
		Window:          15 * time.Minute,
	})

	for i := 0; i < 3; i++ {
		if ok, _ := rl.Check("10.0.0.1", "alice@example.com"); !ok {
			t.Fatalf("attempt %d unexpectedly rate limited", i+1)
		}
		rl.RecordFailure("10.0.0.1", "alice@example.com")
	}

	ok, retry := rl.Check("10.0.0.1", "alice@example.com")
	if ok || retry <= 0 {
		t.Fatalf("4th attempt = (%v, %v), want (false, >0)", ok, retry)
	}

	// Advance past the 15-minute window -> allowed again.
	fc.Advance(15*time.Minute + time.Second)
	if ok, _ := rl.Check("10.0.0.1", "alice@example.com"); !ok {
		t.Fatal("expected rate limiter to clear after window elapses")
	}
}

func TestPasswordResetRateLimiterDeterministicFakeClock(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	rl := auth.NewPasswordResetRateLimiter(fc, auth.PasswordResetRateLimitConfig{})

	// 1. Per-(clientIP, email): 3 allowed, 4th blocked; case/whitespace shares bucket.
	for i := 0; i < 3; i++ {
		if ok, retry := rl.Allow("198.51.100.1", "Alice@Example.Test"); !ok || retry != 0 {
			t.Fatalf("ip+email attempt %d = (%v, %v), want (true, 0)", i+1, ok, retry)
		}
	}
	if ok, retry := rl.Allow("198.51.100.1", " alice@example.test "); ok || retry <= 0 {
		t.Fatalf("4th ip+email attempt = (%v, %v), want (false, >0)", ok, retry)
	}

	// 2. Per-email across IPs: 2 more from other IPs reach 5 total; 6th from a new IP is blocked.
	if ok, _ := rl.Allow("198.51.100.2", "alice@example.test"); !ok {
		t.Fatal("4th total email attempt from new IP unexpectedly blocked")
	}
	if ok, _ := rl.Allow("198.51.100.3", "alice@example.test"); !ok {
		t.Fatal("5th total email attempt from new IP unexpectedly blocked")
	}
	if ok, retry := rl.Allow("198.51.100.4", "alice@example.test"); ok || retry <= 0 {
		t.Fatalf("6th total email attempt across IPs = (%v, %v), want (false, >0)", ok, retry)
	}

	// 3. Per-clientIP across emails: 10 allowed, 11th blocked.
	for i := 0; i < 10; i++ {
		email := "user" + string(rune('a'+i)) + "@example.test"
		if ok, retry := rl.Allow("198.51.100.10", email); !ok || retry != 0 {
			t.Fatalf("ip attempt %d = (%v, %v), want (true, 0)", i+1, ok, retry)
		}
	}
	if ok, retry := rl.Allow("198.51.100.10", "userz@example.test"); ok || retry <= 0 {
		t.Fatalf("11th ip attempt = (%v, %v), want (false, >0)", ok, retry)
	}

	// Blocked calls partway through the window must not extend it: advance 5m,
	// make blocked calls, then advance 10m+1s (past the original 15m window,
	// still within 15m of the blocked calls) and confirm all dimensions clear.
	fc.Advance(5 * time.Minute)
	if ok, retry := rl.Allow("198.51.100.1", "alice@example.test"); ok || retry <= 0 {
		t.Fatalf("blocked ip+email attempt at +5m = (%v, %v), want (false, >0)", ok, retry)
	}
	if ok, retry := rl.Allow("198.51.100.10", "userz@example.test"); ok || retry <= 0 {
		t.Fatalf("blocked ip attempt at +5m = (%v, %v), want (false, >0)", ok, retry)
	}

	fc.Advance(10*time.Minute + time.Second)
	if ok, _ := rl.Allow("198.51.100.1", "alice@example.test"); !ok {
		t.Fatal("expected ip+email bucket to clear 15m after the accepted attempts")
	}
	if ok, _ := rl.Allow("198.51.100.10", "userz@example.test"); !ok {
		t.Fatal("expected ip bucket to clear 15m after the accepted attempts")
	}
}

func TestIPRateLimiterDeterministicFakeClock(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	rl := auth.NewIPRateLimiter(fc, auth.IPRateLimitConfig{})

	for i := 0; i < 10; i++ {
		if ok, retry := rl.Allow("198.51.100.20"); !ok || retry != 0 {
			t.Fatalf("attempt %d = (%v, %v), want (true, 0)", i+1, ok, retry)
		}
	}
	if ok, retry := rl.Allow("198.51.100.20"); ok || retry <= 0 {
		t.Fatalf("11th attempt = (%v, %v), want (false, >0)", ok, retry)
	}
	if ok, _ := rl.Allow("198.51.100.21"); !ok {
		t.Fatal("different IP unexpectedly blocked")
	}

	fc.Advance(15*time.Minute + time.Second)
	if ok, _ := rl.Allow("198.51.100.20"); !ok {
		t.Fatal("expected IP rate limiter to clear after 15m window")
	}
}
