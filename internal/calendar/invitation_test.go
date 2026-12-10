package calendar

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
}
