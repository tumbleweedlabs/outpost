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
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

// Cross-Workspace isolation cases for Task link endpoints (reverse lookup and resolve-link).
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, tasksAPIPath + "/linked"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice linked target"})
				_ = createTaskHTTP(t, f, f.aliceCookie, map[string]any{
					"title": "Alice referencing task",
					"links": []map[string]string{{"kind": "task", "target_id": target.ID}},
				})
				return isolationTarget{
					id:    target.ID,
					query: url.Values{"kind": {"task"}},
				}
			},
			queryID: "target_id",
			allowed: http.StatusOK,
		},
		{http.MethodPost, tasksAPIPath + "/{id}/resolve-link"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Alice Resolve Note.md", "content": "# Private"}, nil)
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
					"title": "Alice task with note link",
					"links": []map[string]string{{"kind": "note", "target_id": note.ID}},
				})
				return isolationTarget{
					id:      created.ID,
					payload: map[string]string{"kind": "note", "target_id": note.ID},
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.Version != created.Version {
							t.Fatalf("denied resolve-link mutated Alice's task version: got %d want %d", got.Version, created.Version)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

// TestTasksLinksCrossWorkspaceIsolation verifies that nested links[].target_id
// across all 6 Pillar kinds (email, event, note, file, contact, task), reverse
// lookup (including same Message-ID / UID collisions across Workspaces), and
// resolve-link strictly enforce Workspace ownership.
func TestTasksLinksCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)

	// Seed one Alice resource for each of the 6 link kinds.
	aliceAcctID, _, aliceMsgID := seedAliceMailMessageForIsolation(t, f)
	aliceCal := createCalendarHTTP(t, f)
	aliceEvt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": aliceCal.ID,
		"icalendar":   scopedCalendarFixture("UID:shared-cross-ws-uid@example.test", "DTSTART;VALUE=DATE:20270501", "SUMMARY:Alice Private Meeting"),
	}, "")
	aliceNote := createNoteHTTP(t, f, map[string]any{"name": "Alice Secret Plan.md", "content": "# Top Secret"}, nil)
	aliceFile := successfulUpload(t, f, "", "alice-budget.txt", []byte("secret"), nil)
	aliceBook := createAddressBookFor(t, f, f.aliceCookie, "Alice People")
	aliceContactID := createContactWithEmail(t, f, f.aliceCookie, aliceBook.ID, "Alice", "Mentor", "mentor@example.test", http.StatusCreated, "")
	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice Target Task"})

	// Alice links her own task to her email & event so we can also test cross-Workspace Message-ID/UID collisions.
	aliceLinkedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Alice linked to mail & event",
		"links": []map[string]string{
			{"kind": "email", "target_id": aliceMsgID},
			{"kind": "event", "target_id": aliceEvt.ID},
		},
	})

	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob own task"})

	foreignTargets := []struct {
		kind string
		id   string
	}{
		{"email", aliceMsgID},
		{"event", aliceEvt.ID},
		{"note", aliceNote.ID},
		{"file", aliceFile.ID},
		{"contact", aliceContactID},
		{"task", aliceTask.ID},
	}

	// 1. Nested links[].target_id on POST /api/v1/tasks and PATCH /api/v1/tasks/{id}
	//    must reject Alice's IDs with 404 for both Bob and Admin across all 6 kinds.
	for _, ft := range foreignTargets {
		t.Run("foreign_link_"+ft.kind, func(t *testing.T) {
			for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
				// POST create with foreign target_id -> 404
				resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
					"title": "Cross-workspace link attempt",
					"links": []map[string]string{{"kind": ft.kind, "target_id": ft.id}},
				}, cookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

				// GET /api/v1/tasks/linked with foreign target_id -> 404
				q := url.Values{"kind": {ft.kind}, "target_id": {ft.id}}.Encode()
				resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/linked?"+q, nil, cookie, nil)
				assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
			}

			// PATCH Bob's own task with Alice's target_id -> 404 and Bob's task unchanged.
			headers := sameOriginHeaders(f.ti)
			headers["If-Match"] = bobTask.ETag
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+bobTask.ID, map[string]any{
				"links": []map[string]string{{"kind": ft.kind, "target_id": ft.id}},
			}, f.bobCookie, headers)
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		})
	}

	// Verify Bob's task still has zero links and unchanged version.
	gotBob := getTaskHTTP(t, f, f.bobCookie, bobTask.ID)
	if len(gotBob.Links) != 0 || gotBob.Version != bobTask.Version {
		t.Fatalf("failed foreign link PATCH modified Bob's task: %+v", gotBob)
	}

	// 2. Cross-Workspace Message-ID and UID collision check:
	//    Even when Bob has an email with the exact same Message-ID ("iso-alice@example.test")
	//    and a calendar event with the exact same UID ("shared-cross-ws-uid@example.test"),
	//    Bob's reverse lookup NEVER returns Alice's task, and Alice's link NEVER heals to Bob's copy.
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Mail",
		"email":         "bob@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob@example.test",
		"imap_password": "bob-isolation-password",
	})
	bobWS, _ := lookupWorkspaceForMailAccount(t, f, bobAcct.ID)
	bobMsgID := seedMailMessageInWorkspace(t, f, bobWS, bobAcct.ID, "INBOX", "inbox", 1, "iso-alice@example.test", "Bob Same MsgID", "Bob Sender", "bob@example.test", time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))

	// Create a Bob calendar event with the same UID.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendars", map[string]string{"name": "Bob Cal"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobCal := decodeIsolation[struct {
		ID string `json:"id"`
	}](t, body)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendar/events", map[string]string{
		"calendar_id": bobCal.ID,
		"icalendar":   scopedCalendarFixture("UID:shared-cross-ws-uid@example.test", "DTSTART;VALUE=DATE:20270501", "SUMMARY:Bob Collision Event"),
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobEvt := decodeIsolation[struct {
		ID string `json:"id"`
	}](t, body)

	// Bob's reverse lookup for his same-Message-ID email and same-UID event must return empty, NOT Alice's task.
	for _, tc := range []struct {
		kind string
		id   string
	}{
		{"email", bobMsgID},
		{"event", bobEvt.ID},
	} {
		q := url.Values{"kind": {tc.kind}, "target_id": {tc.id}}.Encode()
		resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/linked?"+q, nil, f.bobCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		linked := decodeIsolation[tasks.LinkedTasksResult](t, body)
		if len(linked.Items) != 0 {
			t.Fatalf("Bob reverse lookup for %s leaked Alice's task: %+v", tc.kind, linked.Items)
		}
	}

	// Delete Alice's email and event; Alice's links must show "deleted", NEVER resolving to Bob's copies!
	aliceWS, _ := lookupWorkspaceForMailAccount(t, f, aliceAcctID)
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: aliceWS, ID: aliceEvt.ID})
	}); err != nil {
		t.Fatalf("delete alice event: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, aliceWS, aliceMsgID); err != nil {
		t.Fatalf("delete alice mail: %v", err)
	}

	gotAlice := getTaskHTTP(t, f, f.aliceCookie, aliceLinkedTask.ID)
	if len(gotAlice.Links) != 2 {
		t.Fatalf("expected 2 links on Alice's task, got %+v", gotAlice.Links)
	}
	for _, lnk := range gotAlice.Links {
		if lnk.Status != tasks.LinkStatusDeleted {
			t.Fatalf("Alice's deleted %s link resolved across Workspace boundary to %+v", lnk.Kind, lnk)
		}
	}

	// Bob & Admin cannot call resolve-link on Alice's task.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+aliceLinkedTask.ID+"/resolve-link", map[string]string{
			"kind":      "email",
			"target_id": aliceMsgID,
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
}

