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
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const (
	// AuditActionBackupRestored is the audit_logs action recorded when a backup
	// is restored from the command line.
	AuditActionBackupRestored = "backup.restored"

	preRestoreFilenamePrefix = "outpost-pre-restore-"
	preRestoreFilenameSuffix = ".db"

	crashAfterDatabaseMoved     = "database_moved"
	crashAfterSnapshotPlaced    = "snapshot_placed"
	crashAfterScratchpadsSynced = "scratchpads_synced"

	dekWrapRecordID = "dek"
	dekWrapPurpose  = "wrap_dek"
)

var (
	// ErrSchemaNewer indicates the backup archive has a schema version newer
	// than the migrations embedded in this Outpost binary.
	ErrSchemaNewer = errors.New("backup schema version is newer than this Outpost binary supports")
)

// errRestoreCrashed is returned when a test's crash point stops restore as if
// the process died there: nothing is rolled back or cleared.
var errRestoreCrashed = errors.New("backup: restore stopped by test crash point")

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
	ArchivePath    string `json:"archive_path"`
	DBPath         string `json:"database_path"`
	SafetyCopyPath string `json:"safety_copy_path,omitempty"`
	// SetAsidePath holds the database an interrupted earlier restore had
	// already put in place, kept under its own name when this run finished
	// that restore.
	SetAsidePath        string   `json:"set_aside_path,omitempty"`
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
//  5. Record the restore in <DataDir>/restore_in_progress, then move the
//     current database (and any -wal/-shm sidecars) to a dated safety copy.
//     When an earlier restore was interrupted, its safety copy is kept as the
//     one to report and whatever it left at outpost.db is moved aside.
//  6. Atomically place the verified snapshot at <DataDir>/outpost.db.
//  7. Record the restore_reconcile marker so the next start reconciles every
//     Workspace's Storage Backend against the restored index, then clear the
//     restore record.
//  8. Write a backup.restored audit_logs entry with "cli" as the actor (without
//     migrating an older schema).
func Restore(ctx context.Context, opts RestoreOptions) (RestoreResult, error) {
	return restore(ctx, opts, "")
}

