package backup_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func seedMigratedDB(t *testing.T, dataDir string, clk clock.Clock) int64 {
	t.Helper()
	ctx := t.Context()
	dbtest.SeedMigratedDB(t, dataDir)
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: clk})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := store.SetOperationalSetting(ctx, "instance.name", "Backup Test Outpost"); err != nil {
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

func TestCreateVerifyAndExtract(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	now := time.Date(2026, 12, 2, 15, 4, 5, 0, time.UTC)
	fc := clock.NewFake(now)
	wantSchema := seedMigratedDB(t, dataDir, fc)

	// Populate files that must NEVER be included in a database backup archive.
	for rel, content := range map[string]string{
		"master.key":                     "secret-master-key-material",
		"storage/users/alice/secret.txt": "private drive file",
		"mail/msg-1.eml":                 "cached mail body",
		"cache/previews/thumb.webp":      "cached preview",
	} {
		p := filepath.Join(dataDir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	res, err := backup.Create(ctx, backup.CreateOptions{
		DataDir:        dataDir,
		Kind:           backup.KindManual,
		Clock:          fc,
		OutpostVersion: "1.0.0-test",
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	wantName := "outpost-backup-20261202T150405Z.tar.gz"
	if res.Entry.Name != wantName {
		t.Fatalf("Name = %q, want %q", res.Entry.Name, wantName)
	}
	if res.Entry.Kind != backup.KindManual {
		t.Fatalf("Kind = %q, want %q", res.Entry.Kind, backup.KindManual)
	}
	if res.Manifest.FormatVersion != backup.FormatVersion {
		t.Fatalf("FormatVersion = %d, want %d", res.Manifest.FormatVersion, backup.FormatVersion)
	}
	if res.Manifest.OutpostVersion != "1.0.0-test" {
		t.Fatalf("OutpostVersion = %q, want 1.0.0-test", res.Manifest.OutpostVersion)
	}
	if res.Manifest.SchemaVersion != wantSchema {
		t.Fatalf("SchemaVersion = %d, want %d", res.Manifest.SchemaVersion, wantSchema)
	}
	if !res.Manifest.CreatedAt.Equal(now) {
		t.Fatalf("CreatedAt = %v, want %v", res.Manifest.CreatedAt, now)
	}
	if res.Manifest.DatabaseFile != backup.ArchiveSnapshotName {
		t.Fatalf("DatabaseFile = %q, want %q", res.Manifest.DatabaseFile, backup.ArchiveSnapshotName)
	}
	if len(res.Manifest.DatabaseSHA256) != 64 {
		t.Fatalf("DatabaseSHA256 len = %d, want 64", len(res.Manifest.DatabaseSHA256))
	}

	// Confirm the archive contains strictly manifest.json and outpost.db (nothing else).
	names := listTarEntries(t, res.Entry.Path)
	if len(names) != 2 || names[0] != backup.ArchiveManifestName || names[1] != backup.ArchiveSnapshotName {
		t.Fatalf("archive entries = %v, want [%s %s]", names, backup.ArchiveManifestName, backup.ArchiveSnapshotName)
	}

	// Verify succeeds even when the entire live data directory has been removed.
	copiedArchive := filepath.Join(t.TempDir(), wantName)
	copyFile(t, res.Entry.Path, copiedArchive)
	if err := os.RemoveAll(dataDir); err != nil {
		t.Fatal(err)
	}

	verified, err := backup.Verify(ctx, copiedArchive)
	if err != nil {
		t.Fatalf("Verify without live DB: %v", err)
	}
	if verified != res.Manifest {
		t.Fatalf("verified manifest = %+v, want %+v", verified, res.Manifest)
	}

	// ExtractVerified produces a readable SQLite snapshot with the original row.
	extracted := filepath.Join(t.TempDir(), "restored.db")
	extManifest, err := backup.ExtractVerified(ctx, copiedArchive, extracted)
	if err != nil {
		t.Fatalf("ExtractVerified: %v", err)
	}
	if extManifest != res.Manifest {
		t.Fatalf("extracted manifest = %+v, want %+v", extManifest, res.Manifest)
	}
	conn, err := sql.Open("sqlite", extracted)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var instanceName string
	if err := conn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&instanceName); err != nil {
		t.Fatalf("read restored row: %v", err)
	}
	if instanceName != "Backup Test Outpost" {
		t.Fatalf("restored instance.name = %q, want Backup Test Outpost", instanceName)
	}

	// ExtractVerified must refuse when a sibling -wal or -shm file exists next to destDBPath.
	for _, suffix := range []string{"-wal", "-shm"} {
		targetDir := t.TempDir()
		targetDB := filepath.Join(targetDir, "outpost.db")
		if err := os.WriteFile(targetDB+suffix, []byte("stale-sidecar"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := backup.ExtractVerified(ctx, copiedArchive, targetDB); !errors.Is(err, backup.ErrDestinationHasSidecars) {
			t.Fatalf("ExtractVerified with %s sidecar: err=%v, want %v", suffix, err, backup.ErrDestinationHasSidecars)
		}
		if _, statErr := os.Stat(targetDB); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("ExtractVerified created %s despite %s sidecar: stat=%v", targetDB, suffix, statErr)
		}
	}
}

func TestCreateRefusesOverwriteAndLiveDatabaseOutputPath(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 2, 15, 30, 0, 0, time.UTC))
	seedMigratedDB(t, dataDir, fc)

	// Refuses to overwrite an existing output file and leaves its contents intact.
	existing := filepath.Join(t.TempDir(), "existing.tar.gz")
	if err := os.WriteFile(existing, []byte("keep-me"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := backup.Create(ctx, backup.CreateOptions{
		DataDir:    dataDir,
		OutputPath: existing,
		Clock:      fc,
	}); !errors.Is(err, os.ErrExist) {
		t.Fatalf("Create over existing file: err=%v, want os.ErrExist", err)
	}
	got, err := os.ReadFile(existing)
	if err != nil || string(got) != "keep-me" {
		t.Fatalf("existing file was modified: %q (%v)", string(got), err)
	}

	// Refuses writing over the live source database or its -wal/-shm sidecars.
	liveDB := filepath.Join(dataDir, "outpost.db")
	for _, forbidden := range []string{liveDB, liveDB + "-wal", liveDB + "-shm"} {
		if _, err := backup.Create(ctx, backup.CreateOptions{
			DataDir:    dataDir,
			OutputPath: forbidden,
			Clock:      fc,
		}); err == nil || !strings.Contains(err.Error(), "refusing to write archive over database file") {
			t.Fatalf("Create over %s: err=%v, want refusal", forbidden, err)
		}
	}
}

func TestCreateLiveInstanceWithLockAndConcurrentWrites(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 2, 16, 0, 0, 0, time.UTC))

	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir, Clock: fc})
	if err := store.SetOperationalSetting(ctx, "pre.backup", "present"); err != nil {
		t.Fatal(err)
	}

	// Hold the data-directory lock just like `outpost serve`.
	lock, err := db.LockDataDir(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	started := make(chan struct{})
	stop := make(chan struct{})
	var writeErrs atomic.Int64
	var writes atomic.Int64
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
			if err := store.SetOperationalSetting(ctx, fmt.Sprintf("live.row.%d", i), fmt.Sprintf("v-%d", i)); err != nil {
				writeErrs.Add(1)
			} else {
				writes.Add(1)
			}
			if !signaled {
				signaled = true
				close(started)
			}
			runtime.Gosched()
		}
	}()

	// Wait until the live writer has actually committed at least one row.
	<-started

	res, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: dataDir,
		Kind:    backup.KindScheduled,
		Clock:   fc,
	})
	close(stop)
	wg.Wait()

	if err != nil {
		t.Fatalf("Create while live writer held lock: %v", err)
	}
	if got := writeErrs.Load(); got != 0 {
		t.Fatalf("live writer encountered %d errors during backup", got)
	}
	if writes.Load() == 0 {
		t.Fatal("expected live writer to commit rows")
	}

	extracted := filepath.Join(t.TempDir(), "live-snapshot.db")
	if _, err := backup.ExtractVerified(ctx, res.Entry.Path, extracted); err != nil {
		t.Fatalf("ExtractVerified live backup: %v", err)
	}
	snapConn, err := sql.Open("sqlite", extracted)
	if err != nil {
		t.Fatal(err)
	}
	defer snapConn.Close()
	for _, want := range []struct{ key, val string }{
		{"pre.backup", "present"},
		{"live.row.0", "v-0"},
	} {
		var got string
		if err := snapConn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = ?", want.key).Scan(&got); err != nil || got != want.val {
			t.Fatalf("snapshot %s = %q (%v), want %q", want.key, got, err, want.val)
		}
	}

	recorded, err := backup.RecordCLIAudit(ctx, store.DBPath(), fc, res)
	if err != nil || !recorded {
		t.Fatalf("RecordCLIAudit while live store open: recorded=%v err=%v", recorded, err)
	}

	var count int
	if err := store.Reader().QueryRowContext(ctx,
		"SELECT COUNT(*) FROM audit_logs WHERE actor_type = 'cli' AND actor_id = 'cli' AND action = ?",
		backup.AuditActionBackupCreated,
	).Scan(&count); err != nil {
		t.Fatalf("query audit_logs: %v", err)
	}
	if count != 1 {
		t.Fatalf("cli backup audit count = %d, want 1", count)
	}
}

