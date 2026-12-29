package calendar

import (
	"errors"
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
	if _, err := Respond(invite, "bo@example.test", ParticipationDeclined); !errors.Is(err, ErrNotInvited) {
		t.Fatalf("stranger respond err = %v", err)
	}
	if _, err := Respond(invite, "me@example.test", "maybe"); err == nil {
		t.Fatal("an unknown status was accepted")
	}
}

func TestParticipationForOccurrenceAndAttendeeStatuses(t *testing.T) {
	t.Parallel()
	series := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:occ@example.test\r\nDTSTAMP:20270101T000000Z\r\n" +
		"DTSTART;TZID=America/New_York:20270301T090000\r\nDTEND;TZID=America/New_York:20270301T093000\r\n" +
		"RRULE:FREQ=DAILY;COUNT=5\r\nSUMMARY:Daily sync\r\n" +
		"ORGANIZER;CN=Ann:mailto:ann@example.test\r\n" +
		"ATTENDEE;CN=Ann;ROLE=CHAIR;PARTSTAT=ACCEPTED:mailto:ann@example.test\r\n" +
		"ATTENDEE;CN=Me;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:me@example.test\r\n" +
		"ATTENDEE;CN=Bob;ROLE=OPT-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:bob@example.test\r\n" +
		"ATTENDEE;ROLE=NON-PARTICIPANT:mailto:observer@example.test\r\n" +
		"END:VEVENT\r\n" +
		"BEGIN:VEVENT\r\nUID:occ@example.test\r\nDTSTAMP:20270101T000000Z\r\n" +
		"RECURRENCE-ID;TZID=America/New_York:20270303T090000\r\n" +
		"DTSTART;TZID=America/New_York:20270303T110000\r\nDTEND;TZID=America/New_York:20270303T113000\r\n" +
		"SUMMARY:Daily sync (moved)\r\n" +
		"ORGANIZER;CN=Ann:mailto:ann@example.test\r\n" +
		"ATTENDEE;CN=Ann;ROLE=CHAIR;PARTSTAT=ACCEPTED:mailto:ann@example.test\r\n" +
		"ATTENDEE;CN=Me;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:me@example.test\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"

	// Reads matching RECURRENCE-ID override first (both UTC and offset forms),
	// falls back to master for unmodified dates.
	if got := ParticipationForOccurrence(series, "me@example.test", "2027-03-03T14:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("override participation = %q, want declined", got)
	}
	if got := ParticipationForOccurrence(series, "me@example.test", "2027-03-03T09:00:00-05:00"); got != ParticipationDeclined {
		t.Fatalf("offset override participation = %q, want declined", got)
	}
	if got := ParticipationForOccurrence(series, "me@example.test", "2027-03-02T14:00:00Z"); got != ParticipationAccepted {
		t.Fatalf("fallback participation = %q, want accepted", got)
	}
	if got := ParticipationForOccurrence(series, "me@example.test", ""); got != ParticipationAccepted {
		t.Fatalf("empty recurrenceID participation = %q, want accepted", got)
	}
	if got := ParticipationForOccurrence(series, "bob@example.test", "2027-03-03T14:00:00Z"); got != "" {
		t.Fatalf("uninvited on override = %q, want empty", got)
	}

	masterStatuses := AttendeeStatusesForOccurrence(series, "2027-03-02T14:00:00Z")
	if len(masterStatuses) != 4 {
		t.Fatalf("master attendee statuses = %+v", masterStatuses)
	}
	if masterStatuses[0] != (AttendeeStatus{Email: "ann@example.test", Name: "Ann", Role: "chair", Status: "accepted"}) ||
		masterStatuses[1] != (AttendeeStatus{Email: "me@example.test", Name: "Me", Role: "required", Status: "accepted"}) ||
		masterStatuses[2] != (AttendeeStatus{Email: "bob@example.test", Name: "Bob", Role: "optional", Status: "tentative"}) ||
		masterStatuses[3] != (AttendeeStatus{Email: "observer@example.test", Name: "", Role: "non_participant", Status: "needs_action"}) {
		t.Fatalf("unexpected master statuses: %+v", masterStatuses)
	}

	overrideStatuses := AttendeeStatusesForOccurrence(series, "2027-03-03T14:00:00Z")
	if len(overrideStatuses) != 2 ||
		overrideStatuses[1] != (AttendeeStatus{Email: "me@example.test", Name: "Me", Role: "required", Status: "declined"}) {
		t.Fatalf("unexpected override statuses: %+v", overrideStatuses)
	}
}

