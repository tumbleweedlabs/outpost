package shares

import (
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

const (
	DefaultMaxLookupFailuresPerIP = 30
	DefaultMaxRequestsPerIP       = 120
	DefaultRateLimitWindow        = time.Minute

	// PDF.js, media seeks, and thumbnail polling share a larger request
	// budget without using the budget for metadata, unlocks, and downloads.
	maxPreviewRequestsPerIP     = 1_200
	maxRateLimitBuckets         = 10_000
	maxPublicArchives           = 2
	maxPasswordAttemptsPerPair  = 6
	maxPasswordAttemptsPerShare = 20
)

// RateLimitConfig tunes in-memory public Share Link rate limiting.
type RateLimitConfig struct {
	MaxLookupFailuresPerIP int
	MaxRequestsPerIP       int
	Window                 time.Duration
}

// RateLimitedError indicates a public Share Link request exceeded its rate limit.
type RateLimitedError struct {
	RetryAfter time.Duration
}

func (e *RateLimitedError) Error() string {
	return fmt.Sprintf("too many requests; try again in %d seconds", max(1, int(math.Ceil(e.RetryAfter.Seconds()))))
}

type publicRequestKind int

const (
	shareRequest publicRequestKind = iota
	previewStreamRequest
)

// TokenRateLimiter tracks public share request and token-probing bursts in
// memory using an injectable clock, avoiding SQLite write contention.
type TokenRateLimiter struct {
	clk         clock.Clock
	maxFailures int
	maxRequests int
	window      time.Duration

	mu             sync.Mutex
	requests       map[string][]time.Time
	previewStreams map[string][]time.Time
	failures       map[string][]time.Time
	passwordPairs  map[string][]time.Time
	passwordShares map[string][]time.Time
	activeArchives map[string]struct{}
}

func NewTokenRateLimiter(clk clock.Clock, cfg RateLimitConfig) *TokenRateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	if cfg.MaxLookupFailuresPerIP <= 0 {
		cfg.MaxLookupFailuresPerIP = DefaultMaxLookupFailuresPerIP
	}
	if cfg.MaxRequestsPerIP <= 0 {
		cfg.MaxRequestsPerIP = DefaultMaxRequestsPerIP
	}
	if cfg.Window <= 0 {
		cfg.Window = DefaultRateLimitWindow
	}
	return &TokenRateLimiter{
		clk:            clk,
		maxFailures:    cfg.MaxLookupFailuresPerIP,
		maxRequests:    cfg.MaxRequestsPerIP,
		window:         cfg.Window,
		requests:       make(map[string][]time.Time),
		previewStreams: make(map[string][]time.Time),
		failures:       make(map[string][]time.Time),
		passwordPairs:  make(map[string][]time.Time),
		passwordShares: make(map[string][]time.Time),
		activeArchives: make(map[string]struct{}),
	}
}

// Allow checks both the per-IP request budget and failed-lookup budget and
// records a request hit if allowed.
func (l *TokenRateLimiter) Allow(clientIP string, kind publicRequestKind) error {
	now := l.clk.Now().UTC()
	key := clientKey(clientIP)

	l.mu.Lock()
	defer l.mu.Unlock()

	if retry := l.checkBucketLocked(l.failures, key, l.maxFailures, now); retry > 0 {
		return &RateLimitedError{RetryAfter: retry}
	}
	requests, limit := l.requests, l.maxRequests
	if kind == previewStreamRequest {
		requests, limit = l.previewStreams, maxPreviewRequestsPerIP
	}
	if retry := l.checkBucketLocked(requests, key, limit, now); retry > 0 {
		return &RateLimitedError{RetryAfter: retry}
	}
	l.ensureCapacityLocked(requests, key, now)
	requests[key] = append(requests[key], now)
	return nil
}

// reserveArchive limits each client IP to one of the Instance's public ZIP slots.
func (l *TokenRateLimiter) reserveArchive(clientIP string) (func(), error) {
	key := clientKey(clientIP)
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, busy := l.activeArchives[key]; busy || len(l.activeArchives) >= maxPublicArchives {
		return nil, &RateLimitedError{RetryAfter: time.Second}
	}
	l.activeArchives[key] = struct{}{}
	return sync.OnceFunc(func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		delete(l.activeArchives, key)
	}), nil
}

// RecordFailure records an unavailable/invalid token lookup from clientIP.
func (l *TokenRateLimiter) RecordFailure(clientIP string) {
	now := l.clk.Now().UTC()
	key := clientKey(clientIP)

	l.mu.Lock()
	defer l.mu.Unlock()

	l.ensureCapacityLocked(l.failures, key, now)
	entries := l.pruneBucketLocked(l.failures, key, now)
	l.failures[key] = append(entries, now)
}

func (l *TokenRateLimiter) ensureCapacityLocked(buckets map[string][]time.Time, incomingKey string, now time.Time) {
	if _, exists := buckets[incomingKey]; exists || len(buckets) < maxRateLimitBuckets {
		return
	}
	l.pruneAllLocked(buckets, now)
	if len(buckets) < maxRateLimitBuckets {
		return
	}
	var oldestKey string
	var oldestSeen time.Time
	for k, entries := range buckets {
		if len(entries) == 0 {
			delete(buckets, k)
			return
		}
		last := entries[len(entries)-1]
		if oldestKey == "" || last.Before(oldestSeen) {
			oldestKey = k
			oldestSeen = last
		}
	}
	if oldestKey != "" {
		delete(buckets, oldestKey)
	}
}

func (l *TokenRateLimiter) checkBucketLocked(buckets map[string][]time.Time, key string, limit int, now time.Time) time.Duration {
	entries := l.pruneBucketLocked(buckets, key, now)
	if len(entries) < limit {
		return 0
	}
	oldest := entries[len(entries)-limit]
	retry := oldest.Add(l.window).Sub(now)
	if retry < time.Second {
		retry = time.Second
	}
	return time.Duration(math.Ceil(retry.Seconds())) * time.Second
}

func (l *TokenRateLimiter) pruneBucketLocked(buckets map[string][]time.Time, key string, now time.Time) []time.Time {
	entries, ok := buckets[key]
	if !ok {
		return nil
	}
	cutoff := now.Add(-l.window)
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

func (l *TokenRateLimiter) pruneAllLocked(buckets map[string][]time.Time, now time.Time) {
	for k := range buckets {
		l.pruneBucketLocked(buckets, k, now)
	}
}

func clientKey(clientIP string) string {
	ip := strings.TrimSpace(clientIP)
	if ip == "" {
		return "unknown"
	}
	return ip
}

// Reserve an attempt before hashing so simultaneous requests cannot bypass either budget.
func (l *TokenRateLimiter) allowPasswordAttempt(clientIP, shareID string) error {
	now := l.clk.Now().UTC()
	pair := clientKey(clientIP) + "|" + shareID
	l.mu.Lock()
	defer l.mu.Unlock()

	pairRetry := l.checkBucketLocked(l.passwordPairs, pair, maxPasswordAttemptsPerPair, now)
	shareRetry := l.checkBucketLocked(l.passwordShares, shareID, maxPasswordAttemptsPerShare, now)
	if retry := max(pairRetry, shareRetry); retry > 0 {
		return &RateLimitedError{RetryAfter: retry}
	}
	l.ensureCapacityLocked(l.passwordPairs, pair, now)
	l.ensureCapacityLocked(l.passwordShares, shareID, now)
	l.passwordPairs[pair] = append(l.passwordPairs[pair], now)
	l.passwordShares[shareID] = append(l.passwordShares[shareID], now)
	return nil
}
