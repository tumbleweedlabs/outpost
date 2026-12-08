package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

const (
	restoreIntentFilename = "restore_in_progress"

	interruptedRestoreFilenamePrefix    = "outpost-interrupted-restore-"
	preRestoreScratchpadsPrefix         = "scratchpads-pre-restore-"
	interruptedRestoreScratchpadsPrefix = "scratchpads-interrupted-restore-"

	restoreStagingPattern = ".outpost-restore-*"
)

// ErrRestoreInterrupted reports that a restore stopped part-way, so the data
// directory may hold no database, or a restored database whose Storage
// Backend reconcile was never scheduled.
var ErrRestoreInterrupted = errors.New("a restore was interrupted before it finished")

// ErrNoInterruptedRestore is returned by UndoInterruptedRestore when the data
// directory records no unfinished restore.
var ErrNoInterruptedRestore = errors.New("no interrupted restore to undo")

// RestoreIntent is written to <dataDir>/restore_in_progress before Restore
// changes anything, and removed once the restored database and its reconcile
// marker are both in place. While it exists, the data directory is mid-restore.
type RestoreIntent struct {
	StartedAt   time.Time `json:"started_at"`
	ArchivePath string    `json:"archive_path"`
	// SafetyCopyPath holds the database from before the restore. Empty when
	// the data directory had no database.
	SafetyCopyPath string `json:"safety_copy_path,omitempty"`
	// ScratchpadsSafetyDir holds the <dataDir>/scratchpads directory from
	// before the restore when one existed and step 7 moved it aside.
	ScratchpadsSafetyDir string `json:"scratchpads_safety_dir,omitempty"`
	// ScratchpadsReplaced is true once step 7 has moved or replaced
	// <dataDir>/scratchpads, so UndoInterruptedRestore knows to revert it.
	ScratchpadsReplaced bool `json:"scratchpads_replaced,omitempty"`
}

// RestoreIntentPath returns where Restore records an unfinished restore.
func RestoreIntentPath(dataDir string) string {
	return filepath.Join(dataDir, restoreIntentFilename)
}

// ReadRestoreIntent returns the unfinished restore recorded in dataDir, if any.
func ReadRestoreIntent(dataDir string) (RestoreIntent, bool, error) {
	raw, err := os.ReadFile(RestoreIntentPath(dataDir))
	if errors.Is(err, os.ErrNotExist) {
		return RestoreIntent{}, false, nil
	}
	if err != nil {
		return RestoreIntent{}, false, fmt.Errorf("backup: read %s: %w", RestoreIntentPath(dataDir), err)
	}
	var intent RestoreIntent
	if err := json.Unmarshal(raw, &intent); err != nil {
		// The file is only ever placed whole by rename, so a damaged one
		// still means a restore was under way.
		return RestoreIntent{}, true, nil
	}
	return intent, true, nil
}

// InterruptedRestoreError explains an unfinished restore and how to finish
// or undo it. It matches ErrRestoreInterrupted.
type InterruptedRestoreError struct {
	DataDir string
	Intent  RestoreIntent
}

func (e *InterruptedRestoreError) Error() string {
	return e.Summary() + ". " + e.Fix()
}

func (e *InterruptedRestoreError) Unwrap() error { return ErrRestoreInterrupted }

// Summary says what happened in one sentence, without the fix.
func (e *InterruptedRestoreError) Summary() string {
	archive := "a backup"
	if e.Intent.ArchivePath != "" {
		archive = e.Intent.ArchivePath
	}
	return fmt.Sprintf("A restore of %s into %s was interrupted before it finished, so Outpost will not start on this data directory", archive, e.DataDir)
}

// Fix names where the earlier database is and the commands that finish or
// undo the restore.
func (e *InterruptedRestoreError) Fix() string {
	before := "There was no database before the restore."
	if e.Intent.SafetyCopyPath != "" {
		before = fmt.Sprintf("The database from before the restore is safe at %s.", e.Intent.SafetyCopyPath)
	}
	finish := "outpost restore <archive>"
	if e.Intent.ArchivePath != "" {
		finish = "outpost restore " + e.Intent.ArchivePath
	}
	return fmt.Sprintf("%s To finish the restore, run '%s'. To go back to the database from before the restore, run 'outpost restore --undo'.", before, finish)
}