func TestAttendeeStatusesWithSelfAndHasGuests(t *testing.T) {
	t.Parallel()

	mkEvent := func(lines ...string) string {
		return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\n" +
			"UID:self-test@example.test\r\nDTSTAMP:20270101T000000Z\r\n" +
			"DTSTART:20270301T140000Z\r\nDTEND:20270301T150000Z\r\nSUMMARY:Check\r\n" +
			strings.Join(lines, "\r\n") + "\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	}

	self := NormalizeSelfAddresses([]string{"alice@outpost.test", "alice.sync@gmail.com"})

	t.Run("solo local event in zero-identity workspace matches organizer case-insensitively", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:alias@custom.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:Alias@Custom.TEST",
		)
		opts := SelfMatchOptions{AllowOrganizerFallback: true}
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", nil, opts)
		if len(statuses) != 1 || !statuses[0].IsSelf || statuses[0].Email != "Alias@Custom.TEST" {
			t.Fatalf("statuses = %+v, want single self attendee", statuses)
		}
		if HasGuestsWithSelf(raw, nil, opts) {
			t.Fatal("HasGuestsWithSelf = true, want false for solo local event matching ORGANIZER")
		}
	})

	t.Run("stranger organizer on shared, subscribed, or username-labeled calendar is never marked self", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:bob@team.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@team.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:carol@team.test",
		)
		// Even with known workspace self addresses or empty workspace self (e.g. non-email CalDAV username),
		// when AllowOrganizerFallback is false (or workspaceSelf is non-empty), Bob is never marked self.
		for _, tc := range []struct {
			name string
			ws   map[string]bool
			opts SelfMatchOptions
		}{
			{"with workspace self", self, SelfMatchOptions{AllowOrganizerFallback: true}},
			{"shared or subscribed without workspace self", nil, SelfMatchOptions{AllowOrganizerFallback: false}},
		} {
			statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", tc.ws, tc.opts)
			if len(statuses) != 2 || statuses[0].IsSelf || statuses[1].IsSelf {
				t.Fatalf("%s: statuses = %+v, want neither stranger marked is_self", tc.name, statuses)
			}
			if !HasGuestsWithSelf(raw, tc.ws, tc.opts) {
				t.Fatalf("%s: HasGuestsWithSelf = false, want true", tc.name)
			}
		}

		// Single-attendee event organized by a stranger on a shared calendar stays has_guests=true and blocked for MCP.
		rawBobOnly := mkEvent(
			"ORGANIZER:mailto:bob@team.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@team.test",
		)
		if !HasGuestsWithSelf(rawBobOnly, self, SelfMatchOptions{AllowOrganizerFallback: false}) {
			t.Fatal("shared calendar stranger-only event: HasGuestsWithSelf = false, want true")
		}
		if ext, err := CalendarHasExternalParticipants(rawBobOnly, self, false); err != nil || !ext {
			t.Fatalf("MCP gate on stranger organizer event = (%v, %v), want (true, nil)", ext, err)
		}
		if ext, err := CalendarHasExternalParticipants(rawBobOnly, nil, false); err != nil || !ext {
			t.Fatalf("MCP gate with empty workspaceSelf = (%v, %v), want (true, nil)", ext, err)
		}
	})

	t.Run("solo event matching workspace sending identity case-insensitively without organizer", func(t *testing.T) {
		raw := mkEvent("ATTENDEE;PARTSTAT=ACCEPTED:mailto:ALICE@OUTPOST.TEST")
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{})
		if len(statuses) != 1 || !statuses[0].IsSelf {
			t.Fatalf("statuses = %+v, want is_self=true", statuses)
		}
		if HasGuestsWithSelf(raw, self, SelfMatchOptions{}) {
			t.Fatal("HasGuestsWithSelf = true, want false for solo event matching sending identity")
		}
	})

	t.Run("solo synced event matching synced calendar account email case-insensitively", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:alice.sync@gmail.com",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:Alice.Sync@Gmail.COM",
		)
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{})
		if len(statuses) != 1 || !statuses[0].IsSelf {
			t.Fatalf("statuses = %+v, want is_self=true", statuses)
		}
		if HasGuestsWithSelf(raw, self, SelfMatchOptions{}) {
			t.Fatal("HasGuestsWithSelf = true, want false for solo synced event")
		}
	})

	t.Run("sent invitation with self and external guest", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:alice@outpost.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:Alice@Outpost.Test",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bob@example.org",
		)
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{})
		if len(statuses) != 2 || !statuses[0].IsSelf || statuses[1].IsSelf {
			t.Fatalf("statuses = %+v, want [self=true, bob=false]", statuses)
		}
		if !HasGuestsWithSelf(raw, self, SelfMatchOptions{}) {
			t.Fatal("HasGuestsWithSelf = false, want true when external guest is present")
		}
	})

	t.Run("received invitation from external organizer never marks external organizer as self", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:eve@external.org",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:eve@external.org",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:Alice@Outpost.Test",
		)
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{})
		if len(statuses) != 2 || statuses[0].IsSelf || !statuses[1].IsSelf {
			t.Fatalf("statuses = %+v, want [eve=false, alice=true]", statuses)
		}
		if !HasGuestsWithSelf(raw, self, SelfMatchOptions{}) {
			t.Fatal("HasGuestsWithSelf = false, want true when external organizer is an attendee")
		}
	})

	t.Run("received 1-on-1 invitation with external organizer not listed as attendee marks self and flags external participant", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:eve@external.org",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:Alice@Outpost.Test",
		)
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{ReceivedInvitation: true})
		if len(statuses) != 1 || !statuses[0].IsSelf {
			t.Fatalf("statuses = %+v, want [alice=true]", statuses)
		}
		if HasGuestsWithSelf(raw, self, SelfMatchOptions{ReceivedInvitation: true}) {
			t.Fatal("HasGuestsWithSelf = true, want false when no non-self attendee exists")
		}
		ext, err := CalendarHasExternalParticipants(raw, self, true)
		if err != nil || !ext {
			t.Fatalf("CalendarHasExternalParticipants = (%v, %v), want (true, nil)", ext, err)
		}
		ext2, err := CalendarHasExternalParticipants(raw, self, false)
		if err != nil || !ext2 {
			t.Fatalf("CalendarHasExternalParticipants(inferred) = (%v, %v), want (true, nil)", ext2, err)
		}
	})
}

