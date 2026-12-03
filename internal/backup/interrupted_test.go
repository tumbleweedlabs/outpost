package backup_test

import (
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
)

// interruptedRestoreFixture is a data directory holding a "Before Restore"
// database and an archive of a "Restored Value" database.
type interruptedRestoreFixture struct {
	dataDir   string
	dbPath    string
	archive   string
	masterKey string
	clock     *clock.FakeClock
}

func newInterruptedRestoreFixture(t *testing.T) interruptedRestoreFixture {
	t.Helper()
	masterKey := generateTestMasterKey(t, "k1")
	fc := clock.NewFake(time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC))

	srcDir := t.TempDir()
	srcStore, _ := seedEncryptedDB(t, srcDir, masterKey, "Restored Value")
	if err := srcStore.Close(); err != nil {
		t.Fatal(err)
	}
	created, err := backup.Create(t.Context(), backup.CreateOptions{DataDir: srcDir, Kind: backup.KindManual, Clock: fc})
	if err != nil {
		t.Fatalf("backup.Create: %v", err)
	}

	dataDir := t.TempDir()
	store, dbPath := seedEncryptedDB(t, dataDir, masterKey, "Before Restore")
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	return interruptedRestoreFixture{dataDir: dataDir, dbPath: dbPath, archive: created.Entry.Path, masterKey: masterKey, clock: fc}
}

func (f interruptedRestoreFixture) opts() backup.RestoreOptions {
	return backup.RestoreOptions{DataDir: f.dataDir, ArchivePath: f.archive, MasterKey: f.masterKey, Clock: f.clock}
}

func instanceName(t *testing.T, dbPath string) string {
	t.Helper()
	conn, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	var name string
	if err := conn.QueryRowContext(t.Context(), "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&name); err != nil {
		t.Fatalf("read instance.name from %s: %v", dbPath, err)
	}
	return name
}

func requireInterrupted(t *testing.T, dataDir string) *backup.InterruptedRestoreError {
	t.Helper()
	err := backup.CheckNoInterruptedRestore(dataDir)
	var ire *backup.InterruptedRestoreError
	if !errors.As(err, &ire) || !errors.Is(err, backup.ErrRestoreInterrupted) {
		t.Fatalf("CheckNoInterruptedRestore = %v, want an interrupted restore", err)
	}
	return ire
}

func TestInterruptedRestoreIsRecordedAndNamesTheFix(t *testing.T) {
	t.Parallel()
	for _, point := range []string{backup.CrashAfterDatabaseMoved, backup.CrashAfterSnapshotPlaced} {
		t.Run(point, func(t *testing.T) {
			t.Parallel()
			f := newInterruptedRestoreFixture(t)
			if err := backup.RestoreStoppingAt(t.Context(), f.opts(), point); err == nil {
				t.Fatal("crash point did not stop the restore")
			}

			ire := requireInterrupted(t, f.dataDir)
			safety := ire.Intent.SafetyCopyPath
			if !strings.HasPrefix(filepath.Base(safety), "outpost-pre-restore-") {
				t.Fatalf("recorded safety copy = %q, want an outpost-pre-restore-<time>.db file", safety)
			}
			if got := instanceName(t, safety); got != "Before Restore" {
				t.Fatalf("safety copy holds %q, want the database from before the restore", got)
			}
			msg := ire.Error()
			for _, want := range []string{safety, "outpost restore " + f.archive, "outpost restore --undo"} {
				if !strings.Contains(msg, want) {
					t.Errorf("message %q does not name %q", msg, want)
				}
			}
			if ok, _ := backup.HasReconcileMarker(f.dataDir); ok {
				t.Error("reconcile marker written by a restore that never finished")
			}
		})
	}
}

