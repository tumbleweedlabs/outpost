package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

const (
	// keepSnapshots is how many snapshots stay on disk. Older ones are deleted.
	keepSnapshots = 5

	snapshotData = "data"
	snapshotSeen = "migrations-seen"
	lockFileName = "outpost.lock"
	dbFileName   = "outpost.db"
)

// errDataIncomplete marks a restore that stopped after it had started to
// replace the dev data. The Instance must not start on what is left.
var errDataIncomplete = errors.New("the restore did not finish and the dev data is incomplete")

// takeSnapshot copies the dev data into a new snapshot and returns its name.
// It needs the data folder to itself, so the backend must be stopped.
func takeSnapshot(cfg settings, reason string) (string, error) {
	lock, err := lockData(cfg)
	if err != nil {
		return "", err
	}
	defer lock.Close()
	return snapshotLocked(cfg, reason, "", time.Now())
}

// restoreSnapshot replaces the dev data with a snapshot: the one named, or the
// newest. It saves the current data as a "pre-restore" snapshot first, so
// restoring again undoes it.
func restoreSnapshot(cfg settings, name string) (string, error) {
	// Lock first, so a snapshot taken elsewhere cannot delete the one chosen.
	lock, err := lockData(cfg)
	if err != nil {
		return "", err
	}
	defer lock.Close()

	names, err := listSnapshots(cfg)
	if err != nil {
		return "", err
	}
	if len(names) == 0 {
		return "", errors.New("there are no snapshots to restore")
	}
	if name == "" {
		name = names[0]
	} else if !slices.Contains(names, name) {
		return "", fmt.Errorf("no snapshot named %q; `make dev-snapshots` lists them", name)
	}
	source := filepath.Join(cfg.snapshotsDir(), name)
	restored, err := os.ReadDir(filepath.Join(source, snapshotData))
	if err != nil {
		return "", fmt.Errorf("read snapshot %s: %w", name, err)
	}
	if len(restored) == 0 {
		return "", fmt.Errorf("snapshot %s holds no data", name)
	}

	// Copy the snapshot next to the data first. The data in use is touched
	// only once that copy is whole, and then only by renames.
	staging := filepath.Join(cfg.stateDir(), "restore.partial")
	if err := os.RemoveAll(staging); err != nil {
		return "", err
	}
	if err := os.MkdirAll(staging, 0o750); err != nil {
		return "", err
	}
	defer os.RemoveAll(staging)
	for _, entry := range restored {
		if err := copyTree(filepath.Join(source, snapshotData, entry.Name()), filepath.Join(staging, entry.Name())); err != nil {
			return "", fmt.Errorf("copy the snapshot (the data is unchanged): %w", err)
		}
	}

	entries, err := dataEntries(cfg.DataDir)
	if err != nil {
		return "", err
	}
	saved := ""
	if len(entries) > 0 {
		if saved, err = snapshotLocked(cfg, "pre-restore", name, time.Now()); err != nil {
			return "", fmt.Errorf("save the current data before restoring (the data is unchanged): %w", err)
		}
	}
	incomplete := func(err error) error {
		if saved == "" {
			return fmt.Errorf("%w: %v", errDataIncomplete, err)
		}
		return fmt.Errorf("%w; `make dev-restore SNAPSHOT=%s` puts back what was there: %v", errDataIncomplete, saved, err)
	}
	for _, entry := range entries {
		if err := os.RemoveAll(filepath.Join(cfg.DataDir, entry)); err != nil {
			return "", incomplete(err)
		}
	}
	for _, entry := range restored {
		if err := os.Rename(filepath.Join(staging, entry.Name()), filepath.Join(cfg.DataDir, entry.Name())); err != nil {
			return "", incomplete(err)
		}
	}
	// The snapshot remembers which migrations its data had seen, so the next
	// start snapshots again before applying anything newer.
	seen, err := os.ReadFile(filepath.Join(source, snapshotSeen))
	if errors.Is(err, os.ErrNotExist) {
		err = os.Remove(cfg.seenPath())
		if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
	} else if err == nil {
		err = os.WriteFile(cfg.seenPath(), seen, 0o600)
	}
	if err != nil {
		return "", err
	}
	return name, nil
}

// listSnapshots returns snapshot names, newest first.
func listSnapshots(cfg settings) ([]string, error) {
	entries, err := os.ReadDir(cfg.snapshotsDir())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	type snapshot struct {
		name     string
		modified time.Time
	}
	var found []snapshot
	for _, entry := range entries {
		// A dot prefix marks a copy that did not finish.
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return nil, err
		}
		found = append(found, snapshot{name: entry.Name(), modified: info.ModTime()})
	}
	// Names start with the second they were taken. Two taken in the same
	// second, such as a pre-restore snapshot and the one the restarted
	// backend takes, are ordered by when they were written, not by reason.
	stamp := len("20060102-150405")
	sort.SliceStable(found, func(i, j int) bool {
		a, b := found[i], found[j]
		if a.name[:min(stamp, len(a.name))] != b.name[:min(stamp, len(b.name))] {
			return a.name > b.name
		}
		if !a.modified.Equal(b.modified) {
			return a.modified.After(b.modified)
		}
		return a.name > b.name
	})
	names := make([]string, len(found))
	for i, s := range found {
		names[i] = s.name
	}
	return names, nil
}

