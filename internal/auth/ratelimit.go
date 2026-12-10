package auth

import (
	"math"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

const (
	// DefaultLoginBurstLimit is the max consecutive failed login attempts per
	// (clientIP, subject) within DefaultLoginBurstWindow before returning 429.
	DefaultLoginBurstLimit = 5
	// DefaultIPBurstLimit is the max failed login attempts across all subjects
	// from a single clientIP within DefaultLoginBurstWindow before returning 429.
	DefaultIPBurstLimit = 15
	// DefaultLoginBurstWindow is the sliding window for failed-login rate limiting.
	DefaultLoginBurstWindow = 15 * time.Minute

	// DefaultPasswordResetIPEmailLimit is the max self-service password reset
	// requests per (clientIP, normalizedEmail) within DefaultPasswordResetWindow.
	DefaultPasswordResetIPEmailLimit = 3
	// DefaultPasswordResetEmailLimit is the max self-service password reset
	// requests per normalizedEmail across all IPs within DefaultPasswordResetWindow.
	DefaultPasswordResetEmailLimit = 5
	// DefaultPasswordResetIPLimit is the max self-service password reset
	// requests per clientIP across all emails within DefaultPasswordResetWindow.
	DefaultPasswordResetIPLimit = 10
	// DefaultPasswordResetWindow is the sliding window for self-service password
	// reset requests.
	DefaultPasswordResetWindow = 15 * time.Minute

	// DefaultResetRedeemIPLimit is the max reset-link redemption attempts per
	// clientIP within DefaultResetRedeemWindow.
	DefaultResetRedeemIPLimit = 10
	// DefaultResetRedeemWindow is the sliding window for reset-link redemptions.
	DefaultResetRedeemWindow = 15 * time.Minute

	maxRateLimitBuckets       = 10_000
	rateLimitPruneMinInterval = time.Minute
)

// PasswordResetRateLimitConfig tunes the multi-dimensional self-service
// password reset request rate limiter.
type PasswordResetRateLimitConfig struct {
	MaxIPEmailAttempts int
	MaxEmailAttempts   int
	MaxIPAttempts      int
	Window             time.Duration
}

// PasswordResetRateLimiter enforces per-(clientIP, email), per-email, and
// per-clientIP sliding-window limits using an injectable clock.Clock.
type PasswordResetRateLimiter struct {
	clk                clock.Clock
	maxIPEmailAttempts int
	maxEmailAttempts   int
	maxIPAttempts      int
	window             time.Duration

	mu        sync.Mutex
	buckets   map[string][]time.Time
	lastPrune time.Time
}

// NewPasswordResetRateLimiter constructs a PasswordResetRateLimiter backed by clk.
func NewPasswordResetRateLimiter(clk clock.Clock, cfg PasswordResetRateLimitConfig) *PasswordResetRateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	if cfg.MaxIPEmailAttempts <= 0 {
		cfg.MaxIPEmailAttempts = DefaultPasswordResetIPEmailLimit
	}
	if cfg.MaxEmailAttempts <= 0 {
		cfg.MaxEmailAttempts = DefaultPasswordResetEmailLimit
	}
	if cfg.MaxIPAttempts <= 0 {
		cfg.MaxIPAttempts = DefaultPasswordResetIPLimit
	}
	if cfg.Window <= 0 {
		cfg.Window = DefaultPasswordResetWindow
	}
	return &PasswordResetRateLimiter{
		clk:                clk,
		maxIPEmailAttempts: cfg.MaxIPEmailAttempts,
		maxEmailAttempts:   cfg.MaxEmailAttempts,
		maxIPAttempts:      cfg.MaxIPAttempts,
		window:             cfg.Window,
		buckets:            make(map[string][]time.Time),
	}
}

// Allow atomically checks all three dimensions and records the request when
// allowed, returning (false, retryAfter) without consuming slots if any limit
// is already reached.
func (l *PasswordResetRateLimiter) Allow(clientIP, normalizedEmail string) (bool, time.Duration) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	type bucketCheck struct {
		key   string
		limit int
	}
	checks := [3]bucketCheck{
		{key: ipEmailBucketKey(clientIP, normalizedEmail), limit: l.maxIPEmailAttempts},
		{key: emailBucketKey(normalizedEmail), limit: l.maxEmailAttempts},
		{key: ipBucketKey(clientIP), limit: l.maxIPAttempts},
	}

	var maxRetry time.Duration
	for _, c := range checks {
		if c.key == "" {
			continue
		}
		if ok, retry := checkSlidingBucket(l.buckets, c.key, c.limit, l.window, now); !ok && retry > maxRetry {
			maxRetry = retry
		}
	}
	if maxRetry > 0 {
		return false, maxRetry
	}
	maybePruneSlidingBuckets(l.buckets, &l.lastPrune, l.window, now)
	for _, c := range checks {
		if c.key == "" {
			continue
		}
		appendSlidingBucket(l.buckets, c.key, l.window, now)
	}
	return true, 0
}

