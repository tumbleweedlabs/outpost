package shares_test

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const testPublicURL = "https://outpost.example.test"

// migratedTemplate builds one fully migrated empty SQLite file per test binary
// so every parallel test starts from a fresh DB copy in under a millisecond.
var migratedTemplate = sync.OnceValues(func() ([]byte, error) {
	dir, err := os.MkdirTemp("", "outpost-shares-migrated-db-")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()

	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: dir,
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		return nil, err
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		return nil, err
	}
	if _, err := store.Writer().ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
		_ = store.Close()
		return nil, fmt.Errorf("checkpoint: %w", err)
	}
	if err := store.Close(); err != nil {
		return nil, err
	}
	return os.ReadFile(filepath.Join(dir, "outpost.db"))
})

type testOwner struct {
	UserID      string
	WorkspaceID string
	Slug        string
}

func (o testOwner) principal(stepUpAt *time.Time) *authctx.Principal {
	return &authctx.Principal{
		UserID:      o.UserID,
		WorkspaceID: o.WorkspaceID,
		AuthKind:    authctx.AuthKindSession,
		StepUpAt:    stepUpAt,
	}
}

func (o testOwner) oauthPrincipal() *authctx.Principal {
	return &authctx.Principal{
		UserID:      o.UserID,
		WorkspaceID: o.WorkspaceID,
		AuthKind:    authctx.AuthKindOAuthBearer,
	}
}

type harnessOptions struct {
	env       map[string]string
	rateLimit shares.RateLimitConfig
	startTime time.Time
}

type sharesHarness struct {
	t       *testing.T
	dataDir string
	clock   *clock.FakeClock
	store   *db.Store
	crypto  *crypto.Service
	sync    *wsync.Service
	drive   *drive.Service
	shares  *shares.Service

	cfgMu sync.RWMutex
	cfg   *config.Config

	changesMu sync.Mutex
	changes   []wsync.Change

	closedOnce sync.Once
}

func newSharesHarness(t *testing.T, opts ...func(*harnessOptions)) *sharesHarness {
	t.Helper()

	cfgOpts := harnessOptions{
		env: map[string]string{
			"OUTPOST_PUBLIC_URL":    testPublicURL,
			"OUTPOST_INSTANCE_NAME": "Shares Test Outpost",
		},
		startTime: time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC),
	}
	for _, opt := range opts {
		opt(&cfgOpts)
	}

	dataDir := t.TempDir()
	cfgOpts.env["OUTPOST_DATA_DIR"] = dataDir

	template, err := migratedTemplate()
	if err != nil {
		t.Fatalf("build migrated DB template: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "outpost.db"), template, 0o600); err != nil {
		t.Fatalf("seed migrated DB: %v", err)
	}

	fc := clock.NewFake(cfgOpts.startTime)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx := t.Context()

	cfg, err := config.Resolve(config.Input{Env: cfgOpts.env})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}

	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: dataDir,
		Clock:   fc,
		Logger:  logger,
	})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}

	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", dataDir, true)
	if err != nil {
		_ = store.Close()
		t.Fatalf("crypto.LoadKeyRingWithAutoGenerate: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		ring.Zeroize()
		_ = store.Close()
		t.Fatalf("crypto.NewService: %v", err)
	}
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}

	syncSvc := wsync.NewService(store, fc)
	driveSvc, err := drive.OpenWithOptions(ctx, drive.Options{
		Config: cfg,
		Store:  store,
		Crypto: cryptoSvc,
		Clock:  fc,
		Sync:   syncSvc,
		Logger: logger,
	})
	if err != nil {
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatalf("drive.OpenWithOptions: %v", err)
	}

	h := &sharesHarness{
		t:       t,
		dataDir: dataDir,
		clock:   fc,
		store:   store,
		crypto:  cryptoSvc,
		sync:    syncSvc,
		drive:   driveSvc,
		cfg:     cfg,
	}

	syncSvc.SetOnChange(func(ch wsync.Change) {
		h.changesMu.Lock()
		h.changes = append(h.changes, ch)
		h.changesMu.Unlock()
	})

	sharesSvc, err := shares.NewService(shares.Options{
		Store:     store,
		Crypto:    cryptoSvc,
		Drive:     driveSvc,
		Sync:      syncSvc,
		Config:    h.config,
		Clock:     fc,
		Logger:    logger,
		RateLimit: cfgOpts.rateLimit,
		Argon2Params: auth.Argon2Params{
			Memory:      8 * 1024,
			Iterations:  1,
			Parallelism: 1,
			SaltLength:  16,
			KeyLength:   32,
		},
	})
	if err != nil {
		_ = driveSvc.Close()
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatalf("shares.NewService: %v", err)
	}
	h.shares = sharesSvc
	driveSvc.SetOnItemsInvalidated(sharesSvc.RevokeForItemsTx)

	t.Cleanup(func() {
		h.closeShares()
		_ = driveSvc.Close()
		cryptoSvc.Close()
		_ = store.Close()
	})

	return h
}