// snapshotBeforeNewMigrations snapshots existing dev data when the checkout
// has a migration this data has not been started with. Dev data is long-lived
// and migrations only go forward, so the snapshot is the way back when a
// migration is wrong or the checkout later moves to a branch without it.
//
// current is the migrations in the backend binary about to start.
func snapshotBeforeNewMigrations(cfg settings, current []string, logf func(string, ...any)) error {
	recorded, err := os.ReadFile(cfg.seenPath())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	fresh := newMigrations(current, strings.Fields(string(recorded)))
	if len(fresh) == 0 {
		return nil
	}
	if _, err := os.Stat(filepath.Join(cfg.DataDir, dbFileName)); err == nil {
		name, err := takeSnapshot(cfg, "pre-migration")
		if err != nil {
			return err
		}
		logf("this checkout has %d migration(s) the dev data has not run; saved snapshot %s first (`make dev-restore` puts it back)", len(fresh), name)
	}
	return os.WriteFile(cfg.seenPath(), []byte(strings.Join(current, "\n")+"\n"), 0o600)
}

func migrationNames(repo string) ([]string, error) {
	paths, err := filepath.Glob(filepath.Join(repo, "internal", "db", "migrations", "*.sql"))
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(paths))
	for _, path := range paths {
		names = append(names, filepath.Base(path))
	}
	sort.Strings(names)
	return names, nil
}

// newMigrations returns the migrations in current that seen does not have.
func newMigrations(current, seen []string) []string {
	var fresh []string
	for _, name := range current {
		if !slices.Contains(seen, name) {
			fresh = append(fresh, name)
		}
	}
	return fresh
}

// snapshotLocked does the copy. The caller holds the data lock. protect names
// a snapshot that pruning must keep.
func snapshotLocked(cfg settings, reason, protect string, now time.Time) (string, error) {
	entries, err := dataEntries(cfg.DataDir)
	if err != nil {
		return "", err
	}
	if len(entries) == 0 {
		return "", errors.New("there is no dev data to snapshot yet")
	}
	if err := os.MkdirAll(cfg.snapshotsDir(), 0o750); err != nil {
		return "", err
	}
	name := now.Format("20060102-150405") + "-" + reason
	for suffix := 2; ; suffix++ {
		if _, err := os.Stat(filepath.Join(cfg.snapshotsDir(), name)); errors.Is(err, os.ErrNotExist) {
			break
		}
		name = fmt.Sprintf("%s-%s-%d", now.Format("20060102-150405"), reason, suffix)
	}
	// Copy under a hidden name and rename at the end, so a snapshot that is
	// listed is always complete.
	partial := filepath.Join(cfg.snapshotsDir(), "."+name+".partial")
	if err := os.RemoveAll(partial); err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Join(partial, snapshotData), 0o750); err != nil {
		return "", err
	}
	for _, entry := range entries {
		if err := copyTree(filepath.Join(cfg.DataDir, entry), filepath.Join(partial, snapshotData, entry)); err != nil {
			_ = os.RemoveAll(partial)
			return "", err
		}
	}
	if seen, err := os.ReadFile(cfg.seenPath()); err == nil {
		if err := os.WriteFile(filepath.Join(partial, snapshotSeen), seen, 0o600); err != nil {
			_ = os.RemoveAll(partial)
			return "", err
		}
	}
	if err := os.Rename(partial, filepath.Join(cfg.snapshotsDir(), name)); err != nil {
		_ = os.RemoveAll(partial)
		return "", err
	}
	names, err := listSnapshots(cfg)
	if err != nil {
		return "", err
	}
	for _, old := range snapshotsToPrune(names, keepSnapshots, protect) {
		if err := os.RemoveAll(filepath.Join(cfg.snapshotsDir(), old)); err != nil {
			return "", err
		}
	}
	return name, nil
}

// snapshotsToPrune picks the snapshots to delete from a newest-first list:
// everything past the newest keep, except protect.
func snapshotsToPrune(names []string, keep int, protect string) []string {
	var prune []string
	for i, name := range names {
		if i >= keep && name != protect {
			prune = append(prune, name)
		}
	}
	return prune
}

// dataEntries lists what a snapshot covers: everything at the top of the data
// folder except the runner's own state and the lock file.
func dataEntries(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, entry := range entries {
		if name := entry.Name(); name != ".dev" && name != lockFileName {
			names = append(names, name)
		}
	}
	return names, nil
}

// copyTree copies a file or folder. On macOS it clones, which takes no extra
// disk space until either copy changes.
func copyTree(from, to string) error {
	flags := "-Rp"
	if runtime.GOOS == "darwin" {
		flags = "-cRp"
	}
	if output, err := exec.Command("cp", flags, from, to).CombinedOutput(); err != nil {
		return fmt.Errorf("copy %s: %w: %s", filepath.Base(from), err, strings.TrimSpace(string(output)))
	}
	return nil
}

func lockData(cfg settings) (*os.File, error) {
	lock, err := db.LockDataDir(cfg.DataDir)
	if err != nil {
		return nil, fmt.Errorf("the dev data is in use, so stop the live Instance first (Ctrl-C in `make dev`): %w", err)
	}
	return lock, nil
}
