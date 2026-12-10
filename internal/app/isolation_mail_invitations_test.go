package app_test

import (
	"net/http"
	"strings"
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
		// Alice's seeded account can't send, so proposing a new time is refused.
		{http.MethodPost, mailMessagesPath + "/{id}/invitation/counter"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := mailInvitationIsolationTarget(t, f)
			target.payload = map[string]any{
				"start":    "2026-12-03T11:00:00",
				"end":      "2026-12-03T12:00:00",
				"timezone": "Europe/Oslo",
				"status":   "tentative",
			}
			return target
		}, allowed: http.StatusConflict},
		// The seeded message is a REQUEST, not a COUNTER, so accept/decline return 409 for Alice and 404 for Bob/Admin.
		{http.MethodPost, mailMessagesPath + "/{id}/invitation/counter/accept"}: {target: mailInvitationIsolationTarget, allowed: http.StatusConflict},
		{http.MethodPost, mailMessagesPath + "/{id}/invitation/counter/decline"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := mailInvitationIsolationTarget(t, f)
			target.payload = map[string]any{"comment": "Cannot move"}
			return target
		}, allowed: http.StatusConflict},
	})
}

// mailInvitationIsolationTarget seeds an emailed invitation in Alice's
// Workspace.
func mailInvitationIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	raw := invitationMessage("Ada Organizer <ada@example.com>", "Isolated invitation", "isolated-invite@example.com", "REQUEST", imipFixture(t, "request-timezone.ics"))
	return isolationTarget{id: seedAliceRawMailMessage(t, f, raw, "Isolated invitation", false)}
}

// TestMailInvitationOccurrenceWorkspaceIsolationHTTP verifies that single-occurrence
// invitation endpoints isolate both message access and UID calendar lookups across
// Workspaces.
func TestMailInvitationOccurrenceWorkspaceIsolationHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// Seed a standalone single-occurrence REQUEST in Alice's Workspace and a
	// recurring event with the exact same UID in Bob's Workspace.
	occICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:shared-cross-ws-occ@example.com",
		"DTSTAMP:20261121T100000Z",
		"SEQUENCE:1",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T170000Z",
		"DTEND:20261214T173000Z",
		"SUMMARY:Cross-workspace occurrence",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	raw := invitationMessage("Ada Organizer <ada@example.com>", "Isolated occurrence invite", "isolated-occ@example.com", "REQUEST", occICS)
	aliceMsgID := seedAliceRawMailMessage(t, f, raw, "Isolated occurrence invite", false)

	// Seed a calendar event with the SAME UID in Bob's Workspace.
	bobCalResp, bobCalBody := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Bob Cal"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, bobCalResp, bobCalBody, http.StatusCreated, "")
	bobCal := decodeIsolation[struct {
		ID string `json:"id"`
	}](t, bobCalBody)
	bobSeries := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:shared-cross-ws-occ@example.com",
		"DTSTAMP:20261120T090000Z",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"SUMMARY:Bob private series",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	bobEvResp, bobEvBody := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath,
		map[string]any{"calendar_id": bobCal.ID, "icalendar": bobSeries}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, bobEvResp, bobEvBody, http.StatusCreated, "")

	// Alice reading her occurrence invite must NEVER match Bob's same-UID event.
	view := getMailInvitation(t, f, aliceMsgID)
	if view == nil || !view.Occurrence || view.Saved != nil || view.State != "new" {
		t.Fatalf("Alice occurrence invite leaked Bob's event: %+v", view)
	}

	// Bob cannot read, respond to, or apply Alice's occurrence invitation.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailInvitationPath(aliceMsgID), nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailInvitationPath(aliceMsgID)+"/response",
		map[string]string{"status": "accepted"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailInvitationPath(aliceMsgID)+"/apply",
		nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
}
