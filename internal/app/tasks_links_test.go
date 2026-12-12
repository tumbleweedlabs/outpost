package app_test

import (
	"context"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func listLinkedTasksHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, kind, targetID string) []tasks.TaskResource {
	t.Helper()
	q := url.Values{"kind": {kind}, "target_id": {targetID}}.Encode()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/linked?"+q, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[tasks.LinkedTasksResult](t, body).Items
}

func resolveTaskLinkHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, taskID, kind, targetID string) tasks.ResolveTaskLinkResult {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+taskID+"/resolve-link", map[string]string{
		"kind":      kind,
		"target_id": targetID,
	}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[tasks.ResolveTaskLinkResult](t, body)
}

func findLinkByKind(t *testing.T, links []tasks.TaskLinkResource, kind string) tasks.TaskLinkResource {
	t.Helper()
	for _, l := range links {
		if l.Kind == kind {
			return l
		}
	}
	t.Fatalf("link kind %q not found in %+v", kind, links)
	return tasks.TaskLinkResource{}
}

// TestTasksLinksAllSixKindsAndReverseLookup exercises creating, reading, listing,
// replacing, clearing, and reverse-looking up Task links across all 6 Pillar kinds.
func TestTasksLinksAllSixKindsAndReverseLookup(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))
	createOrdinaryDriveFolders(t, f)

	// 1. Seed one live item in every Pillar for Alice.
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Work",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "secret-password",
	})
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	emailID := seedMailMessageInWorkspace(t, f, wsID, acct.ID, "INBOX", "inbox", 10, "all-six@example.test", "Q4 Roadmap", "Dana", "dana@example.test", start.Add(-2*time.Hour))

	cal := createCalendarHTTP(t, f)
	evt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   scopedCalendarFixture("UID:kickoff-uid@example.test", "DTSTART;VALUE=DATE:20261210", "SUMMARY:Kickoff Sync"),
	}, "")

	note := createNoteHTTP(t, f, map[string]any{"name": "Launch Plan.md", "content": "# Launch Plan\nDetails"}, nil)
	file := successfulUpload(t, f, "", "deck.pdf", []byte("%PDF-1.7"), nil)
	book := createAddressBookFor(t, f, f.aliceCookie, "Team")
	contactID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Dana", "Vance", "dana@example.test", http.StatusCreated, "")
	targetTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Finalize budget"})

	// 2. Create a Task linked to all 6 items (including duplicate entry & T- ref for target task).
	created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Prepare launch review",
		"links": []map[string]string{
			{"kind": "email", "target_id": emailID},
			{"kind": "event", "target_id": evt.ID},
			{"kind": "note", "target_id": note.ID},
			{"kind": "file", "target_id": file.ID},
			{"kind": "contact", "target_id": contactID},
			{"kind": "task", "target_id": targetTask.Ref},
			{"kind": "task", "target_id": targetTask.ID}, // duplicate should be deduplicated
		},
	})
	if len(created.Links) != 6 {
		t.Fatalf("created.Links len = %d, want 6: %+v", len(created.Links), created.Links)
	}

	// Verify each link's live status and metadata on GET /api/v1/tasks/{id}.
	got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
	emailLnk := findLinkByKind(t, got.Links, "email")
	if emailLnk.Status != "live" || emailLnk.TargetID != emailID || emailLnk.Title != "Q4 Roadmap" ||
		emailLnk.Sender == nil || *emailLnk.Sender != "Dana" ||
		emailLnk.MessageID == nil || *emailLnk.MessageID != "all-six@example.test" ||
		emailLnk.ThreadID == nil || *emailLnk.ThreadID == "" {
		t.Fatalf("unexpected email link: %+v", emailLnk)
	}
	evtLnk := findLinkByKind(t, got.Links, "event")
	if evtLnk.Status != "live" || evtLnk.TargetID != evt.ID || evtLnk.Title != "Kickoff Sync" ||
		evtLnk.CalendarID == nil || *evtLnk.CalendarID != cal.ID ||
		evtLnk.EventUID == nil || *evtLnk.EventUID != "kickoff-uid@example.test" {
		t.Fatalf("unexpected event link: %+v", evtLnk)
	}
	noteLnk := findLinkByKind(t, got.Links, "note")
	if noteLnk.Status != "live" || noteLnk.TargetID != note.ID || noteLnk.Title != "Launch Plan" {
		t.Fatalf("unexpected note link: %+v", noteLnk)
	}
	fileLnk := findLinkByKind(t, got.Links, "file")
	if fileLnk.Status != "live" || fileLnk.TargetID != file.ID || fileLnk.Title != "deck.pdf" {
		t.Fatalf("unexpected file link: %+v", fileLnk)
	}
	contactLnk := findLinkByKind(t, got.Links, "contact")
	if contactLnk.Status != "live" || contactLnk.TargetID != contactID || contactLnk.Title != "Dana Vance" {
		t.Fatalf("unexpected contact link: %+v", contactLnk)
	}
	taskLnk := findLinkByKind(t, got.Links, "task")
	if taskLnk.Status != "live" || taskLnk.TargetID != targetTask.ID || taskLnk.Title != "Finalize budget" ||
		taskLnk.TaskRef == nil || *taskLnk.TaskRef != targetTask.Ref {
		t.Fatalf("unexpected task link: %+v", taskLnk)
	}

	// Verify GET /api/v1/tasks?view=board includes resolved links.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	boardPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	foundOnBoard := false
	for _, item := range boardPage.Items {
		if item.ID == created.ID {
			foundOnBoard = true
			if len(item.Links) != 6 {
				t.Fatalf("board list task links len = %d, want 6", len(item.Links))
			}
		}
	}
	if !foundOnBoard {
		t.Fatalf("task %s not found on board", created.ID)
	}

	// 3. Reverse lookup GET /api/v1/tasks/linked returns created for every one of the 6 kinds.
	for _, tc := range []struct {
		kind string
		id   string
	}{
		{"email", emailID},
		{"event", evt.ID},
		{"note", note.ID},
		{"file", note.ID}, // a Note linked as "note" also resolves from Drive file details ("file")
		{"file", file.ID},
		{"contact", contactID},
		{"task", targetTask.ID},
		{"task", targetTask.Ref},
	} {
		linked := listLinkedTasksHTTP(t, f, f.aliceCookie, tc.kind, tc.id)
		if len(linked) != 1 || linked[0].ID != created.ID {
			t.Fatalf("reverse lookup (%s, %s) = %+v, want [%s]", tc.kind, tc.id, linked, created.ID)
		}
	}

	// Linking a Note through Drive as kind="file" still appears in GET /api/v1/tasks/linked?kind=note,
	// and linking a Drive folder as kind="file" is rejected with 422.
	viaFileTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Linked note via Browse Drive",
		"links": []map[string]string{{"kind": "file", "target_id": note.ID}},
	})
	noteLinked := listLinkedTasksHTTP(t, f, f.aliceCookie, "note", note.ID)
	if len(noteLinked) != 2 {
		t.Fatalf("reverse lookup kind=note after file-kind link to Note = %+v, want 2 tasks", noteLinked)
	}
	folder := driveCreateFolder(t, f, "", "Projects Folder", nil)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title": "Invalid folder link",
		"links": []map[string]string{{"kind": "file", "target_id": folder.ID}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Bulk mutations preserve links on returned TaskResources.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"task_ids": []string{viaFileTask.ID},
		"action":   "priority",
		"priority": "high",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bulkRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if len(bulkRes.Tasks) != 1 || len(bulkRes.Tasks[0].Links) != 1 || bulkRes.Tasks[0].Links[0].TargetID != note.ID {
		t.Fatalf("bulk response dropped links: %+v", bulkRes.Tasks)
	}

	// 4. Self-linking on PATCH is refused with 422.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = created.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+created.ID, map[string]any{
		"links": []map[string]string{{"kind": "task", "target_id": created.ID}},
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 5. PATCH omitting links leaves all 6 links intact.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+created.ID, map[string]any{
		"title": "Prepare launch review (v2)",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterRename := decodeIsolation[tasks.TaskResource](t, body)
	if len(afterRename.Links) != 6 {
		t.Fatalf("PATCH omitting links dropped links: %+v", afterRename.Links)
	}

	// 6. PATCH replacing links with an explicit empty array clears all links.
	patchHeaders["If-Match"] = afterRename.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+created.ID, map[string]any{
		"links": []map[string]string{},
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cleared := decodeIsolation[tasks.TaskResource](t, body)
	if len(cleared.Links) != 0 {
		t.Fatalf("PATCH links:[] did not clear links: %+v", cleared.Links)
	}
	if linked := listLinkedTasksHTTP(t, f, f.aliceCookie, "file", file.ID); len(linked) != 0 {
		t.Fatalf("reverse lookup still returned cleared link for file: %+v", linked)
	}
	if linked := listLinkedTasksHTTP(t, f, f.aliceCookie, "note", note.ID); len(linked) != 1 || linked[0].ID != viaFileTask.ID {
		t.Fatalf("reverse lookup for note after clearing created = %+v, want only [%s]", linked, viaFileTask.ID)
	}
}

// TestTasksLinksEmailMessageIDSurvivalAccountReaddAndTrash verifies Story 65:
//   - External folder move (new msg_ ID, same Message-ID) resolves live, preserves reverse lookup, and heals via resolve-link.
//   - Same mail_account_id is a tie-breaker only across multiple accounts.
//   - "in_trash" only when every remaining copy sits in a Trash-role folder.
//   - Removing a Mail Account shows "deleted" with subject/sender/date snapshot, and re-adding a new Mail Account revives it.
//   - Emails without a Message-ID fall back to msg_ ID alone.
func TestTasksLinksEmailMessageIDSurvivalAccountReaddAndTrash(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 3, 14, 30, 0, 0, time.UTC)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))

	acct1 := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Primary Mail",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "secret-password",
	})
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct1.ID)

	const msgIDHeader = "invoice-42@dana.example.test"
	msgInbox := seedMailMessageInWorkspace(t, f, wsID, acct1.ID, "INBOX", "inbox", 1, msgIDHeader, "Re: Invoice", "Dana", "dana@example.test", start)
	msgNoHeader := seedMailMessageInWorkspace(t, f, wsID, acct1.ID, "INBOX", "inbox", 2, "", "No Header Notice", "System", "noreply@example.test", start)

	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Pay Dana invoice",
		"links": []map[string]string{
			{"kind": "email", "target_id": msgInbox},
			{"kind": "email", "target_id": msgNoHeader},
		},
	})

	// 1. External folder move: INBOX copy disappears, Archive copy arrives with a brand new msg_ ID and same Message-ID.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, wsID, msgInbox); err != nil {
		t.Fatalf("delete inbox copy: %v", err)
	}
	msgArchive := seedMailMessageInWorkspace(t, f, wsID, acct1.ID, "Archive", "archive", 50, msgIDHeader, "Re: Invoice", "Dana", "dana@example.test", start)

	// Read resolves live to msgArchive, and reverse lookup on msgArchive finds the task!
	got := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if len(got.Links) != 2 || got.Links[0].Status != "live" || got.Links[0].TargetID != msgArchive {
		t.Fatalf("after external move, link[0] = %+v, want live %s", got.Links[0], msgArchive)
	}
	if linked := listLinkedTasksHTTP(t, f, f.aliceCookie, "email", msgArchive); len(linked) != 1 || linked[0].ID != task.ID {
		t.Fatalf("reverse lookup on moved email = %+v, want [%s]", linked, task.ID)
	}

	// resolve-link heals the stored target_id (works even when passing the pre-move msgInbox ID).
	resolved := resolveTaskLinkHTTP(t, f, f.aliceCookie, task.ID, "email", msgInbox)
	if !resolved.Healed || resolved.Link.Status != "live" || resolved.Link.TargetID != msgArchive {
		t.Fatalf("resolve-link after move = %+v, want healed -> %s", resolved, msgArchive)
	}
	// Second resolve-link is idempotent (healed = false).
	resolvedAgain := resolveTaskLinkHTTP(t, f, f.aliceCookie, task.ID, "email", msgArchive)
	if resolvedAgain.Healed || resolvedAgain.Link.TargetID != msgArchive {
		t.Fatalf("second resolve-link = %+v, want healed=false", resolvedAgain)
	}

	// 2. Multi-account tie-breaker: a second account also holds a live copy of the same Message-ID.
	//    When msgArchive moves again inside acct1, acct1 is preferred over acct2; when acct1 copy
	//    is only in Trash while acct2 copy is live, acct2's live copy wins!
	acct2 := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Mirror Mail",
		"email":         "alice-mirror@example.test",
		"imap_host":     "imap2.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-mirror@example.test",
		"imap_password": "secret-password-2",
	})
	msgAcct2Live := seedMailMessageInWorkspace(t, f, wsID, acct2.ID, "INBOX", "inbox", 1, msgIDHeader, "Re: Invoice", "Dana", "dana@example.test", start.Add(time.Hour))
	// Move acct1's copy to another non-Trash folder inside acct1 (older received_at than acct2, so acct1 wins strictly via tie-breaker).
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, wsID, msgArchive); err != nil {
		t.Fatalf("delete archive copy: %v", err)
	}
	msgAcct1Projects := seedMailMessageInWorkspace(t, f, wsID, acct1.ID, "Projects", "", 60, msgIDHeader, "Re: Invoice", "Dana", "dana@example.test", start)
	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if got.Links[0].Status != "live" || got.Links[0].TargetID != msgAcct1Projects {
		t.Fatalf("account tie-breaker failed: got %+v, want acct1 copy %s", got.Links[0], msgAcct1Projects)
	}

	// Now put acct1's copy in Trash while acct2 still has a live non-Trash copy -> must still be "live" via acct2!
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, wsID, msgAcct1Projects); err != nil {
		t.Fatalf("delete projects copy: %v", err)
	}
	msgAcct1Trash := seedMailMessageInWorkspace(t, f, wsID, acct1.ID, "Trash", "trash", 70, msgIDHeader, "Re: Invoice", "Dana", "dana@example.test", start)
	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if got.Links[0].Status != "live" || got.Links[0].TargetID != msgAcct2Live {
		t.Fatalf("live copy in acct2 should beat Trash copy in acct1: got %+v, want %s", got.Links[0], msgAcct2Live)
	}

	// Remove acct2's live copy so EVERY remaining copy sits in a Trash-role folder -> "in_trash"!
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, wsID, msgAcct2Live); err != nil {
		t.Fatalf("delete acct2 copy: %v", err)
	}
	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if got.Links[0].Status != "in_trash" || got.Links[0].TargetID != msgAcct1Trash {
		t.Fatalf("only Trash copy remaining should be in_trash: got %+v", got.Links[0])
	}

	// 3. Remove acct1 entirely (cascading mail_messages delete) -> task_links survives as "deleted" with full snapshot!
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_accounts WHERE workspace_id = ? AND id = ?`, wsID, acct1.ID); err != nil {
		t.Fatalf("delete mail_account: %v", err)
	}
	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if len(got.Links) != 2 {
		t.Fatalf("links vanished after mail account removal: %+v", got.Links)
	}
	deletedEmail := got.Links[0]
	if deletedEmail.Status != "deleted" || deletedEmail.Title != "Re: Invoice" ||
		deletedEmail.Sender == nil || *deletedEmail.Sender != "Dana" ||
		deletedEmail.Date == nil || *deletedEmail.Date == "" {
		t.Fatalf("deleted email snapshot mismatch: %+v", deletedEmail)
	}
	// Email with no Message-ID also stays "deleted" with its snapshot and must NOT match a different Message-ID-less message.
	deletedNoHdr := got.Links[1]
	if deletedNoHdr.Status != "deleted" || deletedNoHdr.Title != "No Header Notice" {
		t.Fatalf("deleted no-header email snapshot mismatch: %+v", deletedNoHdr)
	}

	// Updating the task while keeping the deleted link preserves its snapshot without returning 404.
	otherTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Sibling task"})
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = got.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+task.ID, map[string]any{
		"links": []map[string]string{
			{"kind": "email", "target_id": deletedEmail.TargetID},
			{"kind": "email", "target_id": deletedNoHdr.TargetID},
			{"kind": "task", "target_id": otherTask.ID},
		},
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 4. Re-add a brand new Mail Account (new mac_ ID) and sync the email with the same Message-ID
	//    plus a brand new unrelated email with empty Message-ID.
	acctReadded := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Primary Mail Re-added",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "secret-password",
	})
	if acctReadded.ID == acct1.ID {
		t.Fatalf("expected brand new mac_ ID on re-add")
	}
	msgRevived := seedMailMessageInWorkspace(t, f, wsID, acctReadded.ID, "INBOX", "inbox", 1, msgIDHeader, "Re: Invoice", "Dana", "dana@example.test", start)
	_ = seedMailMessageInWorkspace(t, f, wsID, acctReadded.ID, "INBOX", "inbox", 2, "", "Different No-Header Mail", "Other", "other@example.test", start)

	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if got.Links[0].Status != "live" || got.Links[0].TargetID != msgRevived ||
		got.Links[0].AccountID == nil || *got.Links[0].AccountID != acctReadded.ID {
		t.Fatalf("email link did not revive across account re-add: %+v", got.Links[0])
	}
	// The no-Message-ID email link MUST remain deleted (never matched by empty Message-ID!).
	if got.Links[1].Status != "deleted" {
		t.Fatalf("empty Message-ID link falsely matched unrelated message: %+v", got.Links[1])
	}
	// Reverse lookup on the revived email finds the task!
	if linked := listLinkedTasksHTTP(t, f, f.aliceCookie, "email", msgRevived); len(linked) != 1 || linked[0].ID != task.ID {
		t.Fatalf("reverse lookup after account re-add = %+v, want [%s]", linked, task.ID)
	}
	// resolve-link heals stored target_id and mail_account_id to the new account!
	healed := resolveTaskLinkHTTP(t, f, f.aliceCookie, task.ID, "email", msgRevived)
	if !healed.Healed || healed.Link.TargetID != msgRevived || healed.Link.AccountID == nil || *healed.Link.AccountID != acctReadded.ID {
		t.Fatalf("resolve-link after account re-add = %+v", healed)
	}
}

// TestTasksLinksEventUIDSurvivalAndTieBreaker verifies Story 66 for events:
//   - Same-transaction delete-then-insert cross-calendar move keeps link alive & reverse lookup intact.
//   - Multi-calendar tie-breaker prefers: (1) live stored target_id, (2) writable non-subscription
//     calendar, (3) newest updated_at, and shows "deleted" with last-known title when gone.
func TestTasksLinksEventUIDSurvivalAndTieBreaker(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 6, 9, 0, 0, 0, time.UTC)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))

	calA := createCalendarHTTP(t, f)
	calB := createCalendarHTTP(t, f)

	const eventUID = "board-review-2027@example.test"
	evtA := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": calA.ID,
		"icalendar":   scopedCalendarFixture("UID:"+eventUID, "DTSTART;VALUE=DATE:20270601", "SUMMARY:Board Review"),
	}, "")

	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Prepare board deck",
		"links": []map[string]string{{"kind": "event", "target_id": evtA.ID}},
	})

	// Resolve workspace ID from calendar_events.
	var wsID string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT workspace_id FROM calendars WHERE id = ?`, calA.ID).Scan(&wsID); err != nil {
		t.Fatalf("lookup workspace: %v", err)
	}

	// 1. Live stored target_id wins even when a newer copy with the same UID exists on calB.
	f.ti.Clock.Advance(5 * time.Minute)
	evtB := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": calB.ID,
		"icalendar":   scopedCalendarFixture("UID:"+eventUID, "DTSTART;VALUE=DATE:20270601", "SUMMARY:Board Review (Cal B)"),
	}, "")
	got := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if len(got.Links) != 1 || got.Links[0].Status != "live" || got.Links[0].TargetID != evtA.ID {
		t.Fatalf("live stored target_id should win: got %+v, want %s", got.Links[0], evtA.ID)
	}

	// 2. Same-transaction delete-then-insert cross-calendar move: delete evtA and evtB, insert evtMoved in calB.
	f.ti.Clock.Advance(5 * time.Minute)
	evtMovedID := id.MustNew(id.PrefixEvent)
	movedICal := scopedCalendarFixture("UID:"+eventUID, "DTSTART;VALUE=DATE:20270602", "SUMMARY:Board Review Moved")
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: wsID, ID: evtA.ID}); err != nil {
			return err
		}
		if err := q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: wsID, ID: evtB.ID}); err != nil {
			return err
		}
		_, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID:                  evtMovedID,
			WorkspaceID:         wsID,
			CalendarID:          calB.ID,
			Uid:                 eventUID,
			Ical:                movedICal,
			Summary:             "Board Review Moved",
			StartsAt:            "2027-06-02",
			UnresolvedStartZone: "",
			EndsAt:              "2027-06-03",
			UnresolvedEndZone:   "",
			EditableStart:       true,
			Recurring:           false,
		})
		return err
	}); err != nil {
		t.Fatalf("same-tx cross-calendar move: %v", err)
	}

	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if len(got.Links) != 1 || got.Links[0].Status != "live" || got.Links[0].TargetID != evtMovedID || got.Links[0].Title != "Board Review Moved" {
		t.Fatalf("after same-tx move, link = %+v, want live %s", got.Links[0], evtMovedID)
	}
	if linked := listLinkedTasksHTTP(t, f, f.aliceCookie, "event", evtMovedID); len(linked) != 1 || linked[0].ID != task.ID {
		t.Fatalf("reverse lookup after cross-calendar move = %+v, want [%s]", linked, task.ID)
	}
	healed := resolveTaskLinkHTTP(t, f, f.aliceCookie, task.ID, "event", evtA.ID)
	if !healed.Healed || healed.Link.TargetID != evtMovedID {
		t.Fatalf("resolve-link after event move = %+v, want healed -> %s", healed, evtMovedID)
	}

	// 3. Multi-calendar tie-breaker when stored target_id is deleted:
	//    Writable non-subscription calendar beats subscription calendar even if subscription is newer.
	subConnID := id.MustNew(id.PrefixSyncConnection)
	subCalID := id.MustNew(id.PrefixCalendar)
	subEvtID := id.MustNew(id.PrefixEvent)
	calC := createCalendarHTTP(t, f)

	// Create writable copy on calA (older) and calC (newer), plus a subscription copy (newest).
	f.ti.Clock.Advance(1 * time.Minute)
	evtWritableOld := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": calA.ID,
		"icalendar":   scopedCalendarFixture("UID:"+eventUID, "DTSTART;VALUE=DATE:20270602", "SUMMARY:Writable Old"),
	}, "")
	f.ti.Clock.Advance(1 * time.Minute)
	evtWritableNew := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": calC.ID,
		"icalendar":   scopedCalendarFixture("UID:"+eventUID, "DTSTART;VALUE=DATE:20270602", "SUMMARY:Writable New"),
	}, "")
	f.ti.Clock.Advance(1 * time.Minute)
	subTime := db.FormatTime(f.ti.Clock.Now().UTC())
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		// Delete stored evtMovedID so UID fallback must choose among evtWritableOld, evtWritableNew, and subEvtID.
		return q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: wsID, ID: evtMovedID})
	}); err != nil {
		t.Fatalf("delete stored event: %v", err)
	}
	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'calendar_subscription', 'ready')`, []any{subConnID, wsID}},
		{`INSERT INTO calendar_subscriptions (connection_id, origin, source_cipher) VALUES (?, 'https://feeds.example.test', 'cipher')`, []any{subConnID}},
		{`INSERT INTO calendars (id, workspace_id, slug, name, sync_connection_id, read_only) VALUES (?, ?, 'sub-feed', 'Feed', ?, 1)`, []any{subCalID, wsID, subConnID}},
	} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), stmt.query, stmt.args...); err != nil {
			t.Fatalf("seed subscription calendar (%s): %v", stmt.query, err)
		}
	}
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID:          subEvtID,
			WorkspaceID: wsID,
			CalendarID:  subCalID,
			Uid:         eventUID,
			Ical:        scopedCalendarFixture("UID:"+eventUID, "DTSTART;VALUE=DATE:20270602", "SUMMARY:Subscription Copy"),
			Summary:     "Subscription Copy",
			StartsAt:    "2027-06-02",
			EndsAt:      "2027-06-03",
		})
		return err
	}); err != nil {
		t.Fatalf("seed subscription event: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO workspace_changes (workspace_id, pillar, resource_type, resource_id, parent_id, op, etag, changed_at) VALUES (?, 'calendar', 'event', ?, ?, 'upsert', '"sub-1"', ?)`,
		wsID, subEvtID, subCalID, subTime,
	); err != nil {
		t.Fatalf("seed subscription change: %v", err)
	}

	// Must choose evtWritableNew (writable non-subscription + newest updated_at), NOT subEvtID and NOT evtWritableOld!
	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if got.Links[0].Status != "live" || got.Links[0].TargetID != evtWritableNew.ID {
		t.Fatalf("tie-breaker picked %+v, want writable newest %s (not old %s, not sub %s)", got.Links[0], evtWritableNew.ID, evtWritableOld.ID, subEvtID)
	}

	// Update evtWritableOld so it becomes the newest updated_at among writable calendars -> evtWritableOld now wins!
	f.ti.Clock.Advance(2 * time.Minute)
	editHeaders := sameOriginHeaders(f.ti)
	editHeaders["If-Match"] = evtWritableOld.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/calendar/events/"+evtWritableOld.ID, map[string]any{
		"summary": "Writable Old Now Newest",
	}, f.aliceCookie, editHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if got.Links[0].Status != "live" || got.Links[0].TargetID != evtWritableOld.ID {
		t.Fatalf("updated_at tie-breaker picked %+v, want freshly updated %s", got.Links[0], evtWritableOld.ID)
	}

	// Delete all remaining copies -> link becomes "deleted" with last-known title!
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, eid := range []string{evtWritableOld.ID, evtWritableNew.ID, subEvtID} {
			if err := q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: wsID, ID: eid}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("delete remaining event copies: %v", err)
	}
	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if got.Links[0].Status != "deleted" || got.Links[0].Title != "Board Review Moved" {
		t.Fatalf("deleted event link = %+v, want deleted with last_known_title 'Board Review Moved'", got.Links[0])
	}
}

