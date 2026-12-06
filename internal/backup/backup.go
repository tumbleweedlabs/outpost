// Package backup owns creating, verifying, extracting, listing, and pruning
// Outpost database backups.
//
// Archive format:
//
//	outpost-backup-<YYYYMMDDTHHMMSSZ>[-<n>].tar.gz
//	  ├── manifest.json   (FormatVersion, OutpostVersion, SchemaVersion, CreatedAt, DatabaseFile, DatabaseSize, DatabaseSHA256)
//	  └── outpost.db      (online SQLite VACUUM INTO snapshot)
//
// Backups never include the Master Key, Storage Backend files, the mail content
// store, or preview caches.
//
// Directory layout under <dataDir>/backups/:
//
//	scheduled/      daily scheduled .tar.gz archives (KindScheduled)
//	manual/         CLI and Admin "Back up now" .tar.gz archives (KindManual)
//	pre-migration/  automatic pre-migration .db snapshots written by internal/db (KindPreMigration)
//
// Core API:
//   - Create: take a VACUUM INTO snapshot (safe against a stopped or live WAL
//     Instance, including older schemas without migrating), write a verified
//     .tar.gz archive atomically, and return its Entry and Manifest.
//   - Verify / ExtractVerified: validate archive structure, path safety,
//     manifest, SHA-256, and read-only SQLite PRAGMA integrity_check in a
//     temporary directory without opening the live database.
//   - List / Latest: list backups across any combination of kinds, newest first.
//   - Prune / PruneKind: enforce retention counts while always preserving at
//     least the newest backup of each pruned kind.
//   - RecordCLIAudit / NewAuditLogParams: write audit_logs entries for backups.
package backup

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	// Register SQLite FTS scalar functions required by Calendar and Contacts
	// triggers when backups or restores migrate or inspect databases.
	_ "github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	_ "github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

// Kind identifies which backup stream an archive or snapshot belongs to.
type Kind string

const (
	// KindScheduled is a scheduled .tar.gz database backup in <dataDir>/backups/scheduled.
	KindScheduled Kind = "scheduled"
	// KindManual is a manual .tar.gz database backup in <dataDir>/backups/manual (or a custom output path).
	KindManual Kind = "manual"
	// KindPreMigration is an automatic pre-migration .db copy in <dataDir>/backups/pre-migration.
	KindPreMigration Kind = "pre-migration"
)

const (
	// DefaultKeepScheduled is the default retention count for scheduled backups.
	DefaultKeepScheduled = 7
	// DefaultKeepPreMigration is the default retention count for pre-migration snapshots.
	DefaultKeepPreMigration = 5

	// FormatVersion is the current backup manifest schema version.
	FormatVersion = 1

	// ArchiveManifestName is the tar entry name for the JSON manifest.
	ArchiveManifestName = "manifest.json"
	// ArchiveSnapshotName is the tar entry name for the SQLite database snapshot.
	ArchiveSnapshotName = "outpost.db"

	// AuditActionBackupCreated is the audit_logs action recorded when a backup is created.
	AuditActionBackupCreated = "backup.created"

	archiveFilenamePrefix      = "outpost-backup-"
	archiveFilenameSuffix      = ".tar.gz"
	archiveTimestampLayout     = "20060102T150405Z"
	preMigrationFilenamePrefix = "outpost-pre-migration-v"
	preMigrationFilenameSuffix = ".db"
	preMigrationTimestampNano  = "20060102T150405.000000000Z"

	snapshotBusyTimeoutMS = 30000
)

// Manifest is stored as manifest.json inside every .tar.gz backup archive.
type Manifest struct {
	FormatVersion  int       `json:"format_version"`
	OutpostVersion string    `json:"outpost_version"`
	SchemaVersion  int64     `json:"schema_version"`
	CreatedAt      time.Time `json:"created_at"`
	DatabaseFile   string    `json:"database_file"`
	DatabaseSize   int64     `json:"database_size"`
	DatabaseSHA256 string    `json:"database_sha256"`
}

