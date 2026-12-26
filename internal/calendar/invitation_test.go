package calendar

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func readInvitation(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "imip", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func parseCorpus(t *testing.T, name string) Invitation {
	t.Helper()
	inv, err := ParseInvitation(readInvitation(t, name))
	if err != nil {
		t.Fatalf("ParseInvitation(%s): %v", name, err)
	}
	return inv
}

func TestParseInvitationCorpus(t *testing.T) {
	cases := []struct {
		file                     string
		method, uid, summary     string
		start, end, recurrenceID string
		sequence                 int
		organizer, organizerName string
		attendees                int
		recurring                bool
		savable                  bool
	}{
		{"request-timezone.ics", MethodRequest, "design-review-1@example.com", "Design review",
			"2026-12-03T17:00:00Z", "2026-12-03T18:00:00Z", "", 0, "ada@example.com", "Ada Organizer", 3, false, true},
		{"request-update.ics", MethodRequest, "design-review-1@example.com", "Design review",
			"2026-12-03T19:00:00Z", "2026-12-03T20:00:00Z", "", 1, "ada@example.com", "Ada Organizer", 2, false, true},
		{"cancel.ics", MethodCancel, "design-review-1@example.com", "Canceled: Design review",
			"2026-12-03T19:00:00Z", "2026-12-03T20:00:00Z", "", 2, "ada@example.com", "Ada Organizer", 1, false, true},
		{"reply.ics", MethodReply, "planning-7@example.test", "Planning",
			"2026-12-03T19:00:00Z", "2026-12-03T20:00:00Z", "", 0, "alice@example.test", "Alice", 1, false, true},
		{"request-all-day.ics", MethodRequest, "offsite-2026@example.com", "Team offsite",
			"2026-12-10", "2026-12-12", "", 0, "ada@example.com", "", 1, false, true},
		{"request-recurring.ics", MethodRequest, "weekly-sync@example.com", "Weekly sync",
			"2026-12-07T16:00:00Z", "2026-12-07T16:30:00Z", "", 0, "ada@example.com", "Ada Organizer", 1, true, true},
		{"cancel-occurrence.ics", MethodCancel, "weekly-sync@example.com", "Weekly sync",
			"2026-12-14T16:00:00Z", "2026-12-14T16:30:00Z", "2026-12-14T16:00:00Z", 1, "ada@example.com", "Ada Organizer", 1, false, false},
	}
	for _, tc := range cases {
		t.Run(tc.file, func(t *testing.T) {
			inv := parseCorpus(t, tc.file)
			if inv.Method != tc.method || inv.UID != tc.uid || inv.Event.Summary != tc.summary || inv.Sequence != tc.sequence {
				t.Fatalf("got method %q uid %q summary %q sequence %d", inv.Method, inv.UID, inv.Event.Summary, inv.Sequence)
			}
			if inv.Event.Start != tc.start || inv.Event.End != tc.end || inv.RecurrenceID != tc.recurrenceID {
				t.Fatalf("got start %q end %q recurrence %q", inv.Event.Start, inv.Event.End, inv.RecurrenceID)
			}
			if inv.Organizer.Address != tc.organizer || inv.Organizer.Name != tc.organizerName || len(inv.Attendees) != tc.attendees {
				t.Fatalf("got organizer %+v, %d attendees", inv.Organizer, len(inv.Attendees))
			}
			if inv.Event.Recurring != tc.recurring {
				t.Fatalf("recurring = %v", inv.Event.Recurring)
			}
			if (inv.Stored != "") != tc.savable {
				t.Fatalf("stored = %q", inv.Stored)
			}
			if inv.Stored != "" {
				if strings.Contains(inv.Stored, "METHOD:") {
					t.Fatalf("stored copy keeps METHOD:\n%s", inv.Stored)
				}
				if _, err := Inspect(inv.Stored); err != nil {
					t.Fatalf("stored copy does not inspect: %v", err)
				}
			}
		})
	}
}

func TestParseInvitationRejects(t *testing.T) {
	for file, want := range map[string]error{
		"publish.ics":      ErrInvitationMethod,
		"no-method.ics":    ErrInvitationMethod,
		"mixed-uids.ics":   ErrInvitation,
		"todo.ics":         ErrInvitation,
		"no-organizer.ics": ErrInvitation,
	} {
		if _, err := ParseInvitation(readInvitation(t, file)); !errors.Is(err, want) {
			t.Errorf("%s: err = %v, want %v", file, err, want)
		}
	}
	if _, err := ParseInvitation([]byte("not a calendar")); !errors.Is(err, ErrInvitation) {
		t.Errorf("garbage: err = %v", err)
	}
	huge := strings.Replace(string(readInvitation(t, "request-update.ics")), "LOCATION:Room 7",
		"LOCATION:"+strings.Repeat("x", MaxInvitationBytes), 1)
	if _, err := ParseInvitation([]byte(huge)); !errors.Is(err, ErrInvitation) {
		t.Errorf("huge: err = %v", err)
	}
	var many strings.Builder
	many.WriteString("BEGIN:VCALENDAR\r\nPRODID:-//x//EN\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\n")
	for i := 0; i <= maxInvitationEvents; i++ {
		many.WriteString("BEGIN:VEVENT\r\nUID:u@x\r\nDTSTAMP:20261121T090000Z\r\nORGANIZER:mailto:a@x.test\r\nDTSTART:20261203T190000Z\r\n")
		if i > 0 {
			many.WriteString("RECURRENCE-ID:2026120" + string(rune('0'+i%10)) + "T190000Z\r\n")
		}
		many.WriteString("END:VEVENT\r\n")
	}
	many.WriteString("END:VCALENDAR\r\n")
	if _, err := ParseInvitation([]byte(many.String())); !errors.Is(err, ErrInvitation) {
		t.Errorf("too many events: err = %v", err)
	}
	if _, err := ParseInvitation([]byte{0xff, 0xfe}); !errors.Is(err, ErrInvitation) {
		t.Errorf("invalid UTF-8: err = %v", err)
	}
}

var _ = time.Now

func TestCompareInvitation(t *testing.T) {
	original := parseCorpus(t, "request-timezone.ics")
	update := parseCorpus(t, "request-update.ics")
	cancel := parseCorpus(t, "cancel.ics")
	if got := CompareInvitation(original.Stored, update); got != InvitationNewer {
		t.Errorf("update over original = %v", got)
	}
	if got := CompareInvitation(update.Stored, original); got != InvitationOlder {
		t.Errorf("original over update = %v", got)
	}
	if got := CompareInvitation(update.Stored, update); got != InvitationSame {
		t.Errorf("update over itself = %v", got)
	}
	if got := CompareInvitation(update.Stored, cancel); got != InvitationNewer {
		t.Errorf("cancel over update = %v", got)
	}
	// Same SEQUENCE: the later DTSTAMP wins.
	restamped := strings.Replace(string(readInvitation(t, "request-update.ics")), "DTSTAMP:20261121T080000Z", "DTSTAMP:20261121T090000Z", 1)
	later, err := ParseInvitation([]byte(restamped))
	if err != nil {
		t.Fatal(err)
	}
	if got := CompareInvitation(update.Stored, later); got != InvitationNewer {
		t.Errorf("later DTSTAMP = %v", got)
	}
	if got := CompareInvitation(later.Stored, update); got != InvitationOlder {
		t.Errorf("earlier DTSTAMP = %v", got)
	}
	// An occurrence compares with that occurrence's override, or the series.
	series := parseCorpus(t, "request-recurring.ics")
	occurrence := parseCorpus(t, "cancel-occurrence.ics")
	if got := CompareInvitation(series.Stored, occurrence); got != InvitationNewer {
		t.Errorf("occurrence cancel over series = %v", got)
	}
}

func TestApplyInvitation(t *testing.T) {
	original := parseCorpus(t, "request-timezone.ics")
	update := parseCorpus(t, "request-update.ics")
	applied, deleted, err := ApplyInvitation(original.Stored, update)
	if err != nil || deleted {
		t.Fatalf("update: deleted %v err %v", deleted, err)
	}
	if utcInstant(applied.Start) != "2026-12-03T19:00:00Z" || applied.Location != "Room 7" {
		t.Fatalf("update applied start %q location %q", applied.Start, applied.Location)
	}

	if _, deleted, err := ApplyInvitation(update.Stored, parseCorpus(t, "cancel.ics")); err != nil || !deleted {
		t.Fatalf("cancel: deleted %v err %v", deleted, err)
	}

	series := parseCorpus(t, "request-recurring.ics")
	cancelled, deleted, err := ApplyInvitation(series.Stored, parseCorpus(t, "cancel-occurrence.ics"))
	if err != nil || deleted {
		t.Fatalf("cancel occurrence: deleted %v err %v", deleted, err)
	}
	starts := occurrenceStarts(t, cancelled.Raw)
	if strings.Join(starts, ",") != "2026-12-07T16:00:00Z,2026-12-21T16:00:00Z" {
		t.Fatalf("after cancelling Dec 14: %v", starts)
	}

	moved := strings.NewReplacer("METHOD:CANCEL", "METHOD:REQUEST", "STATUS:CANCELLED", "STATUS:CONFIRMED",
		"DTSTART:20261214T160000Z", "DTSTART:20261215T170000Z", "DTEND:20261214T163000Z", "DTEND:20261215T173000Z").
		Replace(string(readInvitation(t, "cancel-occurrence.ics")))
	move, err := ParseInvitation([]byte(moved))
	if err != nil {
		t.Fatal(err)
	}
	rescheduled, _, err := ApplyInvitation(cancelled.Raw, move)
	if err != nil {
		t.Fatal(err)
	}
	starts = occurrenceStarts(t, rescheduled.Raw)
	if strings.Join(starts, ",") != "2026-12-07T16:00:00Z,2026-12-15T17:00:00Z,2026-12-21T16:00:00Z" {
		t.Fatalf("after moving Dec 14: %v", starts)
	}

	other := parseCorpus(t, "request-all-day.ics")
	if _, _, err := ApplyInvitation(original.Stored, other); !errors.Is(err, ErrInvitation) {
		t.Fatalf("another UID: err = %v", err)
	}
}

func occurrenceStarts(t *testing.T, raw string) []string {
	t.Helper()
	window, err := NewOccurrenceWindow("2026-12-07", "2026-12-22", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	expansion, err := ExpandOccurrences(t.Context(), raw, window)
	if err != nil {
		t.Fatal(err)
	}
	starts := []string{}
	for _, occurrence := range expansion.Occurrences {
		starts = append(starts, utcInstant(occurrence.Start))
	}
	return starts
}

func TestApplyReply(t *testing.T) {
	saved := strings.NewReplacer("METHOD:REPLY\r\n", "", "ATTENDEE;PARTSTAT=TENTATIVE;CN=Bob:mailto:bob@example.org",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;CN=Bob:mailto:bob@example.org").Replace(string(readInvitation(t, "reply.ics")))
	reply := parseCorpus(t, "reply.ics")
	applied, attendee, err := ApplyReply(saved, reply)
	if err != nil {
		t.Fatal(err)
	}
	if attendee.Address != "bob@example.org" || attendee.Status != ParticipationTentative {
		t.Fatalf("attendee = %+v", attendee)
	}
	if got := Participation(applied.Raw, "bob@example.org"); got != ParticipationTentative {
		t.Fatalf("bob's answer = %q", got)
	}
	// A reply naming someone the event does not invite changes nothing.
	stranger := strings.Replace(string(readInvitation(t, "reply.ics")), "bob@example.org", "eve@example.net", 1)
	inv, err := ParseInvitation([]byte(stranger))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := ApplyReply(saved, inv); !errors.Is(err, ErrNotInvited) {
		t.Fatalf("stranger: err = %v", err)
	}
}

func TestBuildReply(t *testing.T) {
	now := time.Date(2026, 11, 25, 10, 30, 0, 0, time.UTC)
	invitation := parseCorpus(t, "request-timezone.ics")
	raw, err := BuildReply(invitation, Party{Name: "Alice\r\nX-INJECT:1", Address: "alice@example.test"}, ParticipationAccepted, now)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "\r\nX-INJECT") {
		t.Fatalf("name broke out of its parameter:\n%s", raw)
	}
	reply, err := ParseInvitation(raw)
	if err != nil {
		t.Fatalf("reply does not parse: %v\n%s", err, raw)
	}
	if reply.Method != MethodReply || reply.UID != invitation.UID || reply.Sequence != invitation.Sequence ||
		!reply.Stamp.Equal(now) || reply.Organizer.Address != "ada@example.com" {
		t.Fatalf("reply = %+v", reply)
	}
	if len(reply.Attendees) != 1 || reply.Attendees[0].Address != "alice@example.test" || reply.Attendees[0].Status != ParticipationAccepted {
		t.Fatalf("reply attendees = %+v", reply.Attendees)
	}
	if reply.Event.Start != "2026-12-03T17:00:00Z" {
		t.Fatalf("reply start = %q", reply.Event.Start)
	}

	occurrence := parseCorpus(t, "cancel-occurrence.ics")
	occurrence.Method = MethodRequest
	raw, err = BuildReply(occurrence, Party{Address: "alice@example.test"}, ParticipationDeclined, now)
	if err != nil {
		t.Fatal(err)
	}
	reply, err = ParseInvitation(raw)
	if err != nil || reply.RecurrenceID != "2026-12-14T16:00:00Z" {
		t.Fatalf("occurrence reply: %v %q", err, reply.RecurrenceID)
	}
	if _, err := BuildReply(invitation, Party{Address: "alice@example.test"}, ParticipationNeedsAction, now); err == nil {
		t.Fatal("needs_action reply was built")
	}
}

func TestBuildOccurrenceReply(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 2, 20, 12, 0, 0, 0, time.UTC)

	// 1. TZID series (without an existing override) preserves TZID and VTIMEZONE.
	tzSeriesRaw := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n" +
		TimezoneDefinition("America/New_York", time.Date(2027, 3, 1, 14, 0, 0, 0, time.UTC), time.Date(2027, 3, 31, 14, 0, 0, 0, time.UTC), true) +
		"BEGIN:VEVENT\r\nUID:tz-series@example.test\r\nDTSTAMP:20270201T000000Z\r\nSEQUENCE:2\r\n" +
		"DTSTART;TZID=America/New_York:20270301T090000\r\nDTEND;TZID=America/New_York:20270301T093000\r\n" +
		"RRULE:FREQ=DAILY;COUNT=5\r\nSUMMARY:Morning sync\r\n" +
		"ORGANIZER;CN=Ada:mailto:ada@example.com\r\n" +
		"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:alice@example.test\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	tzInv, err := SavedInvitation(tzSeriesRaw)
	if err != nil {
		t.Fatalf("SavedInvitation(tz): %v", err)
	}
	raw, err := BuildOccurrenceReply(tzInv, "2027-03-03T14:00:00Z", Party{Name: "Alice", Address: "alice@example.test"}, ParticipationDeclined, now)
	if err != nil {
		t.Fatalf("BuildOccurrenceReply(tz): %v", err)
	}
	text := string(raw)
	for _, want := range []string{
		"METHOD:REPLY\r\n",
		"BEGIN:VTIMEZONE\r\n",
		"TZID:America/New_York\r\n",
		"RECURRENCE-ID;TZID=America/New_York:20270303T090000\r\n",
		"DTSTART;TZID=America/New_York:20270303T090000\r\n",
		"DTEND;TZID=America/New_York:20270303T093000\r\n",
		"SEQUENCE:2\r\n",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("tz occurrence reply missing %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "X-OUTPOST") {
		t.Fatalf("tz occurrence reply leaked private param:\n%s", text)
	}
	parsed, err := ParseInvitation(raw)
	if err != nil {
		t.Fatalf("ParseInvitation(tz reply): %v\n%s", err, text)
	}
	if parsed.Method != MethodReply || parsed.RecurrenceID != "2027-03-03T14:00:00Z" ||
		parsed.Event.Start != "2027-03-03T14:00:00Z" || parsed.Event.End != "2027-03-03T14:30:00Z" ||
		len(parsed.Attendees) != 1 || parsed.Attendees[0].Status != ParticipationDeclined {
		t.Fatalf("parsed tz reply = %+v", parsed)
	}

	// 2. All-day series preserves VALUE=DATE.
	dateSeriesRaw := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:date-series@example.test\r\nDTSTAMP:20270201T000000Z\r\n" +
		"DTSTART;VALUE=DATE:20270301\r\nDTEND;VALUE=DATE:20270302\r\nRRULE:FREQ=DAILY;COUNT=4\r\n" +
		"SUMMARY:Offsite\r\nORGANIZER:mailto:ada@example.com\r\n" +
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	dateInv, err := SavedInvitation(dateSeriesRaw)
	if err != nil {
		t.Fatalf("SavedInvitation(date): %v", err)
	}
	dateReply, err := BuildOccurrenceReply(dateInv, "2027-03-03", Party{Address: "alice@example.test"}, ParticipationTentative, now)
	if err != nil {
		t.Fatalf("BuildOccurrenceReply(date): %v", err)
	}
	if !strings.Contains(string(dateReply), "RECURRENCE-ID;VALUE=DATE:20270303\r\n") ||
		!strings.Contains(string(dateReply), "DTSTART;VALUE=DATE:20270303\r\n") ||
		!strings.Contains(string(dateReply), "DTEND;VALUE=DATE:20270304\r\n") {
		t.Fatalf("date occurrence reply:\n%s", dateReply)
	}
	parsedDate, err := ParseInvitation(dateReply)
	if err != nil || parsedDate.RecurrenceID != "2027-03-03" || parsedDate.Event.Start != "2027-03-03" || parsedDate.Event.End != "2027-03-04" {
		t.Fatalf("parsed date reply = %+v, err = %v", parsedDate, err)
	}

	// 3. UTC series with an existing moved override keeps the override's moved DTSTART/DTEND
	// and falls back to master ORGANIZER when the override omits it.
	utcInv, err := SavedInvitation(invite)
	if err != nil {
		t.Fatalf("SavedInvitation(invite): %v", err)
	}
	movedReply, err := BuildOccurrenceReply(utcInv, "2027-03-03T14:00:00Z", Party{Address: "me@example.test"}, ParticipationAccepted, now)
	if err != nil {
		t.Fatalf("BuildOccurrenceReply(moved): %v", err)
	}
	if !strings.Contains(string(movedReply), "RECURRENCE-ID:20270303T140000Z\r\n") ||
		!strings.Contains(string(movedReply), "DTSTART:20270303T160000Z\r\n") ||
		!strings.Contains(string(movedReply), "ORGANIZER:mailto:ann@example.test\r\n") {
		t.Fatalf("moved occurrence reply:\n%s", movedReply)
	}
	parsedMoved, err := ParseInvitation(movedReply)
	if err != nil || parsedMoved.RecurrenceID != "2027-03-03T14:00:00Z" || parsedMoved.Event.Start != "2027-03-03T16:00:00Z" {
		t.Fatalf("parsed moved reply = %+v, err = %v", parsedMoved, err)
	}

	// 3b. Override preceding master still inherits ORGANIZER/SEQUENCE from master.
	overrideFirstRaw := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:series@example.test\r\nDTSTAMP:20270101T000000Z\r\nRECURRENCE-ID:20270303T140000Z\r\n" +
		"DTSTART:20270303T160000Z\r\nDTEND:20270303T163000Z\r\nSUMMARY:Standup\r\n" +
		"ATTENDEE:mailto:me@example.test\r\nEND:VEVENT\r\n" +
		"BEGIN:VEVENT\r\nUID:series@example.test\r\nDTSTAMP:20270101T000000Z\r\nSEQUENCE:3\r\nDTSTART:20270301T140000Z\r\n" +
		"DTEND:20270301T143000Z\r\nRRULE:FREQ=DAILY;COUNT=5\r\nSUMMARY:Standup\r\n" +
		"ORGANIZER:mailto:ann@example.test\r\nATTENDEE:mailto:me@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	overrideFirstInv, err := SavedInvitation(overrideFirstRaw)
	if err != nil {
		t.Fatalf("SavedInvitation(overrideFirst): %v", err)
	}
	overrideFirstReply, err := BuildOccurrenceReply(overrideFirstInv, "2027-03-03T14:00:00Z", Party{Address: "me@example.test"}, ParticipationDeclined, now)
	if err != nil {
		t.Fatalf("BuildOccurrenceReply(overrideFirst): %v", err)
	}
	if !strings.Contains(string(overrideFirstReply), "ORGANIZER:mailto:ann@example.test\r\n") ||
		!strings.Contains(string(overrideFirstReply), "SEQUENCE:3\r\n") {
		t.Fatalf("override-first reply missed master ORGANIZER/SEQUENCE:\n%s", overrideFirstReply)
	}

	// 4. Reject invalid arguments.
	if _, err := BuildOccurrenceReply(tzInv, "", Party{Address: "alice@example.test"}, ParticipationAccepted, now); err == nil {
		t.Fatal("empty recurrenceID should fail")
	}
	if _, err := BuildOccurrenceReply(tzInv, "not-a-date", Party{Address: "alice@example.test"}, ParticipationAccepted, now); err == nil {
		t.Fatal("malformed recurrenceID should fail")
	}
	if _, err := BuildOccurrenceReply(tzInv, "2027-03-03T14:00:00Z", Party{Address: "alice@example.test"}, ParticipationNeedsAction, now); err == nil {
		t.Fatal("needs_action should fail")
	}
}

func TestSavedInvitation(t *testing.T) {
	invitation := parseCorpus(t, "request-timezone.ics")
	answered, err := Respond(invitation.Stored, "alice@example.test", ParticipationTentative)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := SavedInvitation(answered.Raw)
	if err != nil {
		t.Fatalf("SavedInvitation: %v", err)
	}
	if saved.Method != MethodRequest || saved.UID != invitation.UID || saved.Sequence != invitation.Sequence ||
		saved.Organizer.Address != "ada@example.com" {
		t.Fatalf("saved = %+v", saved)
	}
	if party, ok := saved.Attendee("alice@Example.TEST"); !ok || party.Status != ParticipationTentative {
		t.Fatalf("attendee = %+v, %v", party, ok)
	}
	if _, err := SavedInvitation("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:x\r\nDTSTART:20261201T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"); err == nil {
		t.Fatal("an event with no organizer read as an invitation")
	}
}

func TestParseInvitationConferenceAndLinks(t *testing.T) {
	t.Parallel()
	seriesRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:conf-invite@example.com",
		"DTSTAMP:20261201T120000Z",
		"DTSTART:20261203T170000Z",
		"DTEND:20261203T180000Z",
		"SUMMARY:Architecture review",
		"LOCATION:Room 4 https://maps.example.test/r4",
		"DESCRIPTION:Read https://docs.example.test/spec",
		"URL:https://example.test/event",
		"CONFERENCE;VALUE=URI;FEATURE=PHONE:tel:+15550100",
		"CONFERENCE;VALUE=URI;FEATURE=AUDIO,VIDEO:https://video.example.test/arch",
		"ORGANIZER;CN=Ada:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	inv, err := ParseInvitation([]byte(seriesRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(series): %v", err)
	}
	if inv.Event.ConferenceURL != "https://video.example.test/arch" ||
		inv.Event.URL != "https://example.test/event" ||
		inv.Event.Description != "Read https://docs.example.test/spec" ||
		inv.Event.Location != "Room 4 https://maps.example.test/r4" {
		t.Fatalf("series invitation details = %+v", inv.Event.Details)
	}
	if !strings.Contains(inv.Stored, "https://video.example.test/arch") {
		t.Fatalf("stored invitation dropped CONFERENCE:\n%s", inv.Stored)
	}

	occurrenceRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:conf-invite@example.com",
		"RECURRENCE-ID:20261210T170000Z",
		"DTSTAMP:20261202T120000Z",
		"DTSTART:20261210T170000Z",
		"DTEND:20261210T180000Z",
		"SUMMARY:Architecture review (occurrence)",
		"DESCRIPTION:Backup notes",
		"URL:https://example.test/occurrence",
		"X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
		"ORGANIZER;CN=Ada:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	occ, err := ParseInvitation([]byte(occurrenceRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(occurrence): %v", err)
	}
	if occ.Event.ConferenceURL != "https://meet.google.com/abc-defg-hij" ||
		occ.Event.URL != "https://example.test/occurrence" ||
		occ.Event.Description != "Backup notes" {
		t.Fatalf("occurrence invitation details = %+v", occ.Event.Details)
	}
	if occ.Stored == "" || strings.Contains(occ.Stored, "METHOD:") {
		t.Fatalf("standalone occurrence REQUEST should be storable without METHOD:\n%s", occ.Stored)
	}
	if _, err := Inspect(occ.Stored); err != nil {
		t.Fatalf("standalone occurrence Stored failed Inspect: %v", err)
	}
}