// IPRateLimitConfig tunes a per-clientIP sliding-window rate limiter.
type IPRateLimitConfig struct {
	MaxIPAttempts int
	Window        time.Duration
}

// IPRateLimiter enforces a per-clientIP sliding-window rate limit using an
// injectable clock.Clock.
type IPRateLimiter struct {
	clk           clock.Clock
	maxIPAttempts int
	window        time.Duration

	mu        sync.Mutex
	buckets   map[string][]time.Time
	lastPrune time.Time
}

// NewIPRateLimiter constructs an IPRateLimiter backed by clk.
func NewIPRateLimiter(clk clock.Clock, cfg IPRateLimitConfig) *IPRateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	if cfg.MaxIPAttempts <= 0 {
		cfg.MaxIPAttempts = DefaultResetRedeemIPLimit
	}
	if cfg.Window <= 0 {
		cfg.Window = DefaultResetRedeemWindow
	}
	return &IPRateLimiter{
		clk:           clk,
		maxIPAttempts: cfg.MaxIPAttempts,
		window:        cfg.Window,
		buckets:       make(map[string][]time.Time),
	}
}

// Allow atomically checks and records a request for clientIP, returning
// (false, retryAfter) without consuming a slot when the limit is reached.
func (l *IPRateLimiter) Allow(clientIP string) (bool, time.Duration) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	key := ipBucketKey(clientIP)
	if ok, retry := checkSlidingBucket(l.buckets, key, l.maxIPAttempts, l.window, now); !ok {
		return false, retry
	}
	maybePruneSlidingBuckets(l.buckets, &l.lastPrune, l.window, now)
	appendSlidingBucket(l.buckets, key, l.window, now)
	return true, 0
}

func maybePruneSlidingBuckets(buckets map[string][]time.Time, lastPrune *time.Time, window time.Duration, now time.Time) {
	if len(buckets) < maxRateLimitBuckets {
		return
	}
	if !lastPrune.IsZero() && now.Before(lastPrune.Add(rateLimitPruneMinInterval)) {
		return
	}
	*lastPrune = now
	pruneAllSlidingBuckets(buckets, window, now)
}

func checkSlidingBucket(buckets map[string][]time.Time, key string, limit int, window time.Duration, now time.Time) (bool, time.Duration) {
	entries := pruneSlidingBucket(buckets, key, window, now)
	if len(entries) < limit {
		return true, 0
	}
	oldest := entries[len(entries)-limit]
	retry := oldest.Add(window).Sub(now)
	if retry < time.Second {
		retry = time.Second
	}
	return false, time.Duration(math.Ceil(retry.Seconds())) * time.Second
}

func appendSlidingBucket(buckets map[string][]time.Time, key string, window time.Duration, now time.Time) {
	entries := pruneSlidingBucket(buckets, key, window, now)
	buckets[key] = append(entries, now)
}

func pruneSlidingBucket(buckets map[string][]time.Time, key string, window time.Duration, now time.Time) []time.Time {
	entries, ok := buckets[key]
	if !ok {
		return nil
	}
	cutoff := now.Add(-window)
	idx := 0
	for idx < len(entries) && !entries[idx].After(cutoff) {
		idx++
	}
	if idx == len(entries) {
		delete(buckets, key)
		return nil
	}
	if idx > 0 {
		trimmed := make([]time.Time, len(entries)-idx)
		copy(trimmed, entries[idx:])
		buckets[key] = trimmed
		return trimmed
	}
	return entries
}

func pruneAllSlidingBuckets(buckets map[string][]time.Time, window time.Duration, now time.Time) {
	for k := range buckets {
		pruneSlidingBucket(buckets, k, window, now)
	}
}

func emailBucketKey(email string) string {
	norm := strings.ToLower(strings.TrimSpace(email))
	if norm == "" {
		return ""
	}
	return "email:" + norm
}

