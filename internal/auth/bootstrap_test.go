package auth_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

func TestIsInitializedPropagatesErrors(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	clk := clock.NewFake(time.Date(2026, 12, 28, 20, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir, Clock: clk})
	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", dir, true)
	if err != nil {
		t.Fatalf("LoadKeyRingWithAutoGenerate: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(t.Context()); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}
	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_DATA_DIR":   dir,
		"OUTPOST_PUBLIC_URL": "https://outpost.example.test",
	}})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	svc, err := auth.NewService(auth.Options{
		Store:        store,
		Crypto:       cryptoSvc,
		Clock:        clk,
		Config:       func() *config.Config { return cfg },
		Argon2Params: auth.Argon2Params{Memory: 64, Iterations: 1, Parallelism: 1, SaltLength: 16, KeyLength: 32},
	})
	if err != nil {
		t.Fatalf("auth.NewService: %v", err)
	}

	ctx := t.Context()

	// Before first-run setup: cleanly reports (false, nil).
	got, err := svc.IsInitialized(ctx)
	if err != nil || got {
		t.Fatalf("IsInitialized(before setup) = (%v, %v), want (false, nil)", got, err)
	}

	// Complete setup.
	if _, err := svc.SetupFirstAdmin(ctx, auth.SetupInput{
		Email:    "admin@example.com",
		Username: "admin",
		Password: "correct-horse-battery-staple",
		Source:   "cli",
	}); err != nil {
		t.Fatalf("SetupFirstAdmin: %v", err)
	}

	// After setup: cleanly reports (true, nil).
	got, err = svc.IsInitialized(ctx)
	if err != nil || !got {
		t.Fatalf("IsInitialized(after setup) = (%v, %v), want (true, nil)", got, err)
	}

	// Canceled context on an initialized DB must return an error, never (false, nil).
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	got, err = svc.IsInitialized(canceledCtx)
	if err == nil {
		t.Fatalf("IsInitialized(canceled ctx) = (%v, nil), want non-nil error", got)
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("IsInitialized(canceled ctx) err = %v, want context.Canceled", err)
	}

	// BootstrapHeadless must also fail with the context error instead of treating DB failure as uninitialized.
	if _, created, err := svc.BootstrapHeadless(canceledCtx, auth.SetupInput{
		Email:    "admin@example.com",
		Password: "correct-horse-battery-staple",
		Source:   "env",
	}, true); err == nil || created {
		t.Fatalf("BootstrapHeadless(canceled ctx) = (created=%v, err=%v), want (false, non-nil error)", created, err)
	}

	// Closed DB on an initialized Instance must return an error, never (false, nil).
	if err := store.Close(); err != nil {
		t.Fatalf("store.Close: %v", err)
	}
	got, err = svc.IsInitialized(ctx)
	if err == nil {
		t.Fatalf("IsInitialized(closed db) = (%v, nil), want non-nil error", got)
	}
}