func TestApplyInvitationStandaloneAndFullSeriesMerge(t *testing.T) {
	t.Parallel()

	standaloneDec14Raw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:merge-series@example.com",
		"DTSTAMP:20261121T100000Z",
		"SEQUENCE:1",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T170000Z",
		"DTEND:20261214T173000Z",
		"SUMMARY:Weekly sync (shifted)",
		"LOCATION:Room 4",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")

	dec14Inv, err := ParseInvitation([]byte(standaloneDec14Raw))
	if err != nil {
		t.Fatalf("ParseInvitation(standalone Dec 14): %v", err)
	}
	if dec14Inv.RecurrenceID != "2026-12-14T16:00:00Z" || dec14Inv.Stored == "" {
		t.Fatalf("standalone Dec 14 inv = %+v", dec14Inv)
	}

	// Answer standalone Dec 14 as accepted.
	savedStandalone, err := RespondOccurrence(dec14Inv.Stored, "alice@example.test", dec14Inv.RecurrenceID, ParticipationAccepted)
	if err != nil {
		t.Fatalf("RespondOccurrence(standalone): %v", err)
	}
	if got := ParticipationForOccurrence(savedStandalone.Raw, "alice@example.test", "2026-12-14T16:00:00Z"); got != ParticipationAccepted {
		t.Fatalf("standalone participation = %q", got)
	}

	// A second standalone occurrence for Dec 21 adds alongside Dec 14 without losing Dec 14's RSVP.
	standaloneDec21Raw := strings.NewReplacer(
		"SEQUENCE:1", "SEQUENCE:0",
		"RECURRENCE-ID:20261214T160000Z", "RECURRENCE-ID:20261221T160000Z",
		"DTSTART:20261214T170000Z", "DTSTART:20261221T160000Z",
		"DTEND:20261214T173000Z", "DTEND:20261221T163000Z",
		"SUMMARY:Weekly sync (shifted)", "SUMMARY:Weekly sync (Dec 21)",
	).Replace(standaloneDec14Raw)
	dec21Inv, err := ParseInvitation([]byte(standaloneDec21Raw))
	if err != nil {
		t.Fatalf("ParseInvitation(Dec 21): %v", err)
	}
	if got := CompareInvitation(savedStandalone.Raw, dec21Inv); got != InvitationNewer {
		t.Fatalf("CompareInvitation(standalone, Dec 21) = %v, want newer", got)
	}
	withBoth, deleted, err := ApplyInvitation(savedStandalone.Raw, dec21Inv)
	if err != nil || deleted {
		t.Fatalf("ApplyInvitation(Dec 21): deleted=%v err=%v", deleted, err)
	}
	withBoth, err = RespondOccurrence(withBoth.Raw, "alice@example.test", "2026-12-21T16:00:00Z", ParticipationDeclined)
	if err != nil {
		t.Fatalf("RespondOccurrence(Dec 21): %v", err)
	}
	if got := ParticipationForOccurrence(withBoth.Raw, "alice@example.test", "2026-12-14T16:00:00Z"); got != ParticipationAccepted {
		t.Fatalf("Dec 14 lost RSVP after adding Dec 21: %q", got)
	}
	if got := ParticipationForOccurrence(withBoth.Raw, "alice@example.test", "2026-12-21T16:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("Dec 21 RSVP = %q", got)
	}

	// Standalone update matches and replaces Dec 14 cleanly.
	dec14UpdateRaw := strings.NewReplacer(
		"SEQUENCE:1", "SEQUENCE:2",
		"DTSTAMP:20261121T100000Z", "DTSTAMP:20261122T100000Z",
		"LOCATION:Room 4", "LOCATION:Room 9",
	).Replace(standaloneDec14Raw)
	dec14Update, err := ParseInvitation([]byte(dec14UpdateRaw))
	if err != nil {
		t.Fatal(err)
	}
	if got := CompareInvitation(withBoth.Raw, dec14Update); got != InvitationNewer {
		t.Fatalf("CompareInvitation(standalone update) = %v, want newer", got)
	}
	updatedStandalone, deleted, err := ApplyInvitation(withBoth.Raw, dec14Update)
	if err != nil || deleted {
		t.Fatalf("ApplyInvitation(standalone update): deleted=%v err=%v", deleted, err)
	}
	updatedStandalone, err = RespondOccurrence(updatedStandalone.Raw, "alice@example.test", "2026-12-14T16:00:00Z", ParticipationTentative)
	if err != nil {
		t.Fatal(err)
	}

	// Full-series REQUEST arrives later (even at SEQUENCE:0 / earlier DTSTAMP):
	// CompareInvitation sees no master yet (newer), and ApplyInvitation merges
	// master + preserved standalone overrides and their recorded PARTSTATs.
	fullSeriesRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:merge-series@example.com",
		"DTSTAMP:20261120T090000Z",
		"SEQUENCE:0",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"SUMMARY:Weekly sync",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	seriesInv, err := ParseInvitation([]byte(fullSeriesRaw))
	if err != nil {
		t.Fatal(err)
	}
	if got := CompareInvitation(updatedStandalone.Raw, seriesInv); got != InvitationNewer {
		t.Fatalf("CompareInvitation(standalone, full series) = %v, want newer", got)
	}
	merged, deleted, err := ApplyInvitation(updatedStandalone.Raw, seriesInv)
	if err != nil || deleted {
		t.Fatalf("ApplyInvitation(full series merge): deleted=%v err=%v", deleted, err)
	}
	starts := occurrenceStarts(t, merged.Raw)
	if strings.Join(starts, ",") != "2026-12-07T16:00:00Z,2026-12-14T17:00:00Z,2026-12-21T16:00:00Z" {
		t.Fatalf("merged starts = %v", starts)
	}
	if got := ParticipationForOccurrence(merged.Raw, "alice@example.test", ""); got != ParticipationNeedsAction {
		t.Fatalf("master participation = %q, want needs_action", got)
	}
	if got := ParticipationForOccurrence(merged.Raw, "alice@example.test", "2026-12-14T16:00:00Z"); got != ParticipationTentative {
		t.Fatalf("merged Dec 14 participation = %q, want tentative", got)
	}
	if got := ParticipationForOccurrence(merged.Raw, "alice@example.test", "2026-12-21T16:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("merged Dec 21 participation = %q, want declined", got)
	}

	// If full-series REQUEST includes a same-version override for Dec 14 and a strictly
	// newer override for Dec 21, Dec 14's standalone RSVP is kept while Dec 21 is superseded.
	seriesWithOverridesRaw := strings.Replace(fullSeriesRaw, "END:VCALENDAR",
		strings.Join([]string{
			"BEGIN:VEVENT",
			"UID:merge-series@example.com",
			"DTSTAMP:20261122T100000Z",
			"SEQUENCE:2",
			"RECURRENCE-ID:20261214T160000Z",
			"DTSTART:20261214T170000Z",
			"DTEND:20261214T173000Z",
			"SUMMARY:Weekly sync (shifted)",
			"LOCATION:Room 9",
			"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
			"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
			"END:VEVENT",
			"BEGIN:VEVENT",
			"UID:merge-series@example.com",
			"DTSTAMP:20261123T100000Z",
			"SEQUENCE:1",
			"RECURRENCE-ID:20261221T160000Z",
			"DTSTART:20261222T180000Z",
			"DTEND:20261222T183000Z",
			"SUMMARY:Weekly sync (moved to Tue)",
			"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
			"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
			"END:VEVENT",
			"END:VCALENDAR",
		}, "\r\n"), 1)
	seriesWithOverrides, err := ParseInvitation([]byte(seriesWithOverridesRaw))
	if err != nil {
		t.Fatal(err)
	}
	merged2, deleted, err := ApplyInvitation(updatedStandalone.Raw, seriesWithOverrides)
	if err != nil || deleted {
		t.Fatalf("ApplyInvitation(full series with overrides): deleted=%v err=%v", deleted, err)
	}
	if got := ParticipationForOccurrence(merged2.Raw, "alice@example.test", "2026-12-14T16:00:00Z"); got != ParticipationTentative {
		t.Fatalf("same-version override should preserve standalone RSVP, got %q", got)
	}
	if got := ParticipationForOccurrence(merged2.Raw, "alice@example.test", "2026-12-21T16:00:00Z"); got != ParticipationNeedsAction {
		t.Fatalf("newer override should supersede standalone Dec 21, got %q", got)
	}
	if !strings.Contains(merged2.Raw, "DTSTART:20261222T180000Z") {
		t.Fatalf("newer Dec 21 override did not apply:\n%s", merged2.Raw)
	}

	// Standalone cancellation marks the occurrence cancelled so ExpandOccurrences hides it.
	cancelDec14Raw := strings.NewReplacer(
		"METHOD:REQUEST", "METHOD:CANCEL",
		"SEQUENCE:1", "SEQUENCE:3",
		"DTSTAMP:20261121T100000Z", "DTSTAMP:20261124T100000Z",
	).Replace(standaloneDec14Raw)
	cancelDec14, err := ParseInvitation([]byte(cancelDec14Raw))
	if err != nil {
		t.Fatal(err)
	}
	afterCancel, deleted, err := ApplyInvitation(savedStandalone.Raw, cancelDec14)
	if err != nil || deleted {
		t.Fatalf("ApplyInvitation(standalone cancel): deleted=%v err=%v", deleted, err)
	}
	if got := occurrenceStarts(t, afterCancel.Raw); len(got) != 0 {
		t.Fatalf("cancelled standalone still expands: %v", got)
	}

	// Moved full-series REQUEST (18:00Z instead of 16:00Z) must drop the old
	// 16:00Z standalone override so no phantom 4th occurrence appears.
	movedSeriesRaw := strings.NewReplacer(
		"SEQUENCE:0", "SEQUENCE:5",
		"DTSTART:20261207T160000Z", "DTSTART:20261207T180000Z",
		"DTEND:20261207T163000Z", "DTEND:20261207T183000Z",
	).Replace(fullSeriesRaw)
	movedSeriesInv, err := ParseInvitation([]byte(movedSeriesRaw))
	if err != nil {
		t.Fatal(err)
	}
	mergedMoved, deleted, err := ApplyInvitation(savedStandalone.Raw, movedSeriesInv)
	if err != nil || deleted {
		t.Fatalf("ApplyInvitation(moved series): deleted=%v err=%v", deleted, err)
	}
	if got := occurrenceStarts(t, mergedMoved.Raw); strings.Join(got, ",") != "2026-12-07T18:00:00Z,2026-12-14T18:00:00Z,2026-12-21T18:00:00Z" {
		t.Fatalf("moved series kept stale standalone override: %v", got)
	}

	// Full-series REQUEST with EXDATE for Dec 14 must NOT resurrect Dec 14.
	exdateSeriesRaw := strings.Replace(fullSeriesRaw, "RRULE:FREQ=WEEKLY;COUNT=3\r\n",
		"RRULE:FREQ=WEEKLY;COUNT=3\r\nEXDATE:20261214T160000Z\r\n", 1)
	exdateSeriesInv, err := ParseInvitation([]byte(exdateSeriesRaw))
	if err != nil {
		t.Fatal(err)
	}
	mergedExdate, deleted, err := ApplyInvitation(savedStandalone.Raw, exdateSeriesInv)
	if err != nil || deleted {
		t.Fatalf("ApplyInvitation(exdate series): deleted=%v err=%v", deleted, err)
	}
	if got := occurrenceStarts(t, mergedExdate.Raw); strings.Join(got, ",") != "2026-12-07T16:00:00Z,2026-12-21T16:00:00Z" {
		t.Fatalf("exdate series resurrected excluded Dec 14: %v", got)
	}

	// Higher master SEQUENCE (SEQ 5 > standalone SEQ 1) supersedes stale standalone override.
	higherSeqSeriesRaw := strings.NewReplacer(
		"SEQUENCE:0", "SEQUENCE:5",
		"SUMMARY:Weekly sync", "SUMMARY:Weekly sync\r\nLOCATION:Room 10",
	).Replace(fullSeriesRaw)
	higherSeqSeriesInv, err := ParseInvitation([]byte(higherSeqSeriesRaw))
	if err != nil {
		t.Fatal(err)
	}
	mergedHigherSeq, deleted, err := ApplyInvitation(savedStandalone.Raw, higherSeqSeriesInv)
	if err != nil || deleted {
		t.Fatalf("ApplyInvitation(higher seq series): deleted=%v err=%v", deleted, err)
	}
	if got := ParticipationForOccurrence(mergedHigherSeq.Raw, "alice@example.test", "2026-12-14T16:00:00Z"); got != ParticipationNeedsAction {
		t.Fatalf("higher master SEQUENCE should supersede stale SEQ 1 standalone override, got %q", got)
	}
	if strings.Contains(mergedHigherSeq.Raw, "RECURRENCE-ID:") {
		t.Fatalf("higher master SEQUENCE should drop stale SEQ 1 override:\n%s", mergedHigherSeq.Raw)
	}
}

