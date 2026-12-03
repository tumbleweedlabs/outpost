package doctor_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	_ "modernc.org/sqlite"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/doctor"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

type fakeFileInfo struct {
	name string
	mode fs.FileMode
	dir  bool
}

func (f fakeFileInfo) Name() string       { return f.name }
func (f fakeFileInfo) Size() int64        { return 64 }
func (f fakeFileInfo) Mode() fs.FileMode  { return f.mode }
func (f fakeFileInfo) ModTime() time.Time { return time.Unix(0, 0) }
func (f fakeFileInfo) IsDir() bool        { return f.dir }
func (f fakeFileInfo) Sys() any           { return nil }

type healthyFixture struct {
	dataDir     string
	keyFile     string
	storageDir  string
	now         time.Time
	baseOpts    doctor.Options
	masterKeyB64 string
}

func newHealthyFixture(t *testing.T) healthyFixture {
	t.Helper()
	ctx := t.Context()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

	dataDir := t.TempDir()
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	storageDir := filepath.Join(dataDir, "storage")
	if err := os.MkdirAll(filepath.Join(storageDir, "users"), 0o750); err != nil {
		t.Fatal(err)
	}

	rawKey := make([]byte, crypto.KeySize)
	if _, err := rand.Read(rawKey); err != nil {
		t.Fatal(err)
	}
	keyB64 := base64.StdEncoding.EncodeToString(rawKey)
	keyFile := filepath.Join(t.TempDir(), "external-master.key")
	if err := os.WriteFile(keyFile, []byte("k1:"+keyB64+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: clock.NewFake(now)})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	ring, err := crypto.LoadKeyRingWithAutoGenerate("", keyFile, dataDir, false)
	if err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clock.NewFake(now))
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

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":        dataDir,
			"OUTPOST_MASTER_KEY_FILE": keyFile,
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.test",
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	allToolsLookPath := func(name string) (string, error) {
		return "/usr/bin/" + name, nil
	}

	opts := doctor.Options{
		Config:   cfg,
		Clock:    clock.NewFake(now),
		GOOS:     "linux",
		LookPath: allToolsLookPath,
		LatestBackup: func(string) (backup.Entry, bool, error) {
			return backup.Entry{
				Kind:      backup.KindScheduled,
				Name:      "outpost-backup-20261201T060000Z.tar.gz",
				Path:      filepath.Join(dataDir, "backups", "scheduled", "outpost-backup-20261201T060000Z.tar.gz"),
				CreatedAt: now.Add(-6 * time.Hour),
			}, true, nil
		},
		LastScheduledRun: func(context.Context, *sql.DB) (backup.RunRecord, bool, error) {
			return backup.RunRecord{
				Kind:       backup.KindScheduled,
				Status:     backup.RunStatusSucceeded,
				FinishedAt: now.Add(-6 * time.Hour),
			}, true, nil
		},
	}

	return healthyFixture{
		dataDir:      dataDir,
		keyFile:      keyFile,
		storageDir:   storageDir,
		now:          now,
		baseOpts:     opts,
		masterKeyB64: keyB64,
	}
}

func findCheck(t *testing.T, report doctor.Report, id string) doctor.Check {
	t.Helper()
	for _, c := range report.Checks {
		if c.ID == id {
			return c
		}
	}
	t.Fatalf("check %q not found in report: %+v", id, report.Checks)
	return doctor.Check{}
}

func TestHealthyInstallPassesAllChecks(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	report := doctor.Run(t.Context(), fix.baseOpts)
	if !report.OK || report.HasFailures() || report.Status != doctor.StatusPass {
		t.Fatalf("expected healthy pass report, got ok=%v status=%s counts=%+v checks=%+v",
			report.OK, report.Status, report.Counts, report.Checks)
	}
	if report.Counts.Fail != 0 || report.Counts.Warning != 0 {
		t.Fatalf("unexpected counts: %+v", report.Counts)
	}

	for _, id := range []string{
		"data_dir_permissions",
		"key_file_permissions",
		"database_integrity",
		"migrations",
		"master_key",
		"storage_backend:default",
		"media_tools",
		"public_url_proxy",
		"backups",
	} {
		c := findCheck(t, report, id)
		if c.Status != doctor.StatusPass {
			t.Errorf("check %s = %s (%s), want pass", id, c.Status, c.Message)
		}
	}

	// Text output prints strictly one line per check.
	var textBuf bytes.Buffer
	if err := report.WriteText(&textBuf); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(textBuf.String(), "\n"), "\n")
	if len(lines) != len(report.Checks) {
		t.Fatalf("text lines = %d, want %d:\n%s", len(lines), len(report.Checks), textBuf.String())
	}
	for _, line := range lines {
		if !strings.HasPrefix(line, "[pass] ") {
			t.Errorf("unexpected text line: %q", line)
		}
	}

	// JSON output round-trips cleanly.
	var jsonBuf bytes.Buffer
	if err := report.WriteJSON(&jsonBuf); err != nil {
		t.Fatal(err)
	}
	var decoded doctor.Report
	if err := json.Unmarshal(jsonBuf.Bytes(), &decoded); err != nil {
		t.Fatalf("invalid JSON: %v\n%s", err, jsonBuf.String())
	}
	if !decoded.OK || len(decoded.Checks) != len(report.Checks) {
		t.Fatalf("decoded JSON mismatch: %+v", decoded)
	}
}

