package app_test

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	mailSnoozesPath      = "/api/v1/mail/snoozes"
	mailSnoozeWakePath   = "/api/v1/mail/snoozes/wake"
	mailSnoozeCountsPath = "/api/v1/mail/snoozes/counts"
)

// waitForDueSnoozeJobs waits until no wake or move job that is due on the
// test clock is still queued or running.
func waitForDueSnoozeJobs(t *testing.T, f isolationFixture) {
	t.Helper()
	for {
		var n int
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT count(*) FROM jobs WHERE kind IN (?, ?) AND status IN ('queued', 'running') AND run_at <= ?`,
			mail.KindWakeSnooze, mail.KindMoveMessages, db.FormatTime(f.ti.Clock.Now()),
		).Scan(&n); err != nil {
			t.Fatalf("count due snooze jobs: %v", err)
		}
		if n == 0 {
			return
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for due snooze jobs (remaining=%d): %v", n, err)
		}
		runtime.Gosched()
	}
}

// deliverAt delivers a message received at a set time, threaded by subject
// like deliverSubject.
func deliverAt(t *testing.T, acct *fakemail.Account, mailbox, subject string, at time.Time, flags ...imap.Flag) {
	t.Helper()
	if _, err := acct.DeliverMessage(mailbox, fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: subject,
		Body:    "Body of " + subject,
		Date:    at,
		Flags:   flags,
		Headers: map[string]string{"Message-ID": "<" + strings.ReplaceAll(strings.ToLower(subject), " ", "-") + "@studio.example>"},
	}); err != nil {
		t.Fatalf("deliver %q to %s: %v", subject, mailbox, err)
	}
}

// snoozeHTTP snoozes mail until wakeAt and returns the result.
func (a triageAccount) snooze(t *testing.T, body map[string]any, wakeAt time.Time) mail.MailSnoozeResult {
	t.Helper()
	body["wake_at"] = wakeAt.UTC().Format(time.RFC3339)
	resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailSnoozesPath, body, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var out mail.MailSnoozeResult
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func (a triageAccount) snoozeCounts(t *testing.T) mail.MailSnoozeCounts {
	t.Helper()
	resp, raw := doJSONReq(t, a.f.ti, http.MethodGet, mailSnoozeCountsPath, nil, a.f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var out mail.MailSnoozeCounts
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// snoozedView lists the Snoozed view as conversations.
func (a triageAccount) snoozedView(t *testing.T) []mail.MailConversationSummary {
	t.Helper()
	return listMailConversationsHTTP(t, a.f, a.f.aliceCookie, "view=snoozed&limit=50").Items
}

// wakeJobs lists the status of every wake job, oldest first.
func (a triageAccount) wakeJobs(t *testing.T) []string {
	t.Helper()
	rows, err := a.f.ti.DB.Writer().QueryContext(t.Context(),
		`SELECT status FROM jobs WHERE kind = ? ORDER BY created_at, id`, mail.KindWakeSnooze)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

// TestMailSnoozeHTTP snoozes conversations through the API and wakes them
// on the test clock, from a reply, and by hand.
func TestMailSnoozeHTTP(t *testing.T) {
	t.Parallel()
	// Received the day before the test clock starts, so a wake on the clock
	// is newer than any of them.
	before := func(h int) time.Time { return time.Date(2026, 11, 25, h, 0, 0, 0, time.UTC) }

	t.Run("snooze creates the Snoozed folder and wakes on time", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9), imap.FlagSeen)
			deliverAt(t, s, "INBOX", "Newer mail", before(10))
		})
		if _, ok := a.folders["Snoozed"]; ok {
			t.Fatal("the account starts with a Snoozed folder; this test needs it missing")
		}
		lunch := a.local(t, "INBOX")["Lunch plans"]
		wakeAt := a.f.ti.Clock.Now().Add(time.Hour).Truncate(time.Second)

		got := a.snooze(t, map[string]any{"conversation_ids": []string{lunch.ThreadID}, "folder_id": a.folders["INBOX"].ID}, wakeAt)
		if !slices.Equal(got.MessageIDs, []string{lunch.ID}) {
			t.Fatalf("snoozed = %v, want [%s]", got.MessageIDs, lunch.ID)
		}
		// The result says where it came from, so the snooze can be undone.
		if wantMoved := []mail.MovedMessage{{MessageID: lunch.ID, FromFolderID: a.folders["INBOX"].ID}}; !slices.Equal(got.Moved, wantMoved) {
			t.Fatalf("snooze moved = %+v, want %+v", got.Moved, wantMoved)
		}
		// Outpost made the folder and gave it the Snoozed role.
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		snoozed, ok := folders["Snoozed"]
		if !ok || snoozed.Role != mail.RoleSnoozed {
			t.Fatalf("folders = %v, want a Snoozed folder with the snoozed role", folders)
		}
		if _, ok := a.local(t, "INBOX")["Lunch plans"]; ok {
			t.Fatal("snoozed mail still in the local Inbox")
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := serverSubjects(t, a.server, "Snoozed"); !slices.Equal(got, []string{"Lunch plans"}) {
			t.Fatalf("server Snoozed = %v, want [Lunch plans]", got)
		}
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Newer mail"}) {
			t.Fatalf("server INBOX = %v, want [Newer mail]", got)
		}

		// The Snoozed view lists it with its wake time, and the count agrees.
		view := a.snoozedView(t)
		if len(view) != 1 || view[0].Subject != "Lunch plans" {
			t.Fatalf("Snoozed view = %v, want Lunch plans", view)
		}
		if until, _ := time.Parse(time.RFC3339, view[0].SnoozedUntil); !until.Equal(wakeAt) {
			t.Fatalf("snoozed_until = %q, want %s", view[0].SnoozedUntil, wakeAt)
		}
		if c := a.snoozeCounts(t); c.ConversationCount != 1 || c.MessageCount != 1 {
			t.Fatalf("counts = %+v, want 1 conversation and 1 message", c)
		}

		// The Instance clock reaches the wake time with no tab open.
		a.f.ti.Clock.Advance(time.Hour + time.Minute)
		a.stream.waitJob(t, "", mail.KindWakeSnooze, "succeeded")
		inbox := a.local(t, "INBOX")
		woke, ok := inbox["Lunch plans"]
		if !ok || woke.ID != lunch.ID {
			t.Fatalf("local INBOX = %v, want Lunch plans back under ID %s", inbox, lunch.ID)
		}
		if woke.IsRead || woke.ResurfacedAt == "" {
			t.Fatalf("woken mail read=%v resurfaced_at=%q, want unread and stamped", woke.IsRead, woke.ResurfacedAt)
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Lunch plans", "Newer mail"}) {
			t.Fatalf("server INBOX = %v, want both", got)
		}
		if stored, _ := serverMessage(t, a.server, "INBOX", "Lunch plans"); slices.Contains(stored.Flags, imap.FlagSeen) {
			t.Fatalf("server flags = %v, want it unread", stored.Flags)
		}
		// It sorts above mail that arrived after it.
		page := listMailMessagesHTTP(t, a.f, a.f.aliceCookie, "folder_id="+a.folders["INBOX"].ID)
		if len(page.Items) != 2 || page.Items[0].Subject != "Lunch plans" {
			t.Fatalf("INBOX order = %v, want Lunch plans first", page.Items)
		}
		convs := listMailConversationsHTTP(t, a.f, a.f.aliceCookie, "folder_id="+a.folders["INBOX"].ID).Items
		if len(convs) != 2 || convs[0].Subject != "Lunch plans" {
			t.Fatalf("INBOX conversations = %v, want Lunch plans first", convs)
		}
		if c := a.snoozeCounts(t); c.ConversationCount != 0 || c.MessageCount != 0 {
			t.Fatalf("counts after wake = %+v, want none", c)
		}
		// A sync afterwards keeps it unread and at the top.
		a.syncNow(t)
		page = listMailMessagesHTTP(t, a.f, a.f.aliceCookie, "folder_id="+a.folders["INBOX"].ID)
		if len(page.Items) != 2 || page.Items[0].ID != lunch.ID || page.Items[0].IsRead {
			t.Fatalf("INBOX after sync = %v, want Lunch plans first and unread", page.Items)
		}
	})

	t.Run("a reply wakes the conversation early", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9))
		})
		lunch := a.local(t, "INBOX")["Lunch plans"]
		a.snooze(t, map[string]any{"conversation_ids": []string{lunch.ThreadID}, "view": "all_inboxes"}, a.f.ti.Clock.Now().Add(72*time.Hour))
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		deliverReply(t, a.server, "INBOX", "Re: Lunch plans", "Lunch plans")
		a.syncNow(t)
		// The sync queues the wake, which may finish before the sync's own
		// event arrives, so wait on the jobs table rather than the stream.
		waitForDueSnoozeJobs(t, a.f)

		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Lunch plans", "Re: Lunch plans"}) {
			t.Fatalf("server INBOX = %v, want the conversation back", got)
		}
		if got := serverSubjects(t, a.server, "Snoozed"); len(got) != 0 {
			t.Fatalf("server Snoozed = %v, want empty", got)
		}
		if c := a.snoozeCounts(t); c.ConversationCount != 0 {
			t.Fatalf("counts = %+v, want none", c)
		}
		if got := a.wakeJobs(t); !slices.Equal(got, []string{"cancelled", "succeeded"}) {
			t.Fatalf("wake jobs = %v, want the scheduled one cancelled and the early one done", got)
		}
	})

	t.Run("change the time, then unsnooze now", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9), imap.FlagSeen)
		})
		lunch := a.local(t, "INBOX")["Lunch plans"]
		a.snooze(t, map[string]any{"message_ids": []string{lunch.ID}}, a.f.ti.Clock.Now().Add(2*time.Hour))
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		later := a.f.ti.Clock.Now().Add(5 * time.Hour).Truncate(time.Second)
		a.snooze(t, map[string]any{"conversation_ids": []string{lunch.ThreadID}, "view": "snoozed"}, later)
		view := a.snoozedView(t)
		if until, _ := time.Parse(time.RFC3339, view[0].SnoozedUntil); len(view) != 1 || !until.Equal(later) {
			t.Fatalf("Snoozed view = %v, want one conversation until %s", view, later)
		}
		if got := a.wakeJobs(t); !slices.Equal(got, []string{"cancelled", "queued"}) {
			t.Fatalf("wake jobs = %v, want the first cancelled and the new one queued", got)
		}

		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailSnoozeWakePath, map[string]any{
			"conversation_ids": []string{lunch.ThreadID},
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		back, ok := a.local(t, "INBOX")["Lunch plans"]
		if !ok || back.ID != lunch.ID || !back.IsRead || back.ResurfacedAt == "" {
			t.Fatalf("local INBOX = %v, want Lunch plans back, still read, and stamped", a.local(t, "INBOX"))
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Lunch plans"}) {
			t.Fatalf("server INBOX = %v, want Lunch plans", got)
		}
		if got := a.wakeJobs(t); !slices.Equal(got, []string{"cancelled", "cancelled"}) {
			t.Fatalf("wake jobs = %v, want both cancelled", got)
		}
		if c := a.snoozeCounts(t); c.ConversationCount != 0 {
			t.Fatalf("counts = %+v, want none", c)
		}
	})

	t.Run("undo a snooze puts the mail back in its place", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9))
		})
		lunch := a.local(t, "INBOX")["Lunch plans"]
		got := a.snooze(t, map[string]any{"conversation_ids": []string{lunch.ThreadID}}, a.f.ti.Clock.Now().Add(time.Hour))
		if len(got.Moved) != 1 || !got.Moved[0].WasUnread {
			t.Fatalf("snooze moved = %+v, want the unread message", got.Moved)
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailSnoozeWakePath, map[string]any{
			"message_ids": []string{lunch.ID}, "keep_position": true,
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		back, ok := a.local(t, "INBOX")["Lunch plans"]
		if !ok || back.ID != lunch.ID || back.IsRead || back.ResurfacedAt != "" {
			t.Fatalf("local INBOX = %v, want Lunch plans back, unread and not stamped", a.local(t, "INBOX"))
		}
		if c := a.snoozeCounts(t); c.ConversationCount != 0 {
			t.Fatalf("snooze counts after undo = %+v, want none", c)
		}
	})

	t.Run("mail moved out of Snoozed elsewhere stays where it is", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9))
		})
		lunch := a.local(t, "INBOX")["Lunch plans"]
		a.snooze(t, map[string]any{"message_ids": []string{lunch.ID}}, a.f.ti.Clock.Now().Add(time.Hour))
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		// Another client files it in Projects before it wakes.
		stored, _ := serverMessage(t, a.server, "Snoozed", "Lunch plans")
		if _, err := a.server.Move("Snoozed", "Projects", stored.UID); err != nil {
			t.Fatal(err)
		}
		a.syncNow(t)
		a.f.ti.Clock.Advance(2 * time.Hour)
		a.stream.waitJob(t, "", mail.KindWakeSnooze, "succeeded")

		if got := serverSubjects(t, a.server, "Projects"); !slices.Equal(got, []string{"Lunch plans"}) {
			t.Fatalf("server Projects = %v, want Lunch plans left there", got)
		}
		if got := serverSubjects(t, a.server, "INBOX"); len(got) != 0 {
			t.Fatalf("server INBOX = %v, want empty", got)
		}
		if _, ok := a.local(t, "Projects")["Lunch plans"]; !ok {
			t.Fatalf("local Projects = %v, want Lunch plans", a.local(t, "Projects"))
		}
	})

	t.Run("a scheduled wake clears a read flag another client set", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9))
		})
		lunch := a.local(t, "INBOX")["Lunch plans"]
		a.snooze(t, map[string]any{"message_ids": []string{lunch.ID}}, a.f.ti.Clock.Now().Add(time.Hour))
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		// A phone reads it in Snoozed; Outpost has not synced since.
		stored, _ := serverMessage(t, a.server, "Snoozed", "Lunch plans")
		if err := a.server.SetFlags("Snoozed", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
			t.Fatal(err)
		}
		a.f.ti.Clock.Advance(time.Hour + time.Minute)
		a.stream.waitJob(t, "", mail.KindWakeSnooze, "succeeded")
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if back, ok := serverMessage(t, a.server, "INBOX", "Lunch plans"); !ok || slices.Contains(back.Flags, imap.FlagSeen) {
			t.Fatalf("server INBOX Lunch plans found=%v flags=%v, want it back unread", ok, back.Flags)
		}
	})

	t.Run("a wake the server refuses for good tries again an hour later", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9))
		}, testutil.WithJobBaseBackoff(time.Hour))
		lunch := a.local(t, "INBOX")["Lunch plans"]
		a.snooze(t, map[string]any{"message_ids": []string{lunch.ID}}, a.f.ti.Clock.Now().Add(time.Hour))
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		// The account loses its saved sign-in, so every try at the move back
		// fails.
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_accounts SET credential_cipher = '' WHERE id = ?`, a.acct.ID); err != nil {
			t.Fatal(err)
		}
		runQueuedJobNow := func(kind string) string {
			t.Helper()
			var id string
			if err := a.f.ti.DB.Writer().QueryRowContext(t.Context(),
				`UPDATE jobs SET run_at = ? WHERE kind = ? AND status = 'queued' RETURNING id`,
				db.FormatTime(a.f.ti.Clock.Now().UTC()), kind).Scan(&id); err != nil {
				t.Fatalf("queued %s job: %v", kind, err)
			}
			a.f.ti.Jobs.Wake()
			return id
		}
		runQueuedJobNow(mail.KindWakeSnooze)
		a.stream.waitJob(t, "", mail.KindWakeSnooze, "succeeded")
		var jobID string
		if err := a.f.ti.DB.Writer().QueryRowContext(t.Context(),
			`SELECT id FROM jobs WHERE kind = ? AND status IN ('queued', 'running')`, mail.KindMoveMessages).Scan(&jobID); err != nil {
			t.Fatal(err)
		}
		waitJobRetryOf(t, a.stream, jobID)

		// Skip to the move's last try.
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE jobs SET attempts = max_attempts - 3 WHERE id = ? AND status = 'queued'`, jobID); err != nil {
			t.Fatal(err)
		}
		runQueuedJobNow(mail.KindMoveMessages)
		a.stream.waitJob(t, jobID, mail.KindMoveMessages, "failed")

		if got := serverSubjects(t, a.server, "Snoozed"); !slices.Equal(got, []string{"Lunch plans"}) {
			t.Fatalf("server Snoozed = %v, want Lunch plans still there", got)
		}
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if _, ok := subjectsInFolder(t, a.f, a.f.aliceCookie, folders["Snoozed"].ID)["Lunch plans"]; !ok {
			t.Fatal("Lunch plans not back in the local Snoozed folder")
		}
		want := db.FormatTime(a.f.ti.Clock.Now().Add(time.Hour))
		if got := snoozeWakeAt(t, a.f, lunch.ThreadID); got != want {
			t.Fatalf("wake_at after the failed move = %q, want %q", got, want)
		}
		if jobs := a.wakeJobs(t); len(jobs) == 0 || jobs[len(jobs)-1] != "queued" {
			t.Fatalf("wake jobs = %v, want a new one queued", jobs)
		}
	})

	t.Run("a wake while the User is suspended waits until they are back", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9))
		})
		lunch := a.local(t, "INBOX")["Lunch plans"]
		a.snooze(t, map[string]any{"message_ids": []string{lunch.ID}}, a.f.ti.Clock.Now().Add(time.Hour))
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		setStatus := func(status string) {
			t.Helper()
			stepUpAccount(t, a.f.ti, a.f.adminCookie, isolationPassword)
			resp, body := doJSONReq(t, a.f.ti, http.MethodPatch, adminUserPath+"/"+a.f.alice.ID,
				map[string]string{"status": status}, a.f.adminCookie, sameOriginHeaders(a.f.ti))
			assertAccountStatus(t, resp, body, http.StatusOK, "")
		}
		setStatus("suspended")
		a.f.ti.Clock.Advance(time.Hour + time.Minute)
		waitForDueSnoozeJobs(t, a.f)
		if got := serverSubjects(t, a.server, "Snoozed"); !slices.Equal(got, []string{"Lunch plans"}) {
			t.Fatalf("server Snoozed while suspended = %v, want Lunch plans still there", got)
		}
		want := db.FormatTime(a.f.ti.Clock.Now().Add(time.Hour))
		if got := snoozeWakeAt(t, a.f, lunch.ThreadID); got != want {
			t.Fatalf("wake_at while suspended = %q, want %q", got, want)
		}

		setStatus("active")
		a.f.ti.Clock.Advance(time.Hour + time.Minute)
		waitForDueSnoozeJobs(t, a.f)
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Lunch plans"}) {
			t.Fatalf("server INBOX after reactivation = %v, want Lunch plans back", got)
		}
		if got := snoozeWakeAt(t, a.f, lunch.ThreadID); got != "" {
			t.Fatalf("wake_at after the wake = %q, want the snooze gone", got)
		}
	})

	t.Run("moving mail into Snoozed by hand is refused", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9))
			deliverAt(t, s, "INBOX", "Quarterly report", before(10))
		})
		inbox := a.local(t, "INBOX")
		a.snooze(t, map[string]any{"message_ids": []string{inbox["Lunch plans"].ID}}, a.f.ti.Clock.Now().Add(time.Hour))
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		// Mail filed there with V would have no wake time, so it would stay.
		snoozed := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)["Snoozed"]
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailActionsPath, map[string]any{
			"action": "move", "message_ids": []string{inbox["Quarterly report"].ID}, "destination_folder_id": snoozed.ID,
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "mail_action_not_allowed")
		if _, ok := a.local(t, "INBOX")["Quarterly report"]; !ok {
			t.Fatal("Quarterly report left the Inbox")
		}
	})

	t.Run("a wake time in the past is refused", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverAt(t, s, "INBOX", "Lunch plans", before(9))
		})
		lunch := a.local(t, "INBOX")["Lunch plans"]
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailSnoozesPath, map[string]any{
			"message_ids": []string{lunch.ID},
			"wake_at":     a.f.ti.Clock.Now().Add(-time.Minute).UTC().Format(time.RFC3339),
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "mail_snooze_time_passed")
	})
}

// waitJobRetryOf waits until job id has failed an attempt and is queued to
// try again.
func waitJobRetryOf(t *testing.T, s *mailSSEStream, id string) {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for job %s to retry", id)
		case err := <-s.errCh:
			t.Fatalf("SSE stream error: %v", err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed before job %s retried", id)
			}
			var ev sse.JobUpdatedEvent
			if frame.Event != sse.EventJobUpdated || json.Unmarshal([]byte(frame.Data), &ev) != nil || ev.JobID != id {
				continue
			}
			if ev.Status == "queued" && ev.LastError != nil {
				return
			}
			if ev.Status == "succeeded" || ev.Status == "failed" {
				t.Fatalf("job %s finished %q before any retry", id, ev.Status)
			}
		}
	}
}

// syncNow asks for a sync and waits until a sync that started after the
// request has finished. A request during a running sync returns that run,
// which may have read some folders before the test changed the server, and
// sets it to run again when it ends, so this follows the account's sync job
// until it reaches one that is done.
func (a triageAccount) syncNow(t *testing.T) {
	t.Helper()
	triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
	for {
		var jobID, status string
		err := a.f.ti.DB.Writer().QueryRowContext(t.Context(), `SELECT j.id, j.status FROM mail_account_sync_state s
			JOIN jobs j ON j.id = s.job_id WHERE s.mail_account_id = ?`, a.acct.ID).Scan(&jobID, &status)
		if err != nil {
			t.Fatal(err)
		}
		if status != "queued" && status != "running" {
			return
		}
		a.stream.waitJob(t, jobID, mail.KindSyncAccount, "succeeded")
	}
}

// snoozeWakeAt returns a conversation's stored wake time, or "" when it is
// not snoozed.
func snoozeWakeAt(t *testing.T, f isolationFixture, threadID string) string {
	t.Helper()
	var at string
	err := f.ti.DB.Writer().QueryRowContext(t.Context(), `SELECT wake_at FROM mail_snoozes WHERE thread_id = ?`, threadID).Scan(&at)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	return at
}

// snoozeSchemaForOlderSync gives a database from before the mail_snoozes
// migration what today's sync reads, for upgrade tests that sync on the older
// schema first. The returned func takes it away again before the upgrade adds
// it for real.
func snoozeSchemaForOlderSync(exec func(stmt string)) (undo func()) {
	exec(`CREATE TABLE mail_snoozes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL,
		mail_account_id TEXT NOT NULL, thread_id TEXT NOT NULL, wake_at TEXT NOT NULL,
		created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`)
	exec(`ALTER TABLE mail_messages ADD COLUMN resurfaced_at TEXT NOT NULL DEFAULT ''`)
	exec(`ALTER TABLE mail_messages ADD COLUMN sort_at TEXT NOT NULL DEFAULT ''`)
	return func() {
		exec(`ALTER TABLE mail_messages DROP COLUMN sort_at`)
		exec(`ALTER TABLE mail_messages DROP COLUMN resurfaced_at`)
		exec(`DROP TABLE mail_snoozes`)
	}
}
