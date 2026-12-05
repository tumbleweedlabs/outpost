package shares_test

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/shares"
)

func requireRateLimited(t *testing.T, err error, wantRetryAfter time.Duration) *shares.RateLimitedError {
	t.Helper()
	var rl *shares.RateLimitedError
	if !errors.As(err, &rl) {
		t.Fatalf("err = %v, want *shares.RateLimitedError", err)
	}
	if rl.RetryAfter != wantRetryAfter {
		t.Fatalf("RetryAfter = %v, want %v", rl.RetryAfter, wantRetryAfter)
	}
	return rl
}

func TestPublicRateLimitingRequestsFailuresAndPreviewBudget(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("per-IP request budget and window recovery", func(t *testing.T) {
		t.Parallel()
		h := newSharesHarness(t, func(o *harnessOptions) {
			o.rateLimit = shares.RateLimitConfig{
				MaxRequestsPerIP:       3,
				MaxLookupFailuresPerIP: 20,
				Window:                 time.Minute,
			}
		})
		alice := h.newOwner("alice")
		file := h.uploadFile(alice, "", "doc.txt", []byte("hello world"))
		_, tok := h.createShare(alice, shares.CreateInput{ItemID: file.ID})

		for i := range 3 {
			if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.10", ""); err != nil {
				t.Fatalf("request %d failed: %v", i+1, err)
			}
		}
		h.clock.Advance(20 * time.Second)
		_, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.10", "")
		requireRateLimited(t, err, 40*time.Second)

		// Preview streams use their own budget and are not blocked by exhausted shareRequest quota.
		content, _, err := h.shares.OpenPublicPreviewContent(ctx, tok, "203.0.113.10", "", "")
		if err != nil {
			t.Fatalf("OpenPublicPreviewContent should use separate preview budget, got: %v", err)
		}
		_ = content.Reader.Close()

		// A different IP is unaffected.
		if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.11", ""); err != nil {
			t.Fatalf("distinct IP failed: %v", err)
		}

		// Advancing the fake clock past the remaining window resets the budget.
		h.clock.Advance(40 * time.Second)
		if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.10", ""); err != nil {
			t.Fatalf("request after window reset failed: %v", err)
		}
	})

	t.Run("per-IP lookup failure budget blocks probing", func(t *testing.T) {
		t.Parallel()
		h := newSharesHarness(t, func(o *harnessOptions) {
			o.rateLimit = shares.RateLimitConfig{
				MaxRequestsPerIP:       50,
				MaxLookupFailuresPerIP: 2,
				Window:                 time.Minute,
			}
		})
		alice := h.newOwner("alice")
		file := h.uploadFile(alice, "", "doc.txt", []byte("hello"))
		_, validTok := h.createShare(alice, shares.CreateInput{ItemID: file.ID})

		for range 2 {
			if _, err := h.shares.ResolvePublic(ctx, "invalid-token-probe", "203.0.113.20", ""); !errors.Is(err, shares.ErrUnavailable) {
				t.Fatalf("probe err = %v, want ErrUnavailable", err)
			}
		}
		// Now even a valid token from the probing IP is rate-limited with accurate RetryAfter.
		h.clock.Advance(15 * time.Second)
		_, err := h.shares.ResolvePublic(ctx, validTok, "203.0.113.20", "")
		requireRateLimited(t, err, 45*time.Second)

		// Advancing past the remaining window clears the failure block.
		h.clock.Advance(45 * time.Second)
		if _, err := h.shares.ResolvePublic(ctx, validTok, "203.0.113.20", ""); err != nil {
			t.Fatalf("valid lookup after failure window reset failed: %v", err)
		}
	})
}

func TestPasswordAttemptRateLimits(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	h := newSharesHarness(t, func(o *harnessOptions) {
		o.rateLimit = shares.RateLimitConfig{
			MaxRequestsPerIP:       100,
			MaxLookupFailuresPerIP: 100,
			Window:                 time.Minute,
		}
	})
	alice := h.newOwner("alice")
	file := h.uploadFile(alice, "", "locked.txt", []byte("secret"))
	pw := "actual valid passphrase"
	_, tok := h.createShare(alice, shares.CreateInput{ItemID: file.ID, Password: &pw})

	// Per-(IP, share) budget is 6 attempts per window.
	for i := range 6 {
		if _, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.30", "wrong-passphrase"); !errors.Is(err, shares.ErrLocked) {
			t.Fatalf("attempt %d from IP A: err = %v, want ErrLocked", i+1, err)
		}
	}
	h.clock.Advance(10 * time.Second)
	_, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.30", pw)
	requireRateLimited(t, err, 50*time.Second)

	// Per-share budget across all IPs is 20 attempts per window.
	// 6 attempts were used by IP A at t0; burn the remaining 14 across distinct IPs (<=6 each).
	for i := range 14 {
		ip := fmt.Sprintf("198.51.100.%d", 10+i)
		if _, err := h.shares.UnlockPublic(ctx, tok, ip, "wrong-passphrase"); !errors.Is(err, shares.ErrLocked) {
			t.Fatalf("distributed attempt %d (%s): err = %v, want ErrLocked", i+1, ip, err)
		}
	}
	// The 21st attempt from a brand-new IP hits the per-share limit anchored at t0.
	_, err = h.shares.UnlockPublic(ctx, tok, "198.51.100.200", pw)
	requireRateLimited(t, err, 50*time.Second)

	// Advancing fake clock past remaining window restores both buckets.
	h.clock.Advance(50 * time.Second)
	grant, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.30", pw)
	if err != nil || grant == "" {
		t.Fatalf("UnlockPublic after window reset = (%q, %v)", grant, err)
	}
}

func TestPublicArchiveConcurrencyLimits(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	h := newSharesHarness(t)
	alice := h.newOwner("alice")
	folder := h.createFolder(alice, "", "shared-dir")
	h.uploadFile(alice, folder.ID, "a.txt", []byte("alpha"))
	_, tok := h.createShare(alice, shares.CreateInput{ItemID: folder.ID})

	// IP 1 reserves slot 1.
	arch1, err := h.shares.PreparePublicArchive(ctx, tok, "203.0.113.40", "", "")
	if err != nil {
		t.Fatalf("PreparePublicArchive(IP1 #1): %v", err)
	}
	defer arch1.Close()

	// Same IP cannot reserve a second concurrent archive.
	_, err = h.shares.PreparePublicArchive(ctx, tok, "203.0.113.40", "", "")
	requireRateLimited(t, err, time.Second)

	// IP 2 reserves slot 2 (reaches maxPublicArchives=2).
	arch2, err := h.shares.PreparePublicArchive(ctx, tok, "203.0.113.41", "", "")
	if err != nil {
		t.Fatalf("PreparePublicArchive(IP2): %v", err)
	}
	defer arch2.Close()

	// IP 3 is rejected while both slots are held.
	_, err = h.shares.PreparePublicArchive(ctx, tok, "203.0.113.42", "", "")
	requireRateLimited(t, err, time.Second)

	// Closing arch1 releases its slot immediately.
	arch1.Close()
	arch3, err := h.shares.PreparePublicArchive(ctx, tok, "203.0.113.42", "", "")
	if err != nil {
		t.Fatalf("PreparePublicArchive(IP3 after release): %v", err)
	}
	arch3.Close()
}
