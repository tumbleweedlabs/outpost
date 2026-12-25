package seed_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/seed"
)

func TestRunSmallSeedAllPillars(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	dbtest.SeedMigratedDB(t, dataDir)
	fastArgon := app.TestArgon2Params()
	anchor := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)

	opts := seed.DefaultOptions()
	opts.DataDir = dataDir
	opts.Emails = 25
	opts.Files = 20
	opts.Notes = 10
	opts.Events = 12
	opts.Contacts = 12
	opts.Tasks = 24
	opts.Seed = 7
	opts.Now = anchor
	opts.MailLocalCopyWindow = "all"
	opts.Argon2Params = &fastArgon

	res, err := seed.Run(t.Context(), opts)
	if err != nil {
		t.Fatalf("seed.Run: %v", err)
	}
	if res.SQLiteBusyLogs != 0 {
		t.Fatalf("SQLiteBusyLogs = %d, want 0", res.SQLiteBusyLogs)
	}
	if res.UserID == "" || res.WorkspaceID == "" || res.MailAccountID == "" {
		t.Fatalf("missing IDs in result: %+v", res)
	}

	c := res.Counts
	if c.DriveFiles != 20 {
		t.Errorf("DriveFiles = %d, want 20", c.DriveFiles)
	}
	if c.DriveFolders < 5 {
		t.Errorf("DriveFolders = %d, want >= 5", c.DriveFolders)
	}
	if c.DriveFTSRows < 20 {
		t.Errorf("DriveFTSRows = %d, want >= 20", c.DriveFTSRows)
	}
	if c.Notes != 10 {
		t.Errorf("Notes = %d, want 10", c.Notes)
	}
	if c.NotesFTSRows != 10 {
		t.Errorf("NotesFTSRows = %d, want 10", c.NotesFTSRows)
	}
	// The Calendar every new Workspace starts with, and the seed's three.
	if c.Calendars != 4 {
		t.Errorf("Calendars = %d, want 4", c.Calendars)
	}
	if c.CalendarEvents != 12 {
		t.Errorf("CalendarEvents = %d, want 12", c.CalendarEvents)
	}
	if c.CalendarAlarms == 0 {
		t.Errorf("CalendarAlarms = 0, want > 0")
	}
	if c.CalendarFTS < 12 {
		t.Errorf("CalendarFTS = %d, want >= 12", c.CalendarFTS)
	}
	// The Address Book every new Workspace starts with, and the seed's two.
	if c.AddressBooks != 3 {
		t.Errorf("AddressBooks = %d, want 3", c.AddressBooks)
	}
	if c.ContactGroups == 0 {
		t.Errorf("ContactGroups = 0, want > 0")
	}
	if c.Contacts != 12 {
		t.Errorf("Contacts = %d, want 12", c.Contacts)
	}
	if c.ContactsFTS != 12 {
		t.Errorf("ContactsFTS = %d, want 12", c.ContactsFTS)
	}
	if c.MailAccounts != 1 {
		t.Errorf("MailAccounts = %d, want 1", c.MailAccounts)
	}
	if c.MailFolders < 4 {
		t.Errorf("MailFolders = %d, want >= 4", c.MailFolders)
	}
	if c.MailMessages != 25 {
		t.Errorf("MailMessages = %d, want 25", c.MailMessages)
	}
	if c.MailThreads == 0 {
		t.Errorf("MailThreads = 0, want > 0")
	}
	if c.MailFTSRows != 25 {
		t.Errorf("MailFTSRows = %d, want 25", c.MailFTSRows)
	}
	if c.MailBlobs != 25 {
		t.Errorf("MailBlobs = %d, want 25 (local_copy_window=all)", c.MailBlobs)
	}
	if c.MailRules != 4 {
		t.Errorf("MailRules = %d, want 4", c.MailRules)
	}
	if c.MailVIPs != 17 {
		// 12 Contact-backed VIPs + 5 raw-email VIPs.
		t.Errorf("MailVIPs = %d, want 17", c.MailVIPs)
	}
	if c.MailViewMembers == 0 {
		t.Errorf("MailViewMembers = 0, want > 0")
	}
	if c.Tasks != 24 {
		t.Errorf("Tasks = %d, want 24", c.Tasks)
	}
	if c.TasksFTSRows != 24 {
		t.Errorf("TasksFTSRows = %d, want 24", c.TasksFTSRows)
	}

	// Open the resulting database directly and verify FTS5 search hits, wikilinks,
	// and zero active or failed background jobs.
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	wsTok := fts.WorkspaceToken(res.WorkspaceID)
	ftsChecks := []struct {
		name  string
		query string
		match string
	}{
		{"drive_fts body", `SELECT COUNT(*) FROM drive_fts WHERE drive_fts MATCH ?`, `ws_token:` + wsTok + ` AND "ref-file-00001"`},
		{"notes_fts body", `SELECT COUNT(*) FROM notes_fts WHERE notes_fts MATCH ?`, `ws_token:` + wsTok + ` AND "ref-note-0001"`},
		{"calendar_fts desc", `SELECT COUNT(*) FROM calendar_fts WHERE calendar_fts MATCH ?`, `ws_token:` + wsTok + ` AND "ref-event-0001"`},
		{"contacts_fts note", `SELECT COUNT(*) FROM contacts_fts WHERE contacts_fts MATCH ?`, `ws_token:` + wsTok + ` AND "ref-contact-0001"`},
		{"mail_fts body", `SELECT COUNT(*) FROM mail_fts WHERE mail_fts MATCH ?`, `ws_token:` + wsTok + ` AND "ref-mail-00001"`},
		{"tasks_fts desc", `SELECT COUNT(*) FROM tasks_fts WHERE tasks_fts MATCH ?`, `ws_token:` + wsTok + ` AND "ref-task-0001"`},
	}
	for _, tc := range ftsChecks {
		var n int
		if err := store.Reader().QueryRowContext(t.Context(), tc.query, tc.match).Scan(&n); err != nil {
			t.Fatalf("%s query failed: %v", tc.name, err)
		}
		if n == 0 {
			t.Errorf("%s matched 0 rows for %q", tc.name, tc.match)
		}
	}

	var noteLinks int
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM note_links WHERE workspace_id = ?`, res.WorkspaceID).Scan(&noteLinks); err != nil {
		t.Fatalf("count note_links: %v", err)
	}
	if noteLinks == 0 {
		t.Errorf("note_links = 0, want > 0")
	}

	var pinnedNotes int
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM note_pins WHERE workspace_id = ?`, res.WorkspaceID).Scan(&pinnedNotes); err != nil {
		t.Fatalf("count note_pins: %v", err)
	}
	if pinnedNotes == 0 {
		t.Errorf("note_pins = 0, want > 0")
	}

	// Verify built-in Mail Views (invites, notifications, newsletters, purchases),
	// materialized VIP emails, active/subtask/archived/reminder Tasks, and
	// non-empty default Contacts Address Book.
	for _, viewID := range []string{"invites", "notifications", "newsletters", "purchases"} {
		var n int
		if err := store.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM mail_view_memberships WHERE workspace_id = ? AND view_id = ?`,
			res.WorkspaceID, viewID,
		).Scan(&n); err != nil {
			t.Fatalf("count view %s: %v", viewID, err)
		}
		if n == 0 {
			t.Errorf("mail_view_memberships for built-in view %q = 0, want > 0", viewID)
		}
	}
	var materializedVIPEmails int
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mail_vip_emails WHERE workspace_id = ?`, res.WorkspaceID).Scan(&materializedVIPEmails); err != nil {
		t.Fatalf("count mail_vip_emails: %v", err)
	}
	if materializedVIPEmails < 12 {
		t.Errorf("mail_vip_emails = %d, want >= 12", materializedVIPEmails)
	}
	var archivedTasks, subtasks, taskReminders int
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM tasks WHERE workspace_id = ? AND archived_at IS NOT NULL`, res.WorkspaceID).Scan(&archivedTasks); err != nil {
		t.Fatalf("count archived tasks: %v", err)
	}
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM tasks WHERE workspace_id = ? AND parent_id IS NOT NULL`, res.WorkspaceID).Scan(&subtasks); err != nil {
		t.Fatalf("count subtasks: %v", err)
	}
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM tasks WHERE workspace_id = ? AND reminder_kind <> 'none'`, res.WorkspaceID).Scan(&taskReminders); err != nil {
		t.Fatalf("count task reminders: %v", err)
	}
	if archivedTasks == 0 || subtasks == 0 || taskReminders == 0 {
		t.Errorf("tasks breakdown: archived=%d subtasks=%d reminders=%d, want all > 0", archivedTasks, subtasks, taskReminders)
	}
	var defaultBookContacts int
	if err := store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM contacts c JOIN address_books ab ON ab.id = c.address_book_id WHERE c.workspace_id = ? AND ab.slug = 'contacts'`,
		res.WorkspaceID,
	).Scan(&defaultBookContacts); err != nil {
		t.Fatalf("count default address book contacts: %v", err)
	}
	if defaultBookContacts == 0 {
		t.Errorf("default 'contacts' address book has 0 contacts, want > 0")
	}

	var unfinishedJobs int
	if err := store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND status IN ('queued', 'running', 'failed')`,
		res.WorkspaceID,
	).Scan(&unfinishedJobs); err != nil {
		t.Fatalf("count unfinished jobs: %v", err)
	}
	if unfinishedJobs != 0 {
		t.Errorf("unfinished workspace jobs = %d, want 0", unfinishedJobs)
	}

	// Verify workspace_changes carries delta-sync rows across every pillar.
	for _, pillar := range []string{"drive", "notes", "calendar", "contacts", "mail", "tasks"} {
		var ch int
		if err := store.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = ?`,
			res.WorkspaceID, pillar,
		).Scan(&ch); err != nil {
			t.Fatalf("count workspace_changes(%s): %v", pillar, err)
		}
		if ch == 0 {
			t.Errorf("workspace_changes for pillar %q = 0, want > 0", pillar)
		}
	}

	// Re-running seed against a populated Workspace must fail cleanly before mutating it.
	if _, err := seed.Run(t.Context(), opts); err == nil {
		t.Fatal("expected second seed.Run on populated data dir to fail")
	}
}