func TestDataDirPermissionsCheck(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	cases := []struct {
		name       string
		stat       func(string) (fs.FileInfo, error)
		access     func(string, doctor.AccessMode) error
		wantStatus doctor.Status
		wantOK     bool
	}{
		{
			name: "missing data dir fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.dataDir {
					return nil, os.ErrNotExist
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
			wantOK:     false,
		},
		{
			name: "not a directory fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.dataDir {
					return fakeFileInfo{name: "data", mode: 0o600, dir: false}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
			wantOK:     false,
		},
		{
			name: "unwritable data dir fails",
			access: func(path string, mode doctor.AccessMode) error {
				if path == fix.dataDir {
					return os.ErrPermission
				}
				return nil
			},
			wantStatus: doctor.StatusFail,
			wantOK:     false,
		},
		{
			name: "world-writable data dir fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.dataDir {
					return fakeFileInfo{name: "data", mode: fs.ModeDir | 0o777, dir: true}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
			wantOK:     false,
		},
		{
			name: "world-readable data dir warns",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.dataDir {
					return fakeFileInfo{name: "data", mode: fs.ModeDir | 0o755, dir: true}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusWarning,
			wantOK:     true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			opts := fix.baseOpts
			opts.Stat = tc.stat
			opts.Access = tc.access
			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "data_dir_permissions")
			if c.Status != tc.wantStatus {
				t.Fatalf("status = %s, want %s (msg=%q)", c.Status, tc.wantStatus, c.Message)
			}
			if c.Fix == "" {
				t.Errorf("expected actionable fix for %s", tc.name)
			}
			if report.OK != tc.wantOK {
				t.Fatalf("report.OK = %v, want %v", report.OK, tc.wantOK)
			}
		})
	}
}

func TestKeyFilePermissionsCheck(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	cases := []struct {
		name       string
		tlsKey     string
		stat       func(string) (fs.FileInfo, error)
		access     func(string, doctor.AccessMode) error
		wantStatus doctor.Status
	}{
		{
			name: "world-readable master key file fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.keyFile {
					return fakeFileInfo{name: "master.key", mode: 0o644}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name: "group-readable master key file fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.keyFile {
					return fakeFileInfo{name: "master.key", mode: 0o640}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name: "unreadable master key file fails",
			access: func(path string, mode doctor.AccessMode) error {
				if path == fix.keyFile {
					return os.ErrPermission
				}
				return nil
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name:   "world-readable tls key file fails",
			tlsKey: "/etc/outpost/tls.key",
			stat: func(path string) (fs.FileInfo, error) {
				if path == "/etc/outpost/tls.key" {
					return fakeFileInfo{name: "tls.key", mode: 0o644}, nil
				}
				return os.Stat(path)
			},
			access:     func(string, doctor.AccessMode) error { return nil },
			wantStatus: doctor.StatusFail,
		},
		{
			name:   "group-readable tls key file warns",
			tlsKey: "/etc/outpost/tls.key",
			stat: func(path string) (fs.FileInfo, error) {
				if path == "/etc/outpost/tls.key" {
					return fakeFileInfo{name: "tls.key", mode: 0o640}, nil
				}
				return os.Stat(path)
			},
			access:     func(string, doctor.AccessMode) error { return nil },
			wantStatus: doctor.StatusWarning,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			opts := fix.baseOpts
			opts.Stat = tc.stat
			opts.Access = tc.access
			if tc.tlsKey != "" {
				cfgCopy := *fix.baseOpts.Config
				cfgCopy.TLSCertFile = "/etc/outpost/tls.crt"
				cfgCopy.TLSKeyFile = tc.tlsKey
				opts.Config = &cfgCopy
				opts.LoadX509KeyPair = func(string, string) (tls.Certificate, error) { return tls.Certificate{}, nil }
			}
			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "key_file_permissions")
			if c.Status != tc.wantStatus {
				t.Fatalf("status = %s, want %s (msg=%q)", c.Status, tc.wantStatus, c.Message)
			}
			if c.Fix == "" {
				t.Errorf("expected actionable fix for %s", tc.name)
			}
		})
	}
}