// Entry describes one backup artifact on disk (a scheduled or manual .tar.gz
// archive, or a pre-migration .db copy).
type Entry struct {
	Kind           Kind      `json:"kind"`
	Name           string    `json:"name"`
	Path           string    `json:"path"`
	SizeBytes      int64     `json:"size_bytes"`
	CreatedAt      time.Time `json:"created_at"`
	OutpostVersion string    `json:"outpost_version,omitempty"`
	SchemaVersion  int64     `json:"schema_version,omitempty"`
	DatabaseSHA256 string    `json:"database_sha256,omitempty"`
	// ManifestError is populated when a .tar.gz archive's manifest.json could
	// not be read during List. Empty for readable archives and pre-migration copies.
	ManifestError string `json:"manifest_error,omitempty"`

	// sequence is an optional collision suffix (-1, -2, ...) parsed from the
	// filename and used only as a deterministic tie-breaker when CreatedAt is equal.
	sequence int
}

// CreateOptions configures Create.
type CreateOptions struct {
	// DataDir is the Outpost data directory holding outpost.db and backups/.
	// Required unless both DBPath and OutputPath are provided.
	DataDir string

	// DBPath overrides the source SQLite database path (defaults to <DataDir>/outpost.db).
	DBPath string

	// Kind selects the subdirectory under <DataDir>/backups/ when OutputPath is empty.
	// Defaults to KindManual. Must be KindManual or KindScheduled when OutputPath is empty.
	Kind Kind

	// OutputPath optionally overrides where the archive is written.
	// If OutputPath is an existing directory or ends with a path separator,
	// the canonical outpost-backup-<timestamp>.tar.gz filename is created inside it.
	// Otherwise OutputPath is used as the exact destination file path.
	OutputPath string

	// Clock supplies the backup timestamp. Defaults to clock.RealClock{}.
	Clock clock.Clock

	// OutpostVersion overrides the Outpost version recorded in manifest.json.
	// Defaults to version.ServerVersion.
	OutpostVersion string
}

// CreateResult holds the created backup's on-disk Entry and verified Manifest.
type CreateResult struct {
	Entry    Entry    `json:"entry"`
	Manifest Manifest `json:"manifest"`
}

// Dir returns the root backups directory inside dataDir (<dataDir>/backups).
func Dir(dataDir string) string {
	return filepath.Join(dataDir, "backups")
}

// KindDir returns the directory for one backup kind inside dataDir.
func KindDir(dataDir string, kind Kind) (string, error) {
	if strings.TrimSpace(dataDir) == "" {
		return "", errors.New("backup: data directory is required")
	}
	switch kind {
	case KindScheduled:
		return filepath.Join(dataDir, "backups", "scheduled"), nil
	case KindManual:
		return filepath.Join(dataDir, "backups", "manual"), nil
	case KindPreMigration:
		return filepath.Join(dataDir, "backups", "pre-migration"), nil
	default:
		return "", fmt.Errorf("backup: unknown backup kind %q", kind)
	}
}

