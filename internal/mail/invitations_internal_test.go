package mail

import (
	"bytes"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestInvitationReplyMessageCarriesCalendarPart(t *testing.T) {
	ics := []byte("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nMETHOD:REPLY\r\n" +
		"BEGIN:VEVENT\r\nUID:a@example.test\r\nDTSTAMP:20261201T000000Z\r\n" +
		"ORGANIZER:mailto:ada@example.com\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@example.test\r\n" +
		"SUMMARY:Café review with a long line that has to be folded by quoted-printable encoding so it stays short\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n")
	built, err := BuildMessage(OutgoingMessage{
		From:           MailAddress{Address: "alice@example.test"},
		To:             []MailAddress{{Address: "ada@example.com"}},
		Subject:        "Accepted: Café review",
		HTML:           "<p>Alice accepted</p>",
		Date:           time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC),
		Calendar:       ics,
		CalendarMethod: "REPLY",
	})
	if err != nil {
		t.Fatalf("BuildMessage: %v", err)
	}
	if !bytes.Contains(built.Raw, []byte("text/calendar; charset=utf-8; method=REPLY")) {
		t.Fatalf("message has no text/calendar part with method=REPLY:\n%s", built.Raw)
	}
	got, found, err := readCalendarPart(bytes.NewReader(built.Raw))
	if err != nil || !found {
		t.Fatalf("readCalendarPart = found %v, err %v", found, err)
	}
	if !bytes.Equal(got, ics) {
		t.Fatalf("calendar part changed in transit:\ngot  %q\nwant %q", got, ics)
	}

	if _, err := BuildMessage(OutgoingMessage{
		From: MailAddress{Address: "alice@example.test"}, To: []MailAddress{{Address: "ada@example.com"}},
		HTML: "<p>x</p>", Calendar: ics, CalendarMethod: "REPLY\r\nBcc: x@example.test",
	}); err == nil {
		t.Fatal("BuildMessage accepted a method parameter with a header in it")
	}
}

func TestReadCalendarPartFindsInvitation(t *testing.T) {
	ics, err := os.ReadFile("../calendar/testdata/imip/request-timezone.ics")
	if err != nil {
		t.Fatal(err)
	}
	attachment := "Content-Type: application/ics; name=\"invite.ics\"\r\n" +
		"Content-Disposition: attachment; filename=\"invite.ics\"\r\n\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"
	inline := "Content-Type: text/calendar; charset=utf-8; method=REQUEST\r\n\r\n" + string(ics)
	raw := "From: ada@example.com\r\nTo: alice@example.test\r\nSubject: Invitation\r\nMIME-Version: 1.0\r\n" +
		"Content-Type: multipart/mixed; boundary=b1\r\n\r\n" +
		"--b1\r\nContent-Type: multipart/alternative; boundary=b2\r\n\r\n" +
		"--b2\r\nContent-Type: text/plain\r\n\r\nYou are invited.\r\n" +
		"--b2\r\n" + inline + "\r\n--b2--\r\n" +
		"--b1\r\n" + attachment + "\r\n--b1--\r\n"

	got, found, err := readCalendarPart(strings.NewReader(raw))
	if err != nil || !found {
		t.Fatalf("readCalendarPart = found %v, err %v", found, err)
	}
	inv, err := calendar.ParseInvitation(got)
	if err != nil {
		t.Fatalf("the part found is not the iMIP invitation: %v", err)
	}
	if inv.UID != "design-review-1@example.com" {
		t.Fatalf("UID = %q", inv.UID)
	}

	if _, found, _ := readCalendarPart(strings.NewReader("Subject: hi\r\n\r\nplain text\r\n")); found {
		t.Fatal("found a calendar part in a plain message")
	}
	huge := "Content-Type: text/calendar; method=REQUEST\r\n\r\n" + strings.Repeat("X", calendar.MaxInvitationBytes+100)
	got, found, _ = readCalendarPart(strings.NewReader(huge))
	if !found || len(got) != calendar.MaxInvitationBytes+1 {
		t.Fatalf("huge part read as %d bytes, want the cap plus one", len(got))
	}
}

func TestMayHaveCalendarPart(t *testing.T) {
	cases := []struct {
		name string
		row  sqlcgen.MailMessage
		want bool
	}{
		{"plain text", sqlcgen.MailMessage{AttachmentsJson: "[]", BodyStructureJson: `{"type":"text","subtype":"plain"}`}, false},
		{"inline calendar", sqlcgen.MailMessage{AttachmentsJson: "[]", BodyStructureJson: `{"type":"multipart","subtype":"alternative","children":[{"type":"text","subtype":"plain"},{"type":"TEXT","subtype":"CALENDAR","params":{"method":"REQUEST"}}]}`}, true},
		{"ics attachment", sqlcgen.MailMessage{AttachmentsJson: `[{"filename":"invite.ics","content_type":"application/octet-stream"}]`, BodyStructureJson: `{"type":"text","subtype":"plain"}`}, true},
		{"structure unknown", sqlcgen.MailMessage{AttachmentsJson: "[]", BodyStructureJson: ""}, true},
	}
	for _, tc := range cases {
		if got := mayHaveCalendarPart(tc.row); got != tc.want {
			t.Errorf("%s: mayHaveCalendarPart = %v, want %v", tc.name, got, tc.want)
		}
		if detail := messageDetailFromRow(tc.row); detail.MayHaveInvitation == nil || *detail.MayHaveInvitation != tc.want {
			t.Errorf("%s: messageDetailFromRow().MayHaveInvitation = %v, want %v", tc.name, detail.MayHaveInvitation, tc.want)
		}
	}
}
