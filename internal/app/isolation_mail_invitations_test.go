package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for reading and answering the invitation
// in a message.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailMessagesPath + "/{id}/invitation"}: {target: mailInvitationIsolationTarget, allowed: http.StatusOK},
		// Alice's seeded account can't send, so her answer is refused.
		{http.MethodPost, mailMessagesPath + "/{id}/invitation/response"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := mailInvitationIsolationTarget(t, f)
			target.payload = map[string]string{"status": "accepted"}
			return target
		}, allowed: http.StatusConflict},
		// Nothing is saved yet, so there is nothing to apply.
		{http.MethodPost, mailMessagesPath + "/{id}/invitation/apply"}: {target: mailInvitationIsolationTarget, allowed: http.StatusConflict},
	})
}

// mailInvitationIsolationTarget seeds an emailed invitation in Alice's
// Workspace.
func mailInvitationIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	raw := invitationMessage("Ada Organizer <ada@example.com>", "Isolated invitation", "isolated-invite@example.com", "REQUEST", imipFixture(t, "request-timezone.ics"))
	return isolationTarget{id: seedAliceRawMailMessage(t, f, raw, "Isolated invitation", false)}
}
