package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	// KindRestoreReconcile is the durable background job kind enqueued at
	// startup when a restore_reconcile marker is present in the data directory.
	KindRestoreReconcile = "backup.restore_reconcile"

	reconcileMarkerFilename = "restore_reconcile"
)

// ReconcileMarker is persisted in <dataDir>/restore_reconcile by Restore so
// the next Outpost startup runs a background Storage Backend reconciliation
// scan for every Workspace against the restored index before clearing it.
type ReconcileMarker struct {
	RestoredAt     time.Time `json:"restored_at"`
	ArchiveName    string    `json:"archive_name"`
	OutpostVersion string    `json:"outpost_version"`
	SchemaVersion  int64     `json:"schema_version"`
	DatabaseSHA256 string    `json:"database_sha256"`
}

// ReconcileMarkerPath returns the filesystem path of the post-restore
// reconciliation marker inside dataDir.
func ReconcileMarkerPath(dataDir string) string {
	return filepath.Join(dataDir, reconcileMarkerFilename)
}

// WriteReconcileMarker atomically writes the post-restore reconciliation marker
// into dataDir with mode 0600.
func WriteReconcileMarker(dataDir string, marker ReconcileMarker) error {
	if strings.TrimSpace(dataDir) == "" {
		return errors.New("backup: data directory is required for reconcile marker")
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return fmt.Errorf("backup: create data directory for reconcile marker: %w", err)
	}
	if !marker.RestoredAt.IsZero() {
		marker.RestoredAt = marker.RestoredAt.UTC()
	}

	raw, err := json.MarshalIndent(marker, "", "  ")
	if err != nil {
		return fmt.Errorf("backup: marshal reconcile marker: %w", err)
	}
	raw = append(raw, '\n')

	tmp, err := os.CreateTemp(dataDir, ".restore_reconcile-*.tmp")
	if err != nil {
		return fmt.Errorf("backup: create temporary reconcile marker: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("backup: chmod temporary reconcile marker: %w", err)
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("backup: write temporary reconcile marker: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("backup: sync temporary reconcile marker: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("backup: close temporary reconcile marker: %w", err)
	}

	target := ReconcileMarkerPath(dataDir)
	if err := os.Rename(tmpPath, target); err != nil {
		return fmt.Errorf("backup: place reconcile marker: %w", err)
	}
	cleanup = false
	syncDirBestEffort(dataDir)
	return nil
}

// HasReconcileMarker reports whether a post-restore reconciliation marker is
// present in dataDir.
func HasReconcileMarker(dataDir string) (bool, error) {
	if strings.TrimSpace(dataDir) == "" {
		return false, errors.New("backup: data directory is required for reconcile marker")
	}
	info, err := os.Stat(ReconcileMarkerPath(dataDir))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("backup: stat reconcile marker: %w", err)
	}
	if info.IsDir() {
		return false, fmt.Errorf("backup: reconcile marker path %s is a directory", ReconcileMarkerPath(dataDir))
	}
	return true, nil
}

// ReadReconcileMarker reads and decodes the post-restore reconciliation marker
// from dataDir. It returns (ReconcileMarker{}, false, nil) when no marker exists.
func ReadReconcileMarker(dataDir string) (ReconcileMarker, bool, error) {
	if strings.TrimSpace(dataDir) == "" {
		return ReconcileMarker{}, false, errors.New("backup: data directory is required for reconcile marker")
	}
	raw, err := os.ReadFile(ReconcileMarkerPath(dataDir))
	if errors.Is(err, os.ErrNotExist) {
		return ReconcileMarker{}, false, nil
	}
	if err != nil {
		return ReconcileMarker{}, false, fmt.Errorf("backup: read reconcile marker: %w", err)
	}
	var marker ReconcileMarker
	if err := json.Unmarshal(raw, &marker); err != nil {
		return ReconcileMarker{}, true, fmt.Errorf("backup: decode reconcile marker: %w", err)
	}
	return marker, true, nil
}

// ClearReconcileMarker removes the post-restore reconciliation marker from
// dataDir. Removing an already-absent marker succeeds.
func ClearReconcileMarker(dataDir string) error {
	if strings.TrimSpace(dataDir) == "" {
		return errors.New("backup: data directory is required for reconcile marker")
	}
	err := os.Remove(ReconcileMarkerPath(dataDir))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("backup: remove reconcile marker: %w", err)
	}
	syncDirBestEffort(dataDir)
	return nil
}
