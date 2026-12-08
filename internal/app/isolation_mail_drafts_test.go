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
