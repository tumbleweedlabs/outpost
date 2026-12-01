package app_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation case for downloading one part of a message.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailMessagesPath + "/{id}/parts/{part_id}"}: {
			target:  mailPartIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

// mailPartIsolationTarget seeds a stored message with a PNG attachment in
// Alice's Workspace and targets that attachment.
func mailPartIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	raw := localCopyRawWithAttachment(t, "Isolated attachment", time.Date(2026, 11, 20, 9, 0, 0, 0, time.UTC))
	msgID := seedAliceRawMailMessage(t, f, raw, "Isolated attachment", false)
	parsed, err := mail.ParseMIME(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed.Attachments) != 1 {
		t.Fatalf("attachments = %+v, want one", parsed.Attachments)
	}
	atts, err := json.Marshal(parsed.Attachments)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages SET attachments_json = ?, has_attachments = 1 WHERE id = ?`, string(atts), msgID); err != nil {
		t.Fatalf("set attachments: %v", err)
	}
	return isolationTarget{id: msgID, pathParams: map[string]string{"part_id": parsed.Attachments[0].PartID}}
}
