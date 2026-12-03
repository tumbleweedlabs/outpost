package backup

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const (
	// AuditActionBackupRestored is the audit_logs action recorded when a backup
	// is restored from the command line.
	AuditActionBackupRestored = "backup.restored"

	preRestoreFilenamePrefix = "outpost-pre-restore-"
	preRestoreFilenameSuffix = ".db"

	dekWrapRecordID = "dek"
	dekWrapPurpose  = "wrap_dek"
)

var (
	// ErrSchemaNewer indicates the backup archive has a schema version newer
	// than the migrations embedded in this Outpost binary.
	ErrSchemaNewer = errors.New("backup schema version is newer than this Outpost binary supports")
)

// RestoreOptions configures Restore.
type RestoreOptions struct {
	// DataDir is the Outpost data directory holding outpost.db and outpost.lock.
	DataDir string

	// ArchivePath is the .tar.gz backup archive to restore.
	ArchivePath string

	// MasterKey is the configured OUTPOST_MASTER_KEY value (if any).
	MasterKey string

	// MasterKeyFile is the configured OUTPOST_MASTER_KEY_FILE path (if any).
	MasterKeyFile string

	// Clock supplies the timestamp for the safety copy, reconcile marker, and
	// audit entry. Defaults to clock.RealClock{}.
	Clock clock.Clock

	// MigrationsFS overrides the embedded migrations used to determine the
	// highest schema version this binary knows. Defaults to db.MigrationsFS().
	MigrationsFS fs.FS
}

// RestoreResult describes a completed Restore operation.
type RestoreResult struct {
	ArchivePath         string   `json:"archive_path"`
	DBPath              string   `json:"database_path"`
	SafetyCopyPath      string   `json:"safety_copy_path,omitempty"`
	ReconcileMarkerPath string   `json:"reconcile_marker_path"`
	Manifest            Manifest `json:"manifest"`
	AuditRecorded       bool     `json:"audit_recorded"`
}

// MaxKnownSchemaVersion returns the highest migration version present in
// migrationsFS (defaulting to db.MigrationsFS()).
func MaxKnownSchemaVersion(migrationsFS fs.FS) (int64, error) {
	if migrationsFS == nil {
		migrationsFS = db.MigrationsFS()
	}
	entries, err := fs.ReadDir(migrationsFS, ".")
	if err != nil {
		return 0, fmt.Errorf("backup: read embedded migrations: %w", err)
	}
	var maxVer int64
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
			continue
		}
		prefix, _, ok := strings.Cut(strings.TrimSuffix(entry.Name(), ".sql"), "_")
		if !ok || prefix == "" {
			continue
		}
		v, err := strconv.ParseInt(prefix, 10, 64)
		if err != nil {
			return 0, fmt.Errorf("backup: parse migration version from %q: %w", entry.Name(), err)
		}
		if v > maxVer {
			maxVer = v
		}
	}
	return maxVer, nil
}

