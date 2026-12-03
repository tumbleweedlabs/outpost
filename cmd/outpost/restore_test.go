package main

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
	"fmt"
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

func testMasterKey(t *testing.T, keyID string) string {
	t.Helper()
	raw := make([]byte, crypto.KeySize)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		t.Fatal(err)
	}
	return keyID + ":" + base64.StdEncoding.EncodeToString(raw)
}

func seedRestoreCLIDB(t *testing.T, dataDir, masterKey, instanceName string) {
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
	if err := store.SetOperationalSetting(ctx, "instance.name", instanceName); err != nil {
		_ = store.Close()
		t.Fatalf("SetOperationalSetting: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("store.Close: %v", err)
	}
}

func makeFutureSchemaArchive(t *testing.T, srcDBPath string, schemaVersion int64) string {
	t.Helper()
	ctx := t.Context()
	snapPath := filepath.Join(t.TempDir(), backup.ArchiveSnapshotName)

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

	archivePath := filepath.Join(t.TempDir(), "future.tar.gz")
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

func TestRestoreCLIRefusalsInProcess(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	masterKey := testMasterKey(t, "k1")
	wrongKey := testMasterKey(t, "k1")

	// Help and argument checks.
	helpCLI := newTestCLI(t)
	if help := helpCLI.run("help"); help.ExitCode != 0 || !strings.Contains(help.Stdout, "outpost restore") {
		t.Fatalf("top-level help missing restore: exit=%d stdout=%q", help.ExitCode, help.Stdout)
	}
	if help := helpCLI.run("restore", "--help"); help.ExitCode != 0 || !strings.Contains(help.Stderr, "outpost restore") {
		t.Fatalf("restore --help: exit=%d stderr=%q", help.ExitCode, help.Stderr)
	}
	if noArg := helpCLI.run("restore"); noArg.ExitCode != 1 || !strings.Contains(noArg.Stderr, "expected exactly one archive path") {
		t.Fatalf("restore without arg: exit=%d stderr=%q", noArg.ExitCode, noArg.Stderr)
	}
	if twoArgs := helpCLI.run("restore", "a.tar.gz", "b.tar.gz"); twoArgs.ExitCode != 1 || !strings.Contains(twoArgs.Stderr, "expected exactly one archive path") {
		t.Fatalf("restore with two args: exit=%d stderr=%q", twoArgs.ExitCode, twoArgs.Stderr)
	}

	// Build a valid backup archive with encrypted keys.
	srcCLI := newTestCLI(t)
	seedRestoreCLIDB(t, srcCLI.DataDir, masterKey, "Backup Snapshot")
	archivePath := filepath.Join(t.TempDir(), "snapshot.tar.gz")
	if bres := srcCLI.run("backup", "--output", archivePath); bres.ExitCode != 0 {
		t.Fatalf("seed backup failed: exit=%d stderr=%q", bres.ExitCode, bres.Stderr)
	}

	// Build a corrupt archive and a future-schema archive.
	goodBytes, err := os.ReadFile(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	corruptPath := filepath.Join(t.TempDir(), "corrupt.tar.gz")
	corrupt := append([]byte(nil), goodBytes...)
	// Corrupt both the compressed manifest stream and the gzip CRC32 trailer
	// (bytes len-8..len-4) so verification deterministically rejects the archive.
	corrupt[20] ^= 0x01
	corrupt[len(corrupt)-5] ^= 0xff
	if err := os.WriteFile(corruptPath, corrupt, 0o600); err != nil {
		t.Fatal(err)
	}
	maxSchema, err := backup.MaxKnownSchemaVersion(nil)
	if err != nil {
		t.Fatal(err)
	}
	futurePath := makeFutureSchemaArchive(t, filepath.Join(srcCLI.DataDir, "outpost.db"), maxSchema+1)

	assertUnchanged := func(t *testing.T, dir string) {
		t.Helper()
		present, err := backup.HasReconcileMarker(dir)
		if err != nil || present {
			t.Fatalf("refused restore created reconcile marker: (%v, %v)", present, err)
		}
		if copies, _ := filepath.Glob(filepath.Join(dir, "outpost-pre-restore-*")); len(copies) != 0 {
			t.Fatalf("refused restore created safety copy: %v", copies)
		}
		conn, err := sql.Open("sqlite", filepath.Join(dir, "outpost.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		var got string
		if err := conn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&got); err != nil || got != "Current Live" {
			t.Fatalf("current DB changed after refusal: got=%q err=%v", got, err)
		}
	}

	// Seed one template target DB so refusal subtests copy bytes instead of
	// running all migrations repeatedly.
	liveTemplateDir := t.TempDir()
	seedRestoreCLIDB(t, liveTemplateDir, masterKey, "Current Live")
	liveTemplateBytes, err := os.ReadFile(filepath.Join(liveTemplateDir, "outpost.db"))
	if err != nil {
		t.Fatal(err)
	}
	copyLiveTemplate := func(t *testing.T, dir string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, "outpost.db"), liveTemplateBytes, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Held data-directory lock (taken by the test itself, as serve would).
	t.Run("lock held", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		cli.Env["OUTPOST_MASTER_KEY"] = masterKey
		copyLiveTemplate(t, cli.DataDir)

		lock, err := db.LockDataDir(cli.DataDir)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Close()

		res := cli.run("restore", archivePath)
		if res.ExitCode != 1 || !strings.Contains(res.Stderr, "in use") {
			t.Fatalf("restore with held lock: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
		}
		assertUnchanged(t, cli.DataDir)
	})

	// 2. Corrupt archive.
	t.Run("corrupt archive", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		cli.Env["OUTPOST_MASTER_KEY"] = masterKey
		copyLiveTemplate(t, cli.DataDir)

		res := cli.run("restore", corruptPath)
		if res.ExitCode != 1 || (!strings.Contains(res.Stderr, "invalid backup archive") && !strings.Contains(res.Stderr, "checksum mismatch")) {
			t.Fatalf("restore corrupt archive: exit=%d stderr=%q", res.ExitCode, res.Stderr)
		}
		assertUnchanged(t, cli.DataDir)
	})

	// 3. Schema newer than this binary knows.
	t.Run("newer schema", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		cli.Env["OUTPOST_MASTER_KEY"] = masterKey
		copyLiveTemplate(t, cli.DataDir)

		res := cli.run("restore", futurePath)
		if res.ExitCode != 1 || !strings.Contains(res.Stderr, "newer than this") {
			t.Fatalf("restore newer schema: exit=%d stderr=%q", res.ExitCode, res.Stderr)
		}
		assertUnchanged(t, cli.DataDir)
	})

	// 4. Wrong Master Key stops with actionable guidance.
	t.Run("wrong master key", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		cli.Env["OUTPOST_MASTER_KEY"] = wrongKey
		copyLiveTemplate(t, cli.DataDir)

		res := cli.run("restore", archivePath)
		if res.ExitCode != 1 ||
			!strings.Contains(res.Stderr, "master key mismatch") ||
			!strings.Contains(res.Stderr, "OUTPOST_MASTER_KEY") ||
			!strings.Contains(res.Stderr, "outpost keys reset-unreadable") {
			t.Fatalf("restore wrong master key: exit=%d stderr=%q", res.ExitCode, res.Stderr)
		}
		assertUnchanged(t, cli.DataDir)
	})

	// 5. Missing Master Key stops with actionable guidance.
	t.Run("missing master key", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		copyLiveTemplate(t, cli.DataDir)

		res := cli.run("restore", archivePath)
		if res.ExitCode != 1 ||
			!strings.Contains(res.Stderr, "master key missing") ||
			!strings.Contains(res.Stderr, "outpost keys reset-unreadable") {
			t.Fatalf("restore missing master key: exit=%d stderr=%q", res.ExitCode, res.Stderr)
		}
		assertUnchanged(t, cli.DataDir)
	})
}