func TestApplyReplyAndReplyIsNewerOccurrence(t *testing.T) {
	t.Parallel()

	organizerSeries := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Outpost//Calendar//EN",
		"BEGIN:VEVENT",
		"UID:org-series@example.test",
		"DTSTAMP:20261120T090000Z",
		"SEQUENCE:0",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"SUMMARY:Team sync",
		"ORGANIZER;CN=Alice:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.org",
		"ATTENDEE;CN=Carol;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:carol@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")

	makeReply := func(rid, seq, stamp, guest, partstat string) Invitation {
		t.Helper()
		lines := []string{
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY",
			"BEGIN:VEVENT",
			"UID:org-series@example.test",
			"DTSTAMP:" + stamp,
			"SEQUENCE:" + seq,
			"DTSTART:20261214T160000Z",
			"DTEND:20261214T163000Z",
			"SUMMARY:Team sync",
			"ORGANIZER:mailto:alice@example.test",
			"ATTENDEE;CN=Guest;PARTSTAT=" + partstat + ":mailto:" + guest,
		}
		if rid != "" {
			lines = append(lines, "RECURRENCE-ID:"+rid)
		}
		lines = append(lines, "END:VEVENT", "END:VCALENDAR", "")
		inv, err := ParseInvitation([]byte(strings.Join(lines, "\r\n")))
		if err != nil {
			t.Fatalf("ParseInvitation(reply): %v", err)
		}
		return inv
	}

	// 1. Bob declines Dec 14: materializes Dec 14 override with per-occurrence reply markers,
	// leaving master Bob as needs_action.
	bobDec14Decline := makeReply("20261214T160000Z", "0", "20261121T100000Z", "bob@example.org", "DECLINED")
	if !ReplyIsNewer(organizerSeries, bobDec14Decline) {
		t.Fatal("expected initial Dec 14 reply to be newer")
	}
	step1, party, err := ApplyReply(organizerSeries, bobDec14Decline)
	if err != nil {
		t.Fatalf("ApplyReply(Dec 14 decline): %v", err)
	}
	if party.Address != "bob@example.org" || party.Status != ParticipationDeclined {
		t.Fatalf("party = %+v", party)
	}
	if got := ParticipationForOccurrence(step1.Raw, "bob@example.org", ""); got != ParticipationNeedsAction {
		t.Fatalf("master Bob = %q, want needs_action", got)
	}
	if got := ParticipationForOccurrence(step1.Raw, "bob@example.org", "2026-12-14T16:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("Dec 14 Bob = %q, want declined", got)
	}
	unfolded1 := strings.ReplaceAll(step1.Raw, "\r\n ", "")
	if strings.Count(unfolded1, "X-OUTPOST-REPLY-STAMP=20261121T100000Z") != 1 {
		t.Fatalf("expected reply stamp only on Dec 14 override:\n%s", step1.Raw)
	}
	// Master VEVENT must not carry Dec 14's reply stamp.
	masterSection, _, _ := strings.Cut(unfolded1, "END:VEVENT\r\n")
	if strings.Contains(masterSection, "X-OUTPOST-REPLY-") {
		t.Fatalf("master VEVENT should not receive occurrence reply markers:\n%s", masterSection)
	}

	// 2. Idempotency & stale ordering on Dec 14.
	if ReplyIsNewer(step1.Raw, bobDec14Decline) {
		t.Fatal("same Dec 14 reply must not be newer")
	}
	olderDec14 := makeReply("20261214T160000Z", "0", "20261121T090000Z", "bob@example.org", "ACCEPTED")
	if ReplyIsNewer(step1.Raw, olderDec14) {
		t.Fatal("older Dec 14 reply must not be newer")
	}

	// 3. Newer Dec 14 reply updates the existing override in place without duplicating RECURRENCE-ID.
	newerDec14 := makeReply("20261214T160000Z", "0", "20261121T120000Z", "bob@example.org", "TENTATIVE")
	if !ReplyIsNewer(step1.Raw, newerDec14) {
		t.Fatal("newer Dec 14 reply should be newer")
	}
	step2, _, err := ApplyReply(step1.Raw, newerDec14)
	if err != nil {
		t.Fatalf("ApplyReply(Dec 14 tentative): %v", err)
	}
	if strings.Count(step2.Raw, "RECURRENCE-ID:20261214T160000Z") != 1 {
		t.Fatalf("expected single Dec 14 override:\n%s", step2.Raw)
	}
	if got := ParticipationForOccurrence(step2.Raw, "bob@example.org", "2026-12-14T16:00:00Z"); got != ParticipationTentative {
		t.Fatalf("Dec 14 Bob = %q, want tentative", got)
	}

	// 4. Independent occurrence (Dec 21) accepts a reply stamped earlier than Dec 14's 12:00.
	bobDec21Accept := makeReply("20261221T160000Z", "0", "20261121T110000Z", "bob@example.org", "ACCEPTED")
	if !ReplyIsNewer(step2.Raw, bobDec21Accept) {
		t.Fatal("Dec 21 reply should be independent of Dec 14's reply stamp")
	}
	step3, _, err := ApplyReply(step2.Raw, bobDec21Accept)
	if err != nil {
		t.Fatalf("ApplyReply(Dec 21 accept): %v", err)
	}
	if got := ParticipationForOccurrence(step3.Raw, "bob@example.org", "2026-12-21T16:00:00Z"); got != ParticipationAccepted {
		t.Fatalf("Dec 21 Bob = %q, want accepted", got)
	}
	if got := ParticipationForOccurrence(step3.Raw, "bob@example.org", "2026-12-14T16:00:00Z"); got != ParticipationTentative {
		t.Fatalf("Dec 14 Bob changed unexpectedly: %q", got)
	}

	// 5. Whole-series reply at 13:00 beats earlier single-occurrence replies (e.g. 12:30 on Dec 7),
	// while a later 14:00 reply on Dec 7 overrides the series for Dec 7.
	bobSeriesAccept := makeReply("", "0", "20261121T130000Z", "bob@example.org", "ACCEPTED")
	if !ReplyIsNewer(step3.Raw, bobSeriesAccept) {
		t.Fatal("series reply should be newer than unmarked master")
	}
	step4, _, err := ApplyReply(step3.Raw, bobSeriesAccept)
	if err != nil {
		t.Fatalf("ApplyReply(series accept): %v", err)
	}
	staleDec7 := makeReply("20261207T160000Z", "0", "20261121T123000Z", "bob@example.org", "DECLINED")
	if ReplyIsNewer(step4.Raw, staleDec7) {
		t.Fatal("occurrence reply older than series reply must not win")
	}
	newerDec7 := makeReply("20261207T160000Z", "0", "20261121T140000Z", "bob@example.org", "DECLINED")
	if !ReplyIsNewer(step4.Raw, newerDec7) {
		t.Fatal("occurrence reply newer than series reply should win")
	}
	step5, _, err := ApplyReply(step4.Raw, newerDec7)
	if err != nil {
		t.Fatalf("ApplyReply(Dec 7 decline): %v", err)
	}
	if got := ParticipationForOccurrence(step5.Raw, "bob@example.org", "2026-12-07T16:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("Dec 7 Bob = %q, want declined", got)
	}
	if got := ParticipationForOccurrence(step5.Raw, "bob@example.org", ""); got != ParticipationAccepted {
		t.Fatalf("master Bob = %q, want accepted", got)
	}

	// 6. Stranger and non-existent occurrence are rejected.
	stranger := makeReply("20261214T160000Z", "0", "20261121T150000Z", "eve@example.net", "ACCEPTED")
	if ReplyIsNewer(organizerSeries, stranger) {
		t.Fatal("stranger occurrence reply must not be newer")
	}
	if _, _, err := ApplyReply(organizerSeries, stranger); !errors.Is(err, ErrNotInvited) {
		t.Fatalf("stranger err = %v, want ErrNotInvited", err)
	}
	nonExistent := makeReply("20261228T160000Z", "0", "20261121T150000Z", "bob@example.org", "ACCEPTED")
	if ReplyIsNewer(organizerSeries, nonExistent) {
		t.Fatal("reply for non-existent occurrence must not be newer")
	}
	if _, _, err := ApplyReply(organizerSeries, nonExistent); !errors.Is(err, ErrOccurrenceNotFound) {
		t.Fatalf("non-existent occurrence err = %v, want ErrOccurrenceNotFound", err)
	}

	// 7. Multi-occurrence METHOD:REPLY is rejected cleanly.
	multiReplyRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY",
		"BEGIN:VEVENT",
		"UID:org-series@example.test",
		"DTSTAMP:20261121T160000Z",
		"SEQUENCE:0",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T160000Z",
		"DTEND:20261214T163000Z",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.org",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:org-series@example.test",
		"DTSTAMP:20261121T160000Z",
		"SEQUENCE:0",
		"RECURRENCE-ID:20261221T160000Z",
		"DTSTART:20261221T160000Z",
		"DTEND:20261221T163000Z",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;PARTSTAT=DECLINED:mailto:bob@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	multiReply, err := ParseInvitation([]byte(multiReplyRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(multi reply): %v", err)
	}
	if ReplyIsNewer(organizerSeries, multiReply) {
		t.Fatal("multi-occurrence reply must not be newer")
	}
	if _, _, err := ApplyReply(organizerSeries, multiReply); !errors.Is(err, ErrInvitation) {
		t.Fatalf("multi-occurrence reply err = %v, want ErrInvitation", err)
	}
}