// Create snapshots the SQLite database with VACUUM INTO, packages it with
// manifest.json into a .tar.gz archive, verifies the finished archive, and
// atomically places it at the destination path.
//
// Create never takes the data-directory lock and never runs migrations, so it
// works against a stopped Instance, a running WAL Instance actively writing
// rows, or an older schema version.
func Create(ctx context.Context, opts CreateOptions) (CreateResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	dbPath := strings.TrimSpace(opts.DBPath)
	if dbPath == "" {
		if strings.TrimSpace(opts.DataDir) == "" {
			return CreateResult{}, errors.New("backup: DataDir or DBPath is required")
		}
		dbPath = filepath.Join(opts.DataDir, "outpost.db")
	}
	dbInfo, err := os.Stat(dbPath)
	if err != nil {
		return CreateResult{}, fmt.Errorf("backup: open source database %s: %w", dbPath, err)
	}
	if dbInfo.IsDir() {
		return CreateResult{}, fmt.Errorf("backup: source database path %s is a directory", dbPath)
	}

	kind := opts.Kind
	if kind == "" {
		kind = KindManual
	}
	if kind != KindManual && kind != KindScheduled {
		return CreateResult{}, fmt.Errorf("backup: Create supports manual or scheduled kind, got %q", kind)
	}

	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	now := clk.Now().UTC()

	outpostVer := strings.TrimSpace(opts.OutpostVersion)
	if outpostVer == "" {
		outpostVer = version.ServerVersion
	}

	destDir, exactPath, err := resolveOutputTarget(opts.DataDir, kind, opts.OutputPath)
	if err != nil {
		return CreateResult{}, err
	}
	if exactPath != "" {
		if err := validateExactOutputPath(dbPath, exactPath); err != nil {
			return CreateResult{}, err
		}
	}
	if err := os.MkdirAll(destDir, 0o750); err != nil {
		return CreateResult{}, fmt.Errorf("backup: create destination directory: %w", err)
	}

	workDir, err := os.MkdirTemp(destDir, ".outpost-backup-work-*")
	if err != nil {
		return CreateResult{}, fmt.Errorf("backup: create temporary work directory: %w", err)
	}
	defer func() { _ = os.RemoveAll(workDir) }()

	snapshotPath := filepath.Join(workDir, ArchiveSnapshotName)
	if err := vacuumInto(ctx, dbPath, snapshotPath); err != nil {
		return CreateResult{}, err
	}
	if err := os.Chmod(snapshotPath, 0o600); err != nil {
		return CreateResult{}, fmt.Errorf("backup: chmod snapshot: %w", err)
	}

	schemaVersion, err := readSnapshotSchemaVersion(ctx, snapshotPath)
	if err != nil {
		return CreateResult{}, fmt.Errorf("backup: read snapshot schema version: %w", err)
	}
	snapshotSize, snapshotSHA256, err := hashFileSHA256(snapshotPath)
	if err != nil {
		return CreateResult{}, fmt.Errorf("backup: hash snapshot: %w", err)
	}

	manifest := Manifest{
		FormatVersion:  FormatVersion,
		OutpostVersion: outpostVer,
		SchemaVersion:  schemaVersion,
		CreatedAt:      now,
		DatabaseFile:   ArchiveSnapshotName,
		DatabaseSize:   snapshotSize,
		DatabaseSHA256: snapshotSHA256,
	}

	tmpArchive, err := os.CreateTemp(destDir, ".outpost-backup-*.tar.gz.tmp")
	if err != nil {
		return CreateResult{}, fmt.Errorf("backup: create temporary archive: %w", err)
	}
	tmpArchivePath := tmpArchive.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpArchivePath)
		}
	}()

	if err := writeArchiveFile(tmpArchive, snapshotPath, manifest); err != nil {
		_ = tmpArchive.Close()
		return CreateResult{}, err
	}
	if err := tmpArchive.Sync(); err != nil {
		_ = tmpArchive.Close()
		return CreateResult{}, fmt.Errorf("backup: sync temporary archive: %w", err)
	}
	if err := tmpArchive.Close(); err != nil {
		return CreateResult{}, fmt.Errorf("backup: close temporary archive: %w", err)
	}

	// Remove the unarchived snapshot before post-write verification so peak disk
	// usage stays bounded and verification extracts inside workDir on the backup volume.
	_ = os.Remove(snapshotPath)

	// Verify the exact bytes written to disk before committing the archive to
	// its final path so a broken archive is never published.
	if _, err := verifyAndExtract(ctx, tmpArchivePath, "", workDir); err != nil {
		return CreateResult{}, fmt.Errorf("backup: post-write verification failed: %w", err)
	}

	finalPath, seq, err := commitArchiveFile(tmpArchivePath, destDir, exactPath, now)
	if err != nil {
		return CreateResult{}, err
	}
	cleanupTmp = false
	syncDirBestEffort(destDir)

	finalStat, err := os.Stat(finalPath)
	if err != nil {
		return CreateResult{}, fmt.Errorf("backup: stat archive: %w", err)
	}

	entry := Entry{
		Kind:           kind,
		Name:           filepath.Base(finalPath),
		Path:           finalPath,
		SizeBytes:      finalStat.Size(),
		CreatedAt:      manifest.CreatedAt,
		OutpostVersion: manifest.OutpostVersion,
		SchemaVersion:  manifest.SchemaVersion,
		DatabaseSHA256: manifest.DatabaseSHA256,
		sequence:       seq,
	}
	return CreateResult{
		Entry:    entry,
		Manifest: manifest,
	}, nil
}

