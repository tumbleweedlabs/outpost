package db_test

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// TestResetLinkSourceMigrationUpgrade verifies upgrading a populated database
// from before the reset_link_source migration preserves existing reset links as
// source='admin' and isolates Admin-issued links from self-service links.
func TestResetLinkSourceMigrationUpgrade(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	dir := t.TempDir()
	previous := testutil.MigrationsBefore(t, "reset_link_source")

	older, err := db.Open(ctx, db.OpenOptions{DataDir: dir, MigrationsFS: previous})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(ctx); err != nil {
		t.Fatalf("migrate pre-migration db: %v", err)
	}

	userID := id.MustNew(id.PrefixUser)
	wsID := "wsp_" + userID[4:]
	adminPwResetID := id.MustNew(id.PrefixResetToken)
	adminTOTPResetID := id.MustNew(id.PrefixResetToken)
	now := time.Date(2027, 4, 10, 12, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(now)
	expStr := db.FormatTime(now.Add(time.Hour))

	if err := older.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(txCtx, sqlcgen.InsertUserParams{
			ID:           userID,
			Email:        "upgrade-reset@example.test",
			Username:     "upgradereset",
			DisplayName:  "Upgrade Reset",
			PasswordHash: sql.NullString{String: "hash", Valid: true},
			IsAdmin:      1,
			Status:       "active",
			StorageSlug:  "upgradereset",
			CreatedAt:    nowStr,
			UpdatedAt:    nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(txCtx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatalf("seed user before migration: %v", err)
	}

	// Insert pre-migration rows using the old 5-column user_reset_links schema.
	for _, seed := range []struct {
		id, kind, hash string
	}{
		{adminPwResetID, "password", "hash-admin-pw-before"},
		{adminTOTPResetID, "totp", "hash-admin-totp-before"},
	} {
		if _, err := older.Writer().ExecContext(
			ctx,
			`INSERT INTO user_reset_links (id, user_id, kind, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)`,
			seed.id, userID, seed.kind, seed.hash, expStr,
		); err != nil {
			t.Fatalf("seed pre-migration %s reset link: %v", seed.kind, err)
		}
	}
	if err := older.Close(); err != nil {
		t.Fatalf("close pre-migration db: %v", err)
	}

	// Reopen with all migrations and verify upgrade.
	upgraded, err := db.Open(ctx, db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	defer upgraded.Close()
	if err := upgraded.Migrate(ctx); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	existingPw, err := upgraded.Queries().GetResetLinkByID(ctx, adminPwResetID)
	if err != nil {
		t.Fatalf("load upgraded password reset link: %v", err)
	}
	if existingPw.Source != "admin" || existingPw.TokenHash != "hash-admin-pw-before" || existingPw.Kind != "password" {
		t.Fatalf("unexpected upgraded password reset link: %+v", existingPw)
	}
	existingTOTP, err := upgraded.Queries().GetResetLinkByID(ctx, adminTOTPResetID)
	if err != nil {
		t.Fatalf("load upgraded totp reset link: %v", err)
	}
	if existingTOTP.Source != "admin" || existingTOTP.TokenHash != "hash-admin-totp-before" || existingTOTP.Kind != "totp" {
		t.Fatalf("unexpected upgraded totp reset link: %+v", existingTOTP)
	}

	// Inserting a self-service password reset link must coexist alongside the Admin link.
	selfReset1ID := id.MustNew(id.PrefixResetToken)
	selfReset2ID := id.MustNew(id.PrefixResetToken)
	if err := upgraded.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return q.InsertResetLink(txCtx, sqlcgen.InsertResetLinkParams{
			ID:        selfReset1ID,
			UserID:    userID,
			Kind:      "password",
			Source:    "self",
			TokenHash: "hash-self-pw-1",
			ExpiresAt: expStr,
		})
	}); err != nil {
		t.Fatalf("insert first self reset link: %v", err)
	}

	// Replacing the self-service link must replace only source='self' and leave source='admin' intact.
	if err := upgraded.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return q.InsertResetLink(txCtx, sqlcgen.InsertResetLinkParams{
			ID:        selfReset2ID,
			UserID:    userID,
			Kind:      "password",
			Source:    "self",
			TokenHash: "hash-self-pw-2",
			ExpiresAt: expStr,
		})
	}); err != nil {
		t.Fatalf("replace self reset link: %v", err)
	}

	if _, err := upgraded.Queries().GetResetLinkByID(ctx, selfReset1ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected replaced self link %s to be gone, got err=%v", selfReset1ID, err)
	}
	stillAdmin, err := upgraded.Queries().GetResetLinkByID(ctx, adminPwResetID)
	if err != nil || stillAdmin.TokenHash != "hash-admin-pw-before" || stillAdmin.Source != "admin" {
		t.Fatalf("admin reset link was disturbed by self-service inserts: row=%+v err=%v", stillAdmin, err)
	}
	latestSelf, err := upgraded.Queries().GetResetLinkByID(ctx, selfReset2ID)
	if err != nil || latestSelf.TokenHash != "hash-self-pw-2" || latestSelf.Source != "self" {
		t.Fatalf("unexpected latest self reset link: row=%+v err=%v", latestSelf, err)
	}

	// Invalid source values must be rejected by the CHECK constraint.
	if _, err := upgraded.Writer().ExecContext(
		ctx,
		`INSERT INTO user_reset_links (id, user_id, kind, source, token_hash, expires_at) VALUES (?, ?, 'password', 'invalid', 'hash-bad', ?)`,
		id.MustNew(id.PrefixResetToken), userID, expStr,
	); err == nil {
		t.Fatal("expected CHECK constraint error for invalid source, got nil")
	}

	// Consuming either source works, and DeleteUserResetLinks clears all remaining sources.
	if err := upgraded.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		consumed, err := q.ConsumeResetLink(txCtx, sqlcgen.ConsumeResetLinkParams{
			TokenHash: "hash-self-pw-2",
			Kind:      "password",
			ExpiresAt: nowStr,
		})
		if err != nil {
			return err
		}
		if consumed.ID != selfReset2ID || consumed.Source != "self" {
			t.Fatalf("unexpected consumed reset link: %+v", consumed)
		}
		return q.DeleteUserResetLinks(txCtx, userID)
	}); err != nil {
		t.Fatalf("consume self link and delete user reset links: %v", err)
	}

	var remaining int
	if err := upgraded.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM user_reset_links WHERE user_id = ?`, userID).Scan(&remaining); err != nil {
		t.Fatalf("count remaining reset links: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("expected 0 remaining reset links after DeleteUserResetLinks, got %d", remaining)
	}
}