func TestRerunningRestoreFinishesAnInterruptedRestore(t *testing.T) {
	t.Parallel()
	for _, point := range []string{backup.CrashAfterDatabaseMoved, backup.CrashAfterSnapshotPlaced} {
		t.Run(point, func(t *testing.T) {
			t.Parallel()
			f := newInterruptedRestoreFixture(t)
			if err := backup.RestoreStoppingAt(t.Context(), f.opts(), point); err == nil {
				t.Fatal("crash point did not stop the restore")
			}
			safety := requireInterrupted(t, f.dataDir).Intent.SafetyCopyPath
			// A crash leaves the staging folder behind too.
			stale := filepath.Join(f.dataDir, ".outpost-restore-stale")
			if err := os.MkdirAll(stale, 0o700); err != nil {
				t.Fatal(err)
			}

			res, err := backup.Restore(t.Context(), f.opts())
			if err != nil {
				t.Fatalf("re-run Restore: %v", err)
			}
			if err := backup.CheckNoInterruptedRestore(f.dataDir); err != nil {
				t.Fatalf("restore record still present after a finished restore: %v", err)
			}
			if res.SafetyCopyPath != safety {
				t.Fatalf("SafetyCopyPath = %q, want the first run's %q", res.SafetyCopyPath, safety)
			}
			if got := instanceName(t, safety); got != "Before Restore" {
				t.Fatalf("safety copy holds %q after the re-run, want Before Restore", got)
			}
			if got := instanceName(t, f.dbPath); got != "Restored Value" {
				t.Fatalf("outpost.db holds %q, want the restored database", got)
			}
			if ok, _ := backup.HasReconcileMarker(f.dataDir); !ok {
				t.Fatal("reconcile marker missing after the re-run")
			}
			if _, err := os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("stale staging folder left in place: %v", err)
			}
			if point == backup.CrashAfterSnapshotPlaced {
				if res.SetAsidePath == "" || instanceName(t, res.SetAsidePath) != "Restored Value" {
					t.Fatalf("SetAsidePath = %q, want the first run's restored database kept", res.SetAsidePath)
				}
			} else if res.SetAsidePath != "" {
				t.Fatalf("SetAsidePath = %q, want none: nothing was in place", res.SetAsidePath)
			}
		})
	}
}

func TestUndoInterruptedRestorePutsTheEarlierDatabaseBack(t *testing.T) {
	t.Parallel()
	for _, point := range []string{backup.CrashAfterDatabaseMoved, backup.CrashAfterSnapshotPlaced} {
		t.Run(point, func(t *testing.T) {
			t.Parallel()
			f := newInterruptedRestoreFixture(t)
			if err := backup.RestoreStoppingAt(t.Context(), f.opts(), point); err == nil {
				t.Fatal("crash point did not stop the restore")
			}
			safety := requireInterrupted(t, f.dataDir).Intent.SafetyCopyPath

			res, err := backup.UndoInterruptedRestore(backup.UndoOptions{DataDir: f.dataDir, Clock: f.clock})
			if err != nil {
				t.Fatalf("UndoInterruptedRestore: %v", err)
			}
			if err := backup.CheckNoInterruptedRestore(f.dataDir); err != nil {
				t.Fatalf("restore record still present after undo: %v", err)
			}
			if res.RestoredFrom != safety {
				t.Fatalf("RestoredFrom = %q, want %q", res.RestoredFrom, safety)
			}
			if got := instanceName(t, f.dbPath); got != "Before Restore" {
				t.Fatalf("outpost.db holds %q after undo, want Before Restore", got)
			}
			if _, err := os.Stat(safety); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("safety copy still at %s after it moved back: %v", safety, err)
			}
			if point == backup.CrashAfterSnapshotPlaced {
				if res.SetAsidePath == "" || instanceName(t, res.SetAsidePath) != "Restored Value" {
					t.Fatalf("SetAsidePath = %q, want the half-restored database kept", res.SetAsidePath)
				}
			}

			if _, err := backup.UndoInterruptedRestore(backup.UndoOptions{DataDir: f.dataDir}); !errors.Is(err, backup.ErrNoInterruptedRestore) {
				t.Fatalf("second undo = %v, want ErrNoInterruptedRestore", err)
			}
		})
	}
}

func TestInterruptedRestoreOntoEmptyDataDirIsRecorded(t *testing.T) {
	t.Parallel()
	f := newInterruptedRestoreFixture(t)
	empty := filepath.Join(t.TempDir(), "fresh")
	opts := f.opts()
	opts.DataDir = empty
	if err := backup.RestoreStoppingAt(t.Context(), opts, backup.CrashAfterSnapshotPlaced); err == nil {
		t.Fatal("crash point did not stop the restore")
	}
	ire := requireInterrupted(t, empty)
	if ire.Intent.SafetyCopyPath != "" {
		t.Fatalf("SafetyCopyPath = %q, want none for an empty data directory", ire.Intent.SafetyCopyPath)
	}
	if !strings.Contains(ire.Error(), "no database before the restore") {
		t.Fatalf("message %q does not say there was no earlier database", ire.Error())
	}
	if _, err := backup.Restore(t.Context(), opts); err != nil {
		t.Fatalf("re-run Restore: %v", err)
	}
	if err := backup.CheckNoInterruptedRestore(empty); err != nil {
		t.Fatalf("restore record still present: %v", err)
	}
}