func (h *sharesHarness) closeShares() {
	h.closedOnce.Do(func() {
		if err := h.shares.Close(); err != nil {
			h.t.Errorf("shares.Close: %v", err)
		}
	})
}

func (h *sharesHarness) config() *config.Config {
	h.cfgMu.RLock()
	defer h.cfgMu.RUnlock()
	return h.cfg
}

func (h *sharesHarness) applyConfig(mutate func(*config.Config)) {
	h.t.Helper()
	h.cfgMu.RLock()
	cp := *h.cfg
	h.cfgMu.RUnlock()
	mutate(&cp)
	h.shares.ApplyConfig(&cp, func(next *config.Config) {
		h.cfgMu.Lock()
		h.cfg = next
		h.cfgMu.Unlock()
	})
}

func (h *sharesHarness) newOwner(username string) testOwner {
	h.t.Helper()
	ctx := h.t.Context()
	userID, err := id.New(id.PrefixUser)
	if err != nil {
		h.t.Fatal(err)
	}
	wsID := "wsp_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(h.clock.Now().UTC())
	var slug string
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		slug, err = h.drive.AllocateSlug(ctx, q, username)
		if err != nil {
			return err
		}
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:          userID,
			Email:       username + "@example.test",
			Username:    username,
			DisplayName: username,
			IsAdmin:     0,
			Status:      "active",
			StorageSlug: slug,
			CreatedAt:   nowStr,
			UpdatedAt:   nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		if err := h.crypto.EnsureUserDEKTx(ctx, q, userID); err != nil {
			return err
		}
		return h.drive.ProvisionNewTx(ctx, q, wsID, slug)
	})
	if err != nil {
		h.t.Fatalf("newOwner(%s): %v", username, err)
	}
	return testOwner{UserID: userID, WorkspaceID: wsID, Slug: slug}
}

func (h *sharesHarness) workspaceRoot(owner testOwner) string {
	return filepath.Join(h.config().LocalStorageRoot(), "users", owner.Slug)
}

func (h *sharesHarness) uploadFile(owner testOwner, parentID, name string, content []byte) drive.Item {
	h.t.Helper()
	item, err := h.drive.CreateFile(h.t.Context(), owner.WorkspaceID, parentID, name, bytes.NewReader(content))
	if err != nil {
		h.t.Fatalf("CreateFile(%s): %v", name, err)
	}
	return item
}

func (h *sharesHarness) createFolder(owner testOwner, parentID, name string) drive.Item {
	h.t.Helper()
	var item drive.Item
	err := h.drive.WriteFolderCreation(h.t.Context(), owner.WorkspaceID, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		item, _, err = h.drive.CreateFolderTx(ctx, q, owner.WorkspaceID, parentID, name, false)
		return err
	})
	if err != nil {
		h.t.Fatalf("CreateFolder(%s): %v", name, err)
	}
	return item
}