func resolveOutputTarget(dataDir string, kind Kind, outputPath string) (destDir, exactPath string, err error) {
	raw := strings.TrimSpace(outputPath)
	if raw == "" {
		dir, err := KindDir(dataDir, kind)
		if err != nil {
			return "", "", err
		}
		return dir, "", nil
	}

	if strings.HasSuffix(raw, "/") || strings.HasSuffix(raw, string(filepath.Separator)) {
		return filepath.Clean(raw), "", nil
	}
	if st, statErr := os.Stat(raw); statErr == nil && st.IsDir() {
		return filepath.Clean(raw), "", nil
	}
	cleaned := filepath.Clean(raw)
	return filepath.Dir(cleaned), cleaned, nil
}

func vacuumInto(ctx context.Context, srcDBPath, dstSnapshotPath string) error {
	dsn := buildSourceDSN(srcDBPath)
	conn, err := sql.Open("sqlite", dsn)
	if err != nil {
		return fmt.Errorf("backup: open source sqlite database: %w", err)
	}
	defer func() { _ = conn.Close() }()
	conn.SetMaxOpenConns(1)

	if _, err := conn.ExecContext(ctx, "VACUUM INTO ?", dstSnapshotPath); err != nil {
		return fmt.Errorf("backup: vacuum into snapshot: %w", err)
	}
	return nil
}

func buildSourceDSN(dbPath string) string {
	q := url.Values{}
	q.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", snapshotBusyTimeoutMS))
	u := url.URL{
		Scheme:   "file",
		Path:     filepath.ToSlash(dbPath),
		RawQuery: q.Encode(),
	}
	return u.String()
}

func buildReadOnlySnapshotDSN(dbPath string) string {
	q := url.Values{}
	q.Add("mode", "ro")
	q.Add("immutable", "1")
	q.Add("_pragma", "query_only(ON)")
	u := url.URL{
		Scheme:   "file",
		Path:     filepath.ToSlash(dbPath),
		RawQuery: q.Encode(),
	}
	return u.String()
}

func readSnapshotSchemaVersion(ctx context.Context, snapshotPath string) (int64, error) {
	conn, err := sql.Open("sqlite", buildReadOnlySnapshotDSN(snapshotPath))
	if err != nil {
		return 0, fmt.Errorf("open snapshot read-only: %w", err)
	}
	defer func() { _ = conn.Close() }()
	conn.SetMaxOpenConns(1)
	return querySchemaVersion(ctx, conn)
}

func querySchemaVersion(ctx context.Context, conn *sql.DB) (int64, error) {
	var exists int
	err := conn.QueryRowContext(ctx,
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'",
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("check goose_db_version table: %w", err)
	}

	var ver int64
	if err := conn.QueryRowContext(ctx,
		"SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version WHERE is_applied",
	).Scan(&ver); err != nil {
		return 0, fmt.Errorf("query applied schema version: %w", err)
	}
	return ver, nil
}

func hashFileSHA256(path string) (int64, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, "", err
	}
	defer func() { _ = f.Close() }()

	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