func seedMailMessageInWorkspace(
	t *testing.T,
	f isolationFixture,
	workspaceID, accountID, imapName, role string,
	uid int64,
	messageIDHeader, subject, fromName, fromAddr string,
	sentAt time.Time,
) string {
	t.Helper()
	folderID := ensureMailFolderInWorkspace(t, f, workspaceID, accountID, imapName, role, sentAt)
	msgID := id.MustNew(id.PrefixMessage)
	ts := db.FormatTime(sentAt.UTC())
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID:                msgID,
			WorkspaceID:       workspaceID,
			MailAccountID:     accountID,
			FolderID:          folderID,
			Uidvalidity:       1,
			Uid:               uid,
			ThreadID:          id.MustNew(id.PrefixThread),
			MessageIDHeader:   messageIDHeader,
			ReferencesJson:    "[]",
			Subject:           subject,
			FromName:          fromName,
			FromAddress:       fromAddr,
			FromJson:          "[]",
			ToJson:            "[]",
			CcJson:            "[]",
			BccJson:           "[]",
			ReplyToJson:       "[]",
			SentAt:            ts,
			ReceivedAt:        ts,
			FlagsJson:         "[]",
			BodyStructureJson: "{}",
			AttachmentsJson:   "[]",
			CreatedAt:         ts,
			UpdatedAt:         ts,
		})
		return err
	}); err != nil {
		t.Fatalf("seedMailMessageInWorkspace: %v", err)
	}
	return msgID
}

func ensureMailFolderInWorkspace(
	t *testing.T,
	f isolationFixture,
	workspaceID, accountID, imapName, role string,
	now time.Time,
) string {
	t.Helper()
	var existingID string
	err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND imap_name = ?`,
		workspaceID, accountID, imapName,
	).Scan(&existingID)
	if err == nil && existingID != "" {
		return existingID
	}
	folderID := id.MustNew(id.PrefixMailFolder)
	ts := db.FormatTime(now.UTC())
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderID,
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
			ImapName:      imapName,
			DisplayName:   imapName,
			Delimiter:     "/",
			Role:          role,
			Uidvalidity:   1,
			LastSyncedUid: 1,
			LastSyncedAt:  ts,
			CreatedAt:     ts,
			UpdatedAt:     ts,
		})
		return err
	}); err != nil {
		t.Fatalf("ensureMailFolderInWorkspace: %v", err)
	}
	return folderID
}
