package db_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// TestCardDAVUIDRepairMarkerMigrationUpgrade verifies that the one-time repair
// marker migration marks populated databases as "pending" and empty databases
// as "done".
func TestCardDAVUIDRepairMarkerMigrationUpgrade(t *testing.T) {
	t.Parallel()

	t.Run("populated database starts pending", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		dir := t.TempDir()
		previous := testutil.MigrationsBefore(t, "carddav_uid_repair_marker")

		older, err := db.Open(ctx, db.OpenOptions{DataDir: dir, MigrationsFS: previous})
		if err != nil {
			t.Fatalf("open pre-migration db: %v", err)
		}
		if err := older.Migrate(ctx); err != nil {
			t.Fatalf("migrate pre-migration db: %v", err)
		}

		userID := id.MustNew(id.PrefixUser)
		wsID := "ws_00000000-0000-7000-8000-000000000101"
		bookID := id.MustNew(id.PrefixAddressBook)
		contactID := id.MustNew(id.PrefixContact)
		exec := func(query string, args ...any) {
			t.Helper()
			if _, err := older.Writer().ExecContext(ctx, query, args...); err != nil {
				t.Fatalf("exec %q: %v", query, err)
			}
		}

		exec(`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
			VALUES (?, 'repair-mig@example.test', 'repairmig', 'Repair Mig', 'hash', 0, 'active', 'repairmig', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`, userID)
		exec(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, '2026-01-01T00:00:00Z')`, wsID, userID)
		exec(`INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, 'Personal', 'personal')`, bookID, wsID)
		exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid)
			VALUES (?, ?, ?, 'Ada', 'Lovelace', '', ?, '019a0000-0000-7000-8000-000000000001')`,
			contactID, wsID, bookID,
			"BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:019a0000-0000-7000-8000-000000000001\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\nEND:VCARD\r\n")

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

		row, err := upgraded.Queries().GetSetting(ctx, contacts.CardDAVUIDRepairMarkerKey)
		if err != nil {
			t.Fatalf("get repair marker: %v", err)
		}
		if row.Value != "pending" {
			t.Fatalf("repair marker = %q, want pending", row.Value)
		}
	})

	t.Run("empty database starts done", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		dir := t.TempDir()
		previous := testutil.MigrationsBefore(t, "carddav_uid_repair_marker")

		older, err := db.Open(ctx, db.OpenOptions{DataDir: dir, MigrationsFS: previous})
		if err != nil {
			t.Fatalf("open pre-migration db: %v", err)
		}
		if err := older.Migrate(ctx); err != nil {
			t.Fatalf("migrate pre-migration db: %v", err)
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

		row, err := upgraded.Queries().GetSetting(ctx, contacts.CardDAVUIDRepairMarkerKey)
		if err != nil {
			t.Fatalf("get repair marker: %v", err)
		}
		if row.Value != "done" {
			t.Fatalf("repair marker = %q, want done", row.Value)
		}
	})
}