func writeArchiveFile(dst *os.File, snapshotPath string, manifest Manifest) error {
	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return fmt.Errorf("backup: marshal manifest: %w", err)
	}
	manifestBytes = append(manifestBytes, '\n')

	gz := gzip.NewWriter(dst)
	tw := tar.NewWriter(gz)

	// Write manifest.json first so ReadManifest and List can inspect metadata
	// without decompressing the entire database snapshot.
	if err := tw.WriteHeader(&tar.Header{
		Typeflag: tar.TypeReg,
		Name:     ArchiveManifestName,
		Mode:     0o600,
		Size:     int64(len(manifestBytes)),
		ModTime:  manifest.CreatedAt,
		Format:   tar.FormatPAX,
	}); err != nil {
		return fmt.Errorf("backup: write manifest tar header: %w", err)
	}
	if _, err := tw.Write(manifestBytes); err != nil {
		return fmt.Errorf("backup: write manifest tar entry: %w", err)
	}

	snapFile, err := os.Open(snapshotPath)
	if err != nil {
		return fmt.Errorf("backup: open snapshot for archive: %w", err)
	}
	defer func() { _ = snapFile.Close() }()

	if err := tw.WriteHeader(&tar.Header{
		Typeflag: tar.TypeReg,
		Name:     ArchiveSnapshotName,
		Mode:     0o600,
		Size:     manifest.DatabaseSize,
		ModTime:  manifest.CreatedAt,
		Format:   tar.FormatPAX,
	}); err != nil {
		return fmt.Errorf("backup: write database tar header: %w", err)
	}
	written, err := io.Copy(tw, snapFile)
	if err != nil {
		return fmt.Errorf("backup: copy database into archive: %w", err)
	}
	if written != manifest.DatabaseSize {
		return fmt.Errorf("backup: snapshot size changed during archiving (%d != %d)", written, manifest.DatabaseSize)
	}

	if err := tw.Close(); err != nil {
		return fmt.Errorf("backup: close tar writer: %w", err)
	}
	if err := gz.Close(); err != nil {
		return fmt.Errorf("backup: close gzip writer: %w", err)
	}
	return nil
}

func validateExactOutputPath(dbPath, exactPath string) error {
	normDB := canonicalPath(dbPath)
	normOut := canonicalPath(exactPath)
	for _, forbidden := range []string{normDB, normDB + "-wal", normDB + "-shm"} {
		if normOut == forbidden {
			return fmt.Errorf("backup: refusing to write archive over database file %s", exactPath)
		}
	}
	if _, err := os.Lstat(exactPath); err == nil {
		return fmt.Errorf("backup: output file %s already exists: %w", exactPath, os.ErrExist)
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("backup: check output path %s: %w", exactPath, err)
	}
	return nil
}

func canonicalPath(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		abs = filepath.Clean(p)
	}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return resolved
	}
	// Resolve the parent directory when the target file does not exist yet
	// (e.g. /var -> /private/var on macOS).
	if resolvedDir, err := filepath.EvalSymlinks(filepath.Dir(abs)); err == nil {
		return filepath.Join(resolvedDir, filepath.Base(abs))
	}
	return abs
}