func TestCounterAndDeclineCounterBuildAndParse(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 11, 25, 14, 30, 0, 0, time.UTC)

	// 1. Timed whole-event counter with IANA timezone, comment, default tentative vs explicit declined.
	baseRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:counter-unit@example.com",
		"DTSTAMP:20261120T090000Z",
		"SEQUENCE:2",
		"DTSTART;TZID=Europe/Oslo:20261210T100000",
		"DTEND;TZID=Europe/Oslo:20261210T110000",
		"SUMMARY:Design review",
		"LOCATION:Room 4",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	inv, err := ParseInvitation([]byte(baseRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(base): %v", err)
	}

	counterBytes, err := BuildCounter(inv, Party{Name: "Alice", Address: "alice@example.test"}, CounterProposal{
		Start:    "2026-12-10T14:00:00",
		End:      "2026-12-10T15:00:00",
		Timezone: "America/New_York",
		Comment:  "Can we push this afternoon?",
	}, now)
	if err != nil {
		t.Fatalf("BuildCounter(timed): %v", err)
	}
	rawCounter := string(counterBytes)
	if !strings.Contains(rawCounter, "METHOD:COUNTER") ||
		!strings.Contains(rawCounter, "BEGIN:VTIMEZONE") ||
		!strings.Contains(rawCounter, "TZID:America/New_York") ||
		strings.Contains(rawCounter, privateParamPrefix) {
		t.Fatalf("unexpected METHOD:COUNTER payload:\n%s", rawCounter)
	}
	parsed, err := ParseInvitation(counterBytes)
	if err != nil {
		t.Fatalf("ParseInvitation(counter): %v", err)
	}
	if parsed.Method != MethodCounter ||
		parsed.UID != "counter-unit@example.com" ||
		parsed.Sequence != 2 ||
		parsed.RecurrenceID != "" ||
		parsed.Stored != "" ||
		parsed.Comment != "Can we push this afternoon?" ||
		parsed.Organizer.Address != "ada@example.com" ||
		parsed.Event.Summary != "Design review" ||
		parsed.Event.Location != "Room 4" ||
		parsed.Event.Start != "2026-12-10T19:00:00Z" ||
		parsed.Event.End != "2026-12-10T20:00:00Z" ||
		!parsed.Stamp.Equal(now) {
		t.Fatalf("parsed counter = %+v", parsed)
	}
	if len(parsed.Attendees) != 1 || parsed.Attendees[0].Address != "alice@example.test" || parsed.Attendees[0].Status != ParticipationTentative {
		t.Fatalf("parsed counter attendees = %+v", parsed.Attendees)
	}

	// 2. All-day counter with status=declined.
	allDayBytes, err := BuildCounter(inv, Party{Name: "Alice", Address: "alice@example.test"}, CounterProposal{
		Start:  "2026-12-15",
		End:    "2026-12-16",
		AllDay: true,
		Status: ParticipationDeclined,
	}, now)
	if err != nil {
		t.Fatalf("BuildCounter(all-day): %v", err)
	}
	parsedAllDay, err := ParseInvitation(allDayBytes)
	if err != nil {
		t.Fatalf("ParseInvitation(all-day counter): %v", err)
	}
	if parsedAllDay.Method != MethodCounter ||
		parsedAllDay.Event.Start != "2026-12-15" ||
		parsedAllDay.Event.End != "2026-12-16" ||
		len(parsedAllDay.Attendees) != 1 ||
		parsedAllDay.Attendees[0].Status != ParticipationDeclined {
		t.Fatalf("parsed all-day counter = %+v", parsedAllDay)
	}

	// 3. Single-occurrence counter from a recurring series preserves RECURRENCE-ID and VTIMEZONE.
	seriesRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:counter-series@example.com",
		"DTSTAMP:20261120T090000Z",
		"SEQUENCE:1",
		"DTSTART;TZID=Europe/Oslo:20261207T100000",
		"DTEND;TZID=Europe/Oslo:20261207T103000",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"SUMMARY:Weekly standup",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	seriesInv, err := ParseInvitation([]byte(seriesRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(series): %v", err)
	}
	occCounterBytes, err := BuildCounter(seriesInv, Party{Name: "Alice", Address: "alice@example.test"}, CounterProposal{
		Start:        "2026-12-14T15:00:00",
		End:          "2026-12-14T15:30:00",
		Timezone:     "Europe/Oslo",
		Status:       ParticipationTentative,
		Comment:      "Conflict on Dec 14 morning",
		RecurrenceID: "2026-12-14T09:00:00Z",
	}, now)
	if err != nil {
		t.Fatalf("BuildCounter(occurrence): %v", err)
	}
	if !strings.Contains(string(occCounterBytes), "RECURRENCE-ID;TZID=Europe/Oslo:20261214T100000") {
		t.Fatalf("expected TZID RECURRENCE-ID on occurrence counter:\n%s", string(occCounterBytes))
	}
	parsedOccCounter, err := ParseInvitation(occCounterBytes)
	if err != nil {
		t.Fatalf("ParseInvitation(occurrence counter): %v", err)
	}
	if parsedOccCounter.Method != MethodCounter ||
		parsedOccCounter.RecurrenceID != "2026-12-14T09:00:00Z" ||
		parsedOccCounter.Event.Start != "2026-12-14T14:00:00Z" ||
		parsedOccCounter.Event.End != "2026-12-14T14:30:00Z" ||
		parsedOccCounter.Comment != "Conflict on Dec 14 morning" {
		t.Fatalf("parsed occurrence counter = %+v", parsedOccCounter)
	}

	// 4. BuildDeclineCounter & ParseInvitation (series and single-occurrence, without DTSTART/DTEND).
	declineBytes, err := BuildDeclineCounter(parsed, Party{Name: "Alice", Address: "alice@example.test"}, "Room is only booked in the morning.", now.Add(time.Hour))
	if err != nil {
		t.Fatalf("BuildDeclineCounter(series): %v", err)
	}
	if strings.Contains(string(declineBytes), "DTSTART") {
		t.Fatalf("DECLINECOUNTER should omit DTSTART:\n%s", string(declineBytes))
	}
	parsedDecline, err := ParseInvitation(declineBytes)
	if err != nil {
		t.Fatalf("ParseInvitation(declinecounter): %v", err)
	}
	if parsedDecline.Method != MethodDeclineCounter ||
		parsedDecline.UID != "counter-unit@example.com" ||
		parsedDecline.Sequence != 2 ||
		parsedDecline.RecurrenceID != "" ||
		parsedDecline.Stored != "" ||
		parsedDecline.Organizer.Address != "ada@example.com" ||
		parsedDecline.Comment != "Room is only booked in the morning." ||
		parsedDecline.Event.Start != "" ||
		parsedDecline.Event.End != "" ||
		len(parsedDecline.Attendees) != 1 ||
		parsedDecline.Attendees[0].Address != "alice@example.test" {
		t.Fatalf("parsed declinecounter = %+v", parsedDecline)
	}

	occDeclineBytes, err := BuildDeclineCounter(parsedOccCounter, Party{Name: "Alice", Address: "alice@example.test"}, "Keeping Dec 14 at 10:00.", now.Add(time.Hour))
	if err != nil {
		t.Fatalf("BuildDeclineCounter(occurrence): %v", err)
	}
	parsedOccDecline, err := ParseInvitation(occDeclineBytes)
	if err != nil {
		t.Fatalf("ParseInvitation(occ declinecounter): %v", err)
	}
	if parsedOccDecline.Method != MethodDeclineCounter ||
		parsedOccDecline.RecurrenceID != "2026-12-14T09:00:00Z" ||
		parsedOccDecline.Comment != "Keeping Dec 14 at 10:00." ||
		parsedOccDecline.Event.Start != "" {
		t.Fatalf("parsed occ declinecounter = %+v", parsedOccDecline)
	}

	// 5. Validation failures for BuildCounter and ParseInvitation(COUNTER without DTSTART).
	if _, err := BuildCounter(inv, Party{Address: "alice@example.test"}, CounterProposal{
		Start: "2026-12-10T14:00:00Z", End: "2026-12-10T15:00:00Z", Status: ParticipationAccepted,
	}, now); err == nil {
		t.Fatal("BuildCounter accepted status=accepted, want error")
	}
	if _, err := BuildCounter(inv, Party{Address: "alice@example.test"}, CounterProposal{
		Start: "2026-12-10T15:00:00Z", End: "2026-12-10T14:00:00Z",
	}, now); err == nil {
		t.Fatal("BuildCounter accepted end < start, want error")
	}
	if _, err := BuildCounter(inv, Party{Address: "alice@example.test"}, CounterProposal{
		Start: "2026-12-10", End: "2026-12-11", AllDay: false,
	}, now); err == nil {
		t.Fatal("BuildCounter accepted date-only without all_day, want error")
	}
	if _, err := BuildCounter(inv, Party{Address: "alice@example.test"}, CounterProposal{
		Start: "2026-12-10T14:00:00", End: "2026-12-10T15:00:00", Timezone: "Mars/Olympus",
	}, now); err == nil {
		t.Fatal("BuildCounter accepted invalid timezone, want error")
	}
	noStartCounter := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:COUNTER",
		"BEGIN:VEVENT",
		"UID:counter-missing-start@example.com",
		"DTSTAMP:20261125T143000Z",
		"RECURRENCE-ID:20261214T090000Z",
		"ORGANIZER:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=TENTATIVE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	if _, err := ParseInvitation([]byte(noStartCounter)); !errors.Is(err, ErrInvitation) {
		t.Fatalf("ParseInvitation(COUNTER without DTSTART) err = %v, want ErrInvitation", err)
	}

	// 6. Wall-clock proposal without timezone against a non-IANA fallback TZID must fail (not silently send UTC).
	outlookRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:outlook-tz@example.com",
		"DTSTAMP:20261120T090000Z",
		"DTSTART;TZID=W. Europe Standard Time:20261210T100000",
		"DTEND;TZID=W. Europe Standard Time:20261210T110000",
		"ORGANIZER:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	outlookInv, err := ParseInvitation([]byte(outlookRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(outlook): %v", err)
	}
	if _, err := BuildCounter(outlookInv, Party{Address: "alice@example.test"}, CounterProposal{
		Start: "2026-12-10T14:00:00", End: "2026-12-10T15:00:00",
	}, now); err == nil {
		t.Fatal("BuildCounter silently fell back to UTC for non-IANA TZID, want error")
	}
	// With an explicit IANA timezone, it succeeds AND emits SUMMARY even when the source VEVENT omitted SUMMARY.
	outlookCounter, err := BuildCounter(outlookInv, Party{Address: "alice@example.test"}, CounterProposal{
		Start: "2026-12-10T14:00:00", End: "2026-12-10T15:00:00", Timezone: "Europe/Oslo",
	}, now)
	if err != nil {
		t.Fatalf("BuildCounter(outlook with explicit TZ): %v", err)
	}
	if !strings.Contains(string(outlookCounter), "SUMMARY:") {
		t.Fatalf("BuildCounter omitted required SUMMARY property:\n%s", string(outlookCounter))
	}
}

