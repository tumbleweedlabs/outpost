package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/seed"
)

func TestOutpostSeedCLISmallRunJSON(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	dbtest.SeedMigratedDB(t, dataDir)
	fastArgon := app.TestArgon2Params()
	var stdout, stderr bytes.Buffer

	code := run(t.Context(), []string{
		"--data-dir", dataDir,
		"--emails", "15",
		"--files", "12",
		"--notes", "6",
		"--events", "8",
		"--contacts", "8",
		"--mail-local-copy-window", "all",
		"--json",
		"--quiet",
	}, map[string]string{}, &stdout, &stderr, &fastArgon)
	if code != 0 {
		t.Fatalf("outpost-seed exit=%d stderr=%q stdout=%q", code, stderr.String(), stdout.String())
	}
	if stderr.Len() != 0 {
		t.Fatalf("unexpected stderr with --quiet: %q", stderr.String())
	}

	var res seed.Result
	if err := json.Unmarshal(stdout.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal JSON output: %v\n%s", err, stdout.String())
	}
	if res.Counts.MailMessages != 15 || res.Counts.DriveFiles != 12 || res.Counts.Notes != 6 ||
		res.Counts.CalendarEvents != 8 || res.Counts.Contacts != 8 {
		t.Fatalf("unexpected seeded counts: %+v", res.Counts)
	}
	if res.SQLiteBusyLogs != 0 {
		t.Fatalf("SQLiteBusyLogs = %d, want 0", res.SQLiteBusyLogs)
	}
}

func TestOutpostSeedCLITextOutput(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	dbtest.SeedMigratedDB(t, dataDir)
	fastArgon := app.TestArgon2Params()
	var stdout, stderr bytes.Buffer

	code := run(t.Context(), []string{
		"--data-dir", dataDir,
		"--emails", "5",
		"--files", "4",
		"--notes", "3",
		"--events", "4",
		"--contacts", "4",
	}, map[string]string{}, &stdout, &stderr, &fastArgon)
	if code != 0 {
		t.Fatalf("outpost-seed exit=%d stderr=%q stdout=%q", code, stderr.String(), stdout.String())
	}
	for _, want := range []string{
		"Seeded Reference Workspace",
		"Drive: 4 files",
		"Notes: 3 notes",
		"Calendar: 4 events",
		"Contacts: 4 contacts",
		"Email: 5 messages",
		"SQLite busy logs: 0",
	} {
		if !strings.Contains(stdout.String(), want) {
			t.Errorf("stdout missing %q:\n%s", want, stdout.String())
		}
	}
}

func TestOutpostSeedCLIFlagsAndErrors(t *testing.T) {
	t.Parallel()

	var stdout, stderr bytes.Buffer
	if code := run(t.Context(), []string{"--help"}, map[string]string{}, &stdout, &stderr, nil); code != 0 {
		t.Fatalf("--help exit=%d stderr=%q", code, stderr.String())
	}
	if !strings.Contains(stderr.String(), "Usage: outpost-seed") {
		t.Fatalf("--help stderr missing usage: %q", stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := run(t.Context(), []string{"extra-arg"}, map[string]string{}, &stdout, &stderr, nil); code != 1 {
		t.Fatalf("positional arg exit=%d, want 1", code)
	}
	if !strings.Contains(stderr.String(), "unexpected positional argument") {
		t.Fatalf("positional arg stderr = %q", stderr.String())
	}
}
