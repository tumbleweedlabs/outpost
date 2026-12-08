package backup_test

import (
	"archive/tar"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func generateTestMasterKey(t *testing.T, keyID string) string {
	t.Helper()
	raw := make([]byte, crypto.KeySize)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		t.Fatal(err)
	}
	return keyID + ":" + base64.StdEncoding.EncodeToString(raw)
}

func seedEncryptedDB(t *testing.T, dataDir, masterKey, settingVal string) (*db.Store, string) {
	t.Helper()
	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		t.Fatalf("db.Migrate: %v", err)
	}
	ring, err := crypto.LoadKeyRingWithAutoGenerate(masterKey, "", dataDir, true)
	if err != nil {
		_ = store.Close()
		t.Fatalf("LoadKeyRingWithAutoGenerate: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clock.RealClock{})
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
	cryptoSvc.Close()
	if err := store.SetOperationalSetting(ctx, "instance.name", settingVal); err != nil {
		_ = store.Close()
		t.Fatalf("SetOperationalSetting: %v", err)
	}
	return store, store.DBPath()
}

func writeArchiveWithSchemaVersion(t *testing.T, srcDBPath string, schemaVersion int64) string {
	t.Helper()
	ctx := t.Context()
	workDir := t.TempDir()
	snapPath := filepath.Join(workDir, backup.ArchiveSnapshotName)

	// Copy source DB via VACUUM INTO, then bump goose_db_version in the copy.
	srcConn, err := sql.Open("sqlite", srcDBPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := srcConn.ExecContext(ctx, "VACUUM INTO ?", snapPath); err != nil {
		_ = srcConn.Close()
		t.Fatal(err)
	}
	_ = srcConn.Close()

	snapConn, err := sql.Open("sqlite", snapPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := snapConn.ExecContext(ctx,
		"INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)",
		schemaVersion,
	); err != nil {
		_ = snapConn.Close()
		t.Fatal(err)
	}
	_ = snapConn.Close()

	rawDB, err := os.ReadFile(snapPath)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(rawDB)
	manifest := backup.Manifest{
		FormatVersion:  backup.FormatVersion,
		OutpostVersion: "9.9.9-future",
		SchemaVersion:  schemaVersion,
		CreatedAt:      time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC),
		DatabaseFile:   backup.ArchiveSnapshotName,
		DatabaseSize:   int64(len(rawDB)),
		DatabaseSHA256: hex.EncodeToString(sum[:]),
	}
	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}

	archivePath := filepath.Join(t.TempDir(), "future-schema.tar.gz")
	f, err := os.Create(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	for _, entry := range []struct {
		name string
		data []byte
	}{
		{backup.ArchiveManifestName, manifestBytes},
		{backup.ArchiveSnapshotName, rawDB},
	} {
		if err := tw.WriteHeader(&tar.Header{
			Typeflag: tar.TypeReg,
			Name:     entry.name,
			Mode:     0o600,
			Size:     int64(len(entry.data)),
			ModTime:  manifest.CreatedAt,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(entry.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return archivePath
}

func TestReconcileMarkerLifecycle(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()

	present, err := backup.HasReconcileMarker(dir)
	if err != nil || present {
		t.Fatalf("HasReconcileMarker empty dir = (%v, %v), want (false, nil)", present, err)
	}
	if _, ok, err := backup.ReadReconcileMarker(dir); err != nil || ok {
		t.Fatalf("ReadReconcileMarker empty dir = (%v, %v), want (false, nil)", ok, err)
	}
	if err := backup.ClearReconcileMarker(dir); err != nil {
		t.Fatalf("ClearReconcileMarker absent: %v", err)
	}

	want := backup.ReconcileMarker{
		RestoredAt:     time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC),
		ArchiveName:    "outpost-backup-20261202T100000Z.tar.gz",
		OutpostVersion: "1.0.0",
		SchemaVersion:  70,
		DatabaseSHA256: strings.Repeat("a", 64),
	}
	if err := backup.WriteReconcileMarker(dir, want); err != nil {
		t.Fatalf("WriteReconcileMarker: %v", err)
	}

	info, err := os.Stat(backup.ReconcileMarkerPath(dir))
	if err != nil {
		t.Fatalf("stat marker: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("marker mode = %o, want 0600", info.Mode().Perm())
	}

	present, err = backup.HasReconcileMarker(dir)
	if err != nil || !present {
		t.Fatalf("HasReconcileMarker after write = (%v, %v), want (true, nil)", present, err)
	}
	got, ok, err := backup.ReadReconcileMarker(dir)
	if err != nil || !ok {
		t.Fatalf("ReadReconcileMarker after write = (%+v, %v, %v)", got, ok, err)
	}
	if !got.RestoredAt.Equal(want.RestoredAt) || got.ArchiveName != want.ArchiveName || got.SchemaVersion != want.SchemaVersion || got.DatabaseSHA256 != want.DatabaseSHA256 {
		t.Fatalf("ReadReconcileMarker = %+v, want %+v", got, want)
	}

	if err := backup.ClearReconcileMarker(dir); err != nil {
		t.Fatalf("ClearReconcileMarker: %v", err)
	}
	present, err = backup.HasReconcileMarker(dir)
	if err != nil || present {
		t.Fatalf("HasReconcileMarker after clear = (%v, %v), want (false, nil)", present, err)
	}
}

func TestRestoreRefusalsLeaveExistingDatabaseUntouched(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	masterKey := generateTestMasterKey(t, "k1")
	wrongKey := generateTestMasterKey(t, "k1")

	// Seed a source DB and take a clean archive.
	srcDir := t.TempDir()
	srcStore, srcDBPath := seedEncryptedDB(t, srcDir, masterKey, "From Backup")
	if err := srcStore.Close(); err != nil {
		t.Fatal(err)
	}
	created, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: srcDir,
		Kind:    backup.KindManual,
	})
	if err != nil {
		t.Fatalf("backup.Create: %v", err)
	}

	maxSchema, err := backup.MaxKnownSchemaVersion(nil)
	if err != nil || maxSchema <= 0 {
		t.Fatalf("MaxKnownSchemaVersion = (%d, %v)", maxSchema, err)
	}
	futureArchive := writeArchiveWithSchemaVersion(t, srcDBPath, maxSchema+1)

	corruptArchive := filepath.Join(t.TempDir(), "corrupt.tar.gz")
	rawArchive, err := os.ReadFile(created.Entry.Path)
	if err != nil {
		t.Fatal(err)
	}
	// Corrupt both the compressed manifest stream and the 4-byte gzip CRC32
	// trailer (bytes len-8..len-4) so corruption is guaranteed deterministic.
	rawArchive[20] ^= 0x01
	rawArchive[len(rawArchive)-5] ^= 0xff
	if err := os.WriteFile(corruptArchive, rawArchive, 0o600); err != nil {
		t.Fatal(err)
	}

	// Seed one template target DB so each refusal subtest copies bytes instead of
	// running all migrations from scratch.
	liveTemplateDir := t.TempDir()
	liveStore, liveDBPath := seedEncryptedDB(t, liveTemplateDir, masterKey, "Live Existing")
	if err := liveStore.Close(); err != nil {
		t.Fatal(err)
	}
	liveTemplateBytes, err := os.ReadFile(liveDBPath)
	if err != nil {
		t.Fatal(err)
	}

	setupTarget := func(t *testing.T) string {
		t.Helper()
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "outpost.db"), liveTemplateBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	assertTargetUntouched := func(t *testing.T, dir string) {
		t.Helper()
		present, err := backup.HasReconcileMarker(dir)
		if err != nil || present {
			t.Fatalf("refused restore wrote reconcile marker: (%v, %v)", present, err)
		}
		matches, err := filepath.Glob(filepath.Join(dir, "outpost-pre-restore-*"))
		if err != nil || len(matches) != 0 {
			t.Fatalf("refused restore created safety copies: %v (%v)", matches, err)
		}
		conn, err := sql.Open("sqlite", filepath.Join(dir, "outpost.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		var got string
		if err := conn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&got); err != nil || got != "Live Existing" {
			t.Fatalf("existing database altered after refusal: got=%q err=%v", got, err)
		}
	}

	t.Run("held data-directory lock", func(t *testing.T) {
		t.Parallel()
		targetDir := setupTarget(t)
		lock, err := db.LockDataDir(targetDir)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Close()

		_, err = backup.Restore(ctx, backup.RestoreOptions{
			DataDir:     targetDir,
			ArchivePath: created.Entry.Path,
			MasterKey:   masterKey,
		})
		if err == nil || !strings.Contains(err.Error(), "in use") {
			t.Fatalf("Restore under held lock: err=%v, want 'in use'", err)
		}
		assertTargetUntouched(t, targetDir)
	})

	t.Run("corrupt archive", func(t *testing.T) {
		t.Parallel()
		targetDir := setupTarget(t)
		_, err := backup.Restore(ctx, backup.RestoreOptions{
			DataDir:     targetDir,
			ArchivePath: corruptArchive,
			MasterKey:   masterKey,
		})
		if !errors.Is(err, backup.ErrInvalidArchive) && !errors.Is(err, backup.ErrChecksumMismatch) {
			t.Fatalf("Restore corrupt archive: err=%v, want archive/checksum error", err)
		}
		assertTargetUntouched(t, targetDir)
	})

	t.Run("newer schema version", func(t *testing.T) {
		t.Parallel()
		targetDir := setupTarget(t)
		_, err := backup.Restore(ctx, backup.RestoreOptions{
			DataDir:     targetDir,
			ArchivePath: futureArchive,
			MasterKey:   masterKey,
		})
		if !errors.Is(err, backup.ErrSchemaNewer) {
			t.Fatalf("Restore newer schema: err=%v, want ErrSchemaNewer", err)
		}
		assertTargetUntouched(t, targetDir)
	})

	t.Run("wrong master key", func(t *testing.T) {
		t.Parallel()
		targetDir := setupTarget(t)
		_, err := backup.Restore(ctx, backup.RestoreOptions{
			DataDir:     targetDir,
			ArchivePath: created.Entry.Path,
			MasterKey:   wrongKey,
		})
		if !errors.Is(err, crypto.ErrMasterKeyMismatch) {
			t.Fatalf("Restore wrong master key: err=%v, want ErrMasterKeyMismatch", err)
		}
		if !strings.Contains(err.Error(), "OUTPOST_MASTER_KEY") || !strings.Contains(err.Error(), "outpost keys reset-unreadable") {
			t.Fatalf("wrong master key error missing guidance: %v", err)
		}
		assertTargetUntouched(t, targetDir)
	})

	t.Run("missing master key", func(t *testing.T) {
		t.Parallel()
		targetDir := setupTarget(t)
		_, err := backup.Restore(ctx, backup.RestoreOptions{
			DataDir:     targetDir,
			ArchivePath: created.Entry.Path,
		})
		if !errors.Is(err, crypto.ErrMissingMasterKey) {
			t.Fatalf("Restore missing master key: err=%v, want ErrMissingMasterKey", err)
		}
		if !strings.Contains(err.Error(), "OUTPOST_MASTER_KEY") || !strings.Contains(err.Error(), "outpost keys reset-unreadable") {
			t.Fatalf("missing master key error missing guidance: %v", err)
		}
		assertTargetUntouched(t, targetDir)
	})
}

func TestRestoreMovesSidecarsToSafetyCopyWritesMarkerAndAudit(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	masterKey := generateTestMasterKey(t, "k1")
	fc := clock.NewFake(time.Date(2026, 12, 2, 15, 30, 0, 0, time.UTC))

	// Create backup from a populated database.
	srcDir := t.TempDir()
	srcStore, _ := seedEncryptedDB(t, srcDir, masterKey, "Restored Value")
	if err := srcStore.Close(); err != nil {
		t.Fatal(err)
	}
	created, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: srcDir,
		Kind:    backup.KindManual,
		Clock:   fc,
	})
	if err != nil {
		t.Fatalf("backup.Create: %v", err)
	}

	// Prepare target DB with WAL/SHM sidecars holding an uncheckpointed write.
	targetDir := t.TempDir()
	targetStore, dbPath := seedEncryptedDB(t, targetDir, masterKey, "Before Restore")
	// Prevent automatic checkpoint on close by writing while a reader holds a
	// WAL snapshot, then closing after checking sidecar presence, or creating
	// a real WAL frame that stays in -wal via wal_autocheckpoint=0.
	if _, err := targetStore.Writer().ExecContext(ctx, "PRAGMA wal_autocheckpoint = 0;"); err != nil {
		_ = targetStore.Close()
		t.Fatal(err)
	}
	if err := targetStore.SetOperationalSetting(ctx, "wal.only", "preserved-in-safety-copy"); err != nil {
		_ = targetStore.Close()
		t.Fatal(err)
	}
	// Hold a read transaction on a separate connection while closing targetStore
	// so SQLite leaves the -wal file intact (simulating an unclean stop with WAL).
	readerConn, err := sql.Open("sqlite", dbPath)
	if err != nil {
		_ = targetStore.Close()
		t.Fatal(err)
	}
	readTx, err := readerConn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		_ = readerConn.Close()
		_ = targetStore.Close()
		t.Fatal(err)
	}
	var dummy string
	if err := readTx.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&dummy); err != nil {
		_ = readTx.Rollback()
		_ = readerConn.Close()
		_ = targetStore.Close()
		t.Fatal(err)
	}
	if err := targetStore.Close(); err != nil {
		_ = readTx.Rollback()
		_ = readerConn.Close()
		t.Fatal(err)
	}
	// Snapshot the WAL/SHM bytes before closing the reader (closing the last
	// connection would checkpoint the WAL).
	walBytes, err := os.ReadFile(dbPath + "-wal")
	if err != nil || len(walBytes) == 0 {
		_ = readTx.Rollback()
		_ = readerConn.Close()
		t.Fatalf("expected non-empty -wal file: len=%d err=%v", len(walBytes), err)
	}
	shmBytes, shmErr := os.ReadFile(dbPath + "-shm")
	_ = readTx.Rollback()
	_ = readerConn.Close()
	// Re-place the uncheckpointed main DB + WAL + SHM state: write a clean copy
	// of walBytes/shmBytes if SQLite cleaned them up on last close.
	if _, err := os.Stat(dbPath + "-wal"); errors.Is(err, os.ErrNotExist) {
		if err := os.WriteFile(dbPath+"-wal", walBytes, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if shmErr == nil {
		if _, err := os.Stat(dbPath + "-shm"); errors.Is(err, os.ErrNotExist) {
			if err := os.WriteFile(dbPath+"-shm", shmBytes, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}

	res, err := backup.Restore(ctx, backup.RestoreOptions{
		DataDir:     targetDir,
		ArchivePath: created.Entry.Path,
		MasterKey:   masterKey,
		Clock:       fc,
	})
	if err != nil {
		t.Fatalf("backup.Restore: %v", err)
	}

	if res.SafetyCopyPath == "" {
		t.Fatal("expected dated safety copy path, got empty")
	}
	if !strings.Contains(filepath.Base(res.SafetyCopyPath), "outpost-pre-restore-20261202T153000Z") {
		t.Fatalf("unexpected safety copy filename %q", res.SafetyCopyPath)
	}
	if _, err := os.Stat(res.SafetyCopyPath); err != nil {
		t.Fatalf("safety copy missing: %v", err)
	}
	if _, err := os.Stat(res.SafetyCopyPath + "-wal"); err != nil {
		t.Fatalf("safety copy -wal missing: %v", err)
	}
	// No sidecars left beside restored outpost.db.
	for _, suffix := range []string{"-wal", "-shm"} {
		if _, err := os.Lstat(dbPath + suffix); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("stale %s left beside restored database: %v", suffix, err)
		}
	}

	// Safety copy retains the pre-restore data (including WAL rows).
	safetyConn, err := sql.Open("sqlite", res.SafetyCopyPath)
	if err != nil {
		t.Fatal(err)
	}
	defer safetyConn.Close()
	var oldName, walVal string
	if err := safetyConn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&oldName); err != nil || oldName != "Before Restore" {
		t.Fatalf("safety copy instance.name = %q (%v), want Before Restore", oldName, err)
	}
	if err := safetyConn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'wal.only'").Scan(&walVal); err != nil || walVal != "preserved-in-safety-copy" {
		t.Fatalf("safety copy wal.only = %q (%v), want preserved-in-safety-copy", walVal, err)
	}

	// Restored database holds backup data and the CLI restore audit entry.
	restoredConn, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer restoredConn.Close()
	var restoredName string
	if err := restoredConn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&restoredName); err != nil || restoredName != "Restored Value" {
		t.Fatalf("restored instance.name = %q (%v), want Restored Value", restoredName, err)
	}
	var walOnlyCount int
	if err := restoredConn.QueryRowContext(ctx, "SELECT COUNT(*) FROM instance_settings WHERE key = 'wal.only'").Scan(&walOnlyCount); err != nil || walOnlyCount != 0 {
		t.Fatalf("restored DB leaked pre-restore WAL row: count=%d err=%v", walOnlyCount, err)
	}

	var actorType, actorID, action, targetType, targetID, metaJSON string
	if err := restoredConn.QueryRowContext(ctx,
		"SELECT actor_type, actor_id, action, target_type, target_id, metadata_json FROM audit_logs WHERE action = ?",
		backup.AuditActionBackupRestored,
	).Scan(&actorType, &actorID, &action, &targetType, &targetID, &metaJSON); err != nil {
		t.Fatalf("query restore audit row: %v", err)
	}
	if actorType != "cli" || actorID != "cli" || action != backup.AuditActionBackupRestored || targetType != "backup" || targetID != created.Entry.Name {
		t.Fatalf("unexpected audit row: actor=%s/%s action=%s target=%s/%s", actorType, actorID, action, targetType, targetID)
	}
	var meta map[string]any
	if err := json.Unmarshal([]byte(metaJSON), &meta); err != nil {
		t.Fatalf("decode audit metadata: %v", err)
	}
	if meta["safety_copy"] != filepath.Base(res.SafetyCopyPath) || meta["archive"] != created.Entry.Name {
		t.Fatalf("unexpected audit metadata: %+v", meta)
	}
	if !res.AuditRecorded {
		t.Fatal("expected AuditRecorded=true")
	}

	// Reconcile marker was recorded with manifest metadata.
	marker, ok, err := backup.ReadReconcileMarker(targetDir)
	if err != nil || !ok {
		t.Fatalf("ReadReconcileMarker: ok=%v err=%v", ok, err)
	}
	if marker.ArchiveName != created.Entry.Name || marker.DatabaseSHA256 != created.Manifest.DatabaseSHA256 || marker.SchemaVersion != created.Manifest.SchemaVersion {
		t.Fatalf("unexpected reconcile marker: %+v", marker)
	}

	// Restoring again at the exact same timestamp chooses a collision-safe safety copy name.
	res2, err := backup.Restore(ctx, backup.RestoreOptions{
		DataDir:     targetDir,
		ArchivePath: created.Entry.Path,
		MasterKey:   masterKey,
		Clock:       fc,
	})
	if err != nil {
		t.Fatalf("second Restore: %v", err)
	}
	if res2.SafetyCopyPath == res.SafetyCopyPath {
		t.Fatalf("second restore overwrote first safety copy %q", res.SafetyCopyPath)
	}
	if !strings.Contains(filepath.Base(res2.SafetyCopyPath), "outpost-pre-restore-20261202T153000Z-1.db") {
		t.Fatalf("unexpected collision safety copy name %q", res2.SafetyCopyPath)
	}
}

func TestRestoreOntoEmptyDataDirAndOlderSchema(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	masterKey := generateTestMasterKey(t, "k1")
	oldFS := testutil.MigrationsBefore(t, "contact_groups")
	oldVersion := testutil.MigrationVersionBefore(t, "contact_groups")

	// Build an older-schema database and back it up.
	srcDir := t.TempDir()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: srcDir, MigrationsFS: oldFS})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	ring, err := crypto.LoadKeyRingWithAutoGenerate(masterKey, "", srcDir, true)
	if err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clock.RealClock{})
	if err != nil {
		ring.Zeroize()
		_ = store.Close()
		t.Fatal(err)
	}
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatal(err)
	}
	cryptoSvc.Close()
	if err := store.SetOperationalSetting(ctx, "instance.name", "Older Schema Instance"); err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	created, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: srcDir,
		Kind:    backup.KindManual,
	})
	if err != nil {
		t.Fatal(err)
	}
	if created.Manifest.SchemaVersion != oldVersion {
		t.Fatalf("archive schema = %d, want %d", created.Manifest.SchemaVersion, oldVersion)
	}

	// Restore onto a brand-new empty data directory (not yet created).
	freshDir := filepath.Join(t.TempDir(), "restored-fresh")
	res, err := backup.Restore(ctx, backup.RestoreOptions{
		DataDir:     freshDir,
		ArchivePath: created.Entry.Path,
		MasterKey:   masterKey,
	})
	if err != nil {
		t.Fatalf("Restore onto fresh dir: %v", err)
	}
	if res.SafetyCopyPath != "" {
		t.Fatalf("expected no safety copy on empty dir, got %q", res.SafetyCopyPath)
	}
	if !res.AuditRecorded {
		t.Fatal("expected AuditRecorded=true for older schema with audit_logs")
	}
	present, err := backup.HasReconcileMarker(freshDir)
	if err != nil || !present {
		t.Fatalf("expected reconcile marker after fresh restore: (%v, %v)", present, err)
	}

	// Verify restored DB stayed at oldVersion (not prematurely migrated).
	conn, err := sql.Open("sqlite", filepath.Join(freshDir, "outpost.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var gotVer int64
	if err := conn.QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&gotVer); err != nil {
		t.Fatal(err)
	}
	if gotVer != oldVersion {
		t.Fatalf("restored schema version = %d, want %d (must not migrate during restore)", gotVer, oldVersion)
	}
	var auditCount int
	if err := conn.QueryRowContext(ctx, "SELECT COUNT(*) FROM audit_logs WHERE actor_type = 'cli' AND action = ?", backup.AuditActionBackupRestored).Scan(&auditCount); err != nil || auditCount != 1 {
		t.Fatalf("restore audit count = %d (%v), want 1", auditCount, err)
	}

	// Confirm the restored older schema migrates cleanly on next db.Open + Migrate.
	_ = conn.Close()
	nextStore, err := db.Open(ctx, db.OpenOptions{DataDir: freshDir})
	if err != nil {
		t.Fatal(err)
	}
	defer nextStore.Close()
	if err := nextStore.Migrate(ctx); err != nil {
		t.Fatalf("next start Migrate failed: %v", err)
	}
	maxSchema, err := backup.MaxKnownSchemaVersion(nil)
	if err != nil {
		t.Fatal(err)
	}
	var migratedVer int64
	if err := nextStore.Reader().QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&migratedVer); err != nil {
		t.Fatal(err)
	}
	if migratedVer != maxSchema {
		t.Fatalf("migrated schema version = %d, want %d", migratedVer, maxSchema)
	}
}