func TestRestoreCLISafetyCopyMarkerAuditJSONAndConfig(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	masterKey := testMasterKey(t, "k1")

	// Seed source DB and take a backup archive.
	srcCLI := newTestCLI(t)
	seedRestoreCLIDB(t, srcCLI.DataDir, masterKey, "Restored Name")
	archivePath := filepath.Join(t.TempDir(), "backup.tar.gz")
	if bres := srcCLI.run("backup", "--output", archivePath); bres.ExitCode != 0 {
		t.Fatalf("seed backup: exit=%d stderr=%q", bres.ExitCode, bres.Stderr)
	}

	// Prepare target DB with a different setting value and an uncheckpointed WAL file.
	targetCLI := newTestCLI(t)
	targetCLI.Env["OUTPOST_MASTER_KEY"] = masterKey
	seedRestoreCLIDB(t, targetCLI.DataDir, masterKey, "Pre-Restore Name")
	dbPath := filepath.Join(targetCLI.DataDir, "outpost.db")

	// Write a -wal sidecar alongside outpost.db to ensure CLI restore moves it aside.
	store, err := db.Open(ctx, db.OpenOptions{DataDir: targetCLI.DataDir})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Writer().ExecContext(ctx, "PRAGMA wal_autocheckpoint = 0;"); err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	if err := store.SetOperationalSetting(ctx, "pre.restore.wal", "yes"); err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	walCopy, err := os.ReadFile(dbPath + "-wal")
	if err != nil || len(walCopy) == 0 {
		_ = store.Close()
		t.Fatalf("read -wal: len=%d err=%v", len(walCopy), err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dbPath + "-wal"); errors.Is(err, os.ErrNotExist) {
		if err := os.WriteFile(dbPath+"-wal", walCopy, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Run `outpost restore <archive>` with human-readable output.
	res := targetCLI.run("restore", archivePath)
	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("outpost restore failed: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if !strings.Contains(res.Stdout, "Backup restored:") ||
		!strings.Contains(res.Stdout, "Safety copy:") ||
		!strings.Contains(res.Stdout, "Reconcile marker:") {
		t.Fatalf("unexpected restore stdout:\n%s", res.Stdout)
	}

	// Safety copy exists and holds the pre-restore DB + WAL.
	copies, err := filepath.Glob(filepath.Join(targetCLI.DataDir, "outpost-pre-restore-*.db"))
	if err != nil || len(copies) != 1 {
		t.Fatalf("safety copies = %v (%v), want 1", copies, err)
	}
	if _, err := os.Stat(copies[0] + "-wal"); err != nil {
		t.Fatalf("safety copy missing -wal sidecar: %v", err)
	}
	safetyConn, err := sql.Open("sqlite", copies[0])
	if err != nil {
		t.Fatal(err)
	}
	var oldName string
	if err := safetyConn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&oldName); err != nil || oldName != "Pre-Restore Name" {
		_ = safetyConn.Close()
		t.Fatalf("safety copy instance.name = %q (%v), want Pre-Restore Name", oldName, err)
	}
	_ = safetyConn.Close()

	// Reconcile marker is present.
	present, err := backup.HasReconcileMarker(targetCLI.DataDir)
	if err != nil || !present {
		t.Fatalf("reconcile marker missing after CLI restore: (%v, %v)", present, err)
	}

	// Restored DB has backup data and CLI audit entry.
	restoredConn, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	var newName string
	if err := restoredConn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&newName); err != nil || newName != "Restored Name" {
		_ = restoredConn.Close()
		t.Fatalf("restored instance.name = %q (%v), want Restored Name", newName, err)
	}
	var actorType, actorID, action string
	if err := restoredConn.QueryRowContext(ctx,
		"SELECT actor_type, actor_id, action FROM audit_logs WHERE action = ?",
		backup.AuditActionBackupRestored,
	).Scan(&actorType, &actorID, &action); err != nil {
		_ = restoredConn.Close()
		t.Fatalf("query cli restore audit entry: %v", err)
	}
	_ = restoredConn.Close()
	if actorType != "cli" || actorID != "cli" || action != backup.AuditActionBackupRestored {
		t.Fatalf("unexpected audit row: actor=%s/%s action=%s", actorType, actorID, action)
	}

	// Verify --config and --json flags against a fresh directory.
	jsonDataDir := filepath.Join(t.TempDir(), "from-toml")
	tomlPath := filepath.Join(t.TempDir(), "outpost.toml")
	tomlContent := fmt.Sprintf("[data]\ndir = %q\n", jsonDataDir)
	if err := os.WriteFile(tomlPath, []byte(tomlContent), 0o600); err != nil {
		t.Fatal(err)
	}
	jsonCLI := newTestCLIWithDir(t, t.TempDir())
	jsonRes := jsonCLI.runWith(cliRunOptions{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":   "",
			"OUTPOST_MASTER_KEY": masterKey,
		},
	}, "restore", "--config", tomlPath, "--json", archivePath)
	if jsonRes.ExitCode != 0 || jsonRes.Stderr != "" {
		t.Fatalf("restore --config --json failed: exit=%d stdout=%q stderr=%q", jsonRes.ExitCode, jsonRes.Stdout, jsonRes.Stderr)
	}
	var decoded map[string]any
	if err := json.Unmarshal([]byte(jsonRes.Stdout), &decoded); err != nil {
		t.Fatalf("decode restore JSON: %v\n%s", err, jsonRes.Stdout)
	}
	if decoded["database"] != filepath.Join(jsonDataDir, "outpost.db") || decoded["audit_recorded"] != true {
		t.Fatalf("unexpected restore JSON: %+v", decoded)
	}
	if _, hasSafety := decoded["safety_copy"]; hasSafety {
		t.Fatalf("expected safety_copy omitted for fresh directory, got %+v", decoded)
	}
}

func TestRestoreCLIOlderSchemaDoesNotMigrate(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	masterKey := testMasterKey(t, "k1")
	oldFS := testutil.MigrationsBefore(t, "contact_groups")
	oldVersion := testutil.MigrationVersionBefore(t, "contact_groups")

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
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	created, err := backup.Create(ctx, backup.CreateOptions{DataDir: srcDir, Kind: backup.KindManual})
	if err != nil {
		t.Fatal(err)
	}

	targetCLI := newTestCLI(t)
	targetCLI.Env["OUTPOST_MASTER_KEY"] = masterKey
	res := targetCLI.run("restore", "--json", created.Entry.Path)
	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("restore older schema CLI failed: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}

	conn, err := sql.Open("sqlite", filepath.Join(targetCLI.DataDir, "outpost.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var gotVer int64
	if err := conn.QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&gotVer); err != nil {
		t.Fatal(err)
	}
	if gotVer != oldVersion {
		t.Fatalf("restored schema version = %d, want %d", gotVer, oldVersion)
	}
}

func TestRestoreUndoPutsTheSafetyCopyBack(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)

	if res := cli.run("restore", "--undo"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "no interrupted restore") {
		t.Fatalf("undo with nothing to undo: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if res := cli.run("restore", "--undo", "a.tar.gz"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "--undo takes no archive") {
		t.Fatalf("undo with an archive: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}

	// The restore stopped after moving the database aside: no outpost.db.
	safety := filepath.Join(cli.DataDir, "outpost-pre-restore-20261203T090000Z.db")
	if err := os.WriteFile(safety, []byte("database from before the restore"), 0o600); err != nil {
		t.Fatal(err)
	}
	intent, err := json.Marshal(backup.RestoreIntent{ArchivePath: "/backups/a.tar.gz", SafetyCopyPath: safety})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(backup.RestoreIntentPath(cli.DataDir), intent, 0o600); err != nil {
		t.Fatal(err)
	}

	res := cli.run("restore", "--undo")
	if res.ExitCode != 0 {
		t.Fatalf("restore --undo: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if !strings.Contains(res.Stdout, safety) {
		t.Fatalf("undo output %q does not name the safety copy", res.Stdout)
	}
	got, err := os.ReadFile(filepath.Join(cli.DataDir, "outpost.db"))
	if err != nil || string(got) != "database from before the restore" {
		t.Fatalf("outpost.db after undo = %q (%v)", got, err)
	}
	if err := backup.CheckNoInterruptedRestore(cli.DataDir); err != nil {
		t.Fatalf("restore record still present after undo: %v", err)
	}
}