func commitArchiveFile(tmpPath, destDir, exactPath string, now time.Time) (string, int, error) {
	if exactPath != "" {
		err := os.Link(tmpPath, exactPath)
		if err == nil {
			_ = os.Remove(tmpPath)
			return exactPath, 0, nil
		}
		if errors.Is(err, os.ErrExist) {
			return "", 0, fmt.Errorf("backup: output file %s already exists: %w", exactPath, os.ErrExist)
		}
		// Fallback for filesystems that do not support hard links: still refuse to overwrite.
		if _, statErr := os.Lstat(exactPath); statErr == nil {
			return "", 0, fmt.Errorf("backup: output file %s already exists: %w", exactPath, os.ErrExist)
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return "", 0, fmt.Errorf("backup: check output path %s: %w", exactPath, statErr)
		}
		if renameErr := os.Rename(tmpPath, exactPath); renameErr != nil {
			return "", 0, fmt.Errorf("backup: move archive to %s: %w", exactPath, renameErr)
		}
		return exactPath, 0, nil
	}

	stamp := now.UTC().Format(archiveTimestampLayout)
	for seq := 0; seq < 10000; seq++ {
		var name string
		if seq == 0 {
			name = archiveFilenamePrefix + stamp + archiveFilenameSuffix
		} else {
			name = fmt.Sprintf("%s%s-%d%s", archiveFilenamePrefix, stamp, seq, archiveFilenameSuffix)
		}
		candidate := filepath.Join(destDir, name)
		err := os.Link(tmpPath, candidate)
		if err == nil {
			_ = os.Remove(tmpPath)
			return candidate, seq, nil
		}
		if errors.Is(err, os.ErrExist) {
			continue
		}
		// Fallback for filesystems that do not support hard links.
		_, statErr := os.Stat(candidate)
		if statErr == nil {
			continue
		}
		if errors.Is(statErr, os.ErrNotExist) {
			if renameErr := os.Rename(tmpPath, candidate); renameErr != nil {
				return "", 0, fmt.Errorf("backup: move archive to %s: %w", candidate, renameErr)
			}
			return candidate, seq, nil
		}
		return "", 0, fmt.Errorf("backup: commit archive to %s: %w", candidate, err)
	}
	return "", 0, fmt.Errorf("backup: exhausted unique archive names for timestamp %s", stamp)
}

func syncDirBestEffort(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = d.Sync()
	_ = d.Close()
}

// NewAuditLogParams constructs an InsertAuditLogParams row for a completed
// backup, suitable for both CLI ("cli") and Admin UI ("user") callers.
func NewAuditLogParams(res CreateResult, actorType, actorID, clientIP string, now time.Time) (sqlcgen.InsertAuditLogParams, error) {
	auditID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return sqlcgen.InsertAuditLogParams{}, err
	}
	metaBytes, err := json.Marshal(map[string]any{
		"kind":            string(res.Entry.Kind),
		"filename":        res.Entry.Name,
		"size_bytes":      res.Entry.SizeBytes,
		"schema_version":  res.Manifest.SchemaVersion,
		"database_sha256": res.Manifest.DatabaseSHA256,
	})
	if err != nil {
		return sqlcgen.InsertAuditLogParams{}, fmt.Errorf("backup: marshal audit metadata: %w", err)
	}
	var ip sql.NullString
	if strings.TrimSpace(clientIP) != "" {
		ip = sql.NullString{String: clientIP, Valid: true}
	}
	return sqlcgen.InsertAuditLogParams{
		ID:           auditID,
		ActorType:    actorType,
		ActorID:      actorID,
		Action:       AuditActionBackupCreated,
		TargetType:   sql.NullString{String: "backup", Valid: true},
		TargetID:     sql.NullString{String: res.Entry.Name, Valid: true},
		ClientIp:     ip,
		MetadataJson: string(metaBytes),
		CreatedAt:    db.FormatTime(now),
	}, nil
}

// RecordCLIAudit writes a backup.created audit_logs row with "cli" as the actor
// directly to dbPath without migrating the database. It returns (false, nil)
// when the database is on a pre-audit schema that has no audit_logs table.
func RecordCLIAudit(ctx context.Context, dbPath string, clk clock.Clock, res CreateResult) (bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if clk == nil {
		clk = clock.RealClock{}
	}
	conn, err := sql.Open("sqlite", buildSourceDSN(dbPath))
	if err != nil {
		return false, fmt.Errorf("backup: open database for audit write: %w", err)
	}
	defer func() { _ = conn.Close() }()
	conn.SetMaxOpenConns(1)

	var exists int
	err = conn.QueryRowContext(ctx,
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_logs'",
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("backup: check audit_logs table: %w", err)
	}

	params, err := NewAuditLogParams(res, "cli", "cli", "", clk.Now())
	if err != nil {
		return false, err
	}
	if err := sqlcgen.New(conn).InsertAuditLog(ctx, params); err != nil {
		return false, fmt.Errorf("backup: insert cli audit log: %w", err)
	}
	return true, nil
}
