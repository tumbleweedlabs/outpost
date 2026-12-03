package backup

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// PruneOptions configures retention counts for Prune.
//
// Each non-zero Keep* field prunes that backup kind down to max(count, 1)
// newest entries so the newest backup of each pruned kind is always kept.
// A zero value leaves that kind untouched.
type PruneOptions struct {
	KeepScheduled    int
	KeepPreMigration int
	KeepManual       int
}

// DefaultPruneOptions returns the standard automatic retention policy: keep
// the 7 newest scheduled backups and the 5 newest pre-migration snapshots,
// leaving manual backups untouched.
func DefaultPruneOptions() PruneOptions {
	return PruneOptions{
		KeepScheduled:    DefaultKeepScheduled,
		KeepPreMigration: DefaultKeepPreMigration,
	}
}

// PruneResult reports which backups were removed and which were kept.
type PruneResult struct {
	Deleted []Entry
	Kept    []Entry
}

// List returns all recognized backups in dataDir for the requested kinds,
// sorted newest first. When no kinds are passed, all three kinds
// (KindScheduled, KindManual, KindPreMigration) are listed.
//
// Missing backup subdirectories are treated as empty rather than an error.
func List(dataDir string, kinds ...Kind) ([]Entry, error) {
	if len(kinds) == 0 {
		kinds = []Kind{KindScheduled, KindManual, KindPreMigration}
	}

	seenKind := make(map[Kind]bool, len(kinds))
	var entries []Entry
	for _, kind := range kinds {
		if seenKind[kind] {
			continue
		}
		seenKind[kind] = true

		list, err := listKind(dataDir, kind)
		if err != nil {
			return nil, err
		}
		entries = append(entries, list...)
	}

	sortEntriesNewestFirst(entries)
	return entries, nil
}

// Latest returns the newest backup matching the given kinds (or any kind when
// kinds is empty). It returns (Entry{}, false, nil) when no backups exist.
func Latest(dataDir string, kinds ...Kind) (Entry, bool, error) {
	entries, err := List(dataDir, kinds...)
	if err != nil {
		return Entry{}, false, err
	}
	if len(entries) == 0 {
		return Entry{}, false, nil
	}
	return entries[0], true, nil
}

// PruneKind deletes older backups of kind in dataDir, keeping the newest keep
// entries. Regardless of keep (even if keep <= 0), the newest backup of kind
// is always preserved.
func PruneKind(dataDir string, kind Kind, keep int) (PruneResult, error) {
	if keep < 1 {
		keep = 1
	}
	entries, err := listKind(dataDir, kind)
	if err != nil {
		return PruneResult{}, err
	}
	sortEntriesNewestFirst(entries)

	if len(entries) <= keep {
		return PruneResult{Kept: entries}, nil
	}

	kept := append([]Entry(nil), entries[:keep]...)
	toDelete := entries[keep:]
	deleted := make([]Entry, 0, len(toDelete))

	for _, e := range toDelete {
		if err := os.Remove(e.Path); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return PruneResult{Deleted: deleted, Kept: kept}, fmt.Errorf("backup: remove %s: %w", e.Path, err)
		}
		deleted = append(deleted, e)
	}
	return PruneResult{
		Deleted: deleted,
		Kept:    kept,
	}, nil
}

// Prune enforces the configured retention counts across scheduled,
// pre-migration, and (optionally) manual backups. Any kind with a zero count in
// opts is left untouched; any non-zero count keeps at least the newest 1 backup
// of that kind.
func Prune(dataDir string, opts PruneOptions) (PruneResult, error) {
	var total PruneResult
	plan := []struct {
		kind Kind
		keep int
	}{
		{KindScheduled, opts.KeepScheduled},
		{KindPreMigration, opts.KeepPreMigration},
		{KindManual, opts.KeepManual},
	}
	for _, item := range plan {
		if item.keep == 0 {
			continue
		}
		res, err := PruneKind(dataDir, item.kind, item.keep)
		total.Deleted = append(total.Deleted, res.Deleted...)
		total.Kept = append(total.Kept, res.Kept...)
		if err != nil {
			return total, err
		}
	}
	sortEntriesNewestFirst(total.Deleted)
	sortEntriesNewestFirst(total.Kept)
	return total, nil
}

