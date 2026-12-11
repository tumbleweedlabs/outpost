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

// TestInviteStorageMigrationUpgrade verifies upgrading a populated database
// from before the invite_storage migration preserves existing invites with
// storage_backend='default' and enforces invite_storage_assignments constraints
// and ON DELETE CASCADE.
func TestInviteStorageMigrationUpgrade(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	dir := t.TempDir()
	previous := testutil.MigrationsBefore(t, "invite_storage")

	older, err := db.Open(ctx, db.OpenOptions{DataDir: dir, MigrationsFS: previous})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(ctx); err != nil {
		t.Fatalf("migrate pre-migration db: %v", err)
	}

	preInviteID := id.MustNew(id.PrefixInvite)
	now := time.Date(2027, 4, 15, 12, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(now)
	expStr := db.FormatTime(now.Add(72 * time.Hour))

	if _, err := older.Writer().ExecContext(
		ctx,
		`INSERT INTO invites (id, email, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
		preInviteID, "before@example.test", "hash-before-migration", nowStr, expStr,
	); err != nil {
		t.Fatalf("seed pre-migration invite: %v", err)
	}
	if err := older.Close(); err != nil {
		t.Fatalf("close pre-migration db: %v", err)
	}

	upgraded, err := db.Open(ctx, db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	defer upgraded.Close()
	if err := upgraded.Migrate(ctx); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	existing, err := upgraded.Queries().GetInviteByID(ctx, preInviteID)
	if err != nil {
		t.Fatalf("load pre-migration invite: %v", err)
	}
	if existing.StorageBackend != "default" {
		t.Fatalf("pre-migration invite storage_backend = %q, want default", existing.StorageBackend)
	}

	localInviteID := id.MustNew(id.PrefixInvite)
	s3InviteID := id.MustNew(id.PrefixInvite)
	if err := upgraded.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertInvite(txCtx, sqlcgen.InsertInviteParams{
			ID: localInviteID, Email: "local@example.test", TokenHash: "hash-local",
			CreatedAt: nowStr, ExpiresAt: expStr, StorageBackend: "local",
		}); err != nil {
			return err
		}
		if err := q.UpsertInviteStorageAssignment(txCtx, sqlcgen.UpsertInviteStorageAssignmentParams{
			InviteID: localInviteID, Backend: "local", LocalRoot: "/srv/outpost/local-user", UpdatedAt: now.Unix(),
		}); err != nil {
			return err
		}
		if _, err := q.InsertInvite(txCtx, sqlcgen.InsertInviteParams{
			ID: s3InviteID, Email: "s3@example.test", TokenHash: "hash-s3",
			CreatedAt: nowStr, ExpiresAt: expStr, StorageBackend: "s3",
		}); err != nil {
			return err
		}
		return q.UpsertInviteStorageAssignment(txCtx, sqlcgen.UpsertInviteStorageAssignmentParams{
			InviteID: s3InviteID, Backend: "s3",
			S3Endpoint: "https://s3.example.test", S3Region: "us-east-1", S3Bucket: "bucket-a", S3Prefix: "team/s3",
			S3PathStyle: 1, S3Permissions: 3,
			S3AccessKeyIDEnc: []byte("enc-ak"), S3SecretAccessKeyEnc: []byte("enc-sk"),
			UpdatedAt: now.Unix(),
		})
	}); err != nil {
		t.Fatalf("insert invites with storage assignments: %v", err)
	}

	// CHECK constraint rejects invalid backend values.
	if _, err := upgraded.Writer().ExecContext(
		ctx,
		`INSERT INTO invite_storage_assignments (invite_id, backend, updated_at) VALUES (?, 'ftp', ?)`,
		preInviteID, now.Unix(),
	); err == nil {
		t.Fatal("expected CHECK constraint error for invalid backend, got nil")
	}

	// Active reservation queries return both pending local and pending S3 assignments.
	activeLocal, err := upgraded.Queries().ListActiveInviteLocalStorageAssignments(ctx, nowStr)
	if err != nil || len(activeLocal) != 1 || activeLocal[0].InviteID != localInviteID || activeLocal[0].LocalRoot != "/srv/outpost/local-user" {
		t.Fatalf("unexpected active local assignments: %+v, err=%v", activeLocal, err)
	}
	activeS3, err := upgraded.Queries().ListActiveInviteS3StorageAssignments(ctx, nowStr)
	if err != nil || len(activeS3) != 1 || activeS3[0].InviteID != s3InviteID || activeS3[0].S3Bucket != "bucket-a" {
		t.Fatalf("unexpected active S3 assignments: %+v, err=%v", activeS3, err)
	}

	// ON DELETE CASCADE removes invite_storage_assignments when the parent invite is deleted.
	if err := upgraded.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return q.DeleteUserInvites(txCtx, "s3@example.test")
	}); err != nil {
		t.Fatalf("delete s3 invite: %v", err)
	}
	if _, err := upgraded.Queries().GetInviteStorageAssignment(ctx, s3InviteID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected ON DELETE CASCADE to delete s3 assignment, got err=%v", err)
	}
}
