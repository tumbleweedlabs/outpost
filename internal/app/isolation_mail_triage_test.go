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