func TestRespondOccurrence(t *testing.T) {
	t.Parallel()
	// 1. Materializing a detached override for an unmodified occurrence sets
	// PARTSTAT only on that occurrence and leaves master + other overrides untouched.
	declined, err := RespondOccurrence(invite, "me@example.test", "2027-03-02T14:00:00Z", ParticipationDeclined)
	if err != nil {
		t.Fatalf("RespondOccurrence(new): %v", err)
	}
	if got := Participation(declined.Raw, "me@example.test"); got != ParticipationNeedsAction {
		t.Fatalf("master participation changed to %q", got)
	}
	if got := ParticipationForOccurrence(declined.Raw, "me@example.test", "2027-03-02T14:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("Mar 2 participation = %q, want declined", got)
	}
	if got := ParticipationForOccurrence(declined.Raw, "me@example.test", "2027-03-04T14:00:00Z"); got != ParticipationNeedsAction {
		t.Fatalf("Mar 4 participation = %q, want needs_action", got)
	}
	if got := ParticipationForOccurrence(declined.Raw, "ann@example.test", "2027-03-02T14:00:00Z"); got != ParticipationAccepted {
		t.Fatalf("ann on Mar 2 = %q, want accepted", got)
	}
	if !strings.Contains(declined.Raw, "RECURRENCE-ID:20270302T140000Z\r\n") ||
		!strings.Contains(declined.Raw, "DTSTART:20270302T140000Z\r\n") ||
		!strings.Contains(declined.Raw, "DTEND:20270302T143000Z\r\n") {
		t.Fatalf("materialized override missing expected date lines:\n%s", declined.Raw)
	}

	// 2. Updating an existing moved override keeps its moved time and updates PARTSTAT in place.
	updated, err := RespondOccurrence(declined.Raw, "me@example.test", "2027-03-03T14:00:00Z", ParticipationTentative)
	if err != nil {
		t.Fatalf("RespondOccurrence(existing moved): %v", err)
	}
	if got := ParticipationForOccurrence(updated.Raw, "me@example.test", "2027-03-03T14:00:00Z"); got != ParticipationTentative {
		t.Fatalf("Mar 3 participation = %q, want tentative", got)
	}
	if got := ParticipationForOccurrence(updated.Raw, "me@example.test", "2027-03-02T14:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("Mar 2 override lost after Mar 3 update: %q", got)
	}
	if strings.Count(updated.Raw, "RECURRENCE-ID:20270303T140000Z\r\n") != 1 ||
		!strings.Contains(updated.Raw, "DTSTART:20270303T160000Z\r\n") {
		t.Fatalf("moved override duplicated or lost moved DTSTART:\n%s", updated.Raw)
	}

	// 3. Updating the same newly materialized override again replaces it in place.
	changed, err := RespondOccurrence(updated.Raw, "me@example.test", "2027-03-02T14:00:00Z", ParticipationAccepted)
	if err != nil {
		t.Fatalf("RespondOccurrence(update existing): %v", err)
	}
	if strings.Count(changed.Raw, "RECURRENCE-ID:20270302T140000Z\r\n") != 1 ||
		ParticipationForOccurrence(changed.Raw, "me@example.test", "2027-03-02T14:00:00Z") != ParticipationAccepted {
		t.Fatalf("re-answering Mar 2 failed:\n%s", changed.Raw)
	}

	// 4. All-day recurring series preserves VALUE=DATE on RECURRENCE-ID/DTSTART/DTEND.
	allDay := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:allday@example.test\r\nDTSTAMP:20270101T000000Z\r\n" +
		"DTSTART;VALUE=DATE:20270301\r\nDTEND;VALUE=DATE:20270302\r\nRRULE:FREQ=DAILY;COUNT=4\r\n" +
		"SUMMARY:Offsite\r\nORGANIZER:mailto:ann@example.test\r\n" +
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	allDayDeclined, err := RespondOccurrence(allDay, "me@example.test", "2027-03-03", ParticipationDeclined)
	if err != nil {
		t.Fatalf("RespondOccurrence(all-day): %v", err)
	}
	if !strings.Contains(allDayDeclined.Raw, "RECURRENCE-ID;VALUE=DATE:20270303\r\n") ||
		!strings.Contains(allDayDeclined.Raw, "DTSTART;VALUE=DATE:20270303\r\n") ||
		!strings.Contains(allDayDeclined.Raw, "DTEND;VALUE=DATE:20270304\r\n") {
		t.Fatalf("all-day override lost DATE value type:\n%s", allDayDeclined.Raw)
	}
	if ParticipationForOccurrence(allDayDeclined.Raw, "me@example.test", "2027-03-03") != ParticipationDeclined ||
		ParticipationForOccurrence(allDayDeclined.Raw, "me@example.test", "2027-03-02") != ParticipationAccepted {
		t.Fatalf("all-day occurrence participation mismatch")
	}

	// 5. Validation errors: uninvited, invalid status, unknown occurrence, non-recurring.
	if _, err := RespondOccurrence(invite, "stranger@example.test", "2027-03-02T14:00:00Z", ParticipationAccepted); !errors.Is(err, ErrNotInvited) {
		t.Fatalf("uninvited err = %v, want ErrNotInvited", err)
	}
	if _, err := RespondOccurrence(invite, "me@example.test", "2027-03-02T14:00:00Z", ParticipationNeedsAction); err == nil {
		t.Fatal("needs_action should be rejected")
	}
	if _, err := RespondOccurrence(invite, "me@example.test", "2027-03-10T14:00:00Z", ParticipationDeclined); !errors.Is(err, ErrOccurrenceNotFound) {
		t.Fatalf("missing occurrence err = %v, want ErrOccurrenceNotFound", err)
	}
	single := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:single@example.test\r\n" +
		"DTSTAMP:20270101T000000Z\r\nDTSTART:20270301T140000Z\r\nSUMMARY:Once\r\nATTENDEE:mailto:me@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	if _, err := RespondOccurrence(single, "me@example.test", "2027-03-01T14:00:00Z", ParticipationDeclined); !errors.Is(err, ErrOccurrenceNotFound) {
		t.Fatalf("non-recurring err = %v, want ErrOccurrenceNotFound", err)
	}
}