func TestRunWithExternalFakeMail(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{EnablePlain: true, DisablePOP3: true})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	acct, err := srv.AddAccount("ext@example.test", "ext-pass")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	if _, err := acct.BulkSeed(fakemail.BulkSeedOptions{
		Count:    18,
		Seed:     11,
		SpanDays: 30,
	}); err != nil {
		t.Fatalf("BulkSeed: %v", err)
	}

	fastArgon := app.TestArgon2Params()
	opts := seed.DefaultOptions()
	opts.DataDir = t.TempDir()
	dbtest.SeedMigratedDB(t, opts.DataDir)
	opts.Email = "ext@example.test"
	opts.Username = "extuser"
	opts.Emails = 18
	opts.Files = 4
	opts.Notes = 3
	opts.Events = 4
	opts.Contacts = 4
	opts.Tasks = 6
	opts.IMAPAddr = srv.PlainAddr()
	opts.SMTPAddr = srv.SMTPPlainAddr()
	opts.MailUser = "ext@example.test"
	opts.MailPassword = "ext-pass"
	opts.Argon2Params = &fastArgon

	res, err := seed.Run(t.Context(), opts)
	if err != nil {
		t.Fatalf("seed.Run with external fakemail: %v", err)
	}
	if res.Counts.MailMessages != 18 {
		t.Fatalf("MailMessages = %d, want 18", res.Counts.MailMessages)
	}
	if res.Counts.DriveFiles != 4 || res.Counts.Notes != 3 || res.Counts.CalendarEvents != 4 || res.Counts.Contacts != 4 {
		t.Fatalf("unexpected counts: %+v", res.Counts)
	}
}