type noopAutoApplyOutbox struct{}

func (noopAutoApplyOutbox) OnEventUpsertTx(context.Context, *sqlcgen.Queries, sqlcgen.CalendarEvent) error {
	return nil
}
func (noopAutoApplyOutbox) OnEventDeclineTx(context.Context, *sqlcgen.Queries, sqlcgen.CalendarEvent, EventDeclinePushOptions) error {
	return nil
}
func (noopAutoApplyOutbox) OnEventTrashDeclinedLocalTx(context.Context, *sqlcgen.Queries, sqlcgen.CalendarEvent) error {
	return nil
}
func (noopAutoApplyOutbox) OnEventRestoreDeclinedTx(context.Context, *sqlcgen.Queries, string, sqlcgen.CalendarEvent) error {
	return nil
}
func (noopAutoApplyOutbox) OnEventDeleteTx(context.Context, *sqlcgen.Queries, sqlcgen.CalendarEvent) error {
	return nil
}
func (noopAutoApplyOutbox) EventSyncStateTx(context.Context, *sqlcgen.Queries, string, string) (string, string, error) {
	return "", "", nil
}
func (noopAutoApplyOutbox) HasPendingEventDeleteTx(context.Context, *sqlcgen.Queries, string, string, string) (bool, error) {
	return false, nil
}