func TestWithCommentForOccurrenceScopesVEventAndPreservesOrganizerComments(t *testing.T) {
	t.Parallel()
	series := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		"BEGIN:VEVENT",
		"UID:series-comment@example.test",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270301T140000Z",
		"DTEND:20270301T150000Z",
		"RRULE:FREQ=DAILY;COUNT=4",
		"SUMMARY:Standup",
		"COMMENT:Organizer agenda note",
		"ORGANIZER:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.test",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:series-comment@example.test",
		"RECURRENCE-ID:20270302T140000Z",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270302T160000Z",
		"DTEND:20270302T170000Z",
		"SUMMARY:Standup (moved)",
		"COMMENT:Override organizer note",
		"ORGANIZER:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	// 1. Scoped single-occurrence comment stamps ONLY the matching RECURRENCE-ID
	//    VEVENT and preserves both organizer comments.
	occCommented := WithCommentForOccurrence(series, "2027-03-02T14:00:00Z", "Out Tuesday")
	if strings.Count(occCommented, "COMMENT;X-OUTPOST-RSVP=1:Out Tuesday") != 1 {
		t.Fatalf("expected RSVP comment once on override, got:\n%s", occCommented)
	}
	if !strings.Contains(occCommented, "COMMENT:Organizer agenda note\r\n") || !strings.Contains(occCommented, "COMMENT:Override organizer note\r\n") {
		t.Fatalf("organizer comments were lost:\n%s", occCommented)
	}
	masterEnd := strings.Index(occCommented, "END:VEVENT\r\n")
	if strings.Contains(occCommented[:masterEnd], "Out Tuesday") {
		t.Fatalf("single-occurrence comment leaked onto master VEVENT:\n%s", occCommented)
	}

	// 2. Accepting that occurrence clears ONLY the attendee RSVP comment,
	//    leaving the override's organizer comment untouched.
	acceptedOcc, err := RespondOccurrence(occCommented, "me@example.test", "2027-03-02T14:00:00Z", ParticipationAccepted)
	if err != nil {
		t.Fatalf("RespondOccurrence(accepted): %v", err)
	}
	if strings.Contains(acceptedOcc.Raw, "Out Tuesday") {
		t.Fatalf("Accept should clear prior attendee RSVP comment:\n%s", acceptedOcc.Raw)
	}
	if !strings.Contains(acceptedOcc.Raw, "COMMENT:Override organizer note\r\n") || !strings.Contains(acceptedOcc.Raw, "COMMENT:Organizer agenda note\r\n") {
		t.Fatalf("Accept wiped organizer comments:\n%s", acceptedOcc.Raw)
	}

	// 3. Whole-series comment stamps ONLY the master VEVENT (not overrides) and
	//    is cleared by a later whole-series Accept without wiping organizer notes.
	masterCommented := WithCommentForOccurrence(series, "", "Skipping series")
	masterEnd = strings.Index(masterCommented, "END:VEVENT\r\n")
	if !strings.Contains(masterCommented[:masterEnd], "COMMENT;X-OUTPOST-RSVP=1:Skipping series") {
		t.Fatalf("master VEVENT missing RSVP comment:\n%s", masterCommented)
	}
	if strings.Contains(masterCommented[masterEnd:], "Skipping series") {
		t.Fatalf("master comment leaked onto override VEVENT:\n%s", masterCommented)
	}
	acceptedAll, err := Respond(masterCommented, "me@example.test", ParticipationAccepted)
	if err != nil {
		t.Fatalf("Respond(accepted): %v", err)
	}
	if strings.Contains(acceptedAll.Raw, "Skipping series") {
		t.Fatalf("series Accept should clear prior attendee RSVP comment:\n%s", acceptedAll.Raw)
	}
	if !strings.Contains(acceptedAll.Raw, "COMMENT:Organizer agenda note\r\n") {
		t.Fatalf("series Accept wiped organizer comment:\n%s", acceptedAll.Raw)
	}
}