// restore is Restore with a crash point for tests: when crashAt names a
// point, it returns errRestoreCrashed there.
func restore(ctx context.Context, opts RestoreOptions, crashAt string) (RestoreResult, error) {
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

	// An earlier restore that stopped part-way is finished by this one. Its
	// safety copy, not whatever is at outpost.db now, holds the database from
	// before that restore.
	earlier, resuming, err := ReadRestoreIntent(dataDir)
	if err != nil {
		return RestoreResult{}, err
	}
	if err := removeStaleRestoreStaging(dataDir); err != nil {
		return RestoreResult{}, err
	}

	// Step 2: Verify the archive and extract to a private staging path on the
	// same filesystem as dataDir so placement is atomic and any refusal leaves
	// the existing database untouched.
	stageDir, err := os.MkdirTemp(dataDir, restoreStagingPattern)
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
	absArchive, err := filepath.Abs(archivePath)
	if err != nil {
		absArchive = archivePath
	}

	// Step 5: Record the restore, then move the current database (and any
	// -wal/-shm sidecars) to a dated safety copy. Until the restore record
	// is cleared, serve refuses to start and doctor reports how to finish
	// or undo the restore.
	var (
		safetyPath           string
		scratchpadsSafetyDir string
		scratchpadsReplaced  bool
		move                 dbSafetyMove
		asidePath            string
	)
	if resuming {
		safetyPath = earlier.SafetyCopyPath
		scratchpadsSafetyDir = earlier.ScratchpadsSafetyDir
		scratchpadsReplaced = earlier.ScratchpadsReplaced
		if err := writeRestoreIntent(dataDir, RestoreIntent{
			StartedAt:            now,
			ArchivePath:          absArchive,
			SafetyCopyPath:       safetyPath,
			ScratchpadsSafetyDir: scratchpadsSafetyDir,
			ScratchpadsReplaced:  scratchpadsReplaced,
		}); err != nil {
			return RestoreResult{}, err
		}
		if _, statErr := os.Lstat(dbPath); errors.Is(statErr, os.ErrNotExist) && safetyPath != "" {
			if err := moveStraySidecars(dbPath, safetyPath); err != nil {
				return RestoreResult{}, err
			}
		}
		// What is at outpost.db now came from the interrupted restore. Keep
		// it under its own name rather than deleting it.
		if move, err = setAsideDatabase(dataDir, dbPath, now); err != nil {
			return RestoreResult{}, err
		}
		asidePath = move.safetyPath
	} else {
		if safetyPath, err = planSafetyCopy(dataDir, dbPath, now); err != nil {
			return RestoreResult{}, err
		}
		if err := writeRestoreIntent(dataDir, RestoreIntent{StartedAt: now, ArchivePath: absArchive, SafetyCopyPath: safetyPath}); err != nil {
			return RestoreResult{}, err
		}
		if safetyPath != "" {
			if move, err = moveDatabaseFiles(dbPath, safetyPath); err != nil {
				_ = clearRestoreIntent(dataDir)
				return RestoreResult{}, err
			}
		}
	}
	// undoMove puts back what step 5 moved after a refusal in step 6. A
	// restore that was already interrupted stays recorded as interrupted.
	undoMove := func() {
		if move.rollback() == nil && !resuming {
			_ = clearRestoreIntent(dataDir)
		}
	}
	if crashAt == crashAfterDatabaseMoved {
		return RestoreResult{}, errRestoreCrashed
	}

	// Step 6: Put the verified snapshot in place, ensuring no stale WAL/SHM sidecars remain.
	if err := checkNoDestinationSidecars(dbPath); err != nil {
		undoMove()
		return RestoreResult{}, err
	}
	if err := os.Chmod(stagedDBPath, 0o600); err != nil {
		undoMove()
		return RestoreResult{}, fmt.Errorf("backup: chmod restored database: %w", err)
	}
	if err := os.Rename(stagedDBPath, dbPath); err != nil {
		undoMove()
		return RestoreResult{}, fmt.Errorf("backup: place restored database at %s: %w", dbPath, err)
	}
	syncDirBestEffort(dataDir)
	if crashAt == crashAfterSnapshotPlaced {
		return RestoreResult{}, errRestoreCrashed
	}

	// Step 7: Sync private on-disk Scratchpad files from the restored database
	// (preserving any pre-restore scratchpads directory under a dated safety
	// copy so UndoInterruptedRestore can put it back untouched), record the
	// post-restore reconcile marker, then clear the restore record.
	if err := syncRestoredScratchpads(ctx, dataDir, stageDir, dbPath, now, RestoreIntent{
		StartedAt:            now,
		ArchivePath:          absArchive,
		SafetyCopyPath:       safetyPath,
		ScratchpadsSafetyDir: scratchpadsSafetyDir,
		ScratchpadsReplaced:  scratchpadsReplaced,
	}); err != nil {
		return RestoreResult{}, fmt.Errorf(
			"backup: database restored to %s, but failed to sync restored Scratchpad files: %w; "+
				"re-run 'outpost restore %s' after fixing directory permissions",
			dbPath, err, absArchive,
		)
	}
	if crashAt == crashAfterScratchpadsSynced {
		return RestoreResult{}, errRestoreCrashed
	}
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
				"re-run 'outpost restore %s' after fixing directory permissions",
			dbPath, ReconcileMarkerPath(dataDir), err, absArchive,
		)
	}
	if err := clearRestoreIntent(dataDir); err != nil {
		return RestoreResult{}, fmt.Errorf("backup: database restored to %s, but %w", dbPath, err)
	}

	res := RestoreResult{
		ArchivePath:         archivePath,
		DBPath:              dbPath,
		SafetyCopyPath:      safetyPath,
		SetAsidePath:        asidePath,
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

// planSafetyCopy returns the dated name the current database will move to,
// or "" when there is no database to keep. With no database, it removes
// orphaned -wal/-shm sidecars so stale frames can never replay onto the
// restored database.
func planSafetyCopy(dataDir, dbPath string, now time.Time) (string, error) {
	info, err := os.Lstat(dbPath)
	if errors.Is(err, os.ErrNotExist) {
		for _, suffix := range []string{"-wal", "-shm"} {
			sidecar := dbPath + suffix
			if rmErr := os.Remove(sidecar); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				return "", fmt.Errorf("backup: remove orphaned sidecar %s: %w", sidecar, rmErr)
			}
		}
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("backup: stat existing database %s: %w", dbPath, err)
	}
	if info.IsDir() {
		return "", fmt.Errorf("backup: existing database path %s is a directory", dbPath)
	}
	return allocateDatedDBPath(dataDir, preRestoreFilenamePrefix, now)
}

