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
	// (clientIP, identifier) within DefaultLoginBurstWindow before returning 429.
	DefaultLoginBurstLimit = 5
	// DefaultIPBurstLimit is the max failed login attempts across all identifiers
	// from a single clientIP within DefaultLoginBurstWindow before returning 429.
	DefaultIPBurstLimit = 15
	// DefaultLoginBurstWindow is the sliding window for failed-login rate limiting.
	DefaultLoginBurstWindow = 15 * time.Minute

	maxRateLimitBuckets = 10_000
)

// RateLimitConfig tunes the failed-login burst rate limiter.
type RateLimitConfig struct {
	MaxAccountAttempts int
	MaxIPAttempts      int
	Window             time.Duration
}

// LoginRateLimiter tracks failed authentication bursts using an injectable
// clock.Clock so rate-limit lockouts and recovery are deterministic in tests.
type LoginRateLimiter struct {
	clk                clock.Clock
	maxAccountAttempts int
	maxIPAttempts      int
	window             time.Duration

	mu      sync.Mutex
	buckets map[string][]time.Time
}

// NewLoginRateLimiter constructs a LoginRateLimiter backed by clk.
func NewLoginRateLimiter(clk clock.Clock, cfg RateLimitConfig) *LoginRateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	if cfg.MaxAccountAttempts <= 0 {
		cfg.MaxAccountAttempts = DefaultLoginBurstLimit
	}
	if cfg.MaxIPAttempts <= 0 {
		cfg.MaxIPAttempts = DefaultIPBurstLimit
	}
	if cfg.Window <= 0 {
		cfg.Window = DefaultLoginBurstWindow
	}
	return &LoginRateLimiter{
		clk:                clk,
		maxAccountAttempts: cfg.MaxAccountAttempts,
		maxIPAttempts:      cfg.MaxIPAttempts,
		window:             cfg.Window,
		buckets:            make(map[string][]time.Time),
	}
}

// Check returns (true, 0) when a login attempt for (clientIP, identifier) is
// allowed, or (false, retryAfter) when rate-limited.
func (l *LoginRateLimiter) Check(clientIP, identifier string) (bool, time.Duration) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	var maxRetry time.Duration
	if ipKey := ipBucketKey(clientIP); ipKey != "" {
		if ok, retry := l.checkBucketLocked(ipKey, l.maxIPAttempts, now); !ok && retry > maxRetry {
			maxRetry = retry
		}
	}
	if acctKey := accountBucketKey(clientIP, identifier); acctKey != "" {
		if ok, retry := l.checkBucketLocked(acctKey, l.maxAccountAttempts, now); !ok && retry > maxRetry {
			maxRetry = retry
		}
	}
	if maxRetry > 0 {
		return false, maxRetry
	}
	return true, 0
}

// RecordFailure records a failed authentication attempt for (clientIP, identifier).
func (l *LoginRateLimiter) RecordFailure(clientIP, identifier string) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	if len(l.buckets) >= maxRateLimitBuckets {
		l.pruneAllLocked(now)
	}
	if ipKey := ipBucketKey(clientIP); ipKey != "" {
		l.appendBucketLocked(ipKey, now)
	}
	if acctKey := accountBucketKey(clientIP, identifier); acctKey != "" {
		l.appendBucketLocked(acctKey, now)
	}
}

// ResetAccount clears the per-(clientIP, identifier) failure counter after a
// successful authentication.
func (l *LoginRateLimiter) ResetAccount(clientIP, identifier string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if acctKey := accountBucketKey(clientIP, identifier); acctKey != "" {
		delete(l.buckets, acctKey)
	}
}

func (l *LoginRateLimiter) checkBucketLocked(key string, limit int, now time.Time) (bool, time.Duration) {
	entries := l.pruneBucketLocked(key, now)
	if len(entries) < limit {
		return true, 0
	}
	oldest := entries[len(entries)-limit]
	retry := oldest.Add(l.window).Sub(now)
	if retry < time.Second {
		retry = time.Second
	}
	return false, time.Duration(math.Ceil(retry.Seconds())) * time.Second
}

func (l *LoginRateLimiter) appendBucketLocked(key string, now time.Time) {
	entries := l.pruneBucketLocked(key, now)
	l.buckets[key] = append(entries, now)
}

func (l *LoginRateLimiter) pruneBucketLocked(key string, now time.Time) []time.Time {
	entries, ok := l.buckets[key]
	if !ok {
		return nil
	}
	cutoff := now.Add(-l.window)
	idx := 0
	for idx < len(entries) && !entries[idx].After(cutoff) {
		idx++
	}
	if idx == len(entries) {
		delete(l.buckets, key)
		return nil
	}
	if idx > 0 {
		trimmed := make([]time.Time, len(entries)-idx)
		copy(trimmed, entries[idx:])
		l.buckets[key] = trimmed
		return trimmed
	}
	return entries
}

func (l *LoginRateLimiter) pruneAllLocked(now time.Time) {
	for k := range l.buckets {
		l.pruneBucketLocked(k, now)
	}
}

func ipBucketKey(clientIP string) string {
	ip := strings.TrimSpace(clientIP)
	if ip == "" {
		return "ip:unknown"
	}
	return "ip:" + ip
}

func accountBucketKey(clientIP, identifier string) string {
	id := strings.ToLower(strings.TrimSpace(identifier))
	if id == "" {
		return ""
	}
	ip := strings.TrimSpace(clientIP)
	if ip == "" {
		ip = "unknown"
	}
	return "acct:" + ip + ":" + id
}