func TestRecomposeDeclinedOccurrencesAndRemoteInspection(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	tzSeries := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		"BEGIN:VEVENT",
		"UID:tz-series@example.test",
		"DTSTAMP:20270101T000000Z",
		"DTSTART;TZID=America/New_York:20270405T090000",
		"DTEND;TZID=America/New_York:20270405T093000",
		"RRULE:FREQ=WEEKLY;COUNT=5",
		"EXDATE;TZID=America/New_York:20270412T090000",
		"SUMMARY:Weekly Sync",
		"ORGANIZER;CN=Boss:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	// 1. IsSyncedReceivedInvitationForOccurrence recognizes received invite.
	if !IsSyncedReceivedInvitationForOccurrence(tzSeries, "me@example.test", "2027-04-19T13:00:00Z") {
		t.Fatal("expected received invitation for occurrence")
	}
	if IsSyncedReceivedInvitationForOccurrence(tzSeries, "boss@example.test", "2027-04-19T13:00:00Z") {
		t.Fatal("organizer should not be treated as received invitation")
	}

	// 2. InspectRemoteOccurrence detects live, organizer-excluded, and cancelled states.
	liveState, err := InspectRemoteOccurrence(ctx, tzSeries, "2027-04-19T13:00:00Z", "me@example.test")
	if err != nil || !liveState.Exists || liveState.Cancelled || liveState.Participation != ParticipationAccepted {
		t.Fatalf("liveState = %+v err = %v", liveState, err)
	}
	exState, err := InspectRemoteOccurrence(ctx, tzSeries, "2027-04-12T13:00:00Z", "me@example.test")
	if err != nil || exState.Exists {
		t.Fatalf("organizer EXDATE should not exist: %+v err = %v", exState, err)
	}

	// 3. PrepareDeclinedOccurrenceSnapshot preserves PARTSTAT=DECLINED even when remote is accepted.
	snap, err := PrepareDeclinedOccurrenceSnapshot(ctx, tzSeries, "2027-04-19T13:00:00Z", "me@example.test")
	if err != nil {
		t.Fatalf("PrepareDeclinedOccurrenceSnapshot: %v", err)
	}
	if snap.RecurrenceID != "2027-04-19T13:00:00Z" || Participation(snap.Payload.Raw, "me@example.test") != ParticipationDeclined {
		t.Fatalf("snap = %+v", snap)
	}
	if !strings.Contains(snap.OverrideICal, "RECURRENCE-ID") || !strings.Contains(snap.OverrideICal, "PARTSTAT=DECLINED") {
		t.Fatalf("OverrideICal missing RECURRENCE-ID/DECLINED:\n%s", snap.OverrideICal)
	}

	// 4. Hide Apr 19 locally via EXDATE, then RecomposeDeclinedOccurrences must:
	//    - remove ONLY the local hide EXDATE (Apr 19),
	//    - KEEP the organizer's genuine EXDATE (Apr 12),
	//    - re-attach the declined Apr 19 RECURRENCE-ID override VEVENT.
	hidden, err := ChangeOccurrence(ctx, tzSeries, "2027-04-19T13:00:00Z", nil)
	if err != nil {
		t.Fatalf("ChangeOccurrence(hide): %v", err)
	}
	if !strings.Contains(hidden.Raw, "20270419T090000") {
		t.Fatalf("expected local hide EXDATE in hidden series:\n%s", hidden.Raw)
	}
	recomposed, err := RecomposeDeclinedOccurrences(ctx, hidden.Raw, []DeclinedOccurrenceOverride{
		{RecurrenceID: snap.RecurrenceID, OverrideICal: snap.OverrideICal},
	})
	if err != nil {
		t.Fatalf("RecomposeDeclinedOccurrences: %v", err)
	}
	masterEnd := strings.Index(recomposed, "END:VEVENT\r\n")
	if strings.Contains(recomposed[:masterEnd], "20270419") {
		t.Fatalf("recomposed master still contains local hide EXDATE:\n%s", recomposed)
	}
	if !strings.Contains(recomposed[:masterEnd], "EXDATE;TZID=America/New_York:20270412T090000") {
		t.Fatalf("recomposed master dropped genuine organizer EXDATE:\n%s", recomposed)
	}
	if got := ParticipationForOccurrence(recomposed, "me@example.test", "2027-04-19T13:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("recomposed Apr 19 participation = %q, want declined\n%s", got, recomposed)
	}
	if got := ParticipationForOccurrence(recomposed, "me@example.test", "2027-04-26T13:00:00Z"); got != ParticipationAccepted {
		t.Fatalf("recomposed Apr 26 participation = %q, want accepted", got)
	}

	// 5. All-day recurring series re-composition.
	allDay := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		"BEGIN:VEVENT",
		"UID:allday-series@example.test",
		"DTSTAMP:20270101T000000Z",
		"DTSTART;VALUE=DATE:20270501",
		"RRULE:FREQ=DAILY;COUNT=4",
		"SUMMARY:All-day Retreat",
		"ORGANIZER:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	allDaySnap, err := PrepareDeclinedOccurrenceSnapshot(ctx, allDay, "2027-05-02", "me@example.test")
	if err != nil {
		t.Fatalf("PrepareDeclinedOccurrenceSnapshot(allDay): %v", err)
	}
	allDayHidden, err := ChangeOccurrence(ctx, allDay, "2027-05-02", nil)
	if err != nil {
		t.Fatalf("ChangeOccurrence(allDay): %v", err)
	}
	allDayRecomposed, err := RecomposeDeclinedOccurrences(ctx, allDayHidden.Raw, []DeclinedOccurrenceOverride{
		{RecurrenceID: allDaySnap.RecurrenceID, OverrideICal: allDaySnap.OverrideICal},
	})
	if err != nil {
		t.Fatalf("RecomposeDeclinedOccurrences(allDay): %v", err)
	}
	if strings.Contains(allDayRecomposed, "EXDATE") {
		t.Fatalf("all-day recomposed still has EXDATE:\n%s", allDayRecomposed)
	}
	if got := ParticipationForOccurrence(allDayRecomposed, "me@example.test", "2027-05-02"); got != ParticipationDeclined {
		t.Fatalf("all-day recomposed participation = %q, want declined", got)
	}
}