// Restore replaces <DataDir>/outpost.db from a verified backup archive in
// strict safety order:
//  1. Acquire the data-directory lock and refuse if it is held.
//  2. Verify and extract the archive into a private staging directory.
//  3. Refuse a schema version newer than this binary knows.
//  4. Verify the configured Master Key unwraps every restored DEK, stopping
//     with actionable guidance if not.
//  5. Move the current database (and any -wal/-shm sidecars) to a dated safety copy.
//  6. Atomically place the verified snapshot at <DataDir>/outpost.db.
//  7. Record the restore_reconcile marker so the next start reconciles every
//     Workspace's Storage Backend against the restored index.
//  8. Write a backup.restored audit_logs entry with "cli" as the actor (without
//     migrating an older schema).
func Restore(ctx context.Context, opts RestoreOptions) (RestoreResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	dataDir := strings.TrimSpace(opts.DataDir)
	if dataDir == "" {
		return RestoreResult{}, errors.New("backup: DataDir is required")
	}
	archivePath := strings.TrimSpace(opts.ArchivePath)
	if archivePath == "" {
		return RestoreResult{}, errors.New("backup: ArchivePath is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}

	// Step 1: Take the data-directory lock and refuse if it is held.
	lock, err := db.LockDataDir(dataDir)
	if err != nil {
		return RestoreResult{}, err
	}
	defer func() { _ = lock.Close() }()

	// Step 2: Verify the archive and extract to a private staging path on the
	// same filesystem as dataDir so placement is atomic and any refusal leaves
	// the existing database untouched.
	stageDir, err := os.MkdirTemp(dataDir, ".outpost-restore-*")
	if err != nil {
		return RestoreResult{}, fmt.Errorf("backup: create restore staging directory: %w", err)
	}
	defer func() { _ = os.RemoveAll(stageDir) }()

	stagedDBPath := filepath.Join(stageDir, ArchiveSnapshotName)
	manifest, err := ExtractVerified(ctx, archivePath, stagedDBPath)
	if err != nil {
		return RestoreResult{}, err
	}

	// Step 3: Refuse a schema newer than this binary knows.
	maxSchema, err := MaxKnownSchemaVersion(opts.MigrationsFS)
	if err != nil {
		return RestoreResult{}, err
	}
	if manifest.SchemaVersion > maxSchema {
		return RestoreResult{}, fmt.Errorf(
			"%w: archive schema version %d is newer than this binary's highest supported schema version %d; upgrade Outpost before restoring this archive",
			ErrSchemaNewer, manifest.SchemaVersion, maxSchema,
		)
	}

	// Step 4: Check the configured Master Key unwraps every restored key.
	if err := verifyRestoredMasterKey(ctx, stagedDBPath, opts.MasterKey, opts.MasterKeyFile, dataDir); err != nil {
		return RestoreResult{}, err
	}

	now := clk.Now().UTC()
	dbPath := filepath.Join(dataDir, "outpost.db")

	// Step 5: Move the current database (and any -wal/-shm sidecars) to a dated safety copy.
	safetyMove, err := moveCurrentDBToSafetyCopy(dataDir, dbPath, now)
	if err != nil {
		return RestoreResult{}, err
	}

	// Step 6: Put the verified snapshot in place, ensuring no stale WAL/SHM sidecars remain.
	if err := checkNoDestinationSidecars(dbPath); err != nil {
		_ = safetyMove.rollback()
		return RestoreResult{}, err
	}
	if err := os.Chmod(stagedDBPath, 0o600); err != nil {
		_ = safetyMove.rollback()
		return RestoreResult{}, fmt.Errorf("backup: chmod restored database: %w", err)
	}
	if err := os.Rename(stagedDBPath, dbPath); err != nil {
		_ = safetyMove.rollback()
		return RestoreResult{}, fmt.Errorf("backup: place restored database at %s: %w", dbPath, err)
	}
	syncDirBestEffort(dataDir)

	// Step 7: Record the post-restore reconcile marker.
	marker := ReconcileMarker{
		RestoredAt:     now,
		ArchiveName:    filepath.Base(archivePath),
		OutpostVersion: manifest.OutpostVersion,
		SchemaVersion:  manifest.SchemaVersion,
		DatabaseSHA256: manifest.DatabaseSHA256,
	}
	if err := WriteReconcileMarker(dataDir, marker); err != nil {
		return RestoreResult{}, fmt.Errorf(
			"backup: database restored to %s, but failed to record reconcile marker at %s: %w; "+
				"re-run 'outpost restore' after fixing directory permissions, or start Outpost to run its normal startup Storage Backend scan",
			dbPath, ReconcileMarkerPath(dataDir), err,
		)
	}

	res := RestoreResult{
		ArchivePath:         archivePath,
		DBPath:              dbPath,
		SafetyCopyPath:      safetyMove.safetyPath,
		ReconcileMarkerPath: ReconcileMarkerPath(dataDir),
		Manifest:            manifest,
	}

	// Step 8: Record the CLI audit entry in the restored database without migrating.
	recorded, err := recordRestoreCLIAudit(ctx, dbPath, clk, res)
	if err != nil {
		return res, fmt.Errorf("backup: database restored to %s, but failed to write audit entry: %w", dbPath, err)
	}
	res.AuditRecorded = recorded
	return res, nil
}

type storedEncryptionKey struct {
	ownerID    string
	wrappedDEK string
	keyID      string
}

func verifyRestoredMasterKey(ctx context.Context, snapshotPath, masterKey, masterKeyFile, dataDir string) error {
	keys, err := readSnapshotEncryptionKeys(ctx, snapshotPath)
	if err != nil {
		return fmt.Errorf("backup: read encryption keys from archive: %w", err)
	}

	ring, err := crypto.LoadKeyRingWithAutoGenerate(masterKey, masterKeyFile, dataDir, false)
	if err != nil {
		if len(keys) == 0 &&
			errors.Is(err, crypto.ErrMissingMasterKey) &&
			strings.TrimSpace(masterKey) == "" &&
			strings.TrimSpace(masterKeyFile) == "" {
			return nil
		}
		return fmt.Errorf("backup: restore refused; %w", err)
	}
	defer ring.Zeroize()

	for _, row := range keys {
		env, decErr := crypto.DecodeEnvelope(row.wrappedDEK)
		if decErr != nil {
			return fmt.Errorf(
				"backup: restore refused; %w: invalid wrapped DEK for %q (key_id=%q): %v; "+
					"check OUTPOST_MASTER_KEY, OUTPOST_MASTER_KEY_FILE, or %s before re-running 'outpost restore' "+
					"(if the original Master Key is permanently lost, see 'outpost keys reset-unreadable --help')",
				crypto.ErrMasterKeyMismatch, row.ownerID, row.keyID, decErr, crypto.AutoGeneratedKeyFileName,
			)
		}
		dek, unwrapErr := ring.Unwrap(env, crypto.BuildAAD(row.ownerID, dekWrapRecordID, dekWrapPurpose))
		if unwrapErr != nil {
			return fmt.Errorf(
				"backup: restore refused; %w: configured Master Key cannot unwrap DEK for %q (key_id=%q): %v; "+
					"restore the original %s file or set OUTPOST_MASTER_KEY / OUTPOST_MASTER_KEY_FILE to include key_id %q before re-running 'outpost restore' "+
					"(if the original Master Key is permanently lost, see 'outpost keys reset-unreadable --help')",
				crypto.ErrMasterKeyMismatch, row.ownerID, row.keyID, unwrapErr, crypto.AutoGeneratedKeyFileName, row.keyID,
			)
		}
		validLen := len(dek) == crypto.KeySize
		clear(dek)
		if !validLen {
			return fmt.Errorf(
				"backup: restore refused; %w: unwrapped DEK for %q (key_id=%q) has invalid length",
				crypto.ErrMasterKeyMismatch, row.ownerID, row.keyID,
			)
		}
	}
	return nil
}

func readSnapshotEncryptionKeys(ctx context.Context, snapshotPath string) ([]storedEncryptionKey, error) {
	conn, err := sql.Open("sqlite", buildReadOnlySnapshotDSN(snapshotPath))
	if err != nil {
		return nil, fmt.Errorf("open snapshot read-only: %w", err)
	}
	defer func() { _ = conn.Close() }()
	conn.SetMaxOpenConns(1)

	var exists int
	err = conn.QueryRowContext(ctx,
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'encryption_keys'",
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("check encryption_keys table: %w", err)
	}

	rows, err := conn.QueryContext(ctx, "SELECT owner_id, wrapped_dek, key_id FROM encryption_keys ORDER BY owner_id ASC")
	if err != nil {
		return nil, fmt.Errorf("query encryption_keys: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var out []storedEncryptionKey
	for rows.Next() {
		var k storedEncryptionKey
		if err := rows.Scan(&k.ownerID, &k.wrappedDEK, &k.keyID); err != nil {
			return nil, fmt.Errorf("scan encryption_keys: %w", err)
		}
		out = append(out, k)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate encryption_keys: %w", err)
	}
	return out, nil
}

type movedFile struct {
	from string
	to   string
}

type dbSafetyMove struct {
	safetyPath string
	moved      []movedFile
}

func (m *dbSafetyMove) rollback() error {
	var firstErr error
	for i := len(m.moved) - 1; i >= 0; i-- {
		pair := m.moved[i]
		if err := os.Rename(pair.to, pair.from); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func moveCurrentDBToSafetyCopy(dataDir, dbPath string, now time.Time) (dbSafetyMove, error) {
	info, err := os.Lstat(dbPath)
	if errors.Is(err, os.ErrNotExist) {
		// No existing database to preserve; remove any orphaned WAL/SHM sidecars
		// so stale frames can never replay onto the restored database.
		for _, suffix := range []string{"-wal", "-shm"} {
			sidecar := dbPath + suffix
			if rmErr := os.Remove(sidecar); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				return dbSafetyMove{}, fmt.Errorf("backup: remove orphaned sidecar %s: %w", sidecar, rmErr)
			}
		}
		return dbSafetyMove{}, nil
	}
	if err != nil {
		return dbSafetyMove{}, fmt.Errorf("backup: stat existing database %s: %w", dbPath, err)
	}
	if info.IsDir() {
		return dbSafetyMove{}, fmt.Errorf("backup: existing database path %s is a directory", dbPath)
	}

	safetyPath, err := allocateSafetyCopyPath(dataDir, now)
	if err != nil {
		return dbSafetyMove{}, err
	}

	res := dbSafetyMove{safetyPath: safetyPath}
	// Move the main database file and any sibling -wal / -shm sidecars together
	// so the safety copy remains intact and the destination has no sidecars.
	for _, suffix := range []string{"", "-wal", "-shm"} {
		src := dbPath + suffix
		if suffix != "" {
			if _, statErr := os.Lstat(src); errors.Is(statErr, os.ErrNotExist) {
				continue
			} else if statErr != nil {
				_ = res.rollback()
				return dbSafetyMove{}, fmt.Errorf("backup: stat sidecar %s: %w", src, statErr)
			}
		}
		dst := safetyPath + suffix
		if err := os.Rename(src, dst); err != nil {
			_ = res.rollback()
			return dbSafetyMove{}, fmt.Errorf("backup: move %s to safety copy %s: %w", src, dst, err)
		}
		res.moved = append(res.moved, movedFile{from: src, to: dst})
	}
	return res, nil
}

func allocateSafetyCopyPath(dataDir string, now time.Time) (string, error) {
	stamp := now.UTC().Format(archiveTimestampLayout)
	for seq := 0; seq < 10000; seq++ {
		var name string
		if seq == 0 {
			name = preRestoreFilenamePrefix + stamp + preRestoreFilenameSuffix
		} else {
			name = fmt.Sprintf("%s%s-%d%s", preRestoreFilenamePrefix, stamp, seq, preRestoreFilenameSuffix)
		}
		candidate := filepath.Join(dataDir, name)
		occupied := false
		for _, suffix := range []string{"", "-wal", "-shm"} {
			if _, err := os.Lstat(candidate + suffix); err == nil {
				occupied = true
				break
			} else if !errors.Is(err, os.ErrNotExist) {
				return "", fmt.Errorf("backup: check safety copy path %s: %w", candidate+suffix, err)
			}
		}
		if !occupied {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("backup: exhausted unique safety copy names for timestamp %s", stamp)
}

func recordRestoreCLIAudit(ctx context.Context, dbPath string, clk clock.Clock, res RestoreResult) (bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if clk == nil {
		clk = clock.RealClock{}
	}
	conn, err := sql.Open("sqlite", buildSourceDSN(dbPath))
	if err != nil {
		return false, fmt.Errorf("open database for restore audit write: %w", err)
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
		return false, fmt.Errorf("check audit_logs table: %w", err)
	}

	auditID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return false, err
	}
	meta := map[string]any{
		"archive":         filepath.Base(res.ArchivePath),
		"outpost_version": res.Manifest.OutpostVersion,
		"schema_version":  res.Manifest.SchemaVersion,
		"database_sha256": res.Manifest.DatabaseSHA256,
	}
	if res.SafetyCopyPath != "" {
		meta["safety_copy"] = filepath.Base(res.SafetyCopyPath)
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return false, fmt.Errorf("marshal restore audit metadata: %w", err)
	}

	if err := sqlcgen.New(conn).InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           auditID,
		ActorType:    "cli",
		ActorID:      "cli",
		Action:       AuditActionBackupRestored,
		TargetType:   sql.NullString{String: "backup", Valid: true},
		TargetID:     sql.NullString{String: filepath.Base(res.ArchivePath), Valid: true},
		MetadataJson: string(metaBytes),
		CreatedAt:    db.FormatTime(clk.Now()),
	}); err != nil {
		return false, fmt.Errorf("insert cli restore audit log: %w", err)
	}
	return true, nil
}