func TestDatabaseIntegrityAndJournalModeFailures(t *testing.T) {
	t.Parallel()

	t.Run("missing database fails without creating file", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		dbPath := filepath.Join(fix.dataDir, "outpost.db")
		if err := os.Remove(dbPath); err != nil {
			t.Fatal(err)
		}
		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "database_integrity")
		if c.Status != doctor.StatusFail || c.Fix == "" {
			t.Fatalf("database_integrity = %+v, want fail with fix", c)
		}
		if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("doctor created missing outpost.db: stat err = %v", err)
		}
		// Independent checks still ran.
		if findCheck(t, report, "public_url_proxy").Status != doctor.StatusPass {
			t.Errorf("expected public_url_proxy to still pass independently")
		}
		if findCheck(t, report, "storage_backend:default").Status != doctor.StatusPass {
			t.Errorf("expected storage_backend:default to still pass independently")
		}
	})

	t.Run("corrupt database fails integrity check", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		dbPath := filepath.Join(fix.dataDir, "outpost.db")
		if err := os.WriteFile(dbPath, []byte("this is not a valid sqlite database file"), 0o600); err != nil {
			t.Fatal(err)
		}
		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "database_integrity")
		if c.Status != doctor.StatusFail || c.Fix == "" {
			t.Fatalf("database_integrity = %+v, want fail with fix", c)
		}
		if !report.HasFailures() {
			t.Fatal("expected report to have failures")
		}
	})

	t.Run("non-WAL journal mode fails without mutating journal mode", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		dbPath := filepath.Join(fix.dataDir, "outpost.db")
		conn, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath))
		if err != nil {
			t.Fatal(err)
		}
		var mode string
		if err := conn.QueryRowContext(t.Context(), "PRAGMA journal_mode=DELETE;").Scan(&mode); err != nil {
			_ = conn.Close()
			t.Fatal(err)
		}
		if err := conn.Close(); err != nil {
			t.Fatal(err)
		}
		if !strings.EqualFold(mode, "delete") {
			t.Fatalf("failed to set delete mode, got %q", mode)
		}

		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "database_integrity")
		if c.Status != doctor.StatusFail || !strings.Contains(strings.ToLower(c.Message), "delete") || c.Fix == "" {
			t.Fatalf("database_integrity = %+v, want fail reporting delete journal mode", c)
		}

		// Confirm doctor did NOT silently switch journal_mode back to WAL.
		verifyConn, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath)+"?_pragma=query_only(ON)")
		if err != nil {
			t.Fatal(err)
		}
		defer verifyConn.Close()
		var afterMode string
		if err := verifyConn.QueryRowContext(t.Context(), "PRAGMA journal_mode;").Scan(&afterMode); err != nil {
			t.Fatal(err)
		}
		if !strings.EqualFold(afterMode, "delete") {
			t.Fatalf("doctor mutated journal_mode from delete to %q", afterMode)
		}
	})

	t.Run("succeeds while live db.Store holds WAL database open", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
		if err != nil {
			t.Fatal(err)
		}
		defer store.Close()

		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "database_integrity")
		if c.Status != doctor.StatusPass {
			t.Fatalf("database_integrity while live store open = %+v, want pass", c)
		}
	})
}