func TestOccurrenceRSVPJSONCodec(t *testing.T) {
	t.Parallel()

	if got := EncodeOccurrenceRSVP(nil); got != "{}" {
		t.Fatalf("EncodeOccurrenceRSVP(nil) = %q, want {}", got)
	}
	if got := EncodeOccurrenceRSVP(map[string]OccurrenceRSVPIntent{}); got != "{}" {
		t.Fatalf("EncodeOccurrenceRSVP(empty) = %q, want {}", got)
	}
	if got := DecodeOccurrenceRSVP(""); len(got) != 0 {
		t.Fatalf("DecodeOccurrenceRSVP(empty) = %#v, want empty", got)
	}
	if got := DecodeOccurrenceRSVP("{}"); len(got) != 0 {
		t.Fatalf("DecodeOccurrenceRSVP({}) = %#v, want empty", got)
	}
	if got := DecodeOccurrenceRSVP("not-json"); len(got) != 0 {
		t.Fatalf("DecodeOccurrenceRSVP(invalid) = %#v, want empty", got)
	}

	encoded := EncodeOccurrenceRSVP(map[string]OccurrenceRSVPIntent{
		"2027-04-19T10:00:00-04:00": {Notify: false, Comment: "  Dentist  "},
		"2027-04-12T14:00:00Z":      {Notify: true, Comment: ""},
		"2027-05-02":                {Notify: false, Comment: "PTO"},
		"   ":                       {Notify: true, Comment: "ignored"},
	})
	wantJSON := `{"2027-04-12T14:00:00Z":{"notify":true,"comment":""},"2027-04-19T14:00:00Z":{"notify":false,"comment":"Dentist"},"2027-05-02":{"notify":false,"comment":"PTO"}}`
	if encoded != wantJSON {
		t.Fatalf("EncodeOccurrenceRSVP = %s\nwant %s", encoded, wantJSON)
	}

	decoded := DecodeOccurrenceRSVP(encoded)
	if len(decoded) != 3 {
		t.Fatalf("DecodeOccurrenceRSVP len = %d, want 3: %#v", len(decoded), decoded)
	}
	if got := decoded["2027-04-12T14:00:00Z"]; got != (OccurrenceRSVPIntent{Notify: true, Comment: ""}) {
		t.Fatalf("apr12 = %#v", got)
	}
	if got := decoded["2027-04-19T14:00:00Z"]; got != (OccurrenceRSVPIntent{Notify: false, Comment: "Dentist"}) {
		t.Fatalf("apr19 = %#v", got)
	}
	if got := decoded["2027-05-02"]; got != (OccurrenceRSVPIntent{Notify: false, Comment: "PTO"}) {
		t.Fatalf("may02 = %#v", got)
	}
}