func TestRunWithExternalFakeMailControlBulkSeed(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{EnablePlain: true, DisablePOP3: true})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	acct, err := srv.AddAccount("ctrl@example.test", "ctrl-pass")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/messages/bulk" {
			http.NotFound(w, r)
			return
		}
		var body struct {
			Username string `json:"username"`
			Count    int    `json:"count"`
			Seed     int64  `json:"seed"`
			SpanDays int    `json:"span_days"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if body.Username != acct.Username() {
			http.Error(w, "account not found", http.StatusNotFound)
			return
		}
		res, err := acct.BulkSeed(fakemail.BulkSeedOptions{
			Count:    body.Count,
			Seed:     body.Seed,
			SpanDays: body.SpanDays,
		})
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(res)
	}))
	t.Cleanup(control.Close)

	fastArgon := app.TestArgon2Params()
	opts := seed.DefaultOptions()
	opts.DataDir = t.TempDir()
	dbtest.SeedMigratedDB(t, opts.DataDir)
	opts.Email = "ctrl@example.test"
	opts.Username = "ctrluser"
	opts.Emails = 14
	opts.Files = 2
	opts.Notes = 2
	opts.Events = 2
	opts.Contacts = 2
	opts.Tasks = 4
	opts.IMAPAddr = srv.PlainAddr()
	opts.SMTPAddr = srv.SMTPPlainAddr()
	opts.MailUser = "ctrl@example.test"
	opts.MailPassword = "ctrl-pass"
	opts.MailControlURL = control.URL
	opts.Argon2Params = &fastArgon

	res, err := seed.Run(t.Context(), opts)
	if err != nil {
		t.Fatalf("seed.Run with MailControlURL: %v", err)
	}
	if res.Counts.MailMessages != 14 {
		t.Fatalf("MailMessages = %d, want 14", res.Counts.MailMessages)
	}
}

func TestRunRejectsInvalidOptions(t *testing.T) {
	t.Parallel()

	opts := seed.DefaultOptions()
	opts.DataDir = t.TempDir()
	opts.Files = -1
	if _, err := seed.Run(t.Context(), opts); err == nil {
		t.Fatal("expected error for negative Files count")
	}

	opts = seed.DefaultOptions()
	opts.DataDir = t.TempDir()
	opts.Tasks = -1
	if _, err := seed.Run(t.Context(), opts); err == nil {
		t.Fatal("expected error for negative Tasks count")
	}

	opts = seed.DefaultOptions()
	opts.DataDir = t.TempDir()
	opts.MailLocalCopyWindow = "7d"
	if _, err := seed.Run(t.Context(), opts); err == nil {
		t.Fatal("expected error for invalid MailLocalCopyWindow")
	}
}

// TestRunRefusesWorkspaceWithCollectionsItsUserMade: the starting Calendar and
// Address Book do not stop a seed, but one the User added does. The seed
// reuses a collection whose address matches its own, so it would fill a real
// "Work" Calendar or Address Book with demo data.
func TestRunRefusesWorkspaceWithCollectionsItsUserMade(t *testing.T) {
	t.Parallel()
	fastArgon := app.TestArgon2Params()
	for _, tc := range []struct {
		name, wantInError string
		add               func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error
	}{
		{"Calendar", "calendars", func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
			_, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{ID: "cal_user_made", WorkspaceID: workspaceID, Slug: "work", Name: "Work", Color: "#16a34a"})
			return err
		}},
		{"Address Book", "address books", func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
			_, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{ID: "abk_user_made", WorkspaceID: workspaceID, Slug: "work", Name: "Work"})
			return err
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			opts := seed.DefaultOptions()
			opts.DataDir = t.TempDir()
			dbtest.SeedMigratedDB(t, opts.DataDir)
			opts.Emails, opts.Files, opts.Notes, opts.Events, opts.Contacts, opts.Tasks = 0, 0, 0, 0, 0, 0
			opts.Argon2Params = &fastArgon

			// A seed of nothing makes the account, which starts with one
			// Calendar and one Address Book, and seeding it again is allowed.
			first, err := seed.Run(t.Context(), opts)
			if err != nil {
				t.Fatalf("seed.Run on a new Instance: %v", err)
			}
			if _, err := seed.Run(t.Context(), opts); err != nil {
				t.Fatalf("seed.Run on a Workspace holding only its starting collections: %v", err)
			}

			store, err := db.Open(t.Context(), db.OpenOptions{DataDir: opts.DataDir})
			if err != nil {
				t.Fatalf("db.Open: %v", err)
			}
			err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
				return tc.add(ctx, q, first.WorkspaceID)
			})
			if closeErr := store.Close(); err != nil || closeErr != nil {
				t.Fatalf("add the %s: %v, close: %v", tc.name, err, closeErr)
			}

			opts.Events, opts.Contacts = 3, 3
			_, err = seed.Run(t.Context(), opts)
			if err == nil || !strings.Contains(err.Error(), tc.wantInError) {
				t.Fatalf("seed.Run beside the %s its User made: got %v, want a refusal naming %s", tc.name, err, tc.wantInError)
			}
		})
	}
}