func TestPendingMigrationsFailure(t *testing.T) {
	t.Parallel()

	t.Run("pending migration fails", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		// Build a synthetic MigrationsFS containing all real migrations plus one unapplied future migration.
		memFS := fstest.MapFS{}
		realEntries, err := fs.ReadDir(db.MigrationsFS(), ".")
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range realEntries {
			if e.IsDir() {
				continue
			}
			memFS[e.Name()] = &fstest.MapFile{Data: []byte("-- +goose Up\nSELECT 1;\n")}
		}
		memFS["99999_future_migration.sql"] = &fstest.MapFile{Data: []byte("-- +goose Up\nSELECT 1;\n")}

		opts := fix.baseOpts
		opts.MigrationsFS = memFS
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "migrations")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "1 pending") || c.Fix == "" {
			t.Fatalf("migrations = %+v, want fail with 1 pending", c)
		}
	})

	t.Run("database newer than binary fails", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		opts := fix.baseOpts
		opts.MigrationsFS = fstest.MapFS{
			"00001_initial_settings.sql": &fstest.MapFile{Data: []byte("-- +goose Up\nSELECT 1;\n")},
		}
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "migrations")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "newer than this Outpost binary") || c.Fix == "" {
			t.Fatalf("migrations = %+v, want fail reporting newer schema", c)
		}
	})
}

func TestMasterKeyModeAndUnwrap(t *testing.T) {
	t.Parallel()

	t.Run("wrong master key fails to unwrap stored DEK without leaking secret", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		wrongKey := make([]byte, crypto.KeySize)
		if _, err := rand.Read(wrongKey); err != nil {
			t.Fatal(err)
		}
		wrongB64 := base64.StdEncoding.EncodeToString(wrongKey)
		wrongFile := filepath.Join(t.TempDir(), "wrong.key")
		if err := os.WriteFile(wrongFile, []byte("k1:"+wrongB64+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		cfgCopy := *fix.baseOpts.Config
		cfgCopy.MasterKeyFile = wrongFile
		opts := fix.baseOpts
		opts.Config = &cfgCopy

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "master_key")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "failed to unwrap") || c.Fix == "" {
			t.Fatalf("master_key = %+v, want fail with unwrap message and fix", c)
		}
		if strings.Contains(c.Message, wrongB64) || strings.Contains(c.Fix, wrongB64) {
			t.Fatalf("master_key leaked raw key material in output: %+v", c)
		}
	})

	t.Run("missing auto-generated master.key fails without creating file", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		cfgCopy := *fix.baseOpts.Config
		cfgCopy.MasterKey = ""
		cfgCopy.MasterKeyFile = ""
		opts := fix.baseOpts
		opts.Config = &cfgCopy

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "master_key")
		if c.Status != doctor.StatusFail || c.Fix == "" {
			t.Fatalf("master_key = %+v, want fail with fix", c)
		}
		autoPath := filepath.Join(fix.dataDir, crypto.AutoGeneratedKeyFileName)
		if _, err := os.Stat(autoPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("doctor auto-generated master.key: stat err = %v", err)
		}
	})

	t.Run("auto-generated master.key unconfirmed warns and confirmed passes", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		autoPath := filepath.Join(fix.dataDir, crypto.AutoGeneratedKeyFileName)
		if err := os.WriteFile(autoPath, []byte("k1:"+fix.masterKeyB64+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		cfgCopy := *fix.baseOpts.Config
		cfgCopy.MasterKey = ""
		cfgCopy.MasterKeyFile = ""
		opts := fix.baseOpts
		opts.Config = &cfgCopy

		// Unconfirmed -> warning, overall report still OK.
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "master_key")
		if c.Status != doctor.StatusWarning || c.Fix == "" {
			t.Fatalf("unconfirmed auto master_key = %+v, want warning with fix", c)
		}
		if !report.OK {
			t.Fatalf("expected report.OK=true for auto-generated warning, got %+v", report)
		}

		// Confirm backup in SQLite -> pass.
		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir, Clock: clock.NewFake(fix.now)})
		if err != nil {
			t.Fatal(err)
		}
		ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", fix.dataDir, false)
		if err != nil {
			_ = store.Close()
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, clock.NewFake(fix.now))
		if err != nil {
			ring.Zeroize()
			_ = store.Close()
			t.Fatal(err)
		}
		if _, err := svc.ConfirmMasterKeyBackup(t.Context()); err != nil {
			svc.Close()
			_ = store.Close()
			t.Fatal(err)
		}
		svc.Close()
		_ = store.Close()

		confirmedReport := doctor.Run(t.Context(), opts)
		cc := findCheck(t, confirmedReport, "master_key")
		if cc.Status != doctor.StatusPass {
			t.Fatalf("confirmed auto master_key = %+v, want pass", cc)
		}
	})
}