func (h *sharesHarness) createShare(owner testOwner, input shares.CreateInput) (shares.ShareLink, string) {
	h.t.Helper()
	var link shares.ShareLink
	err := h.shares.WriteCreation(h.t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		link, err = h.shares.CreateTx(ctx, q, owner.principal(nil), input, "198.51.100.1")
		return err
	})
	if err != nil {
		h.t.Fatalf("CreateTx: %v", err)
	}
	return link, extractToken(h.t, link.URL)
}

func (h *sharesHarness) recordedChanges() []wsync.Change {
	h.changesMu.Lock()
	defer h.changesMu.Unlock()
	out := make([]wsync.Change, len(h.changes))
	copy(out, h.changes)
	return out
}

func (h *sharesHarness) resetChanges() {
	h.changesMu.Lock()
	h.changes = nil
	h.changesMu.Unlock()
}

func (h *sharesHarness) auditActions(shareID string) []string {
	h.t.Helper()
	rows, err := h.store.Reader().QueryContext(
		h.t.Context(),
		`SELECT action FROM audit_logs WHERE target_type = 'share_link' AND target_id = ? ORDER BY created_at ASC, id ASC`,
		shareID,
	)
	if err != nil {
		h.t.Fatalf("query audit_logs: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var actions []string
	for rows.Next() {
		var action string
		if err := rows.Scan(&action); err != nil {
			h.t.Fatalf("scan audit_logs: %v", err)
		}
		actions = append(actions, action)
	}
	if err := rows.Err(); err != nil {
		h.t.Fatalf("audit_logs rows: %v", err)
	}
	return actions
}

func extractToken(t *testing.T, shareURL string) string {
	t.Helper()
	u, err := url.Parse(shareURL)
	if err != nil {
		t.Fatalf("parse share URL %q: %v", shareURL, err)
	}
	tok, ok := strings.CutPrefix(u.Path, "/s/")
	if !ok || tok == "" {
		t.Fatalf("unexpected share URL path %q", u.Path)
	}
	return tok
}

func strPtr(s string) *string { return &s }

func TestNewServiceValidation(t *testing.T) {
	t.Parallel()
	h := newSharesHarness(t)

	cases := []struct {
		name string
		opts shares.Options
	}{
		{"missing store", shares.Options{Crypto: h.crypto, Drive: h.drive, Config: h.config}},
		{"missing crypto", shares.Options{Store: h.store, Drive: h.drive, Config: h.config}},
		{"missing drive", shares.Options{Store: h.store, Crypto: h.crypto, Config: h.config}},
		{"missing config", shares.Options{Store: h.store, Crypto: h.crypto, Drive: h.drive}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := shares.NewService(tc.opts); err == nil {
				t.Fatalf("NewService(%s) succeeded, want error", tc.name)
			}
		})
	}
}

func TestShareLinkCreationListGetUpdateRevoke(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newSharesHarness(t)
	alice := h.newOwner("alice")
	bob := h.newOwner("bob")

	file := h.uploadFile(alice, "", "report.txt", []byte("quarterly report"))
	h.resetChanges()

	// Create two distinct Share Links for the same file.
	link1, tok1 := h.createShare(alice, shares.CreateInput{
		ItemID: file.ID,
		Label:  "  Client review  ",
	})
	if link1.Label != "Client review" || link1.Status != shares.StatusActive || !link1.CanCopy || link1.ItemName != "report.txt" || link1.ItemKind != "file" {
		t.Fatalf("unexpected created link1: %+v", link1)
	}
	if !strings.HasPrefix(link1.URL, testPublicURL+"/s/") || len(tok1) != 22 {
		t.Fatalf("unexpected share URL %q (token len=%d)", link1.URL, len(tok1))
	}

	h.clock.Advance(time.Second)
	futureExp := h.clock.Now().Add(2 * time.Hour)
	link2, tok2 := h.createShare(alice, shares.CreateInput{
		ItemID:    file.ID,
		Label:     "Board deck",
		ExpiresAt: &futureExp,
	})
	if tok1 == tok2 || link1.ID == link2.ID {
		t.Fatalf("expected distinct share links and tokens, got %q/%q", link1.ID, link2.ID)
	}

	// Verify sync changes were published on commit.
	changes := h.recordedChanges()
	if len(changes) != 2 || changes[0].Pillar != "shares" || changes[0].Op != wsync.OpUpsert || changes[1].ResourceID != link2.ID {
		t.Fatalf("unexpected recorded changes after create: %+v", changes)
	}

	// A rolled-back WriteCreation must not emit a sync notification or persist a row.
	h.resetChanges()
	sentinelErr := errors.New("abort transaction")
	err := h.shares.WriteCreation(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := h.shares.CreateTx(ctx, q, alice.principal(nil), shares.CreateInput{
			ItemID: file.ID,
			Label:  "Rolled back",
		}, "198.51.100.1"); err != nil {
			return err
		}
		return sentinelErr
	})
	if !errors.Is(err, sentinelErr) {
		t.Fatalf("WriteCreation rollback err = %v, want %v", err, sentinelErr)
	}
	if got := h.recordedChanges(); len(got) != 0 {
		t.Fatalf("rolled-back creation emitted changes: %+v", got)
	}

	// Validation and authorization checks on CreateTx.
	validationCases := []struct {
		name    string
		owner   testOwner
		input   shares.CreateInput
		wantErr error
	}{
		{"label too long", alice, shares.CreateInput{ItemID: file.ID, Label: strings.Repeat("a", 129)}, shares.ErrValidation},
		{"past expiration", alice, shares.CreateInput{ItemID: file.ID, ExpiresAt: func() *time.Time { tm := h.clock.Now().Add(-time.Minute); return &tm }()}, shares.ErrValidation},
		{"equal expiration", alice, shares.CreateInput{ItemID: file.ID, ExpiresAt: func() *time.Time { tm := h.clock.Now(); return &tm }()}, shares.ErrValidation},
		{"invalid item id", alice, shares.CreateInput{ItemID: "not_an_item"}, shares.ErrNotFound},
		{"cross-workspace item", bob, shares.CreateInput{ItemID: file.ID}, shares.ErrNotFound},
	}
	for _, tc := range validationCases {
		t.Run(tc.name, func(t *testing.T) {
			err := h.shares.WriteCreation(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.shares.CreateTx(ctx, q, tc.owner.principal(nil), tc.input, "198.51.100.1")
				return err
			})
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("CreateTx(%s) err = %v, want %v", tc.name, err, tc.wantErr)
			}
		})
	}

	// Get and workspace isolation.
	got1, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, link1.ID)
	if err != nil || got1.URL != link1.URL || got1.Label != "Client review" {
		t.Fatalf("Get(link1) = (%+v, %v)", got1, err)
	}
	if _, err := h.shares.Get(ctx, bob.WorkspaceID, bob.UserID, link1.ID); !errors.Is(err, shares.ErrNotFound) {
		t.Fatalf("cross-workspace Get err = %v, want ErrNotFound", err)
	}
	if _, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, "bad_id"); !errors.Is(err, shares.ErrNotFound) {
		t.Fatalf("bad ID Get err = %v, want ErrNotFound", err)
	}

	// List pagination and filtering.
	page1, err := h.shares.List(ctx, alice.WorkspaceID, alice.UserID, shares.ListOptions{ItemID: file.ID, Limit: 1})
	if err != nil || len(page1.Items) != 1 || !page1.HasMore || page1.NextCursor == nil || *page1.NextCursor == "" || page1.Items[0].ID != link2.ID {
		t.Fatalf("List page1 = (%+v, %v), want link2 with HasMore", page1, err)
	}
	page2, err := h.shares.List(ctx, alice.WorkspaceID, alice.UserID, shares.ListOptions{ItemID: file.ID, Limit: 1, Cursor: *page1.NextCursor})
	if err != nil || len(page2.Items) != 1 || page2.HasMore || page2.Items[0].ID != link1.ID {
		t.Fatalf("List page2 = (%+v, %v), want link1 without HasMore", page2, err)
	}
	if _, err := h.shares.List(ctx, alice.WorkspaceID, alice.UserID, shares.ListOptions{Cursor: "invalid-cursor"}); !errors.Is(err, pagination.ErrInvalidCursor) {
		t.Fatalf("List invalid cursor err = %v, want ErrInvalidCursor", err)
	}
	if _, err := h.shares.List(ctx, bob.WorkspaceID, bob.UserID, shares.ListOptions{ItemID: file.ID}); !errors.Is(err, shares.ErrNotFound) {
		t.Fatalf("List cross-workspace item err = %v, want ErrNotFound", err)
	}

	// Update in place preserves the token and records audit + change.
	newLabel := "Updated review"
	updated, err := h.shares.Update(ctx, alice.principal(nil), link1.ID, shares.UpdateInput{
		Label: &newLabel,
	}, "198.51.100.2")
	if err != nil {
		t.Fatalf("Update(link1): %v", err)
	}
	if updated.Label != "Updated review" || updated.URL != link1.URL {
		t.Fatalf("Update changed token or missed label: got %+v, orig URL %q", updated, link1.URL)
	}
	// Conflicting update flags and cross-workspace update are rejected.
	if _, err := h.shares.Update(ctx, alice.principal(nil), link1.ID, shares.UpdateInput{
		ExpiresAt:       &futureExp,
		ClearExpiration: true,
	}, "198.51.100.2"); !errors.Is(err, shares.ErrValidation) {
		t.Fatalf("conflicting expiration update err = %v, want ErrValidation", err)
	}
	if _, err := h.shares.Update(ctx, alice.principal(nil), link1.ID, shares.UpdateInput{
		Password:      strPtr("valid password 123"),
		ClearPassword: true,
	}, "198.51.100.2"); !errors.Is(err, shares.ErrValidation) {
		t.Fatalf("conflicting password update err = %v, want ErrValidation", err)
	}
	if _, err := h.shares.Update(ctx, bob.principal(nil), link1.ID, shares.UpdateInput{Label: &newLabel}, "198.51.100.2"); !errors.Is(err, shares.ErrNotFound) {
		t.Fatalf("cross-workspace Update err = %v, want ErrNotFound", err)
	}

	// Pausing sharing disables creation and public access and marks owner status paused.
	h.applyConfig(func(c *config.Config) { c.SharesEnabled = false })
	err = h.shares.WriteCreation(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.shares.CreateTx(ctx, q, alice.principal(nil), shares.CreateInput{ItemID: file.ID}, "198.51.100.1")
		return err
	})
	if !errors.Is(err, shares.ErrSharingPaused) {
		t.Fatalf("CreateTx while paused err = %v, want ErrSharingPaused", err)
	}
	pausedView, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, link1.ID)
	if err != nil || pausedView.Status != shares.StatusPaused {
		t.Fatalf("Get while paused = (%+v, %v), want StatusPaused", pausedView, err)
	}
	if _, err := h.shares.ResolvePublic(ctx, tok1, "203.0.113.10", ""); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("ResolvePublic while paused err = %v, want ErrUnavailable", err)
	}
	h.applyConfig(func(c *config.Config) { c.SharesEnabled = true })

	// Suspending the owner marks links paused and blocks public resolution.
	if _, err := h.store.Writer().ExecContext(ctx, `UPDATE users SET status = 'suspended' WHERE id = ?`, alice.UserID); err != nil {
		t.Fatalf("suspend user: %v", err)
	}
	suspView, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, link1.ID)
	if err != nil || suspView.Status != shares.StatusPaused {
		t.Fatalf("Get while owner suspended = (%+v, %v), want StatusPaused", suspView, err)
	}
	if _, err := h.shares.ResolvePublic(ctx, tok1, "203.0.113.11", ""); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("ResolvePublic while owner suspended err = %v, want ErrUnavailable", err)
	}
	if _, err := h.store.Writer().ExecContext(ctx, `UPDATE users SET status = 'active' WHERE id = ?`, alice.UserID); err != nil {
		t.Fatalf("reactivate user: %v", err)
	}

	// Revoke is permanent and idempotent.
	h.resetChanges()
	if err := h.shares.Revoke(ctx, alice.principal(nil), link1.ID, "198.51.100.3"); err != nil {
		t.Fatalf("Revoke(link1): %v", err)
	}
	if err := h.shares.Revoke(ctx, alice.principal(nil), link1.ID, "198.51.100.3"); err != nil {
		t.Fatalf("second Revoke(link1) should be idempotent, got: %v", err)
	}
	revokeChanges := h.recordedChanges()
	if len(revokeChanges) != 1 || revokeChanges[0].Op != wsync.OpDelete || revokeChanges[0].ResourceID != link1.ID {
		t.Fatalf("expected exactly one OpDelete change from idempotent revokes, got %+v", revokeChanges)
	}
	revokedView, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, link1.ID)
	if err != nil {
		t.Fatalf("Get(revoked): %v", err)
	}
	if revokedView.Status != shares.StatusRevoked || revokedView.RevokedReason != "owner_revoked" || revokedView.CanCopy || revokedView.URL != "" {
		t.Fatalf("unexpected revoked view: %+v", revokedView)
	}
	if _, err := h.shares.Update(ctx, alice.principal(nil), link1.ID, shares.UpdateInput{Label: &newLabel}, "198.51.100.3"); !errors.Is(err, shares.ErrShareRevoked) {
		t.Fatalf("Update(revoked) err = %v, want ErrShareRevoked", err)
	}
	if _, err := h.shares.ResolvePublic(ctx, tok1, "203.0.113.12", ""); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("ResolvePublic(revoked) err = %v, want ErrUnavailable", err)
	}

	// Default List excludes revoked links; IncludeRevoked includes them.
	activeList, err := h.shares.List(ctx, alice.WorkspaceID, alice.UserID, shares.ListOptions{ItemID: file.ID})
	if err != nil || len(activeList.Items) != 1 || activeList.Items[0].ID != link2.ID {
		t.Fatalf("active list = (%+v, %v), want only link2", activeList.Items, err)
	}
	allList, err := h.shares.List(ctx, alice.WorkspaceID, alice.UserID, shares.ListOptions{ItemID: file.ID, IncludeRevoked: true})
	if err != nil || len(allList.Items) != 2 {
		t.Fatalf("list with IncludeRevoked = (%d items, %v), want 2", len(allList.Items), err)
	}

	// Verify audit trail for link1.
	actions := h.auditActions(link1.ID)
	wantActions := []string{"share.created", "share.updated", "share.revoked"}
	if strings.Join(actions, ",") != strings.Join(wantActions, ",") {
		t.Fatalf("audit actions = %v, want %v", actions, wantActions)
	}
}

