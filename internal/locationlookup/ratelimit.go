package locationlookup

import (
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

type tokenBucket struct {
	tokens     float64
	capacity   float64
	ratePerSec float64
	lastRefill time.Time
}

func newTokenBucket(capacity, ratePerSec float64, now time.Time) *tokenBucket {
	return &tokenBucket{
		tokens:     capacity,
		capacity:   capacity,
		ratePerSec: ratePerSec,
		lastRefill: now,
	}
}

func (b *tokenBucket) take(now time.Time) bool {
	if now.After(b.lastRefill) {
		elapsed := now.Sub(b.lastRefill).Seconds()
		b.tokens += elapsed * b.ratePerSec
		if b.tokens > b.capacity {
			b.tokens = b.capacity
		}
		b.lastRefill = now
	}
	if b.tokens < 1.0 {
		return false
	}
	b.tokens -= 1.0
	return true
}

func (b *tokenBucket) rollback() {
	b.tokens += 1.0
	if b.tokens > b.capacity {
		b.tokens = b.capacity
	}
}

type rateLimiter struct {
	clk clock.Clock

	mu         sync.Mutex
	global     map[config.LocationLookupProvider]*tokenBucket
	workspaces map[workspaceLimiterKey]*tokenBucket
}

type workspaceLimiterKey struct {
	provider    config.LocationLookupProvider
	workspaceID string
}

func newRateLimiter(clk clock.Clock) *rateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	return &rateLimiter{
		clk:        clk,
		global:     make(map[config.LocationLookupProvider]*tokenBucket),
		workspaces: make(map[workspaceLimiterKey]*tokenBucket),
	}
}

func providerLimits(provider config.LocationLookupProvider) (globalCap, globalRate, wsCap, wsRate float64) {
	switch provider {
	case config.LocationLookupProviderPhotonPublic:
		// Extra polite limits for Komoot's shared community Photon service.
		return 4, 2, 3, 1
	default:
		return 30, 20, 10, 5
	}
}

func (l *rateLimiter) Allow(provider config.LocationLookupProvider, workspaceID string) bool {
	now := l.clk.Now()
	globalCap, globalRate, wsCap, wsRate := providerLimits(provider)

	l.mu.Lock()
	defer l.mu.Unlock()

	gb, ok := l.global[provider]
	if !ok {
		gb = newTokenBucket(globalCap, globalRate, now)
		l.global[provider] = gb
	}
	if !gb.take(now) {
		return false
	}

	if workspaceID == "" {
		return true
	}

	// Keep the workspace bucket map bounded on long-running Instances.
	if len(l.workspaces) > 4096 {
		cutoff := now.Add(-10 * time.Minute)
		for k, b := range l.workspaces {
			if b.lastRefill.Before(cutoff) {
				delete(l.workspaces, k)
			}
		}
	}

	key := workspaceLimiterKey{provider: provider, workspaceID: workspaceID}
	wb, ok := l.workspaces[key]
	if !ok {
		wb = newTokenBucket(wsCap, wsRate, now)
		l.workspaces[key] = wb
	}
	if !wb.take(now) {
		gb.rollback()
		return false
	}
	return true
}
