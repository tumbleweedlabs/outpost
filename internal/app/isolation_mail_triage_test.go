package app_test

import (
	"net/http"
	"testing"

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
