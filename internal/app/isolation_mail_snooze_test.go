package app_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation cases for snoozing, which names its
// conversations and messages in the body.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailSnoozesPath}: {
			target:  mailSnoozeIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailSnoozeWakePath}: {
			target:  mailSnoozeWakeIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

// seedAliceSnoozedFolder gives Alice's account a Snoozed folder, so snoozing
// needs no mail server.
func seedAliceSnoozedFolder(t *testing.T, f isolationFixture, accountID string) string {
	t.Helper()
	wsID, _ := lookupWorkspaceForMailAccount(t, f, accountID)
	folderID := id.MustNew(id.PrefixMailFolder)
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderID,
			WorkspaceID:   wsID,
			MailAccountID: accountID,
			ImapName:      "Snoozed",
			DisplayName:   "Snoozed",
			Delimiter:     "/",
			Role:          mail.RoleSnoozed,
			Uidvalidity:   1,
		})
		return err
	}); err != nil {
		t.Fatalf("seed alice snoozed folder: %v", err)
	}
	return folderID
}

func mailSnoozeIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	accountID, msgID, threadID := seedAliceMailConversationForIsolation(t, f)
	snoozedID := seedAliceSnoozedFolder(t, f, accountID)
	return isolationTarget{
		id: threadID,
		payload: map[string]any{
			"conversation_ids": []string{threadID},
			"wake_at":          f.ti.Clock.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339),
		},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if got := decodeIsolation[mail.MailMessageDetail](t, body); got.FolderID == snoozedID {
				t.Fatalf("cross-Workspace call snoozed Alice's message: %+v", got)
			}
		},
	}
}

// mailSnoozeWakeIsolationTarget puts Alice's conversation in her Snoozed
// folder, as a finished snooze leaves it.
func mailSnoozeWakeIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	accountID, msgID, threadID := seedAliceMailConversationForIsolation(t, f)
	snoozedID := seedAliceSnoozedFolder(t, f, accountID)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE mail_messages SET folder_id = ? WHERE id = ?", snoozedID, msgID); err != nil {
		t.Fatalf("put alice message in Snoozed: %v", err)
	}
	return isolationTarget{
		id:      threadID,
		payload: map[string]any{"conversation_ids": []string{threadID}},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if got := decodeIsolation[mail.MailMessageDetail](t, body); got.FolderID != snoozedID {
				t.Fatalf("cross-Workspace call woke Alice's message: %+v", got)
			}
		},
	}
}
