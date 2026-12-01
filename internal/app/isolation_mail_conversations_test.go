package app_test

import (
	"bytes"
	"context"
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// Cross-Workspace isolation cases for the Mail conversation endpoints.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailConversationsPath}: {
			target:  mailFolderIsolationTarget,
			queryID: "folder_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, mailConversationsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				_, _, threadID := seedAliceMailConversationForIsolation(t, f)
				return isolationTarget{id: threadID}
			},
			allowed: http.StatusOK,
		},
	})
}

// seedAliceMailConversationForIsolation stores one message for Alice and puts
// it in a conversation of its own.
func seedAliceMailConversationForIsolation(t *testing.T, f isolationFixture) (accountID, messageID, threadID string) {
	t.Helper()
	accountID, _, messageID = seedAliceMailMessageForIsolation(t, f)
	wsID, _ := lookupWorkspaceForMailAccount(t, f, accountID)
	threadID = id.MustNew(id.PrefixThread)
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SetMailMessageThreadID(ctx, sqlcgen.SetMailMessageThreadIDParams{
			ThreadID: threadID, UpdatedAt: db.FormatTime(f.ti.Clock.Now()), WorkspaceID: wsID, ID: messageID,
		})
	}); err != nil {
		t.Fatalf("seed alice conversation: %v", err)
	}
	return accountID, messageID, threadID
}

func TestMailConversationsListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceAcctID, aliceMsgID, aliceThreadID := seedAliceMailConversationForIsolation(t, f)

	// Alice sees her conversation.
	page := listMailConversationsHTTP(t, f, f.aliceCookie, "")
	if len(page.Items) != 1 || page.Items[0].ID != aliceThreadID {
		t.Fatalf("alice conversations = %+v, want her one conversation", page.Items)
	}

	// Bob and Admin never see it, and can't name Alice's Mail Account.
	for name, cookie := range map[string]*http.Cookie{"bob": f.bobCookie, "admin": f.adminCookie} {
		t.Run(name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailConversationsPath+"?view=all_mail", nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			for _, leak := range []string{aliceThreadID, aliceMsgID, "Private Alice Note"} {
				if bytes.Contains(body, []byte(leak)) {
					t.Fatalf("%s conversations leaked Alice's mail (%s): %s", name, leak, body)
				}
			}
			resp, body = doJSONReq(t, f.ti, http.MethodGet, mailConversationsPath+"?account_id="+aliceAcctID, nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		})
	}
}
