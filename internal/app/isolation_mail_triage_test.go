package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation case for the triage endpoint, which names its
// messages in the body.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailActionsPath}: {
			target:  mailTriageIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func mailTriageIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	_, _, msgID := seedAliceMailMessageForIsolation(t, f)
	return isolationTarget{
		id:      msgID,
		payload: map[string]any{"action": "flag", "message_ids": []string{msgID}},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if got := decodeIsolation[mail.MailMessageDetail](t, body); got.IsFlagged {
				t.Fatalf("cross-Workspace call flagged Alice's message: %+v", got)
			}
		},
	}
}

// TestMailPinWorkspaceIsolation verifies that another Workspace cannot pin or
// unpin Alice's messages or conversations via the triage actions endpoint.
func TestMailPinWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	_, _, msgID := seedAliceMailMessageForIsolation(t, f)

	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceMsg := decodeIsolation[mail.MailMessageDetail](t, body)

	// Bob cannot pin Alice's message by message_ids or conversation_ids.
	for _, payload := range []map[string]any{
		{"action": "pin", "message_ids": []string{msgID}},
		{"action": "pin", "conversation_ids": []string{aliceMsg.ThreadID}},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, payload, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[mail.MailMessageDetail](t, body); got.IsPinned || got.PinnedAt != "" {
		t.Fatalf("cross-Workspace call pinned Alice's message: %+v", got)
	}

	// Alice pins her own message; Bob cannot unpin it.
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "pin", "message_ids": []string{msgID}})
	for _, payload := range []map[string]any{
		{"action": "unpin", "message_ids": []string{msgID}},
		{"action": "unpin", "conversation_ids": []string{aliceMsg.ThreadID}},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, payload, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[mail.MailMessageDetail](t, body); !got.IsPinned || got.PinnedAt == "" {
		t.Fatalf("cross-Workspace call unpinned Alice's message: %+v", got)
	}
}

// TestMailMoveToInboxWorkspaceIsolation verifies that another Workspace cannot
// move Alice's messages or conversations to Inbox via the triage actions endpoint.
func TestMailMoveToInboxWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	acctID, inboxFolderID, msgID := seedAliceMailMessageForIsolation(t, f)
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acctID)

	// Move Alice's seeded message into a local Archive folder so move_to_inbox is eligible.
	archiveFolderID := id.MustNew(id.PrefixMailFolder)
	const now = "2026-12-09T12:00:00Z"
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, uidvalidity, created_at, updated_at)
		VALUES (?, ?, ?, 'Archive', 'Archive', '/', 'archive', 1, 1, ?, ?)`,
		archiveFolderID, wsID, acctID, now, now); err != nil {
		t.Fatalf("insert archive folder: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		UPDATE mail_messages SET folder_id = ? WHERE workspace_id = ? AND id = ?`,
		archiveFolderID, wsID, msgID); err != nil {
		t.Fatalf("move seeded message to archive: %v", err)
	}

	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceMsg := decodeIsolation[mail.MailMessageDetail](t, body)

	// Bob cannot move Alice's message or conversation to Inbox.
	for _, payload := range []map[string]any{
		{"action": "move_to_inbox", "message_ids": []string{msgID}},
		{"action": "move_to_inbox", "conversation_ids": []string{aliceMsg.ThreadID}},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, payload, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[mail.MailMessageDetail](t, body); got.FolderID != archiveFolderID {
		t.Fatalf("cross-Workspace move_to_inbox changed Alice's folder to %s (want %s)", got.FolderID, archiveFolderID)
	}

	// Alice can move her own archived message back to her Inbox.
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "move_to_inbox",
		"message_ids": []string{msgID},
		"folder_id":   archiveFolderID,
	})
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[mail.MailMessageDetail](t, body); got.FolderID != inboxFolderID {
		t.Fatalf("Alice move_to_inbox folder = %s, want %s", got.FolderID, inboxFolderID)
	}
}