// moveDatabaseFiles moves the database file and any sibling -wal / -shm
// sidecars to dest together, so the copy stays whole and dbPath is left with
// no sidecars. A failure part-way moves back what already moved.
func moveDatabaseFiles(dbPath, dest string) (dbSafetyMove, error) {
	res := dbSafetyMove{safetyPath: dest}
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
		dst := dest + suffix
		if err := os.Rename(src, dst); err != nil {
			_ = res.rollback()
			return dbSafetyMove{}, fmt.Errorf("backup: move %s to %s: %w", src, dst, err)
		}
		res.moved = append(res.moved, movedFile{from: src, to: dst})
	}
	return res, nil
}

// moveStraySidecars moves -wal / -shm files left at dbPath to the safety
// copy. A restore moves the database first and its sidecars after, so a stop
// in between leaves them behind with no database beside them.
func moveStraySidecars(dbPath, safetyPath string) error {
	for _, suffix := range []string{"-wal", "-shm"} {
		src := dbPath + suffix
		if _, err := os.Lstat(src); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return fmt.Errorf("backup: stat %s: %w", src, err)
		}
		dst := safetyPath + suffix
		if _, err := os.Lstat(dst); err == nil {
			return fmt.Errorf("backup: both %s and %s exist; move one away by hand before re-running 'outpost restore'", src, dst)
		}
		if err := os.Rename(src, dst); err != nil {
			return fmt.Errorf("backup: move %s to safety copy %s: %w", src, dst, err)
		}
	}
	return nil
}

