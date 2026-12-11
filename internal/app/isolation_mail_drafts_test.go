package app_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation cases for the Drafts view endpoints taking an ID.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailMessagesPath + "/{id}/draft"}: {
			target:  remoteDraftIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailDraftsPath + "/discard"}: {
			target:  discardDraftsIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

// remoteDraftIsolationTarget seeds a message in one of Alice's Drafts folders,
// as if another device had saved it, and checks it is still a plain message
// that nobody opened in the composer.
func remoteDraftIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acctID, folderID, msgID := seedAliceMailMessageForIsolation(t, f)
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acctID)
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: wsID, ID: folderID})
		if err != nil {
			return err
		}
		_, err = q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: folder.ID, WorkspaceID: wsID, MailAccountID: acctID, ImapName: folder.ImapName,
			DisplayName: "Drafts", Delimiter: folder.Delimiter, Role: mail.RoleDrafts,
			Uidvalidity: folder.Uidvalidity, HighestModseq: folder.HighestModseq, LastSyncedUid: folder.LastSyncedUid,
			UnreadCount: folder.UnreadCount, TotalCount: folder.TotalCount,
			LastSyncedAt: folder.LastSyncedAt, CreatedAt: folder.CreatedAt, UpdatedAt: folder.UpdatedAt,
		})
		return err
	}); err != nil {
		t.Fatalf("make Alice's folder a Drafts folder: %v", err)
	}
	return isolationTarget{
		id: msgID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			resp, body = doJSONReq(t, f.ti, http.MethodGet, mailDraftsPath, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			// Other cases in this fixture save drafts too; only one on this
			// account would come from opening this message.
			for _, d := range decodeIsolation[struct {
				Items []mail.MailDraftResource `json:"items"`
			}](t, body).Items {
				if d.AccountID == acctID {
					t.Fatalf("a cross-Workspace call opened Alice's remote draft: %+v", d)
				}
			}
		},
	}
}

// discardDraftsIsolationTarget seeds both an Outpost-owned draft and a synced
// remote draft in Alice's Drafts folder and verifies neither is touched when
// another Workspace or Admin calls POST /api/v1/mail/drafts/discard.
func discardDraftsIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	localTarget, _ := newMailDraftIsolationTarget(t, f)
	remoteTarget := remoteDraftIsolationTarget(t, f)
	return isolationTarget{
		id: localTarget.id,
		payload: map[string]any{
			"draft_ids":   []string{localTarget.id},
			"message_ids": []string{remoteTarget.id},
		},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			localTarget.assertUnchanged(t)
			remoteTarget.assertUnchanged(t)
		},
	}
}

// TestMailDraftCalendarInviteIsolationHTTP verifies that referencing another
// Workspace's calendar_id inside calendar_invite on draft create, update, or
// send (even using the caller's own Mail Account and draft) returns 404 for
// both another User and an Admin and never touches the foreign Calendar.
func TestMailDraftCalendarInviteIsolationHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceCal := createCalendarHTTP(t, f)

	makeAccount := func(cookie *http.Cookie, email string) mail.MailAccountResource {
		return createMailAccountHTTP(t, f, cookie, map[string]any{
			"name":          email,
			"email":         email,
			"imap_host":     "imap.example.test",
			"imap_port":     993,
			"imap_security": "tls",
			"imap_username": email,
			"imap_password": "secret-password",
			"smtp_host":     "smtp.example.test",
			"smtp_port":     465,
			"smtp_security": "tls",
		})
	}
	bobAcct := makeAccount(f.bobCookie, "bob@example.test")
	adminAcct := makeAccount(f.adminCookie, "admin@example.test")

	foreignInvite := map[string]any{
		"calendar_id": aliceCal.ID,
		"start":       "2026-12-20T10:00:00",
		"end":         "2026-12-20T11:00:00",
		"timezone":    "UTC",
	}

	for _, actor := range []struct {
		name   string
		cookie *http.Cookie
		acctID string
	}{
		{"bob", f.bobCookie, bobAcct.ID},
		{"admin", f.adminCookie, adminAcct.ID},
	} {
		t.Run(actor.name, func(t *testing.T) {
			// Create draft with Alice's calendar_id -> 404.
			resp, body := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
				"account_id":      actor.acctID,
				"to":              []map[string]string{{"address": "guest@example.org"}},
				"subject":         "Foreign Calendar Attempt",
				"calendar_invite": foreignInvite,
			}, actor.cookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

			// Create valid own draft, then try PUT with Alice's calendar_id -> 404.
			resp, body = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
				"account_id": actor.acctID,
				"to":         []map[string]string{{"address": "guest@example.org"}},
				"subject":    "Own Draft",
			}, actor.cookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusCreated, "")
			ownDraft := decodeIsolation[mail.MailDraftResource](t, body)

			h := sameOriginHeaders(f.ti)
			h["If-Match"] = ownDraft.ETag
			resp, body = doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+ownDraft.ID, map[string]any{
				"account_id":      actor.acctID,
				"to":              []map[string]string{{"address": "guest@example.org"}},
				"subject":         "Own Draft",
				"calendar_invite": foreignInvite,
			}, actor.cookie, h)
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

			// Even if a draft row somehow carries a foreign calendar_id at send
			// time, POST /drafts/{id}/send refuses with 404 and queues nothing.
			if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
				`UPDATE mail_drafts SET calendar_invite_json = ? WHERE id = ?`,
				`{"calendar_id":"`+aliceCal.ID+`","start":"2026-12-20T10:00:00","end":"2026-12-20T11:00:00","timezone":"UTC"}`,
				ownDraft.ID,
			); err != nil {
				t.Fatalf("seed foreign calendar_invite_json: %v", err)
			}
			resp, body = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+ownDraft.ID+"/send", nil, actor.cookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		})
	}

	// Verify Alice's Calendar was never touched.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	events := decodeIsolation[struct {
		Items []map[string]any `json:"items"`
	}](t, body)
	if len(events.Items) != 0 {
		t.Fatalf("foreign attempts created events in Alice's workspace: %+v", events.Items)
	}
}