func TestShareLinkExpiryCapAndFinality(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("db cap and locked env precedence", func(t *testing.T) {
		t.Parallel()
		h := newSharesHarness(t)
		alice := h.newOwner("alice")
		file := h.uploadFile(alice, "", "capped.txt", []byte("capped"))

		// Persist a 24h DB setting without updating the in-memory config snapshot:
		// capExpiryTx must read the committed DB setting inside the write tx.
		if err := h.store.SetOperationalSetting(ctx, config.SharesMaxLifetimeHoursKey, "24"); err != nil {
			t.Fatalf("SetOperationalSetting: %v", err)
		}
		farFuture := h.clock.Now().Add(72 * time.Hour)
		linkA, _ := h.createShare(alice, shares.CreateInput{ItemID: file.ID, ExpiresAt: &farFuture})
		wantCap := h.clock.Now().Add(24 * time.Hour)
		if linkA.ExpiresAt == nil || !linkA.ExpiresAt.Equal(wantCap) {
			t.Fatalf("linkA.ExpiresAt = %v, want capped at %v", linkA.ExpiresAt, wantCap)
		}

		// Omitting ExpiresAt also receives the cap.
		linkB, _ := h.createShare(alice, shares.CreateInput{ItemID: file.ID})
		if linkB.ExpiresAt == nil || !linkB.ExpiresAt.Equal(wantCap) {
			t.Fatalf("linkB.ExpiresAt = %v, want capped at %v", linkB.ExpiresAt, wantCap)
		}

		// Clearing expiration via Update is still capped to 24h from now.
		h.clock.Advance(2 * time.Hour)
		updated, err := h.shares.Update(ctx, alice.principal(nil), linkB.ID, shares.UpdateInput{ClearExpiration: true}, "198.51.100.1")
		if err != nil {
			t.Fatalf("Update ClearExpiration: %v", err)
		}
		wantUpdatedCap := h.clock.Now().Add(24 * time.Hour)
		if updated.ExpiresAt == nil || !updated.ExpiresAt.Equal(wantUpdatedCap) {
			t.Fatalf("updated.ExpiresAt = %v, want capped at %v", updated.ExpiresAt, wantUpdatedCap)
		}

		// When env locks shares.max_lifetime_hours, the locked env value wins over SQLite.
		hLocked := newSharesHarness(t, func(o *harnessOptions) {
			o.env["OUTPOST_SHARES_MAX_LIFETIME_HOURS"] = "6"
		})
		ownerLocked := hLocked.newOwner("locked")
		lockedFile := hLocked.uploadFile(ownerLocked, "", "locked.txt", []byte("locked"))
		if err := hLocked.store.SetOperationalSetting(ctx, config.SharesMaxLifetimeHoursKey, "48"); err != nil {
			t.Fatalf("SetOperationalSetting on locked harness: %v", err)
		}
		linkLocked, _ := hLocked.createShare(ownerLocked, shares.CreateInput{ItemID: lockedFile.ID})
		wantLockedCap := hLocked.clock.Now().Add(6 * time.Hour)
		if linkLocked.ExpiresAt == nil || !linkLocked.ExpiresAt.Equal(wantLockedCap) {
			t.Fatalf("locked link.ExpiresAt = %v, want %v", linkLocked.ExpiresAt, wantLockedCap)
		}
	})

	t.Run("expiry finality at exact boundary", func(t *testing.T) {
		t.Parallel()
		h := newSharesHarness(t)
		alice := h.newOwner("alice")
		file := h.uploadFile(alice, "", "ephemeral.txt", []byte("ephemeral"))

		exp := h.clock.Now().Add(10 * time.Minute)
		pw := "ephemeral secret password"
		link, tok := h.createShare(alice, shares.CreateInput{
			ItemID:    file.ID,
			Label:     "Expiring soon",
			Password:  &pw,
			ExpiresAt: &exp,
		})

		// Unlock before expiry succeeds.
		grant, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.20", pw)
		if err != nil {
			t.Fatalf("UnlockPublic before expiry: %v", err)
		}
		if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.20", grant); err != nil {
			t.Fatalf("ResolvePublic before expiry: %v", err)
		}

		// Advance to exact expiration boundary (now == ExpiresAt): expired!
		h.clock.Advance(10 * time.Minute)

		if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.20", grant); !errors.Is(err, shares.ErrUnavailable) {
			t.Fatalf("ResolvePublic at expiry err = %v, want ErrUnavailable", err)
		}
		if _, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.20", pw); !errors.Is(err, shares.ErrUnavailable) {
			t.Fatalf("UnlockPublic at expiry err = %v, want ErrUnavailable", err)
		}
		if _, _, err := h.shares.OpenPublicDownload(ctx, tok, "203.0.113.20", grant, "", false); !errors.Is(err, shares.ErrUnavailable) {
			t.Fatalf("OpenPublicDownload at expiry err = %v, want ErrUnavailable", err)
		}

		// Owner view reports StatusExpired with URL/copy/password-reveal cleared.
		view, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, link.ID)
		if err != nil {
			t.Fatalf("Get(expired): %v", err)
		}
		if view.Status != shares.StatusExpired || view.URL != "" || view.CanCopy || view.CanRevealPassword {
			t.Fatalf("unexpected expired view: %+v", view)
		}

		// Expiry is final: cannot extend, clear expiration, edit label, change password, or reveal password.
		later := h.clock.Now().Add(time.Hour)
		if _, err := h.shares.Update(ctx, alice.principal(nil), link.ID, shares.UpdateInput{ExpiresAt: &later}, "198.51.100.1"); !errors.Is(err, shares.ErrShareExpired) {
			t.Fatalf("Update extend expired err = %v, want ErrShareExpired", err)
		}
		if _, err := h.shares.Update(ctx, alice.principal(nil), link.ID, shares.UpdateInput{ClearExpiration: true}, "198.51.100.1"); !errors.Is(err, shares.ErrShareExpired) {
			t.Fatalf("Update clear expiry on expired err = %v, want ErrShareExpired", err)
		}
		if _, err := h.shares.Update(ctx, alice.principal(nil), link.ID, shares.UpdateInput{Label: strPtr("Renamed")}, "198.51.100.1"); !errors.Is(err, shares.ErrShareExpired) {
			t.Fatalf("Update label on expired err = %v, want ErrShareExpired", err)
		}
		stepUp := h.clock.Now()
		if _, err := h.shares.RevealPassword(ctx, alice.principal(&stepUp), link.ID); !errors.Is(err, shares.ErrShareExpired) {
			t.Fatalf("RevealPassword on expired err = %v, want ErrShareExpired", err)
		}
	})
}