func TestStripWireRSVPPropsAndDuplicate(t *testing.T) {
	t.Parallel()

	longComment := "Long attendee decline explanation that folds cleanly across multiple RFC 5545 content lines for testing"
	raw := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		"BEGIN:VEVENT",
		"UID:wire-rsvp@example.test",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270405T140000Z",
		"DTEND:20270405T150000Z",
		"RRULE:FREQ=WEEKLY;COUNT=4",
		"SUMMARY:Standup",
		"COMMENT:Organizer master agenda",
		`COMMENT;ALTREP="http://example.test/X-OUTPOST-RSVP=1":Organizer link note`,
		"ORGANIZER:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.test",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:wire-rsvp@example.test",
		"RECURRENCE-ID:20270412T140000Z",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270412T140000Z",
		"DTEND:20270412T150000Z",
		"SUMMARY:Standup",
		"COMMENT:Organizer override note",
		"ORGANIZER:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.test",
		"X-OUTPOST-RSVP-NOTIFY:0",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	raw = WithCommentForOccurrence(raw, "2027-04-12T14:00:00Z", longComment)
	raw = WithCommentForOccurrence(raw, "", "Master RSVP note")

	cleaned := StripWireRSVPProps(raw)
	if strings.Contains(cleaned, "COMMENT;X-OUTPOST-RSVP=1:") || strings.Contains(cleaned, "X-OUTPOST-RSVP-NOTIFY") ||
		strings.Contains(cleaned, "Master RSVP note") || strings.Contains(cleaned, "Long attendee decline explanation") {
		t.Fatalf("StripWireRSVPProps left wire-only RSVP lines:\n%s", cleaned)
	}
	if !strings.Contains(cleaned, "COMMENT:Organizer master agenda\r\n") ||
		!strings.Contains(cleaned, "COMMENT:Organizer override note\r\n") ||
		!strings.Contains(cleaned, `COMMENT;ALTREP="http://example.test/X-OUTPOST-RSVP=1":Organizer link note`) {
		t.Fatalf("StripWireRSVPProps damaged organizer comments:\n%s", cleaned)
	}

	dup, err := Duplicate(raw, "dup-uid@example.test")
	if err != nil {
		t.Fatalf("Duplicate: %v", err)
	}
	if strings.Contains(dup.Raw, "COMMENT;X-OUTPOST-RSVP=1:") || strings.Contains(dup.Raw, "X-OUTPOST-RSVP-NOTIFY") ||
		strings.Contains(dup.Raw, "Master RSVP note") || strings.Contains(dup.Raw, "Long attendee decline explanation") {
		t.Fatalf("Duplicate leaked wire-only RSVP lines:\n%s", dup.Raw)
	}
	if dup.UID != "dup-uid@example.test" {
		t.Fatalf("Duplicate UID = %q, want dup-uid@example.test", dup.UID)
	}
	if !strings.Contains(dup.Raw, "COMMENT:Organizer master agenda\r\n") ||
		!strings.Contains(dup.Raw, "COMMENT:Organizer override note\r\n") {
		t.Fatalf("Duplicate dropped organizer comments:\n%s", dup.Raw)
	}
}