func TestCreateSnapshotsOlderSchemaWithoutMigrating(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 2, 17, 0, 0, 0, time.UTC))

	oldFS := testutil.MigrationsBefore(t, "contact_groups")
	oldVersion := testutil.MigrationVersionBefore(t, "contact_groups")

	store, err := db.Open(ctx, db.OpenOptions{
		DataDir:      dataDir,
		MigrationsFS: oldFS,
		Clock:        fc,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	if err := store.SetOperationalSetting(ctx, "instance.name", "Legacy Instance"); err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	preMigBefore, err := backup.List(dataDir, backup.KindPreMigration)
	if err != nil {
		t.Fatal(err)
	}

	res, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: dataDir,
		Kind:    backup.KindManual,
		Clock:   fc,
	})
	if err != nil {
		t.Fatalf("Create on older schema: %v", err)
	}
	if res.Manifest.SchemaVersion != oldVersion {
		t.Fatalf("manifest SchemaVersion = %d, want %d", res.Manifest.SchemaVersion, oldVersion)
	}
	if _, err := backup.Verify(ctx, res.Entry.Path); err != nil {
		t.Fatalf("Verify older-schema archive: %v", err)
	}

	// Confirm the live database was NOT migrated and no new pre-migration copy was created.
	conn, err := sql.Open("sqlite", filepath.Join(dataDir, "outpost.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var liveVersion int64
	if err := conn.QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&liveVersion); err != nil {
		t.Fatal(err)
	}
	if liveVersion != oldVersion {
		t.Fatalf("live DB was migrated from %d to %d", oldVersion, liveVersion)
	}
	preMigAfter, err := backup.List(dataDir, backup.KindPreMigration)
	if err != nil {
		t.Fatal(err)
	}
	if len(preMigAfter) != len(preMigBefore) {
		t.Fatalf("pre-migration count changed from %d to %d", len(preMigBefore), len(preMigAfter))
	}

	// Pre-audit schema (migration 00001 only, no audit_logs table) also snapshots
	// and handles RecordCLIAudit without error or migration.
	v1Dir := t.TempDir()
	v1FS := testutil.MigrationsBefore(t, "crypto_jobs_sync_audit")
	v1Ver := testutil.MigrationVersionBefore(t, "crypto_jobs_sync_audit")
	v1Store, err := db.Open(ctx, db.OpenOptions{DataDir: v1Dir, MigrationsFS: v1FS, Clock: fc})
	if err != nil {
		t.Fatal(err)
	}
	if err := v1Store.Migrate(ctx); err != nil {
		_ = v1Store.Close()
		t.Fatal(err)
	}
	if err := v1Store.Close(); err != nil {
		t.Fatal(err)
	}
	v1Res, err := backup.Create(ctx, backup.CreateOptions{DataDir: v1Dir, Kind: backup.KindManual, Clock: fc})
	if err != nil {
		t.Fatalf("Create on v1 schema: %v", err)
	}
	if v1Res.Manifest.SchemaVersion != v1Ver {
		t.Fatalf("v1 SchemaVersion = %d, want %d", v1Res.Manifest.SchemaVersion, v1Ver)
	}
	if recorded, err := backup.RecordCLIAudit(ctx, filepath.Join(v1Dir, "outpost.db"), fc, v1Res); err != nil || recorded {
		t.Fatalf("RecordCLIAudit on pre-audit schema: recorded=%v err=%v, want (false, nil)", recorded, err)
	}
}