// CheckNoInterruptedRestore returns an *InterruptedRestoreError when dataDir
// records an unfinished restore. Starting Outpost then would create an empty
// database, or skip the post-restore Storage Backend reconcile.
func CheckNoInterruptedRestore(dataDir string) error {
	intent, found, err := ReadRestoreIntent(dataDir)
	if err != nil {
		return err
	}
	if !found {
		return nil
	}
	return &InterruptedRestoreError{DataDir: dataDir, Intent: intent}
}

func writeRestoreIntent(dataDir string, intent RestoreIntent) error {
	intent.StartedAt = intent.StartedAt.UTC()
	raw, err := json.MarshalIndent(intent, "", "  ")
	if err != nil {
		return fmt.Errorf("backup: marshal restore record: %w", err)
	}
	return writeFileAtomic(dataDir, RestoreIntentPath(dataDir), append(raw, '\n'))
}

func clearRestoreIntent(dataDir string) error {
	if err := os.Remove(RestoreIntentPath(dataDir)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("backup: remove %s: %w", RestoreIntentPath(dataDir), err)
	}
	syncDirBestEffort(dataDir)
	return nil
}

// writeFileAtomic places raw at target with mode 0600 through a synced
// temporary file and a rename, then syncs the directory.
func writeFileAtomic(dataDir, target string, raw []byte) error {
	tmp, err := os.CreateTemp(dataDir, "."+filepath.Base(target)+"-*.tmp")
	if err != nil {
		return fmt.Errorf("backup: create temporary %s: %w", filepath.Base(target), err)
	}
	tmpPath := tmp.Name()
	placed := false
	defer func() {
		if !placed {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("backup: chmod temporary %s: %w", filepath.Base(target), err)
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("backup: write temporary %s: %w", filepath.Base(target), err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("backup: sync temporary %s: %w", filepath.Base(target), err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("backup: close temporary %s: %w", filepath.Base(target), err)
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return fmt.Errorf("backup: place %s: %w", target, err)
	}
	placed = true
	syncDirBestEffort(dataDir)
	return nil
}

// removeStaleRestoreStaging deletes staging folders an interrupted restore
// left behind. The caller holds the data-directory lock, so no restore is
// using them.
func removeStaleRestoreStaging(dataDir string) error {
	matches, err := filepath.Glob(filepath.Join(dataDir, restoreStagingPattern))
	if err != nil {
		return fmt.Errorf("backup: find old restore staging folders: %w", err)
	}
	for _, dir := range matches {
		if err := os.RemoveAll(dir); err != nil {
			return fmt.Errorf("backup: remove old restore staging folder %s: %w", dir, err)
		}
	}
	return nil
}

// UndoOptions configures UndoInterruptedRestore.
type UndoOptions struct {
	DataDir string
	Clock   clock.Clock
}

// UndoResult describes what UndoInterruptedRestore put back.
type UndoResult struct {
	DBPath string `json:"database_path"`
	// RestoredFrom is the safety copy moved back to DBPath; empty when the
	// data directory had no database before the restore.
	RestoredFrom string `json:"restored_from,omitempty"`
	// SetAsidePath holds the half-restored database, when one was in place.
	SetAsidePath string `json:"set_aside_path,omitempty"`
}

// UndoInterruptedRestore puts the data directory back as it was before an
// interrupted restore: the half-restored database, if any, is moved aside
// and the safety copy is moved back to outpost.db. Nothing is deleted.
func UndoInterruptedRestore(opts UndoOptions) (UndoResult, error) {
	dataDir := strings.TrimSpace(opts.DataDir)
	if dataDir == "" {
		return UndoResult{}, errors.New("backup: DataDir is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	lock, err := db.LockDataDir(dataDir)
	if err != nil {
		return UndoResult{}, err
	}
	defer func() { _ = lock.Close() }()

	intent, found, err := ReadRestoreIntent(dataDir)
	if err != nil {
		return UndoResult{}, err
	}
	if !found {
		return UndoResult{}, fmt.Errorf("backup: %w in %s", ErrNoInterruptedRestore, dataDir)
	}
	if err := removeStaleRestoreStaging(dataDir); err != nil {
		return UndoResult{}, err
	}

	dbPath := filepath.Join(dataDir, "outpost.db")
	res := UndoResult{DBPath: dbPath, RestoredFrom: intent.SafetyCopyPath}

	if intent.SafetyCopyPath != "" {
		if _, err := os.Lstat(intent.SafetyCopyPath); err != nil {
			return UndoResult{}, fmt.Errorf("backup: cannot undo the restore: safety copy %s: %w", intent.SafetyCopyPath, err)
		}
	}
	if intent.ScratchpadsSafetyDir != "" {
		if _, err := os.Lstat(intent.ScratchpadsSafetyDir); err != nil {
			return UndoResult{}, fmt.Errorf("backup: cannot undo the restore: scratchpads safety copy %s: %w", intent.ScratchpadsSafetyDir, err)
		}
	}

	now := clk.Now()
	aside, err := setAsideDatabase(dataDir, dbPath, now)
	if err != nil {
		return UndoResult{}, err
	}
	res.SetAsidePath = aside.safetyPath

	if intent.SafetyCopyPath != "" {
		// The restore moved the database first and its sidecars after, so a
		// stop in between leaves the sidecars at outpost.db, where moving the
		// database back rejoins them.
		for _, suffix := range []string{"", "-wal", "-shm"} {
			src := intent.SafetyCopyPath + suffix
			if _, err := os.Lstat(src); errors.Is(err, os.ErrNotExist) && suffix != "" {
				continue
			}
			dst := dbPath + suffix
			if _, err := os.Lstat(dst); err == nil {
				return res, fmt.Errorf("backup: cannot move %s back: %s already exists", src, dst)
			}
			if err := os.Rename(src, dst); err != nil {
				return res, fmt.Errorf("backup: move %s back to %s: %w", src, dst, err)
			}
		}
		syncDirBestEffort(dataDir)
	}

	if intent.ScratchpadsReplaced || intent.ScratchpadsSafetyDir != "" {
		scratchDir := filepath.Join(dataDir, "scratchpads")
		if _, err := setAsideScratchpadsDir(dataDir, scratchDir, now); err != nil {
			return res, err
		}
		if intent.ScratchpadsSafetyDir != "" {
			if err := os.Rename(intent.ScratchpadsSafetyDir, scratchDir); err != nil {
				return res, fmt.Errorf("backup: move %s back to %s: %w", intent.ScratchpadsSafetyDir, scratchDir, err)
			}
		}
		syncDirBestEffort(dataDir)
	}

	if err := clearRestoreIntent(dataDir); err != nil {
		return res, err
	}
	return res, nil
}

// setAsideScratchpadsDir moves <dataDir>/scratchpads, when present, to a dated
// scratchpads-interrupted-restore-<time> directory without deleting anything.
func setAsideScratchpadsDir(dataDir, scratchDir string, now time.Time) (string, error) {
	if _, err := os.Lstat(scratchDir); errors.Is(err, os.ErrNotExist) {
		return "", nil
	} else if err != nil {
		return "", fmt.Errorf("backup: stat %s: %w", scratchDir, err)
	}
	asideDir, err := allocateDatedDirPath(dataDir, interruptedRestoreScratchpadsPrefix, now)
	if err != nil {
		return "", err
	}
	if err := os.Rename(scratchDir, asideDir); err != nil {
		return "", fmt.Errorf("backup: move %s to %s: %w", scratchDir, asideDir, err)
	}
	return asideDir, nil
}

// setAsideDatabase moves outpost.db and its sidecars, when present, to a
// dated outpost-interrupted-restore-<time>.db name.
func setAsideDatabase(dataDir, dbPath string, now time.Time) (dbSafetyMove, error) {
	if _, err := os.Lstat(dbPath); errors.Is(err, os.ErrNotExist) {
		return dbSafetyMove{}, nil
	} else if err != nil {
		return dbSafetyMove{}, fmt.Errorf("backup: stat %s: %w", dbPath, err)
	}
	asidePath, err := allocateDatedDBPath(dataDir, interruptedRestoreFilenamePrefix, now)
	if err != nil {
		return dbSafetyMove{}, err
	}
	return moveDatabaseFiles(dbPath, asidePath)
}