func listKind(dataDir string, kind Kind) ([]Entry, error) {
	dir, err := KindDir(dataDir, kind)
	if err != nil {
		return nil, err
	}
	dirEntries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("backup: read %s backup directory: %w", kind, err)
	}

	var out []Entry
	for _, de := range dirEntries {
		name := de.Name()
		if de.IsDir() || strings.HasPrefix(name, ".") {
			continue
		}
		fullPath := filepath.Join(dir, name)
		info, err := de.Info()
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, fmt.Errorf("backup: stat %s: %w", fullPath, err)
		}
		if !info.Mode().IsRegular() {
			continue
		}

		switch kind {
		case KindScheduled, KindManual:
			ts, seq, ok := parseArchiveFilename(name)
			if !ok {
				continue
			}
			entry := Entry{
				Kind:      kind,
				Name:      name,
				Path:      fullPath,
				SizeBytes: info.Size(),
				CreatedAt: ts,
				sequence:  seq,
			}
			if m, err := ReadManifest(fullPath); err == nil {
				entry.CreatedAt = m.CreatedAt.UTC()
				entry.OutpostVersion = m.OutpostVersion
				entry.SchemaVersion = m.SchemaVersion
				entry.DatabaseSHA256 = m.DatabaseSHA256
			} else {
				entry.ManifestError = err.Error()
			}
			out = append(out, entry)

		case KindPreMigration:
			schemaVer, ts, seq, ok := parsePreMigrationFilename(name)
			if !ok {
				continue
			}
			out = append(out, Entry{
				Kind:          KindPreMigration,
				Name:          name,
				Path:          fullPath,
				SizeBytes:     info.Size(),
				CreatedAt:     ts,
				SchemaVersion: schemaVer,
				sequence:      seq,
			})
		}
	}
	return out, nil
}

func sortEntriesNewestFirst(entries []Entry) {
	slices.SortFunc(entries, func(a, b Entry) int {
		if !a.CreatedAt.Equal(b.CreatedAt) {
			if a.CreatedAt.After(b.CreatedAt) {
				return -1
			}
			return 1
		}
		if a.sequence != b.sequence {
			if a.sequence > b.sequence {
				return -1
			}
			return 1
		}
		if a.Name != b.Name {
			if a.Name > b.Name {
				return -1
			}
			return 1
		}
		return strings.Compare(string(a.Kind), string(b.Kind))
	})
}

func parseArchiveFilename(name string) (time.Time, int, bool) {
	if !strings.HasPrefix(name, archiveFilenamePrefix) || !strings.HasSuffix(name, archiveFilenameSuffix) {
		return time.Time{}, 0, false
	}
	body := strings.TrimSuffix(strings.TrimPrefix(name, archiveFilenamePrefix), archiveFilenameSuffix)
	if body == "" {
		return time.Time{}, 0, false
	}

	stamp := body
	seq := 0
	if idx := strings.LastIndex(body, "-"); idx >= 0 {
		n, err := strconv.Atoi(body[idx+1:])
		if err != nil || n < 1 {
			return time.Time{}, 0, false
		}
		seq = n
		stamp = body[:idx]
	}

	ts, ok := parseBackupTimestamp(stamp)
	if !ok {
		return time.Time{}, 0, false
	}
	return ts, seq, true
}

func parsePreMigrationFilename(name string) (int64, time.Time, int, bool) {
	if !strings.HasPrefix(name, preMigrationFilenamePrefix) || !strings.HasSuffix(name, preMigrationFilenameSuffix) {
		return 0, time.Time{}, 0, false
	}
	body := strings.TrimSuffix(strings.TrimPrefix(name, preMigrationFilenamePrefix), preMigrationFilenameSuffix)
	verStr, rest, ok := strings.Cut(body, "-")
	if !ok || verStr == "" || rest == "" {
		return 0, time.Time{}, 0, false
	}
	schemaVer, err := strconv.ParseInt(verStr, 10, 64)
	if err != nil || schemaVer < 0 {
		return 0, time.Time{}, 0, false
	}

	stamp := rest
	seq := 0
	if idx := strings.LastIndex(rest, "-"); idx >= 0 {
		n, err := strconv.Atoi(rest[idx+1:])
		if err != nil || n < 1 {
			return 0, time.Time{}, 0, false
		}
		seq = n
		stamp = rest[:idx]
	}

	ts, ok := parseBackupTimestamp(stamp)
	if !ok {
		return 0, time.Time{}, 0, false
	}
	return schemaVer, ts, seq, true
}

func parseBackupTimestamp(s string) (time.Time, bool) {
	for _, layout := range []string{archiveTimestampLayout, preMigrationTimestampNano} {
		if ts, err := time.Parse(layout, s); err == nil {
			return ts.UTC(), true
		}
	}
	return time.Time{}, false
}