func TestRestoreSyncsPrivateScratchpadFiles(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC))
	masterKey := generateTestMasterKey(t, "k1")

	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: fc})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("db.Migrate: %v", err)
	}
	now := db.FormatTime(fc.Now().UTC())
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO users (id, email, username, display_name, status, storage_slug, created_at, updated_at)
		VALUES ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'active', 'alice', ?, ?)`, now, now); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO workspaces (id, user_id, created_at) VALUES ('wsp_alice', 'usr_alice', ?)`, now); err != nil {
		t.Fatalf("insert workspace: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO note_scratchpads (workspace_id, content, revision, etag, updated_at)
		VALUES ('wsp_alice', ?, 2, '"sp-2-deadbeef"', ?)`, "# Backed up scratchpad\n", now); err != nil {
		t.Fatalf("insert scratchpad: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("store.Close: %v", err)
	}

	created, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: dataDir,
		Kind:    backup.KindManual,
		Clock:   fc,
	})
	if err != nil {
		t.Fatalf("backup.Create: %v", err)
	}

	// Mutate on-disk Scratchpad files post-backup (overwrite Alice, add stale Bob file).
	scratchDir := filepath.Join(dataDir, "scratchpads")
	if err := os.MkdirAll(scratchDir, 0o700); err != nil {
		t.Fatalf("mkdir scratchpads: %v", err)
	}
	alicePath := filepath.Join(scratchDir, "wsp_alice.md")
	bobPath := filepath.Join(scratchDir, "wsp_bob_stale.md")
	if err := os.WriteFile(alicePath, []byte("newer post-backup edit\n"), 0o600); err != nil {
		t.Fatalf("write newer alice scratchpad: %v", err)
	}
	if err := os.WriteFile(bobPath, []byte("stale workspace scratchpad\n"), 0o600); err != nil {
		t.Fatalf("write stale bob scratchpad: %v", err)
	}

	if _, err := backup.Restore(ctx, backup.RestoreOptions{
		DataDir:     dataDir,
		ArchivePath: created.Entry.Path,
		MasterKey:   masterKey,
		Clock:       fc,
	}); err != nil {
		t.Fatalf("backup.Restore: %v", err)
	}

	gotBytes, err := os.ReadFile(alicePath)
	if err != nil {
		t.Fatalf("read restored alice scratchpad: %v", err)
	}
	if string(gotBytes) != "# Backed up scratchpad\n" {
		t.Fatalf("restored alice scratchpad = %q, want %q", string(gotBytes), "# Backed up scratchpad\n")
	}
	info, err := os.Stat(alicePath)
	if err != nil {
		t.Fatalf("stat restored alice scratchpad: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("restored scratchpad perm = %#o, want 0600", perm)
	}
	if _, err := os.Stat(bobPath); !os.IsNotExist(err) {
		t.Fatalf("stale bob scratchpad was not removed on restore: err=%v", err)
	}
}

func TestUndoInterruptedRestoreRestoresScratchpads(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC))
	masterKey := generateTestMasterKey(t, "k1")

	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: fc})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("db.Migrate: %v", err)
	}
	now := db.FormatTime(fc.Now().UTC())
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO users (id, email, username, display_name, status, storage_slug, created_at, updated_at)
		VALUES ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'active', 'alice', ?, ?)`, now, now); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO workspaces (id, user_id, created_at) VALUES ('wsp_alice', 'usr_alice', ?)`, now); err != nil {
		t.Fatalf("insert workspace: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO note_scratchpads (workspace_id, content, revision, etag, updated_at)
		VALUES ('wsp_alice', ?, 1, '"sp-1-old00000"', ?)`, "older backup text\n", now); err != nil {
		t.Fatalf("insert scratchpad: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("store.Close: %v", err)
	}

	created, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: dataDir,
		Kind:    backup.KindManual,
		Clock:   fc,
	})
	if err != nil {
		t.Fatalf("backup.Create: %v", err)
	}

	// Simulate newer post-backup Scratchpad text on disk and in DB before restore.
	scratchDir := filepath.Join(dataDir, "scratchpads")
	if err := os.MkdirAll(scratchDir, 0o700); err != nil {
		t.Fatalf("mkdir scratchpads: %v", err)
	}
	alicePath := filepath.Join(scratchDir, "wsp_alice.md")
	if err := os.WriteFile(alicePath, []byte("newer pre-restore text\n"), 0o600); err != nil {
		t.Fatalf("write newer alice scratchpad: %v", err)
	}

	// Interrupt restore right after step 7 replaced <dataDir>/scratchpads.
	fc.Advance(time.Minute)
	if err := backup.RestoreStoppingAt(ctx, backup.RestoreOptions{
		DataDir:     dataDir,
		ArchivePath: created.Entry.Path,
		MasterKey:   masterKey,
		Clock:       fc,
	}, backup.CrashAfterScratchpadsSynced); err == nil {
		t.Fatal("expected RestoreStoppingAt to return crash error")
	}

	// While interrupted, <dataDir>/scratchpads holds the backup's older copy.
	midBytes, err := os.ReadFile(alicePath)
	if err != nil {
		t.Fatalf("read mid-restore alice scratchpad: %v", err)
	}
	if string(midBytes) != "older backup text\n" {
		t.Fatalf("mid-restore scratchpad = %q, want %q", string(midBytes), "older backup text\n")
	}

	// Undoing the interrupted restore puts the pre-restore Scratchpad back without deleting the set-aside copy.
	fc.Advance(time.Minute)
	if _, err := backup.UndoInterruptedRestore(backup.UndoOptions{
		DataDir: dataDir,
		Clock:   fc,
	}); err != nil {
		t.Fatalf("UndoInterruptedRestore: %v", err)
	}

	restoredBytes, err := os.ReadFile(alicePath)
	if err != nil {
		t.Fatalf("read undone alice scratchpad: %v", err)
	}
	if string(restoredBytes) != "newer pre-restore text\n" {
		t.Fatalf("undone alice scratchpad = %q, want %q", string(restoredBytes), "newer pre-restore text\n")
	}
	asideMatches, err := filepath.Glob(filepath.Join(dataDir, "scratchpads-interrupted-restore-*"))
	if err != nil || len(asideMatches) != 1 {
		t.Fatalf("expected 1 set-aside scratchpads directory, got %v (err=%v)", asideMatches, err)
	}
}
