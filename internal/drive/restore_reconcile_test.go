package drive

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestReconcileAfterRestoreScansWithoutStartupWatcher(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	service := newWatchTestService(t)
	alice := provisionWatchTestWorkspace(t, service, "alice")
	bob := provisionWatchTestWorkspace(t, service, "bob")

	// StartInitialScan is intentionally never called so only ReconcileAfterRestore
	// can update the Drive index.
	kept, err := service.CreateFile(ctx, alice.WorkspaceID, "", "kept.txt", strings.NewReader("before"))
	if err != nil {
		t.Fatal(err)
	}
	removed, err := service.CreateFile(ctx, alice.WorkspaceID, "", "removed.txt", strings.NewReader("gone"))
	if err != nil {
		t.Fatal(err)
	}

	aliceDir := filepath.Join(service.users.Name(), alice.StorageSlug)
	bobDir := filepath.Join(service.users.Name(), bob.StorageSlug)

	if err := os.WriteFile(filepath.Join(aliceDir, "added.txt"), []byte("new file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(aliceDir, "kept.txt"), []byte("updated bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(aliceDir, "removed.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bobDir, "bob-added.txt"), []byte("bob file"), 0o600); err != nil {
		t.Fatal(err)
	}

	scanned, err := service.ReconcileAfterRestore(ctx)
	if err != nil {
		t.Fatalf("ReconcileAfterRestore: %v", err)
	}
	if scanned != 2 {
		t.Fatalf("scanned workspaces = %d, want 2", scanned)
	}

	// Verify added files were indexed in both Workspaces.
	addedRow, err := service.store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: alice.WorkspaceID, RelPath: "added.txt",
	})
	if err != nil || addedRow.SizeBytes != int64(len("new file")) {
		t.Fatalf("alice added.txt = (%+v, %v)", addedRow, err)
	}
	bobAddedRow, err := service.store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: bob.WorkspaceID, RelPath: "bob-added.txt",
	})
	if err != nil || bobAddedRow.SizeBytes != int64(len("bob file")) {
		t.Fatalf("bob bob-added.txt = (%+v, %v)", bobAddedRow, err)
	}

	// Verify matching path preserved item ID and refreshed size.
	keptRow, err := service.store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: alice.WorkspaceID, RelPath: "kept.txt",
	})
	if err != nil || keptRow.ID != kept.ID || keptRow.SizeBytes != int64(len("updated bytes")) {
		t.Fatalf("alice kept.txt = (%+v, %v), want ID=%s size=%d", keptRow, err, kept.ID, len("updated bytes"))
	}

	// Verify removed file was marked missing.
	removedRow, err := service.store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: alice.WorkspaceID, RelPath: "removed.txt",
	})
	if err != nil || removedRow.ID != removed.ID || removedRow.MissingSince == 0 {
		t.Fatalf("alice removed.txt = (%+v, %v), want MissingSince != 0", removedRow, err)
	}
}

func TestReconcileAfterRestoreFailsOnPartialScan(t *testing.T) {
	t.Parallel()
	if os.Geteuid() == 0 {
		t.Skip("root bypasses directory mode 0000")
	}
	ctx := t.Context()

	service := newWatchTestService(t)
	alice := provisionWatchTestWorkspace(t, service, "alice")
	aliceDir := filepath.Join(service.users.Name(), alice.StorageSlug)

	unreadableDir := filepath.Join(aliceDir, "locked-subdir")
	if err := os.Mkdir(unreadableDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unreadableDir, "secret.txt"), []byte("hidden"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(unreadableDir, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(unreadableDir, 0o750) })

	scanned, err := service.ReconcileAfterRestore(ctx)
	if err == nil {
		t.Fatalf("ReconcileAfterRestore succeeded on unreadable subdir (scanned=%d), want error", scanned)
	}
	if strings.Contains(err.Error(), unreadableDir) || strings.Contains(err.Error(), "locked-subdir") {
		t.Fatalf("partial scan error leaked path: %v", err)
	}

	// Restoring directory permissions allows reconciliation to succeed.
	if err := os.Chmod(unreadableDir, 0o750); err != nil {
		t.Fatal(err)
	}
	scanned, err = service.ReconcileAfterRestore(ctx)
	if err != nil || scanned != 1 {
		t.Fatalf("ReconcileAfterRestore after chmod = (%d, %v), want (1, nil)", scanned, err)
	}
}
