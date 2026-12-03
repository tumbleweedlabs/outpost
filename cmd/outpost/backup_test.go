package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func seedBackupCLIDB(t *testing.T, dataDir string) int64 {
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
	if err := store.SetOperationalSetting(ctx, "instance.name", "CLI Backup Outpost"); err != nil {
		_ = store.Close()
		t.Fatalf("SetOperationalSetting: %v", err)
	}
	var ver int64
	if err := store.Reader().QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&ver); err != nil {
		_ = store.Close()
		t.Fatalf("query schema version: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("store.Close: %v", err)
	}
	return ver
}

func TestBackupCLIStoppedAndVerifyInProcess(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	cli := newTestCLI(t)
	wantSchema := seedBackupCLIDB(t, cli.DataDir)

	// Default backup creates outpost-backup-<timestamp>.tar.gz in <dataDir>/backups/manual/
	// and writes a CLI audit entry.
	res := cli.run("backup")
	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("outpost backup failed: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if !strings.Contains(res.Stdout, "Backup created:") || !strings.Contains(res.Stdout, fmt.Sprintf("Schema version: %d", wantSchema)) {
		t.Fatalf("unexpected backup stdout:\n%s", res.Stdout)
	}

	entries, err := backup.List(cli.DataDir, backup.KindManual)
	if err != nil {
		t.Fatalf("backup.List: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("manual backups = %d, want 1", len(entries))
	}
	archivePath := entries[0].Path
	if !strings.HasPrefix(entries[0].Name, "outpost-backup-") || !strings.HasSuffix(entries[0].Name, ".tar.gz") {
		t.Fatalf("unexpected archive name %q", entries[0].Name)
	}

	// Verify audit_logs recorded the command-line backup with "cli" as the actor.
	store, err := db.Open(ctx, db.OpenOptions{DataDir: cli.DataDir})
	if err != nil {
		t.Fatal(err)
	}
	var actorType, actorID, action, targetType, targetID, metaJSON string
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT actor_type, actor_id, action, target_type, target_id, metadata_json
		 FROM audit_logs WHERE action = ?`,
		backup.AuditActionBackupCreated,
	).Scan(&actorType, &actorID, &action, &targetType, &targetID, &metaJSON); err != nil {
		_ = store.Close()
		t.Fatalf("query cli backup audit entry: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if actorType != "cli" || actorID != "cli" || action != backup.AuditActionBackupCreated || targetType != "backup" || targetID != entries[0].Name {
		t.Fatalf("unexpected audit row: actor_type=%q actor_id=%q action=%q target_type=%q target_id=%q",
			actorType, actorID, action, targetType, targetID)
	}
	var meta map[string]any
	if err := json.Unmarshal([]byte(metaJSON), &meta); err != nil {
		t.Fatalf("invalid audit metadata_json %q: %v", metaJSON, err)
	}
	if meta["filename"] != entries[0].Name || meta["kind"] != string(backup.KindManual) {
		t.Fatalf("unexpected audit metadata: %+v", meta)
	}

	// Custom --output file and --json output.
	customOut := filepath.Join(t.TempDir(), "custom-backup.tar.gz")
	jsonRes := cli.run("backup", "--output", customOut, "--json")
	if jsonRes.ExitCode != 0 || jsonRes.Stderr != "" {
		t.Fatalf("outpost backup --output --json: exit=%d stderr=%q", jsonRes.ExitCode, jsonRes.Stderr)
	}
	var created map[string]any
	if err := json.Unmarshal([]byte(jsonRes.Stdout), &created); err != nil {
		t.Fatalf("decode backup json: %v\n%s", err, jsonRes.Stdout)
	}
	if created["path"] != customOut {
		t.Fatalf("json path = %v, want %q", created["path"], customOut)
	}

	// Custom --output directory writes canonical outpost-backup-<timestamp>.tar.gz inside it,
	// and --config resolves data.dir from outpost.toml.
	customDir := t.TempDir()
	tomlPath := filepath.Join(t.TempDir(), "outpost.toml")
	tomlContent := fmt.Sprintf("[data]\ndir = %q\n", cli.DataDir)
	if err := os.WriteFile(tomlPath, []byte(tomlContent), 0o600); err != nil {
		t.Fatal(err)
	}
	dirRes := cli.runWith(cliRunOptions{Env: map[string]string{"OUTPOST_DATA_DIR": ""}}, "backup", "--config", tomlPath, "--output", customDir, "--json")
	if dirRes.ExitCode != 0 || dirRes.Stderr != "" {
		t.Fatalf("outpost backup --config --output <dir>: exit=%d stderr=%q", dirRes.ExitCode, dirRes.Stderr)
	}
	var dirCreated struct {
		Path string `json:"path"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal([]byte(dirRes.Stdout), &dirCreated); err != nil {
		t.Fatalf("decode dir backup json: %v\n%s", err, dirRes.Stdout)
	}
	if filepath.Dir(dirCreated.Path) != customDir || !strings.HasPrefix(dirCreated.Name, "outpost-backup-") || !strings.HasSuffix(dirCreated.Name, ".tar.gz") {
		t.Fatalf("unexpected dir backup output: %+v", dirCreated)
	}

	// Copy archive out, delete the entire live DataDir, and prove `outpost backup verify`
	// never opens or creates a live database.
	standaloneArchive := filepath.Join(t.TempDir(), entries[0].Name)
	raw, err := os.ReadFile(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(standaloneArchive, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(cli.DataDir); err != nil {
		t.Fatal(err)
	}

	untouchedDir := filepath.Join(t.TempDir(), "must-not-be-created")
	verifyRes := cli.runWith(cliRunOptions{
		Env: map[string]string{"OUTPOST_DATA_DIR": untouchedDir},
	}, "backup", "verify", standaloneArchive)
	if verifyRes.ExitCode != 0 || verifyRes.Stderr != "" {
		t.Fatalf("outpost backup verify failed: exit=%d stdout=%q stderr=%q", verifyRes.ExitCode, verifyRes.Stdout, verifyRes.Stderr)
	}
	if !strings.Contains(verifyRes.Stdout, "Backup verified:") || !strings.Contains(verifyRes.Stdout, "Integrity check: ok") {
		t.Fatalf("unexpected verify stdout:\n%s", verifyRes.Stdout)
	}
	if _, err := os.Stat(untouchedDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("backup verify touched live data dir %s: stat=%v", untouchedDir, err)
	}

	// JSON verify output.
	verifyJSONRes := cli.runWith(cliRunOptions{
		Env: map[string]string{"OUTPOST_DATA_DIR": untouchedDir},
	}, "backup", "verify", "--json", standaloneArchive)
	if verifyJSONRes.ExitCode != 0 || verifyJSONRes.Stderr != "" {
		t.Fatalf("outpost backup verify --json: exit=%d stderr=%q", verifyJSONRes.ExitCode, verifyJSONRes.Stderr)
	}
	var verified map[string]any
	if err := json.Unmarshal([]byte(verifyJSONRes.Stdout), &verified); err != nil {
		t.Fatalf("decode verify json: %v\n%s", err, verifyJSONRes.Stdout)
	}
	if verified["verified"] != true || verified["integrity_check"] != "ok" {
		t.Fatalf("unexpected verify json: %+v", verified)
	}
}

func TestBackupCLILiveRunningInstanceWithLockAndConcurrentWrites(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	cli := newTestCLI(t)

	store, err := db.Open(ctx, db.OpenOptions{DataDir: cli.DataDir})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := store.SetOperationalSetting(ctx, "live.seed", "initial"); err != nil {
		t.Fatal(err)
	}

	// Hold the data-directory lock just like a running `outpost serve`.
	lock, err := db.LockDataDir(cli.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	started := make(chan struct{})
	stop := make(chan struct{})
	var writeErrs atomic.Int64
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		signaled := false
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			if err := store.SetOperationalSetting(ctx, fmt.Sprintf("cli.live.%d", i), fmt.Sprintf("val-%d", i)); err != nil {
				writeErrs.Add(1)
			}
			if !signaled {
				signaled = true
				close(started)
			}
			runtime.Gosched()
		}
	}()

	<-started
	res := cli.run("backup", "--json")
	close(stop)
	wg.Wait()

	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("outpost backup against running locked Instance: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if got := writeErrs.Load(); got != 0 {
		t.Fatalf("live writer hit %d errors during CLI backup", got)
	}

	var out struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal([]byte(res.Stdout), &out); err != nil {
		t.Fatalf("decode backup json: %v\n%s", err, res.Stdout)
	}
	verify := cli.run("backup", "verify", out.Path)
	if verify.ExitCode != 0 || verify.Stderr != "" {
		t.Fatalf("verify live backup failed: exit=%d stdout=%q stderr=%q", verify.ExitCode, verify.Stdout, verify.Stderr)
	}

	extracted := filepath.Join(t.TempDir(), "cli-live-snapshot.db")
	if _, err := backup.ExtractVerified(ctx, out.Path, extracted); err != nil {
		t.Fatalf("ExtractVerified CLI live backup: %v", err)
	}
	snapConn, err := sql.Open("sqlite", extracted)
	if err != nil {
		t.Fatal(err)
	}
	defer snapConn.Close()
	for _, want := range []struct{ key, val string }{
		{"live.seed", "initial"},
		{"cli.live.0", "val-0"},
	} {
		var got string
		if err := snapConn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = ?", want.key).Scan(&got); err != nil || got != want.val {
			t.Fatalf("CLI live snapshot %s = %q (%v), want %q", want.key, got, err, want.val)
		}
	}

	var auditCount int
	if err := store.Reader().QueryRowContext(ctx,
		"SELECT COUNT(*) FROM audit_logs WHERE actor_type = 'cli' AND actor_id = 'cli' AND action = ?",
		backup.AuditActionBackupCreated,
	).Scan(&auditCount); err != nil {
		t.Fatal(err)
	}
	if auditCount != 1 {
		t.Fatalf("cli backup audit count = %d, want 1", auditCount)
	}
}

func TestBackupCLIOlderSchemaWithoutMigrating(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	cli := newTestCLI(t)

	oldFS := testutil.MigrationsBefore(t, "contact_groups")
	oldVersion := testutil.MigrationVersionBefore(t, "contact_groups")

	store, err := db.Open(ctx, db.OpenOptions{
		DataDir:      cli.DataDir,
		MigrationsFS: oldFS,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	res := cli.run("backup", "--json")
	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("backup older schema: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
	var out struct {
		Path          string `json:"path"`
		SchemaVersion int64  `json:"schema_version"`
	}
	if err := json.Unmarshal([]byte(res.Stdout), &out); err != nil {
		t.Fatalf("decode json: %v\n%s", err, res.Stdout)
	}
	if out.SchemaVersion != oldVersion {
		t.Fatalf("backup schema_version = %d, want %d", out.SchemaVersion, oldVersion)
	}

	// Verify live database stayed at the older schema version.
	conn, err := sql.Open("sqlite", filepath.Join(cli.DataDir, "outpost.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var liveVersion int64
	if err := conn.QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&liveVersion); err != nil {
		t.Fatal(err)
	}
	if liveVersion != oldVersion {
		t.Fatalf("live database schema changed from %d to %d", oldVersion, liveVersion)
	}

	verify := cli.run("backup", "verify", out.Path)
	if verify.ExitCode != 0 || verify.Stderr != "" {
		t.Fatalf("verify older schema archive failed: exit=%d stdout=%q stderr=%q", verify.ExitCode, verify.Stdout, verify.Stderr)
	}
}

func TestBackupCLIVerifyFailuresAndValidation(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)

	// Help lines appear in top-level help and subcommand --help.
	if help := cli.run("help"); help.ExitCode != 0 || !strings.Contains(help.Stdout, "outpost backup") || !strings.Contains(help.Stdout, "outpost backup verify") {
		t.Fatalf("top-level help missing backup: exit=%d stdout=%q", help.ExitCode, help.Stdout)
	}
	if help := cli.run("backup", "--help"); help.ExitCode != 0 || !strings.Contains(help.Stderr, "outpost backup") {
		t.Fatalf("backup --help: exit=%d stderr=%q", help.ExitCode, help.Stderr)
	}
	if help := cli.run("backup", "verify", "--help"); help.ExitCode != 0 || !strings.Contains(help.Stderr, "outpost backup verify") {
		t.Fatalf("backup verify --help: exit=%d stderr=%q", help.ExitCode, help.Stderr)
	}

	// Running backup with no database fails cleanly and does not create outpost.db.
	noDB := cli.run("backup")
	if noDB.ExitCode != 1 || !strings.Contains(noDB.Stderr, "open source database") {
		t.Fatalf("backup missing db: exit=%d stderr=%q", noDB.ExitCode, noDB.Stderr)
	}
	if _, err := os.Stat(filepath.Join(cli.DataDir, "outpost.db")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("backup created empty outpost.db on missing db: stat=%v", err)
	}

	// Argument validation errors.
	if res := cli.run("backup", "unexpected-arg"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "unexpected positional argument") {
		t.Fatalf("backup extra arg: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if res := cli.run("backup", "verify"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "expected exactly one archive path") {
		t.Fatalf("backup verify no arg: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if res := cli.run("backup", "verify", "a.tar.gz", "b.tar.gz"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "expected exactly one archive path") {
		t.Fatalf("backup verify two args: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}

	// Create a valid archive, then check overwrite refusal and verify failure cases.
	seedBackupCLIDB(t, cli.DataDir)
	goodPath := filepath.Join(t.TempDir(), "good.tar.gz")
	if res := cli.run("backup", "--output", goodPath); res.ExitCode != 0 {
		t.Fatalf("seed good backup: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if res := cli.run("backup", "--output", goodPath); res.ExitCode != 1 || !strings.Contains(res.Stderr, "already exists") {
		t.Fatalf("backup over existing file: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if res := cli.run("backup", "--output", filepath.Join(cli.DataDir, "outpost.db")); res.ExitCode != 1 || !strings.Contains(res.Stderr, "refusing to write archive over database file") {
		t.Fatalf("backup over live db: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	goodBytes, err := os.ReadFile(goodPath)
	if err != nil {
		t.Fatal(err)
	}

	// Flipped byte.
	flippedPath := filepath.Join(t.TempDir(), "flipped.tar.gz")
	flipped := append([]byte(nil), goodBytes...)
	flipped[20] ^= 0x01
	if err := os.WriteFile(flippedPath, flipped, 0o600); err != nil {
		t.Fatal(err)
	}
	if res := cli.run("backup", "verify", flippedPath); res.ExitCode != 1 || !strings.Contains(res.Stderr, "invalid backup archive") {
		t.Fatalf("verify flipped byte: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}

	// Truncated archive.
	truncPath := filepath.Join(t.TempDir(), "truncated.tar.gz")
	if err := os.WriteFile(truncPath, goodBytes[:len(goodBytes)/2], 0o600); err != nil {
		t.Fatal(err)
	}
	if res := cli.run("backup", "verify", truncPath); res.ExitCode != 1 || !strings.Contains(res.Stderr, "invalid backup archive") {
		t.Fatalf("verify truncated archive: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}

	// Corrupt gzip.
	corruptPath := filepath.Join(t.TempDir(), "corrupt.tar.gz")
	if err := os.WriteFile(corruptPath, []byte("not-gzip"), 0o600); err != nil {
		t.Fatal(err)
	}
	if res := cli.run("backup", "verify", corruptPath); res.ExitCode != 1 || !strings.Contains(res.Stderr, "corrupt gzip") {
		t.Fatalf("verify corrupt gzip: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
}