func TestPreMigrationFormatContractWithDBStore(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	t1 := time.Date(2026, 12, 2, 10, 0, 0, 123456000, time.UTC)
	t2 := t1.Add(time.Hour)
	fc := clock.NewFake(t1)

	oldFS := testutil.MigrationsBefore(t, "contact_groups")
	oldVersion := testutil.MigrationVersionBefore(t, "contact_groups")

	store1, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, MigrationsFS: oldFS, Clock: fc})
	if err != nil {
		t.Fatal(err)
	}
	wantDir, err := backup.KindDir(dataDir, backup.KindPreMigration)
	if err != nil {
		_ = store1.Close()
		t.Fatal(err)
	}
	if store1.PreMigrationBackupDir() != wantDir {
		_ = store1.Close()
		t.Fatalf("db.Store.PreMigrationBackupDir() = %q, want %q", store1.PreMigrationBackupDir(), wantDir)
	}
	if err := store1.Migrate(ctx); err != nil {
		_ = store1.Close()
		t.Fatal(err)
	}
	if err := store1.Close(); err != nil {
		t.Fatal(err)
	}

	// Upgrade to full migrations at t2; this creates a second pre-migration snapshot from oldVersion.
	fc.Set(t2)
	store2, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: fc})
	if err != nil {
		t.Fatal(err)
	}
	if err := store2.Migrate(ctx); err != nil {
		_ = store2.Close()
		t.Fatal(err)
	}
	if err := store2.Close(); err != nil {
		t.Fatal(err)
	}

	entries, err := backup.List(dataDir, backup.KindPreMigration)
	if err != nil {
		t.Fatalf("List(pre-migration): %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("List(pre-migration) len = %d, want 2: %+v", len(entries), entries)
	}
	if entries[0].SchemaVersion != oldVersion || !entries[0].CreatedAt.Equal(t2) {
		t.Fatalf("newest pre-migration entry = %+v, want schema=%d created=%v", entries[0], oldVersion, t2)
	}
	if entries[1].SchemaVersion != 0 || !entries[1].CreatedAt.Equal(t1) {
		t.Fatalf("initial pre-migration entry = %+v, want schema=0 created=%v", entries[1], t1)
	}
}