type noopAutoApplyMailer struct{}

func (noopAutoApplyMailer) SenderTx(context.Context, *sqlcgen.Queries, string, string, string) (InvitationSender, error) {
	return InvitationSender{}, ErrMailUnavailable
}
func (noopAutoApplyMailer) QueueOrganizerMessageTx(context.Context, *sqlcgen.Queries, OrganizerMessage) error {
	return ErrMailUnavailable
}
func (noopAutoApplyMailer) QueueInvitationReplyTx(context.Context, *sqlcgen.Queries, InvitationReplyMessage) error {
	return ErrMailUnavailable
}

type noopAutoApplyFeedFetcher struct{}

func (noopAutoApplyFeedFetcher) FetchFeed(context.Context, outbound.Policy, *url.URL, FeedValidators) (Feed, error) {
	return Feed{}, nil
}

func TestAutoApplyEmailInvitation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	clk := clock.NewFake(now)
	dataDir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir, Clock: clk})
	ring, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)
	jobsMgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	svc, err := NewService(Options{
		Store:  store,
		Crypto: crypt,
		Jobs:   jobsMgr,
		Clock:  clk,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error {
			return nil
		},
		ProviderOutbox:    noopAutoApplyOutbox{},
		InvitationMailer:  noopAutoApplyMailer{},
		FeedFetcher:       noopAutoApplyFeedFetcher{},
		OnWorkspaceChange: func(wsync.Change) {},
		OnSyncStatus:      func(string, string, string, string) {},
		OnSyncActivity:    func(int64, int64) {},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	userID := id.MustNew(id.PrefixUser)
	wsID := "wks_" + strings.TrimPrefix(userID, "usr_")
	var localCalID, syncedCalID string
	connID := id.MustNew(id.PrefixSyncConnection)
	acctID := id.MustNew(id.PrefixMailAccount)
	nowStr := db.FormatTime(now)

	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: wsID, UserID: userID, CreatedAt: nowStr}); err != nil {
			return err
		}
		localCal, err := svc.CreateCalendarTx(ctx, q, wsID, "Personal", "")
		if err != nil {
			return err
		}
		localCalID = localCal.ID
		syncedCal, err := svc.CreateCalendarTx(ctx, q, wsID, "External", "")
		if err != nil {
			return err
		}
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID:          connID,
			WorkspaceID: wsID,
			Kind:        "caldav",
		}); err != nil {
			return err
		}
		if _, err := q.LinkDAVCalendar(ctx, sqlcgen.LinkDAVCalendarParams{
			WorkspaceID:  wsID,
			ID:           syncedCal.ID,
			Color:        syncedCal.Color,
			ReadOnly:     false,
			ConnectionID: sql.NullString{String: connID, Valid: true},
		}); err != nil {
			return err
		}
		syncedCalID = syncedCal.ID
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: acctID, WorkspaceID: wsID, Name: "Mail", Email: "alice@example.test",
			Color: "#3b82f6", Provider: "custom", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "alice@example.test",
			SmtpHost: "smtp.example.test", SmtpPort: 465, SmtpSecurity: "tls", SmtpUsername: "alice@example.test",
			CredentialCipher: "sealed", State: "ready", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}

	insertSaved := func(calID string, inv Invitation) sqlcgen.CalendarEvent {
		t.Helper()
		payload, err := Inspect(inv.Stored)
		if err != nil {
			t.Fatalf("Inspect: %v", err)
		}
		var row sqlcgen.CalendarEvent
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			row, err = svc.InsertEventTx(ctx, q, OriginInvitation(), wsID, calID, id.MustNew(id.PrefixEvent), "", payload)
			return err
		}); err != nil {
			t.Fatalf("InsertEventTx: %v", err)
		}
		return row
	}

	// 1. Unknown UID REQUEST never creates a new event.
	req0 := parseCorpus(t, "request-timezone.ics")
	msgOrg := EmailInvitationMessage{
		AccountID: acctID, AccountEmail: "alice@example.test", AccountCanSend: true,
		From: "ada@example.com", MessageIDHeader: "unknown-req-0@example.com",
	}
	if applied, err := svc.AutoApplyEmailInvitation(ctx, wsID, msgOrg, req0); err != nil || applied {
		t.Fatalf("AutoApply(unknown UID) = (%v, %v), want (false, nil)", applied, err)
	}
	rows, err := store.Queries().ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{WorkspaceID: wsID, Uid: req0.UID})
	if err != nil || len(rows) != 0 {
		t.Fatalf("unknown UID created event(s): len=%d err=%v", len(rows), err)
	}

	// 2. Save initial local event, then auto-apply newer REQUEST update.
	savedLocal := insertSaved(localCalID, req0)
	req1 := parseCorpus(t, "request-update.ics")

	// Spoofed/mismatched From is rejected.
	spoofedMsg := msgOrg
	spoofedMsg.From = "evil@other.example"
	if applied, err := svc.AutoApplyEmailInvitation(ctx, wsID, spoofedMsg, req1); err != nil || applied {
		t.Fatalf("AutoApply(spoofed From) = (%v, %v), want (false, nil)", applied, err)
	}

	// Valid organizer update applies and marks move-proof auto_applied.
	updateMsg := EmailInvitationMessage{
		AccountID: acctID, AccountEmail: "alice@example.test", AccountCanSend: true,
		From: "ada@EXAMPLE.COM", MessageIDHeader: "<update-seq-1@example.com>",
	}
	if applied, err := svc.AutoApplyEmailInvitation(ctx, wsID, updateMsg, req1); err != nil || !applied {
		t.Fatalf("AutoApply(REQUEST update) = (%v, %v), want (true, nil)", applied, err)
	}
	// Second call is idempotent no-op.
	if applied, err := svc.AutoApplyEmailInvitation(ctx, wsID, updateMsg, req1); err != nil || applied {
		t.Fatalf("AutoApply(repeat update) = (%v, %v), want (false, nil)", applied, err)
	}
	updatedRow, err := store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: savedLocal.ID})
	if err != nil {
		t.Fatalf("GetCalendarEvent: %v", err)
	}
	if !strings.Contains(updatedRow.Ical, "SEQUENCE:1") {
		t.Fatalf("updated event missing SEQUENCE:1:\n%s", updatedRow.Ical)
	}
	// Move-proof lookup: works with matching key and with message_id_header.
	view, err := svc.ReadEmailInvitation(ctx, wsID, updateMsg, req1)
	if err != nil || !view.AutoApplied || view.CanApply || view.State != "current" {
		t.Fatalf("ReadEmailInvitation after auto-apply = (%+v, %v)", view, err)
	}
	movedMsg := updateMsg
	movedMsg.MessageIDHeader = "" // even without Message-ID, PK resolves auto_applied
	movedView, err := svc.ReadEmailInvitation(ctx, wsID, movedMsg, req1)
	if err != nil || !movedView.AutoApplied {
		t.Fatalf("ReadEmailInvitation without Message-ID = (%+v, %v), want AutoApplied=true", movedView, err)
	}

	// 3. COUNTER and DECLINECOUNTER are never auto-applied.
	counterRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:COUNTER",
		"BEGIN:VEVENT",
		"UID:" + req0.UID,
		"DTSTAMP:20261202T120000Z",
		"SEQUENCE:1",
		"DTSTART:20261203T210000Z",
		"DTEND:20261203T220000Z",
		"SUMMARY:Design review",
		"ORGANIZER:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=TENTATIVE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	counterInv, err := ParseInvitation([]byte(counterRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(COUNTER): %v", err)
	}
	if applied, err := svc.AutoApplyEmailInvitation(ctx, wsID, updateMsg, counterInv); err != nil || applied {
		t.Fatalf("AutoApply(COUNTER) = (%v, %v), want (false, nil)", applied, err)
	}
	declineRaw := strings.Replace(counterRaw, "METHOD:COUNTER", "METHOD:DECLINECOUNTER", 1)
	declineInv, err := ParseInvitation([]byte(declineRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(DECLINECOUNTER): %v", err)
	}
	if applied, err := svc.AutoApplyEmailInvitation(ctx, wsID, updateMsg, declineInv); err != nil || applied {
		t.Fatalf("AutoApply(DECLINECOUNTER) = (%v, %v), want (false, nil)", applied, err)
	}

	// 4. CANCEL deletes the event directly, writes tombstone, and records auto_applied.
	cancelInv := parseCorpus(t, "cancel.ics")
	cancelMsg := EmailInvitationMessage{
		AccountID: acctID, AccountEmail: "alice@example.test", AccountCanSend: true,
		From: "ada@example.com", MessageIDHeader: "cancel-seq-2@example.com",
	}
	if applied, err := svc.AutoApplyEmailInvitation(ctx, wsID, cancelMsg, cancelInv); err != nil || !applied {
		t.Fatalf("AutoApply(CANCEL) = (%v, %v), want (true, nil)", applied, err)
	}
	rows, err = store.Queries().ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{WorkspaceID: wsID, Uid: req0.UID})
	if err != nil || len(rows) != 0 {
		t.Fatalf("CANCEL did not remove local event: len=%d err=%v", len(rows), err)
	}
	if _, err := store.Queries().GetCalendarInvitationCancellation(ctx, sqlcgen.GetCalendarInvitationCancellationParams{
		WorkspaceID: wsID, Uid: req0.UID,
	}); err != nil {
		t.Fatalf("missing cancellation tombstone: %v", err)
	}
	cancelView, err := svc.ReadEmailInvitation(ctx, wsID, cancelMsg, cancelInv)
	if err != nil || !cancelView.AutoApplied || cancelView.CanApply {
		t.Fatalf("ReadEmailInvitation(CANCEL) = (%+v, %v)", cancelView, err)
	}
	// Earlier REQUEST sees cancellation tombstone.
	oldReqView, err := svc.ReadEmailInvitation(ctx, wsID, msgOrg, req0)
	if err != nil || oldReqView.State != "outdated" || oldReqView.AutoApplied {
		t.Fatalf("ReadEmailInvitation(older REQUEST after cancel) = (%+v, %v)", oldReqView, err)
	}

	// 5. Series and single-occurrence REPLY auto-apply on organizer's local recurring event.
	seriesRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:org-series-auto@example.test",
		"DTSTAMP:20261201T090000Z",
		"SEQUENCE:0",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"RRULE:FREQ=WEEKLY;COUNT=4",
		"SUMMARY:Weekly sync",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION:mailto:bob@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	seriesInv, err := ParseInvitation([]byte(seriesRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(series): %v", err)
	}
	orgEvent := insertSaved(localCalID, seriesInv)
	occReplyRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY",
		"BEGIN:VEVENT",
		"UID:org-series-auto@example.test",
		"DTSTAMP:20261202T090000Z",
		"SEQUENCE:0",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T160000Z",
		"DTEND:20261214T163000Z",
		"SUMMARY:Weekly sync",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=DECLINED:mailto:bob@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	occReply, err := ParseInvitation([]byte(occReplyRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(occReply): %v", err)
	}
	replyMsg := EmailInvitationMessage{
		AccountID: acctID, AccountEmail: "alice@example.test", AccountCanSend: true,
		From: "bob@example.org", MessageIDHeader: "bob-occ-reply@example.org",
	}
	if applied, err := svc.AutoApplyEmailInvitation(ctx, wsID, replyMsg, occReply); err != nil || !applied {
		t.Fatalf("AutoApply(single-occurrence REPLY) = (%v, %v), want (true, nil)", applied, err)
	}
	orgAfter, err := store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: orgEvent.ID})
	if err != nil {
		t.Fatalf("GetCalendarEvent(org): %v", err)
	}
	if got := ParticipationForOccurrence(orgAfter.Ical, "bob@example.org", "2026-12-14T16:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("occurrence participation = %q, want declined", got)
	}
	if got := Participation(orgAfter.Ical, "bob@example.org"); got != ParticipationNeedsAction {
		t.Fatalf("master participation = %q, want needs_action", got)
	}
	replyView, err := svc.ReadEmailInvitation(ctx, wsID, replyMsg, occReply)
	if err != nil || !replyView.AutoApplied || replyView.CanApply {
		t.Fatalf("ReadEmailInvitation(occReply) = (%+v, %v)", replyView, err)
	}

	// 6. Synced external calendar is never mutated by AutoApplyEmailInvitation.
	syncedReq0 := parseCorpus(t, "request-timezone.ics")
	syncedEvent := insertSaved(syncedCalID, syncedReq0)
	if applied, err := svc.AutoApplyEmailInvitation(ctx, wsID, updateMsg, req1); err != nil || applied {
		t.Fatalf("AutoApply(synced calendar) = (%v, %v), want (false, nil)", applied, err)
	}
	syncedAfter, err := store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: syncedEvent.ID})
	if err != nil {
		t.Fatalf("GetCalendarEvent(synced): %v", err)
	}
	if syncedAfter.Version != syncedEvent.Version || syncedAfter.Ical != syncedEvent.Ical {
		t.Fatalf("synced calendar event was mutated: version %d -> %d", syncedEvent.Version, syncedAfter.Version)
	}
}

