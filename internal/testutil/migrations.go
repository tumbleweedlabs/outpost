package testutil

import (
	"io/fs"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

// MigrationsBefore returns the embedded migrations that run before the named
// one, for starting an older Instance and upgrading it. name is the filename
// without its number and extension: "contact_groups" for
// 000NN_contact_groups.sql. Tests name migrations instead of numbering them,
// so a renumbered migration needs no test edits.
func MigrationsBefore(t testing.TB, name string) fstest.MapFS {
	t.Helper()
	before, _ := migrationsBefore(t, name)
	return before
}

// MigrationVersionBefore returns the goose version an Instance reaches by
// applying MigrationsBefore(t, name). It is the version in the pre-migration
// backup filename written when that Instance upgrades.
func MigrationVersionBefore(t testing.TB, name string) int64 {
	t.Helper()
	_, version := migrationsBefore(t, name)
	return version
}

func migrationsBefore(t testing.TB, name string) (fstest.MapFS, int64) {
	t.Helper()
	fsys := db.MigrationsFS()
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		t.Fatal(err)
	}
	before := fstest.MapFS{}
	var version int64
	for _, entry := range entries {
		number, stem, ok := strings.Cut(strings.TrimSuffix(entry.Name(), ".sql"), "_")
		if !ok {
			t.Fatalf("migration %q has no number prefix", entry.Name())
		}
		if stem == name {
			return before, version
		}
		data, err := fs.ReadFile(fsys, entry.Name())
		if err != nil {
			t.Fatal(err)
		}
		before[entry.Name()] = &fstest.MapFile{Data: data}
		if version, err = strconv.ParseInt(number, 10, 64); err != nil {
			t.Fatalf("migration %q: %v", entry.Name(), err)
		}
	}
	t.Fatalf("no embedded migration named %q", name)
	return nil, 0
}