// TestTasksLinksTrashAndDeletedStatesForNotesDriveContactsTasks verifies
// live -> in_trash -> restored -> deleted transitions for Notes, Drive files,
// Contacts, and Tasks links, preserving last-known titles.
func TestTasksLinksTrashAndDeletedStatesForNotesDriveContactsTasks(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)
	createOrdinaryDriveFolders(t, f)

	note := createNoteHTTP(t, f, map[string]any{"name": "Project Spec.md", "content": "# Project Spec\nBody"}, nil)
	file := successfulUpload(t, f, "", "contract.pdf", []byte("pdf bytes"), nil)
	book := createAddressBookFor(t, f, f.aliceCookie, "Clients")
	contactID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Sora", "Kato", "sora@example.test", http.StatusCreated, "")
	targetTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Sign contract"})

	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Follow up on contract",
		"links": []map[string]string{
			{"kind": "note", "target_id": note.ID},
			{"kind": "file", "target_id": file.ID},
			{"kind": "contact", "target_id": contactID},
			{"kind": "task", "target_id": targetTask.ID},
		},
	})

	// 1. Move Note, Drive file, and Target Task to Trash -> all 3 report "in_trash" with clean titles (NOT itm_...).
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash", map[string]any{"item_ids": []string{note.ID, file.ID}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+targetTask.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	got := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	noteLnk := findLinkByKind(t, got.Links, "note")
	if noteLnk.Status != "in_trash" || noteLnk.Title != "Project Spec" {
		t.Fatalf("trashed note link = %+v, want in_trash 'Project Spec'", noteLnk)
	}
	fileLnk := findLinkByKind(t, got.Links, "file")
	if fileLnk.Status != "in_trash" || fileLnk.Title != "contract.pdf" {
		t.Fatalf("trashed file link = %+v, want in_trash 'contract.pdf'", fileLnk)
	}
	taskLnk := findLinkByKind(t, got.Links, "task")
	if taskLnk.Status != "in_trash" || taskLnk.Title != "Sign contract" || taskLnk.TaskRef == nil || *taskLnk.TaskRef != targetTask.Ref {
		t.Fatalf("trashed task link = %+v, want in_trash 'Sign contract'", taskLnk)
	}

	// 2. Restore Note, Drive file, and Target Task -> all 3 return to "live"!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash/"+note.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash/"+file.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+targetTask.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	for _, kind := range []string{"note", "file", "contact", "task"} {
		lnk := findLinkByKind(t, got.Links, kind)
		if lnk.Status != "live" {
			t.Fatalf("after restore, %s link = %+v, want live", kind, lnk)
		}
	}

	// 3. Permanently delete all 4 targets -> all 4 survive on the task as "deleted" with last-known titles!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash", map[string]any{"item_ids": []string{note.ID, file.ID}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/drive/trash/"+note.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/drive/trash/"+file.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, contactsPath+"/"+contactID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	contactHeaders := sameOriginHeaders(f.ti)
	contactHeaders["If-Match"] = resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+contactID, nil, f.aliceCookie, contactHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+targetTask.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+targetTask.ID+"/permanent", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	got = getTaskHTTP(t, f, f.aliceCookie, task.ID)
	wantDeleted := map[string]string{
		"note":    "Project Spec",
		"file":    "contract.pdf",
		"contact": "Sora Kato",
		"task":    "Sign contract",
	}
	for kind, wantTitle := range wantDeleted {
		lnk := findLinkByKind(t, got.Links, kind)
		if lnk.Status != "deleted" || lnk.Title != wantTitle {
			t.Fatalf("purged %s link = %+v, want deleted with title %q", kind, lnk, wantTitle)
		}
	}
}