func ipEmailBucketKey(clientIP, email string) string {
	norm := strings.ToLower(strings.TrimSpace(email))
	if norm == "" {
		return ""
	}
	ip := strings.TrimSpace(clientIP)
	if ip == "" {
		ip = "unknown"
	}
	return "ipemail:" + ip + "\x00" + norm
}

// RateLimitConfig tunes the failed-login burst rate limiter.
type RateLimitConfig struct {
	MaxUserAttempts int
	MaxIPAttempts   int
	Window          time.Duration
}

// LoginRateLimiter tracks failed authentication bursts using an injectable
// clock.Clock so rate-limit lockouts and recovery are deterministic in tests.
type LoginRateLimiter struct {
	clk             clock.Clock
	maxUserAttempts int
	maxIPAttempts   int
	window          time.Duration

	mu        sync.Mutex
	buckets   map[string][]time.Time
	lastPrune time.Time
}

// NewLoginRateLimiter constructs a LoginRateLimiter backed by clk.
func NewLoginRateLimiter(clk clock.Clock, cfg RateLimitConfig) *LoginRateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	if cfg.MaxUserAttempts <= 0 {
		cfg.MaxUserAttempts = DefaultLoginBurstLimit
	}
	if cfg.MaxIPAttempts <= 0 {
		cfg.MaxIPAttempts = DefaultIPBurstLimit
	}
	if cfg.Window <= 0 {
		cfg.Window = DefaultLoginBurstWindow
	}
	return &LoginRateLimiter{
		clk:             clk,
		maxUserAttempts: cfg.MaxUserAttempts,
		maxIPAttempts:   cfg.MaxIPAttempts,
		window:          cfg.Window,
		buckets:         make(map[string][]time.Time),
	}
}

// Check returns (true, 0) when an auth attempt for (clientIP, subjects...) is
// allowed, or (false, retryAfter) when rate-limited on the IP or any subject bucket.
func (l *LoginRateLimiter) Check(clientIP string, subjects ...string) (bool, time.Duration) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	var maxRetry time.Duration
	if ipKey := ipBucketKey(clientIP); ipKey != "" {
		if ok, retry := checkSlidingBucket(l.buckets, ipKey, l.maxIPAttempts, l.window, now); !ok && retry > maxRetry {
			maxRetry = retry
		}
	}
	for _, subj := range subjects {
		if userKey := userBucketKey(clientIP, subj); userKey != "" {
			if ok, retry := checkSlidingBucket(l.buckets, userKey, l.maxUserAttempts, l.window, now); !ok && retry > maxRetry {
				maxRetry = retry
			}
		}
	}
	if maxRetry > 0 {
		return false, maxRetry
	}
	return true, 0
}

// RecordFailure records a failed authentication attempt for clientIP and every
// provided subject key (such as a canonical User ID or raw unknown identifier).
func (l *LoginRateLimiter) RecordFailure(clientIP string, subjects ...string) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	maybePruneSlidingBuckets(l.buckets, &l.lastPrune, l.window, now)
	if ipKey := ipBucketKey(clientIP); ipKey != "" {
		appendSlidingBucket(l.buckets, ipKey, l.window, now)
	}
	seen := make(map[string]struct{}, len(subjects))
	for _, subj := range subjects {
		if userKey := userBucketKey(clientIP, subj); userKey != "" {
			if _, dup := seen[userKey]; dup {
				continue
			}
			seen[userKey] = struct{}{}
			appendSlidingBucket(l.buckets, userKey, l.window, now)
		}
	}
}

// ResetUser clears per-(clientIP, subject) failure counters after a successful auth.
func (l *LoginRateLimiter) ResetUser(clientIP string, subjects ...string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, subj := range subjects {
		if userKey := userBucketKey(clientIP, subj); userKey != "" {
			delete(l.buckets, userKey)
		}
	}
}

func ipBucketKey(clientIP string) string {
	ip := strings.TrimSpace(clientIP)
	if ip == "" {
		return "ip:unknown"
	}
	return "ip:" + ip
}

func userBucketKey(clientIP, subject string) string {
	subj := strings.ToLower(strings.TrimSpace(subject))
	if subj == "" {
		return ""
	}
	ip := strings.TrimSpace(clientIP)
	if ip == "" {
		ip = "unknown"
	}
	return "usr:" + ip + ":" + subj
}