func TestStorageBackendChecks(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	t.Run("unreachable local backend fails", func(t *testing.T) {
		t.Parallel()
		opts := fix.baseOpts
		opts.ProbeBackends = func(context.Context, drive.ProbeStorageBackendsOptions) ([]drive.StorageBackendProbe, error) {
			return []drive.StorageBackendProbe{{
				ID:        "default",
				Name:      "Local default",
				Kind:      drive.StorageBackendLocal,
				Scope:     "default",
				Target:    "/srv/missing",
				Reachable: false,
				Writable:  false,
				Detail:    "Directory does not exist",
			}}, nil
		}
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "storage_backend:default")
		if c.Status != doctor.StatusFail || c.Fix == "" {
			t.Fatalf("storage_backend:default = %+v, want fail with fix", c)
		}
	})

	t.Run("read-only local backend fails", func(t *testing.T) {
		t.Parallel()
		opts := fix.baseOpts
		opts.ProbeBackends = func(context.Context, drive.ProbeStorageBackendsOptions) ([]drive.StorageBackendProbe, error) {
			return []drive.StorageBackendProbe{{
				ID:        "default",
				Name:      "Local default",
				Kind:      drive.StorageBackendLocal,
				Scope:     "default",
				Target:    "/srv/readonly",
				Reachable: true,
				Writable:  false,
				Detail:    "Readable (read-only)",
			}}, nil
		}
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "storage_backend:default")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "not writable") || c.Fix == "" {
			t.Fatalf("storage_backend:default = %+v, want fail reporting not writable", c)
		}
	})

	t.Run("multiple backends report independently", func(t *testing.T) {
		t.Parallel()
		opts := fix.baseOpts
		opts.ProbeBackends = func(context.Context, drive.ProbeStorageBackendsOptions) ([]drive.StorageBackendProbe, error) {
			return []drive.StorageBackendProbe{
				{
					ID:        "default",
					Name:      "Local default",
					Kind:      drive.StorageBackendLocal,
					Scope:     "default",
					Target:    fix.storageDir,
					Reachable: true,
					Writable:  true,
					Detail:    "Writable",
				},
				{
					ID:        "s3:alice",
					Name:      "S3 (alice)",
					Kind:      drive.StorageBackendS3,
					Scope:     "workspace",
					Target:    "https://s3.example.test/bucket",
					Reachable: false,
					Writable:  false,
					Detail:    "Access denied (HTTP 403)",
				},
			}, nil
		}
		report := doctor.Run(t.Context(), opts)
		if findCheck(t, report, "storage_backend:default").Status != doctor.StatusPass {
			t.Errorf("expected default backend to pass")
		}
		s3Check := findCheck(t, report, "storage_backend:s3:alice")
		if s3Check.Status != doctor.StatusFail || s3Check.Fix == "" {
			t.Fatalf("storage_backend:s3:alice = %+v, want fail with fix", s3Check)
		}
	})

	t.Run("real standalone S3 probe succeeds and fails against fake server", func(t *testing.T) {
		t.Parallel()
		status := http.StatusOK
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
			if status == http.StatusOK {
				_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult></ListBucketResult>`))
			}
		}))
		defer srv.Close()

		s3Cfg, err := config.Resolve(config.Input{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":                 fix.dataDir,
				"OUTPOST_MASTER_KEY_FILE":          fix.keyFile,
				"OUTPOST_PUBLIC_URL":               "https://outpost.example.test",
				"OUTPOST_TRUSTED_PROXIES":          "127.0.0.1",
				"OUTPOST_STORAGE_BACKEND":          "s3",
				"OUTPOST_STORAGE_S3_ENDPOINT":      srv.URL,
				"OUTPOST_STORAGE_S3_REGION":        "us-east-1",
				"OUTPOST_STORAGE_S3_BUCKET":        "test-bucket",
				"OUTPOST_STORAGE_S3_PATH_STYLE":    "true",
				"OUTPOST_STORAGE_S3_ACCESS_KEY_ID": "test-ak",
				"OUTPOST_STORAGE_S3_SECRET_KEY":    "test-sk",
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		opts := fix.baseOpts
		opts.Config = s3Cfg
		opts.S3HTTPClient = srv.Client()

		okReport := doctor.Run(t.Context(), opts)
		if c := findCheck(t, okReport, "storage_backend:default"); c.Status != doctor.StatusPass {
			t.Fatalf("S3 200 probe = %+v, want pass", c)
		}

		status = http.StatusForbidden
		failReport := doctor.Run(t.Context(), opts)
		if c := findCheck(t, failReport, "storage_backend:default"); c.Status != doctor.StatusFail || c.Fix == "" {
			t.Fatalf("S3 403 probe = %+v, want fail with fix", c)
		}
	})
}

func TestMediaToolsWarningNeverFails(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	cases := []struct {
		name       string
		goos       string
		lookPath   func(string) (string, error)
		wantStatus doctor.Status
	}{
		{
			name:       "macOS with no tools warns and passes overall",
			goos:       "darwin",
			lookPath:   func(string) (string, error) { return "", errors.New("not found") },
			wantStatus: doctor.StatusWarning,
		},
		{
			name:       "macOS with ffmpeg still warns because isolated previews require Linux prlimit",
			goos:       "darwin",
			lookPath:   func(name string) (string, error) { return "/opt/homebrew/bin/" + name, nil },
			wantStatus: doctor.StatusWarning,
		},
		{
			name:       "Linux with missing tools warns and never fails",
			goos:       "linux",
			lookPath:   func(string) (string, error) { return "", errors.New("not found") },
			wantStatus: doctor.StatusWarning,
		},
		{
			name:       "Linux with all tools and prlimit passes",
			goos:       "linux",
			lookPath:   func(name string) (string, error) { return "/usr/bin/" + name, nil },
			wantStatus: doctor.StatusPass,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			opts := fix.baseOpts
			opts.GOOS = tc.goos
			opts.LookPath = tc.lookPath

			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "media_tools")
			if c.Status != tc.wantStatus {
				t.Fatalf("media_tools = %+v, want %s", c, tc.wantStatus)
			}
			if !report.OK {
				t.Fatalf("media_tools must never fail the overall report: %+v", report)
			}
		})
	}
}

func TestPublicURLAndProxyConsistency(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	cases := []struct {
		name       string
		env        map[string]string
		loadTLS    func(string, string) (tls.Certificate, error)
		wantStatus doctor.Status
	}{
		{
			name: "https without direct TLS or trusted_proxies fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL": "https://cloud.example.test",
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name: "http with direct TLS configured fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":    "http://localhost:8080",
				"OUTPOST_TLS_CERT_FILE": "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":  "/etc/outpost/key.pem",
			},
			loadTLS:    func(string, string) (tls.Certificate, error) { return tls.Certificate{}, nil },
			wantStatus: doctor.StatusFail,
		},
		{
			name: "https with direct TLS whose cert fails to load fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":    "https://cloud.example.test",
				"OUTPOST_TLS_CERT_FILE": "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":  "/etc/outpost/key.pem",
			},
			loadTLS:    func(string, string) (tls.Certificate, error) { return tls.Certificate{}, errors.New("bad pem") },
			wantStatus: doctor.StatusFail,
		},
		{
			name: "wildcard trusted_proxies fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":      "https://cloud.example.test",
				"OUTPOST_TRUSTED_PROXIES": "0.0.0.0/0",
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name: "non-loopback http warns",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL": "http://192.168.1.50:8080",
			},
			wantStatus: doctor.StatusWarning,
		},
		{
			name: "loopback http passes",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL": "http://localhost:8080",
			},
			wantStatus: doctor.StatusPass,
		},
		{
			name: "https with valid direct TLS passes",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":    "https://cloud.example.test",
				"OUTPOST_TLS_CERT_FILE": "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":  "/etc/outpost/key.pem",
			},
			loadTLS:    func(string, string) (tls.Certificate, error) { return tls.Certificate{}, nil },
			wantStatus: doctor.StatusPass,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := map[string]string{
				"OUTPOST_DATA_DIR":        fix.dataDir,
				"OUTPOST_MASTER_KEY_FILE": fix.keyFile,
			}
			for k, v := range tc.env {
				env[k] = v
			}
			cfg, err := config.Resolve(config.Input{Env: env})
			if err != nil {
				t.Fatal(err)
			}
			opts := fix.baseOpts
			opts.Config = cfg
			opts.LoadX509KeyPair = tc.loadTLS
			opts.Stat = func(path string) (fs.FileInfo, error) {
				if path == "/etc/outpost/key.pem" {
					return fakeFileInfo{name: "key.pem", mode: 0o600}, nil
				}
				return os.Stat(path)
			}
			opts.Access = func(string, doctor.AccessMode) error { return nil }

			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "public_url_proxy")
			if c.Status != tc.wantStatus {
				t.Fatalf("public_url_proxy = %+v, want %s", c, tc.wantStatus)
			}
			if tc.wantStatus != doctor.StatusPass && c.Fix == "" {
				t.Errorf("expected actionable fix for %s", tc.name)
			}
		})
	}
}

func TestBackupFreshnessCheck(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	cases := []struct {
		name       string
		enabled    string
		interval   string
		latest     func(string) (backup.Entry, bool, error)
		lastRun    func(context.Context, *sql.DB) (backup.RunRecord, bool, error)
		wantStatus doctor.Status
	}{
		{
			name:     "fresh backup within 24h schedule passes",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "a.tar.gz", CreatedAt: fix.now.Add(-12 * time.Hour)}, true, nil
			},
			wantStatus: doctor.StatusPass,
		},
		{
			name:     "slightly overdue backup warns",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "a.tar.gz", CreatedAt: fix.now.Add(-30 * time.Hour)}, true, nil
			},
			wantStatus: doctor.StatusWarning,
		},
		{
			name:     "stale backup exceeding 2x interval fails",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "a.tar.gz", CreatedAt: fix.now.Add(-50 * time.Hour)}, true, nil
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name:     "failed last scheduled run fails",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "a.tar.gz", CreatedAt: fix.now.Add(-20 * time.Hour)}, true, nil
			},
			lastRun: func(context.Context, *sql.DB) (backup.RunRecord, bool, error) {
				return backup.RunRecord{
					Kind:       backup.KindScheduled,
					Status:     backup.RunStatusFailed,
					Error:      "no space left on device",
					FinishedAt: fix.now.Add(-1 * time.Hour),
				}, true, nil
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name:     "newer backup after failed scheduled run passes",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindManual, Name: "manual.tar.gz", CreatedAt: fix.now.Add(-10 * time.Minute)}, true, nil
			},
			lastRun: func(context.Context, *sql.DB) (backup.RunRecord, bool, error) {
				return backup.RunRecord{
					Kind:       backup.KindScheduled,
					Status:     backup.RunStatusFailed,
					Error:      "transient error",
					FinishedAt: fix.now.Add(-2 * time.Hour),
				}, true, nil
			},
			wantStatus: doctor.StatusPass,
		},
		{
			name:     "no backups yet warns so fresh install passes",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{}, false, nil
			},
			wantStatus: doctor.StatusWarning,
		},
		{
			name:     "corrupt manifest fails",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "bad.tar.gz", Path: "/tmp/bad.tar.gz", ManifestError: "corrupt gzip"}, true, nil
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name:     "schedule disabled with no backups warns",
			enabled:  "false",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{}, false, nil
			},
			wantStatus: doctor.StatusWarning,
		},
		{
			name:     "schedule disabled with existing backup passes",
			enabled:  "false",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindManual, Name: "manual.tar.gz", CreatedAt: fix.now.Add(-72 * time.Hour)}, true, nil
			},
			wantStatus: doctor.StatusPass,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cfg, err := config.Resolve(config.Input{
				Env: map[string]string{
					"OUTPOST_DATA_DIR":                      fix.dataDir,
					"OUTPOST_MASTER_KEY_FILE":               fix.keyFile,
					"OUTPOST_PUBLIC_URL":                    "https://outpost.example.test",
					"OUTPOST_TRUSTED_PROXIES":               "127.0.0.1",
					"OUTPOST_BACKUP_SCHEDULE_ENABLED":       tc.enabled,
					"OUTPOST_BACKUP_SCHEDULE_INTERVAL_HOURS": tc.interval,
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			opts := fix.baseOpts
			opts.Config = cfg
			opts.Clock = clock.NewFake(fix.now)
			opts.LatestBackup = tc.latest
			if tc.lastRun != nil {
				opts.LastScheduledRun = tc.lastRun
			} else {
				opts.LastScheduledRun = func(context.Context, *sql.DB) (backup.RunRecord, bool, error) {
					return backup.RunRecord{}, false, nil
				}
			}

			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "backups")
			if c.Status != tc.wantStatus {
				t.Fatalf("backups = %+v, want %s", c, tc.wantStatus)
			}
			if tc.wantStatus != doctor.StatusPass && c.Fix == "" {
				t.Errorf("expected actionable fix for %s", tc.name)
			}
		})
	}
}