func TestVerifyRejectsArchiveEdgeCases(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	now := time.Date(2026, 12, 2, 18, 0, 0, 0, time.UTC)
	fc := clock.NewFake(now)
	schemaVer := seedMigratedDB(t, dataDir, fc)

	good, err := backup.Create(ctx, backup.CreateOptions{
		DataDir:        dataDir,
		Kind:           backup.KindManual,
		Clock:          fc,
		OutpostVersion: "1.0.0-test",
	})
	if err != nil {
		t.Fatal(err)
	}
	goodBytes, err := os.ReadFile(good.Entry.Path)
	if err != nil {
		t.Fatal(err)
	}
	validSnapshotBytes := extractRawEntry(t, good.Entry.Path, backup.ArchiveSnapshotName)

	makeManifest := func(dbBytes []byte, mutate func(*backup.Manifest)) []byte {
		sum := sha256.Sum256(dbBytes)
		m := backup.Manifest{
			FormatVersion:  backup.FormatVersion,
			OutpostVersion: "1.0.0-test",
			SchemaVersion:  schemaVer,
			CreatedAt:      now,
			DatabaseFile:   backup.ArchiveSnapshotName,
			DatabaseSize:   int64(len(dbBytes)),
			DatabaseSHA256: hex.EncodeToString(sum[:]),
		}
		if mutate != nil {
			mutate(&m)
		}
		b, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}

	type rawTarEntry struct {
		hdr  tar.Header
		body []byte
	}
	writeTarGz := func(name string, entries ...rawTarEntry) string {
		t.Helper()
		p := filepath.Join(t.TempDir(), name)
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gz)
		for _, e := range entries {
			h := e.hdr
			if h.Typeflag == 0 {
				h.Typeflag = tar.TypeReg
			}
			if h.Typeflag == tar.TypeReg && h.Size == 0 {
				h.Size = int64(len(e.body))
			}
			if h.Mode == 0 {
				h.Mode = 0o600
			}
			if err := tw.WriteHeader(&h); err != nil {
				t.Fatal(err)
			}
			if len(e.body) > 0 {
				if _, err := tw.Write(e.body); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := tw.Close(); err != nil {
			t.Fatal(err)
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, buf.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	regEntry := func(name string, body []byte) rawTarEntry {
		return rawTarEntry{
			hdr:  tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0o600, Size: int64(len(body)), ModTime: now},
			body: body,
		}
	}

	// Build a corrupted SQLite file whose SHA-256 matches the manifest so we prove
	// Verify reaches SQLite's PRAGMA integrity_check and fails there.
	corruptSQLite := append([]byte(nil), validSnapshotBytes...)
	if len(corruptSQLite) < 4096 {
		t.Fatalf("unexpectedly small sqlite snapshot: %d bytes", len(corruptSQLite))
	}
	// Corrupt active sqlite_master cell bytes near the end of page 1 (b-tree cells
	// grow downward from offset 4095) so SQLite PRAGMA integrity_check detects it.
	for i := 3800; i < 4096; i++ {
		corruptSQLite[i] ^= 0xFF
	}

	// Build a snapshot with one flipped byte against the original manifest SHA-256.
	flippedSnapshot := append([]byte(nil), validSnapshotBytes...)
	flippedSnapshot[len(flippedSnapshot)/2] ^= 0x01

	cases := []struct {
		name    string
		build   func() string
		wantErr error
	}{
		{
			name: "flipped byte in gzip payload",
			build: func() string {
				mutated := append([]byte(nil), goodBytes...)
				// Flip a bit in the compressed payload right after the 10-byte gzip header
				// (inside the compressed manifest.json entry, avoiding runs of identical zeros
				// where an LZ77 distance bit flip can still decompress to identical bytes).
				mutated[20] ^= 0x01
				p := filepath.Join(t.TempDir(), "flipped.tar.gz")
				if err := os.WriteFile(p, mutated, 0o600); err != nil {
					t.Fatal(err)
				}
				return p
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "flipped byte in gzip trailer",
			build: func() string {
				mutated := append([]byte(nil), goodBytes...)
				mutated[len(mutated)-1] ^= 0x01
				p := filepath.Join(t.TempDir(), "flipped-trailer.tar.gz")
				if err := os.WriteFile(p, mutated, 0o600); err != nil {
					t.Fatal(err)
				}
				return p
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "truncated archive halfway",
			build: func() string {
				p := filepath.Join(t.TempDir(), "truncated.tar.gz")
				if err := os.WriteFile(p, goodBytes[:len(goodBytes)/2], 0o600); err != nil {
					t.Fatal(err)
				}
				return p
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "empty file",
			build: func() string {
				p := filepath.Join(t.TempDir(), "empty.tar.gz")
				if err := os.WriteFile(p, nil, 0o600); err != nil {
					t.Fatal(err)
				}
				return p
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "corrupt gzip magic",
			build: func() string {
				p := filepath.Join(t.TempDir(), "not-gzip.tar.gz")
				if err := os.WriteFile(p, []byte("not a gzip archive at all"), 0o600); err != nil {
					t.Fatal(err)
				}
				return p
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "trailing garbage after valid gzip stream",
			build: func() string {
				mutated := append(append([]byte(nil), goodBytes...), []byte("junk")...)
				p := filepath.Join(t.TempDir(), "trailing.tar.gz")
				if err := os.WriteFile(p, mutated, 0o600); err != nil {
					t.Fatal(err)
				}
				return p
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "excessive trailing padding inside gzip stream",
			build: func() string {
				gzr, err := gzip.NewReader(bytes.NewReader(goodBytes))
				if err != nil {
					t.Fatal(err)
				}
				tarBytes, err := io.ReadAll(io.LimitReader(gzr, 64<<20))
				if err != nil {
					t.Fatal(err)
				}
				_ = gzr.Close()
				var buf bytes.Buffer
				gzw := gzip.NewWriter(&buf)
				if _, err := gzw.Write(tarBytes); err != nil {
					t.Fatal(err)
				}
				if _, err := gzw.Write(make([]byte, 128<<10)); err != nil {
					t.Fatal(err)
				}
				if err := gzw.Close(); err != nil {
					t.Fatal(err)
				}
				p := filepath.Join(t.TempDir(), "padded.tar.gz")
				if err := os.WriteFile(p, buf.Bytes(), 0o600); err != nil {
					t.Fatal(err)
				}
				return p
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "checksum mismatch inside valid gzip and tar",
			build: func() string {
				return writeTarGz("bad-sha.tar.gz",
					regEntry(backup.ArchiveManifestName, makeManifest(validSnapshotBytes, nil)),
					regEntry(backup.ArchiveSnapshotName, flippedSnapshot),
				)
			},
			wantErr: backup.ErrChecksumMismatch,
		},
		{
			name: "corrupt sqlite bytes with matching manifest checksum",
			build: func() string {
				return writeTarGz("corrupt-db.tar.gz",
					regEntry(backup.ArchiveManifestName, makeManifest(corruptSQLite, nil)),
					regEntry(backup.ArchiveSnapshotName, corruptSQLite),
				)
			},
			wantErr: backup.ErrIntegrityCheckFailed,
		},
		{
			name: "non-sqlite payload with matching manifest checksum",
			build: func() string {
				junk := []byte("definitely not a sqlite database file")
				return writeTarGz("not-sqlite.tar.gz",
					regEntry(backup.ArchiveManifestName, makeManifest(junk, nil)),
					regEntry(backup.ArchiveSnapshotName, junk),
				)
			},
			wantErr: backup.ErrIntegrityCheckFailed,
		},
		{
			name: "path traversal parent segment",
			build: func() string {
				return writeTarGz("traversal.tar.gz",
					regEntry("../escape.db", validSnapshotBytes),
				)
			},
			wantErr: backup.ErrUnsafeArchivePath,
		},
		{
			name: "path traversal nested parent escape",
			build: func() string {
				return writeTarGz("nested-traversal.tar.gz",
					regEntry("sub/../../escape.db", validSnapshotBytes),
				)
			},
			wantErr: backup.ErrUnsafeArchivePath,
		},
		{
			name: "absolute path entry",
			build: func() string {
				return writeTarGz("abs-path.tar.gz",
					regEntry("/etc/passwd", []byte("root:x:0:0")),
				)
			},
			wantErr: backup.ErrUnsafeArchivePath,
		},
		{
			name: "backslash traversal entry",
			build: func() string {
				return writeTarGz("backslash.tar.gz",
					regEntry(`..\escape.db`, validSnapshotBytes),
				)
			},
			wantErr: backup.ErrUnsafeArchivePath,
		},
		{
			name: "nested subdirectory entry",
			build: func() string {
				return writeTarGz("nested.tar.gz",
					regEntry("sub/outpost.db", validSnapshotBytes),
				)
			},
			wantErr: backup.ErrUnsafeArchivePath,
		},
		{
			name: "symlink entry",
			build: func() string {
				return writeTarGz("symlink.tar.gz",
					rawTarEntry{hdr: tar.Header{Name: "outpost.db", Typeflag: tar.TypeSymlink, Linkname: "/etc/passwd", Mode: 0o777}},
				)
			},
			wantErr: backup.ErrUnsafeArchivePath,
		},
		{
			name: "hardlink entry",
			build: func() string {
				return writeTarGz("hardlink.tar.gz",
					rawTarEntry{hdr: tar.Header{Name: "outpost.db", Typeflag: tar.TypeLink, Linkname: "manifest.json", Mode: 0o600}},
				)
			},
			wantErr: backup.ErrUnsafeArchivePath,
		},
		{
			name: "unexpected extra file in archive",
			build: func() string {
				return writeTarGz("extra.tar.gz",
					regEntry(backup.ArchiveManifestName, makeManifest(validSnapshotBytes, nil)),
					regEntry(backup.ArchiveSnapshotName, validSnapshotBytes),
					regEntry("master.key", []byte("should-never-be-here")),
				)
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "duplicate manifest entry",
			build: func() string {
				m := makeManifest(validSnapshotBytes, nil)
				return writeTarGz("dup-manifest.tar.gz",
					regEntry(backup.ArchiveManifestName, m),
					regEntry(backup.ArchiveManifestName, m),
					regEntry(backup.ArchiveSnapshotName, validSnapshotBytes),
				)
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "missing manifest",
			build: func() string {
				return writeTarGz("no-manifest.tar.gz",
					regEntry(backup.ArchiveSnapshotName, validSnapshotBytes),
				)
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "missing database snapshot",
			build: func() string {
				return writeTarGz("no-db.tar.gz",
					regEntry(backup.ArchiveManifestName, makeManifest(validSnapshotBytes, nil)),
				)
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "unsupported manifest format version",
			build: func() string {
				return writeTarGz("bad-format.tar.gz",
					regEntry(backup.ArchiveManifestName, makeManifest(validSnapshotBytes, func(m *backup.Manifest) { m.FormatVersion = 99 })),
					regEntry(backup.ArchiveSnapshotName, validSnapshotBytes),
				)
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "schema version mismatch between manifest and snapshot",
			build: func() string {
				return writeTarGz("schema-mismatch.tar.gz",
					regEntry(backup.ArchiveManifestName, makeManifest(validSnapshotBytes, func(m *backup.Manifest) { m.SchemaVersion = schemaVer + 10 })),
					regEntry(backup.ArchiveSnapshotName, validSnapshotBytes),
				)
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "database size mismatch in manifest",
			build: func() string {
				return writeTarGz("size-mismatch.tar.gz",
					regEntry(backup.ArchiveManifestName, makeManifest(validSnapshotBytes, func(m *backup.Manifest) { m.DatabaseSize += 1 })),
					regEntry(backup.ArchiveSnapshotName, validSnapshotBytes),
				)
			},
			wantErr: backup.ErrInvalidArchive,
		},
		{
			name: "oversized manifest rejected",
			build: func() string {
				huge := bytes.Repeat([]byte(" "), (1<<20)+16)
				return writeTarGz("huge-manifest.tar.gz",
					regEntry(backup.ArchiveManifestName, huge),
					regEntry(backup.ArchiveSnapshotName, validSnapshotBytes),
				)
			},
			wantErr: backup.ErrInvalidArchive,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			archivePath := tc.build()
			_, err := backup.Verify(ctx, archivePath)
			if err == nil {
				t.Fatalf("Verify(%s): expected error matching %v, got nil", tc.name, tc.wantErr)
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("Verify(%s): error = %v, want errors.Is(..., %v)", tc.name, err, tc.wantErr)
			}

			// ExtractVerified must also fail and never create the destination file.
			dest := filepath.Join(t.TempDir(), "should-not-exist.db")
			if _, err := backup.ExtractVerified(ctx, archivePath, dest); !errors.Is(err, tc.wantErr) {
				t.Fatalf("ExtractVerified(%s): error = %v, want %v", tc.name, err, tc.wantErr)
			}
			if _, statErr := os.Stat(dest); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("ExtractVerified(%s) created destination on error: stat=%v", tc.name, statErr)
			}
		})
	}
}

func TestListLatestAndPruneAcrossAllKinds(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	start := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)

	// Empty data directory lists cleanly with no error.
	if entries, err := backup.List(dataDir); err != nil || len(entries) != 0 {
		t.Fatalf("List empty: entries=%v err=%v", entries, err)
	}
	if _, ok, err := backup.Latest(dataDir); err != nil || ok {
		t.Fatalf("Latest empty: ok=%v err=%v", ok, err)
	}
	if res, err := backup.Prune(dataDir, backup.DefaultPruneOptions()); err != nil || len(res.Deleted) != 0 {
		t.Fatalf("Prune empty: res=%+v err=%v", res, err)
	}

	// Seed migrated DB — this also produces 1 real pre-migration backup in backups/pre-migration/.
	seedMigratedDB(t, dataDir, fc)

	// Create 9 scheduled backups (days 1..9) and 2 manual backups (with same-second collision).
	for i := 1; i <= 9; i++ {
		fc.Set(start.Add(time.Duration(i) * 24 * time.Hour))
		if _, err := backup.Create(ctx, backup.CreateOptions{
			DataDir: dataDir,
			Kind:    backup.KindScheduled,
			Clock:   fc,
		}); err != nil {
			t.Fatalf("create scheduled %d: %v", i, err)
		}
	}

	manualTime := start.Add(10 * 24 * time.Hour)
	fc.Set(manualTime)
	m1, err := backup.Create(ctx, backup.CreateOptions{DataDir: dataDir, Kind: backup.KindManual, Clock: fc})
	if err != nil {
		t.Fatal(err)
	}
	m2, err := backup.Create(ctx, backup.CreateOptions{DataDir: dataDir, Kind: backup.KindManual, Clock: fc})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(m2.Entry.Name, "-1.tar.gz") {
		t.Fatalf("expected collision suffix on second same-second manual backup, got %q", m2.Entry.Name)
	}

	// Add 7 pre-migration copies so pruning trims them down to the retention count.
	preMigDir, err := backup.KindDir(dataDir, backup.KindPreMigration)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(preMigDir, 0o750); err != nil {
		t.Fatal(err)
	}
	for i := 0; i <= 6; i++ {
		ts := start.Add(time.Duration(i) * time.Hour).UTC().Format("20060102T150405.000000000Z")
		name := fmt.Sprintf("outpost-pre-migration-v%d-%s.db", i+10, ts)
		if err := os.WriteFile(filepath.Join(preMigDir, name), []byte("sqlite-placeholder"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Drop junk/hidden files and subdirectories that List and Prune must ignore.
	schedDir, _ := backup.KindDir(dataDir, backup.KindScheduled)
	if err := os.WriteFile(filepath.Join(schedDir, ".outpost-backup-tmp.tar.gz.tmp"), []byte("tmp"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(schedDir, "notes.txt"), []byte("ignore me"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(schedDir, "subdir"), 0o750); err != nil {
		t.Fatal(err)
	}

	all, err := backup.List(dataDir)
	if err != nil {
		t.Fatalf("List(all): %v", err)
	}
	if len(all) != 9+2+7 {
		t.Fatalf("List(all) len = %d, want %d", len(all), 9+2+7)
	}
	// Newest entry is the second same-second manual backup (collision suffix -1 > base).
	if all[0].Path != m2.Entry.Path || all[1].Path != m1.Entry.Path {
		t.Fatalf("top two entries = [%s, %s], want [%s, %s]", all[0].Name, all[1].Name, m2.Entry.Name, m1.Entry.Name)
	}

	latestSched, ok, err := backup.Latest(dataDir, backup.KindScheduled)
	if err != nil || !ok {
		t.Fatalf("Latest(scheduled): ok=%v err=%v", ok, err)
	}
	if !latestSched.CreatedAt.Equal(start.Add(9 * 24 * time.Hour)) {
		t.Fatalf("Latest(scheduled).CreatedAt = %v, want day 9", latestSched.CreatedAt)
	}

	// Default prune: keeps 7 scheduled (deletes 2), keeps 5 pre-migration (deletes 2), leaves manual untouched.
	pruneRes, err := backup.Prune(dataDir, backup.DefaultPruneOptions())
	if err != nil {
		t.Fatalf("Prune(default): %v", err)
	}
	if len(pruneRes.Deleted) != 4 {
		t.Fatalf("Prune deleted %d entries, want 4", len(pruneRes.Deleted))
	}

	schedAfter, err := backup.List(dataDir, backup.KindScheduled)
	if err != nil {
		t.Fatal(err)
	}
	if len(schedAfter) != backup.DefaultKeepScheduled {
		t.Fatalf("scheduled after prune = %d, want %d", len(schedAfter), backup.DefaultKeepScheduled)
	}
	// Oldest remaining scheduled backup should be day 3 (days 1 and 2 pruned).
	if !schedAfter[len(schedAfter)-1].CreatedAt.Equal(start.Add(3 * 24 * time.Hour)) {
		t.Fatalf("oldest remaining scheduled = %v, want day 3", schedAfter[len(schedAfter)-1].CreatedAt)
	}

	preMigAfter, err := backup.List(dataDir, backup.KindPreMigration)
	if err != nil {
		t.Fatal(err)
	}
	if len(preMigAfter) != backup.DefaultKeepPreMigration {
		t.Fatalf("pre-migration after prune = %d, want %d", len(preMigAfter), backup.DefaultKeepPreMigration)
	}

	manualAfter, err := backup.List(dataDir, backup.KindManual)
	if err != nil {
		t.Fatal(err)
	}
	if len(manualAfter) != 2 {
		t.Fatalf("manual backups should not be pruned by default, got %d", len(manualAfter))
	}

	// Unrelated files in scheduled/ must remain untouched.
	if _, err := os.Stat(filepath.Join(schedDir, "notes.txt")); err != nil {
		t.Fatalf("prune deleted unrelated file: %v", err)
	}

	// PruneKind with keep <= 0 ALWAYS preserves the newest backup of that kind.
	for _, keep := range []int{0, -3} {
		res, err := backup.PruneKind(dataDir, backup.KindScheduled, keep)
		if err != nil {
			t.Fatalf("PruneKind(keep=%d): %v", keep, err)
		}
		if len(res.Kept) != 1 || res.Kept[0].Path != latestSched.Path {
			t.Fatalf("PruneKind(keep=%d) kept %+v, want sole newest %s", keep, res.Kept, latestSched.Name)
		}
	}
	resPre, err := backup.PruneKind(dataDir, backup.KindPreMigration, 0)
	if err != nil {
		t.Fatalf("PruneKind(pre-migration, 0): %v", err)
	}
	if len(resPre.Kept) != 1 || resPre.Kept[0].Path != preMigAfter[0].Path {
		t.Fatalf("PruneKind(pre-migration, 0) kept %+v, want newest %s", resPre.Kept, preMigAfter[0].Name)
	}
}

func TestListSurvivesCorruptArchiveFile(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	schedDir, err := backup.KindDir(dataDir, backup.KindScheduled)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(schedDir, 0o750); err != nil {
		t.Fatal(err)
	}
	corruptName := "outpost-backup-20261202T100000Z.tar.gz"
	if err := os.WriteFile(filepath.Join(schedDir, corruptName), []byte("corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}

	entries, err := backup.List(dataDir, backup.KindScheduled)
	if err != nil {
		t.Fatalf("List should not fail on corrupt archive: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != corruptName {
		t.Fatalf("entries = %+v, want [%s]", entries, corruptName)
	}
	wantTS := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	if !entries[0].CreatedAt.Equal(wantTS) {
		t.Fatalf("fallback CreatedAt = %v, want %v", entries[0].CreatedAt, wantTS)
	}
	if entries[0].ManifestError == "" {
		t.Fatalf("expected non-empty ManifestError for corrupt archive, got %+v", entries[0])
	}
}

func listTarEntries(t *testing.T, archivePath string) []string {
	t.Helper()
	f, err := os.Open(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var names []string
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return names
		}
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, hdr.Name)
	}
}

func extractRawEntry(t *testing.T, archivePath, target string) []byte {
	t.Helper()
	f, err := os.Open(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if err != nil {
			t.Fatalf("entry %q not found: %v", target, err)
		}
		if hdr.Name == target {
			b, err := io.ReadAll(tr)
			if err != nil {
				t.Fatal(err)
			}
			return b
		}
	}
}

func copyFile(t *testing.T, src, dst string) {
	t.Helper()
	data, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, data, 0o600); err != nil {
		t.Fatal(err)
	}
}