func TestPrepareCalDAVPushICalLegacyAndNewRows(t *testing.T) {
	t.Parallel()

	base := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		"BEGIN:VEVENT",
		"UID:legacy-caldav@example.test",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270405T140000Z",
		"DTEND:20270405T150000Z",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"SUMMARY:Sync",
		"ORGANIZER:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.test",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:legacy-caldav@example.test",
		"RECURRENCE-ID:20270412T140000Z",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270412T140000Z",
		"DTEND:20270412T150000Z",
		"SUMMARY:Sync",
		"ORGANIZER:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.test",
		"X-OUTPOST-RSVP-NOTIFY:0",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	// 1. Pre-upgrade row (occurrence_rsvp_json == "{}") with scalar comment and
	//    stray X-OUTPOST-RSVP-NOTIFY strips the internal property and applies
	//    COMMENT;X-OUTPOST-RSVP=1: cleanly.
	prepared := PrepareCalDAVPushICal(base, "2027-04-12T14:00:00Z", "Legacy dentist note", "{}")
	if strings.Contains(prepared, "X-OUTPOST-RSVP-NOTIFY") {
		t.Fatalf("PrepareCalDAVPushICal leaked X-OUTPOST-RSVP-NOTIFY:\n%s", prepared)
	}
	if strings.Count(prepared, "COMMENT;X-OUTPOST-RSVP=1:Legacy dentist note") != 1 {
		t.Fatalf("PrepareCalDAVPushICal missing legacy scalar comment:\n%s", prepared)
	}
	// Running it a second time (simulating a post-upgrade whole-event/scalar row
	// whose comment was already baked in) is strictly idempotent.
	preparedAgain := PrepareCalDAVPushICal(prepared, "2027-04-12T14:00:00Z", "Legacy dentist note", "{}")
	if !SameRemote(prepared, preparedAgain) || strings.Count(preparedAgain, "COMMENT;X-OUTPOST-RSVP=1:Legacy dentist note") != 1 {
		t.Fatalf("PrepareCalDAVPushICal is not idempotent:\n%s", preparedAgain)
	}

	// 2. Post-upgrade row with non-empty occurrence_rsvp_json already carries
	//    baked wire comments; PrepareCalDAVPushICal leaves it untouched.
	occJSON := EncodeOccurrenceRSVP(map[string]OccurrenceRSVPIntent{
		"2027-04-12T14:00:00Z": {Notify: false, Comment: "Baked note"},
	})
	baked := WithCommentForOccurrence(StripWireRSVPProps(base), "2027-04-12T14:00:00Z", "Baked note")
	gotBaked := PrepareCalDAVPushICal(baked, "2027-04-12T14:00:00Z", "Baked note", occJSON)
	if gotBaked != baked {
		t.Fatalf("PrepareCalDAVPushICal modified already-clean post-upgrade payload:\ngot:\n%s\nwant:\n%s", gotBaked, baked)
	}
}