func TestBuildReplyWithComment(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	alice := Party{Name: "Alice", Address: "alice@example.test"}

	seriesInv := parseCorpus(t, "request-recurring.ics")
	replyBytes, err := BuildReplyWithComment(seriesInv, alice, ParticipationDeclined, "  Out of office this week  ", now)
	if err != nil {
		t.Fatalf("BuildReplyWithComment: %v", err)
	}
	parsed, err := ParseInvitation(replyBytes)
	if err != nil {
		t.Fatalf("ParseInvitation(reply): %v", err)
	}
	if parsed.Method != MethodReply || parsed.Comment != "Out of office this week" {
		t.Fatalf("parsed series reply = method:%q comment:%q", parsed.Method, parsed.Comment)
	}
	if got := string(replyBytes); !strings.Contains(got, "COMMENT:Out of office this week") || !strings.Contains(got, "PARTSTAT=DECLINED") {
		t.Fatalf("series reply missing COMMENT or PARTSTAT=DECLINED:\n%s", got)
	}

	blankReply, err := BuildReplyWithComment(seriesInv, alice, ParticipationDeclined, "   \n\t  ", now)
	if err != nil {
		t.Fatalf("BuildReplyWithComment(blank): %v", err)
	}
	if strings.Contains(string(blankReply), "COMMENT:") {
		t.Fatalf("blank comment should omit COMMENT property:\n%s", blankReply)
	}

	occReply, err := BuildOccurrenceReplyWithComment(seriesInv, "2026-12-14T16:00:00Z", alice, ParticipationDeclined, "Conflict at 11am", now)
	if err != nil {
		t.Fatalf("BuildOccurrenceReplyWithComment: %v", err)
	}
	parsedOcc, err := ParseInvitation(occReply)
	if err != nil {
		t.Fatalf("ParseInvitation(occReply): %v", err)
	}
	if parsedOcc.Method != MethodReply || parsedOcc.RecurrenceID != "2026-12-14T16:00:00Z" || parsedOcc.Comment != "Conflict at 11am" {
		t.Fatalf("parsed occurrence reply = method:%q rid:%q comment:%q", parsedOcc.Method, parsedOcc.RecurrenceID, parsedOcc.Comment)
	}
}