func allocateDatedDBPath(dataDir, prefix string, now time.Time) (string, error) {
	stamp := now.UTC().Format(archiveTimestampLayout)
	for seq := 0; seq < 10000; seq++ {
		var name string
		if seq == 0 {
			name = prefix + stamp + preRestoreFilenameSuffix
		} else {
			name = fmt.Sprintf("%s%s-%d%s", prefix, stamp, seq, preRestoreFilenameSuffix)
		}
		candidate := filepath.Join(dataDir, name)
		occupied := false
		for _, suffix := range []string{"", "-wal", "-shm"} {
			if _, err := os.Lstat(candidate + suffix); err == nil {
				occupied = true
				break
			} else if !errors.Is(err, os.ErrNotExist) {
				return "", fmt.Errorf("backup: check %s: %w", candidate+suffix, err)
			}
		}
		if !occupied {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("backup: exhausted unique database copy names for timestamp %s", stamp)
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

func allocateDatedDirPath(dataDir, prefix string, now time.Time) (string, error) {
	stamp := now.UTC().Format(archiveTimestampLayout)
	for seq := 0; seq < 10000; seq++ {
		var name string
		if seq == 0 {
			name = prefix + stamp
		} else {
			name = fmt.Sprintf("%s%s-%d", prefix, stamp, seq)
		}
		candidate := filepath.Join(dataDir, name)
		if _, err := os.Lstat(candidate); errors.Is(err, os.ErrNotExist) {
			return candidate, nil
		} else if err != nil {
			return "", fmt.Errorf("backup: check %s: %w", candidate, err)
		}
	}
	return "", fmt.Errorf("backup: exhausted unique directory copy names for timestamp %s", stamp)
}

// syncRestoredScratchpads stages the restored note_scratchpads rows into
// <stageDir>/scratchpads, moves any pre-restore <dataDir>/scratchpads aside to
// a dated safety copy recorded in restore_in_progress, and atomically places
// the restored directory so an interrupted restore can be undone without loss.
func syncRestoredScratchpads(ctx context.Context, dataDir, stageDir, dbPath string, now time.Time, intent RestoreIntent) error {
	conn, err := sql.Open("sqlite", buildReadOnlySnapshotDSN(dbPath))
	if err != nil {
		return fmt.Errorf("open restored database: %w", err)
	}
	defer func() { _ = conn.Close() }()
	conn.SetMaxOpenConns(1)

	desired := make(map[string][]byte)
	var tableExists int
	err = conn.QueryRowContext(ctx,
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'note_scratchpads'",
	).Scan(&tableExists)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("check note_scratchpads table: %w", err)
	}
	if err == nil {
		rows, qErr := conn.QueryContext(ctx, "SELECT workspace_id, content FROM note_scratchpads")
		if qErr != nil {
			return fmt.Errorf("query note_scratchpads: %w", qErr)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var wsID, content string
			if scanErr := rows.Scan(&wsID, &content); scanErr != nil {
				return fmt.Errorf("scan note_scratchpads: %w", scanErr)
			}
			if !drive.IsSafeScratchpadWorkspaceID(wsID) {
				continue
			}
			desired[wsID+".md"] = []byte(content)
		}
		if rowsErr := rows.Err(); rowsErr != nil {
			return fmt.Errorf("iterate note_scratchpads: %w", rowsErr)
		}
	}

	scratchDir := filepath.Join(dataDir, "scratchpads")
	_, statErr := os.Lstat(scratchDir)
	hasExisting := statErr == nil
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return fmt.Errorf("stat scratchpads directory: %w", statErr)
	}
	if !hasExisting && len(desired) == 0 {
		return nil
	}

	var stagedDir string
	if len(desired) > 0 {
		stagedDir = filepath.Join(stageDir, "scratchpads")
		if err := os.Mkdir(stagedDir, 0o700); err != nil {
			return fmt.Errorf("create staged scratchpads directory: %w", err)
		}
		if err := os.Chmod(stagedDir, 0o700); err != nil {
			return fmt.Errorf("chmod staged scratchpads directory: %w", err)
		}
		root, err := os.OpenRoot(stagedDir)
		if err != nil {
			return fmt.Errorf("open staged scratchpads directory: %w", err)
		}
		for fileName, content := range desired {
			f, openErr := root.OpenFile(fileName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if openErr != nil {
				_ = root.Close()
				return fmt.Errorf("create staged scratchpad file %s: %w", fileName, openErr)
			}
			if chmodErr := f.Chmod(0o600); chmodErr != nil {
				_ = f.Close()
				_ = root.Close()
				return fmt.Errorf("chmod staged scratchpad file %s: %w", fileName, chmodErr)
			}
			if len(content) > 0 {
				if _, wErr := f.Write(content); wErr != nil {
					_ = f.Close()
					_ = root.Close()
					return fmt.Errorf("write staged scratchpad file %s: %w", fileName, wErr)
				}
			}
			if syncErr := f.Sync(); syncErr != nil {
				_ = f.Close()
				_ = root.Close()
				return fmt.Errorf("sync staged scratchpad file %s: %w", fileName, syncErr)
			}
			if closeErr := f.Close(); closeErr != nil {
				_ = root.Close()
				return fmt.Errorf("close staged scratchpad file %s: %w", fileName, closeErr)
			}
		}
		if err := root.Close(); err != nil {
			return fmt.Errorf("close staged scratchpads directory: %w", err)
		}
		syncDirBestEffort(stagedDir)
	}

	if hasExisting {
		if !intent.ScratchpadsReplaced && intent.ScratchpadsSafetyDir == "" {
			safetyDir, err := allocateDatedDirPath(dataDir, preRestoreScratchpadsPrefix, now)
			if err != nil {
				return err
			}
			prevIntent := intent
			intent.ScratchpadsSafetyDir = safetyDir
			intent.ScratchpadsReplaced = true
			if err := writeRestoreIntent(dataDir, intent); err != nil {
				return err
			}
			if err := os.Rename(scratchDir, safetyDir); err != nil {
				_ = writeRestoreIntent(dataDir, prevIntent)
				return fmt.Errorf("move pre-restore scratchpads to %s: %w", safetyDir, err)
			}
		} else {
			intent.ScratchpadsReplaced = true
			if err := writeRestoreIntent(dataDir, intent); err != nil {
				return err
			}
			if _, err := setAsideScratchpadsDir(dataDir, scratchDir, now); err != nil {
				return err
			}
		}
	} else if !intent.ScratchpadsReplaced {
		intent.ScratchpadsReplaced = true
		if err := writeRestoreIntent(dataDir, intent); err != nil {
			return err
		}
	}

	if stagedDir != "" {
		if err := os.Rename(stagedDir, scratchDir); err != nil {
			return fmt.Errorf("place restored scratchpads directory: %w", err)
		}
	}
	syncDirBestEffort(dataDir)
	return nil
}
