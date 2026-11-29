package calendar

import (
	"strings"
	"testing"
)

const invite = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\n" +
	"BEGIN:VEVENT\r\nUID:series@example.test\r\nDTSTAMP:20270101T000000Z\r\nDTSTART:20270301T140000Z\r\n" +
	"DTEND:20270301T143000Z\r\nRRULE:FREQ=DAILY;COUNT=5\r\nSUMMARY:Standup\r\n" +
	"ORGANIZER:mailto:ann@example.test\r\n" +
	"ATTENDEE;CN=\"Me; myself\";PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@Example.test\r\n" +
	"ATTENDEE;PARTSTAT=ACCEPTED:mailto:ann@example.test\r\nEND:VEVENT\r\n" +
	"BEGIN:VEVENT\r\nUID:series@example.test\r\nDTSTAMP:20270101T000000Z\r\nRECURRENCE-ID:20270303T140000Z\r\n" +
	"DTSTART:20270303T160000Z\r\nDTEND:20270303T163000Z\r\nSUMMARY:Standup\r\n" +
	"ATTENDEE:mailto:me@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

func TestParticipationAndRespond(t *testing.T) {
	if got := Participation(invite, "me@example.test"); got != ParticipationNeedsAction {
		t.Fatalf("participation = %q", got)
	}
	if got := Participation(invite, "ann@example.test"); got != ParticipationAccepted {
		t.Fatalf("organizer participation = %q", got)
	}
	if got := Participation(invite, "bo@example.test"); got != "" {
		t.Fatalf("stranger participation = %q", got)
	}
	payload, err := Respond(invite, "me@example.test", ParticipationTentative)
	if err != nil {
		t.Fatal(err)
	}
	if got := Participation(payload.Raw, "me@example.test"); got != ParticipationTentative {
		t.Fatalf("after respond = %q\n%s", got, payload.Raw)
	}
	unfolded := strings.ReplaceAll(payload.Raw, "\r\n ", "")
	if !strings.Contains(unfolded, "ATTENDEE;CN=\"Me; myself\";RSVP=TRUE;PARTSTAT=TENTATIVE:mailto:me@Example.test\r\n") {
		t.Fatalf("master attendee line not kept:\n%s", payload.Raw)
	}
	if !strings.Contains(payload.Raw, "ATTENDEE;PARTSTAT=TENTATIVE:mailto:me@example.test\r\n") {
		t.Fatalf("the moved occurrence kept the old response:\n%s", payload.Raw)
	}
	if !strings.Contains(payload.Raw, "ATTENDEE;PARTSTAT=ACCEPTED:mailto:ann@example.test\r\n") {
		t.Fatalf("another attendee changed:\n%s", payload.Raw)
	}
	if _, err := Respond(invite, "bo@example.test", ParticipationDeclined); err != ErrNotInvited {
		t.Fatalf("stranger respond err = %v", err)
	}
	if _, err := Respond(invite, "me@example.test", "maybe"); err == nil {
		t.Fatal("an unknown status was accepted")
	}
}