func TestShareLinkActivityBatchingAndFlushOnClose(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newSharesHarness(t)
	alice := h.newOwner("alice")
	file := h.uploadFile(alice, "", "metrics.txt", []byte("metrics"))
	link, _ := h.createShare(alice, shares.CreateInput{ItemID: file.ID})

	// Record views and downloads across advancing fake clock timestamps.
	h.shares.RecordView(link.ID)
	h.clock.Advance(2 * time.Second)
	h.shares.RecordView(link.ID)
	h.shares.RecordDownload(link.ID)
	lastAccess := h.clock.Now().UTC()

	// Before flush, SQLite counts remain zero (batched in memory).
	before, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, link.ID)
	if err != nil {
		t.Fatalf("Get before flush: %v", err)
	}
	if before.ViewCount != 0 || before.DownloadCount != 0 || before.LastAccessedAt != nil {
		t.Fatalf("expected buffered activity before flush, got views=%d downloads=%d last=%v", before.ViewCount, before.DownloadCount, before.LastAccessedAt)
	}

	// Close stops the background flusher and synchronously flushes pending counts.
	h.closeShares()

	var views, downloads int64
	var accessed sql.NullString
	err = h.store.Reader().QueryRowContext(
		ctx,
		`SELECT view_count, download_count, last_accessed_at FROM share_links WHERE id = ?`,
		link.ID,
	).Scan(&views, &downloads, &accessed)
	if err != nil {
		t.Fatalf("query flushed activity: %v", err)
	}
	if views != 2 || downloads != 1 || !accessed.Valid || accessed.String != db.FormatTime(lastAccess) {
		t.Fatalf("flushed activity = (views=%d, downloads=%d, accessed=%v), want (2, 1, %s)", views, downloads, accessed, db.FormatTime(lastAccess))
	}
}
