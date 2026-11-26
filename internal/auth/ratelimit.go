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

	maxRateLimitBuckets = 10_000
)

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

	mu      sync.Mutex
	buckets map[string][]time.Time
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
		if ok, retry := l.checkBucketLocked(ipKey, l.maxIPAttempts, now); !ok && retry > maxRetry {
			maxRetry = retry
		}
	}
	for _, subj := range subjects {
		if userKey := userBucketKey(clientIP, subj); userKey != "" {
			if ok, retry := l.checkBucketLocked(userKey, l.maxUserAttempts, now); !ok && retry > maxRetry {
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

	if len(l.buckets) >= maxRateLimitBuckets {
		l.pruneAllLocked(now)
	}
	if ipKey := ipBucketKey(clientIP); ipKey != "" {
		l.appendBucketLocked(ipKey, now)
	}
	seen := make(map[string]struct{}, len(subjects))
	for _, subj := range subjects {
		if userKey := userBucketKey(clientIP, subj); userKey != "" {
			if _, dup := seen[userKey]; dup {
				continue
			}
			seen[userKey] = struct{}{}
			l.appendBucketLocked(userKey, now)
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
