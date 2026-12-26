package providersync

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
)

const planAccount = "me@example.test"

func planPieces(t *testing.T, resources ...string) []GoogleEvent {
	t.Helper()
	events := make([]GoogleEvent, 0, len(resources))
	for _, resource := range resources {
		var event GoogleEvent
		if err := json.Unmarshal([]byte(resource), &event); err != nil {
			t.Fatal(err)
		}
		events = append(events, event)
	}
	return events
}

const planMaster = `{"id":"series","etag":"\"7\"","status":"confirmed","iCalUID":"series@google.com",
	"summary":"Standup","description":"<b>Agenda</b> in the <a href=\"https://docs.example.test\">doc</a>",
	"start":{"dateTime":"2027-03-01T09:00:00-05:00","timeZone":"America/New_York"},
	"end":{"dateTime":"2027-03-01T09:30:00-05:00","timeZone":"America/New_York"},
	"recurrence":["RRULE:FREQ=DAILY;COUNT=10"],
	"attendees":[
		{"email":"me@example.test","self":true,"responseStatus":"needsAction"},
		{"email":"ann@example.test","responseStatus":"accepted","comment":"see you"}
	],
	"reminders":{"useDefault":true},"extendedProperties":{"private":{"app":"kept"}}}`

const planOverride = `{"id":"series_20270303T140000Z","etag":"\"8\"","status":"confirmed","iCalUID":"series@google.com",
	"recurringEventId":"series","originalStartTime":{"dateTime":"2027-03-03T09:00:00-05:00","timeZone":"America/New_York"},
	"summary":"Standup (moved)",
	"start":{"dateTime":"2027-03-03T11:00:00-05:00","timeZone":"America/New_York"},
	"end":{"dateTime":"2027-03-03T11:30:00-05:00","timeZone":"America/New_York"},
	"attendees":[{"email":"me@example.test","self":true,"responseStatus":"needsAction"},{"email":"ann@example.test","responseStatus":"accepted"}],
	"reminders":{"useDefault":true}}`

func planBase(t *testing.T, pieces []GoogleEvent, href string) string {
	t.Helper()
	object := GoogleObjectFor(pieces, href, []GoogleReminder{{Method: "popup", Minutes: 10}}, planAccount)
	if object == nil {
		t.Fatalf("no object %s", href)
	}
	return object.Data
}

func plan(t *testing.T, pieces []GoogleEvent, href, local string) []GoogleStep {
	t.Helper()
	steps, err := PlanGoogleWrite(pieces, href, local, false, []GoogleReminder{{Method: "popup", Minutes: 10}}, planAccount)
	if err != nil {
		t.Fatal(err)
	}
	return steps
}

func TestPlanGoogleWriteUnchanged(t *testing.T) {
	pieces := planPieces(t, planMaster, planOverride)
	if steps := plan(t, pieces, "series@google.com", planBase(t, pieces, "series@google.com")); len(steps) != 0 {
		t.Fatalf("unchanged object planned %+v", steps)
	}
}

func TestPlanGoogleWritePatchesOnlyChangedFields(t *testing.T) {
	pieces := planPieces(t, planMaster)
	local := planBase(t, pieces, "series@google.com")
	local = strings.Replace(local, "SUMMARY:Standup", "SUMMARY:Daily standup", 1)
	local = strings.Replace(local, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:ann@example.test\r\n",
		"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:ann@example.test\r\nATTENDEE:mailto:bo@example.test\r\n", 1)
	local = strings.Replace(local, "PARTSTAT=NEEDS-ACTION:mailto:me@example.test", "PARTSTAT=ACCEPTED:mailto:me@example.test", 1)
	steps := plan(t, pieces, "series@google.com", local)
	if len(steps) != 1 || steps[0].Op != GooglePatch || steps[0].EventID != "series" || steps[0].ETag != `"7"` {
		t.Fatalf("steps = %+v", steps)
	}
	body := steps[0].Body
	for _, key := range []string{"description", "start", "end", "reminders", "recurrence", "extendedProperties", "location"} {
		if _, sent := body[key]; sent {
			t.Fatalf("unchanged %s was sent: %+v", key, body)
		}
	}
	if body["summary"] != "Daily standup" {
		t.Fatalf("summary = %v", body["summary"])
	}
	attendees, _ := json.Marshal(body["attendees"])
	want := `[{"email":"me@example.test","responseStatus":"accepted","self":true},{"comment":"see you","email":"ann@example.test","responseStatus":"accepted"},{"email":"bo@example.test"}]`
	if string(attendees) != want {
		t.Fatalf("attendees = %s, want %s", attendees, want)
	}
}

func TestPlanGoogleWriteOccurrences(t *testing.T) {
	pieces := planPieces(t, planMaster, planOverride)
	base := planBase(t, pieces, "series@google.com")
	// Cancel the moved occurrence and move another one.
	local := strings.Replace(base, "RRULE:FREQ=DAILY;COUNT=10\r\n", "RRULE:FREQ=DAILY;COUNT=10\r\nEXDATE;TZID=America/New_York:20270303T090000\r\n", 1)
	local = strings.Replace(local, "END:VCALENDAR", "BEGIN:VEVENT\r\nUID:series@google.com\r\nDTSTAMP:20270101T000000Z\r\n"+
		"RECURRENCE-ID;TZID=America/New_York:20270305T090000\r\nDTSTART;TZID=America/New_York:20270305T100000\r\n"+
		"DTEND;TZID=America/New_York:20270305T103000\r\nSUMMARY:Standup\r\nEND:VEVENT\r\nEND:VCALENDAR", 1)
	steps := plan(t, pieces, "series@google.com", local)
	if len(steps) != 2 {
		t.Fatalf("steps = %+v", steps)
	}
	if steps[0].Op != GoogleDelete || steps[0].EventID != "series_20270303T140000Z" || steps[0].ETag != `"8"` {
		t.Fatalf("cancel = %+v", steps[0])
	}
	moved := steps[1]
	if moved.Op != GooglePatch || moved.EventID != "" || moved.Series != "series" || moved.Original.DateTime != "2027-03-05T09:00:00-05:00" {
		t.Fatalf("move = %+v", moved)
	}
	if start, _ := json.Marshal(moved.Body["start"]); string(start) != `{"dateTime":"2027-03-05T10:00:00-05:00","timeZone":"America/New_York"}` {
		t.Fatalf("move start = %s", start)
	}
	if _, sent := moved.Body["summary"]; sent {
		t.Fatalf("the series summary was sent again: %+v", moved.Body)
	}

	// Dropping a moved occurrence without cancelling it cannot be expressed.
	dropped := base[:strings.LastIndex(base, "BEGIN:VEVENT")] + "END:VCALENDAR\r\n"
	_, err := PlanGoogleWrite(pieces, "series@google.com", dropped, false, nil, planAccount)
	var rejected RejectedError
	if !errors.As(err, &rejected) {
		t.Fatalf("dropped override err = %v", err)
	}
}

func TestPlanGoogleWriteInsertAndDelete(t *testing.T) {
	local := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:new@outpost.test\r\nDTSTAMP:20270101T000000Z\r\n" +
		"DTSTART;VALUE=DATE:20270310\r\nRRULE:FREQ=WEEKLY;COUNT=3\r\nSUMMARY:Retro\r\nURL:https://meet.example.test\r\n" +
		"ATTENDEE;ROLE=OPT-PARTICIPANT:mailto:ann@example.test\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	steps := plan(t, nil, "new@outpost.test", local)
	if len(steps) != 1 || steps[0].Op != GoogleInsert {
		t.Fatalf("steps = %+v", steps)
	}
	body, _ := json.Marshal(steps[0].Body)
	want := `{"attendees":[{"email":"ann@example.test","optional":true}],"end":{"date":"2027-03-11"},"iCalUID":"new@outpost.test",` +
		`"recurrence":["RRULE:FREQ=WEEKLY;COUNT=3"],"reminders":{"overrides":[{"method":"popup","minutes":15}],"useDefault":false},` +
		`"start":{"date":"2027-03-10"},"summary":"Retro"}`
	if string(body) != want {
		t.Fatalf("insert = %s\nwant      %s", body, want)
	}

	pieces := planPieces(t, planMaster, planOverride)
	deleting, err := PlanGoogleWrite(pieces, "series@google.com", "", true, nil, planAccount)
	if err != nil || len(deleting) != 1 || deleting[0].Op != GoogleDelete || deleting[0].EventID != "series" || deleting[0].ETag != `"7"` {
		t.Fatalf("delete = %+v, %v", deleting, err)
	}
	gone, err := PlanGoogleWrite(nil, "series@google.com", "", true, nil, planAccount)
	if err != nil || len(gone) != 0 {
		t.Fatalf("delete of a missing event = %+v, %v", gone, err)
	}
}

func TestGoogleEventDataKeepsUnknownFields(t *testing.T) {
	event := planPieces(t, planMaster)[0]
	event.ICalUID = "other@google.com"
	data, err := event.Data()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"extendedProperties":{"private":{"app":"kept"}}`) || !strings.Contains(string(data), `"iCalUID":"other@google.com"`) {
		t.Fatalf("data = %s", data)
	}
}

func TestPlanGoogleWriteGuestOnlyOccurrenceRSVP(t *testing.T) {
	t.Parallel()
	pieces := planPieces(t, planMaster, planOverride)
	base := planBase(t, pieces, "series@google.com")

	// 1. Guest responds to an unmodified occurrence: materialized RECURRENCE-ID
	// override changes only the guest's PARTSTAT, so Google receives ONLY
	// attendees (omitting start/end and organizer-only fields).
	answered, err := calendar.RespondOccurrence(base, planAccount, "2027-03-05T14:00:00Z", calendar.ParticipationDeclined)
	if err != nil {
		t.Fatalf("RespondOccurrence(unmodified): %v", err)
	}
	steps := plan(t, pieces, "series@google.com", answered.Raw)
	if len(steps) != 1 {
		t.Fatalf("steps = %+v, want 1 patch step", steps)
	}
	step := steps[0]
	if step.Op != GooglePatch || step.EventID != "" || step.Series != "series" ||
		step.Original == nil || step.Original.DateTime != "2027-03-05T09:00:00-05:00" {
		t.Fatalf("guest occurrence RSVP step = %+v", step)
	}
	if len(step.Body) != 1 || step.Body["attendees"] == nil {
		t.Fatalf("guest-only occurrence PATCH must send only attendees, got %+v", step.Body)
	}
	for _, forbidden := range []string{"start", "end", "summary", "description", "location", "reminders", "transparency", "status", "visibility"} {
		if _, sent := step.Body[forbidden]; sent {
			t.Fatalf("guest-only occurrence PATCH must omit %s: %+v", forbidden, step.Body)
		}
	}
	attendeesJSON, _ := json.Marshal(step.Body["attendees"])
	wantAttendees := `[{"email":"me@example.test","responseStatus":"declined","self":true},{"comment":"see you","email":"ann@example.test","responseStatus":"accepted"}]`
	if string(attendeesJSON) != wantAttendees {
		t.Fatalf("attendees = %s, want %s", attendeesJSON, wantAttendees)
	}

	// 2. Guest responds to an already-existing moved override: also sends ONLY attendees.
	movedAnswered, err := calendar.RespondOccurrence(base, planAccount, "2027-03-03T14:00:00Z", calendar.ParticipationTentative)
	if err != nil {
		t.Fatalf("RespondOccurrence(existing override): %v", err)
	}
	steps = plan(t, pieces, "series@google.com", movedAnswered.Raw)
	if len(steps) != 1 || steps[0].Op != GooglePatch || steps[0].EventID != "series_20270303T140000Z" || steps[0].ETag != `"8"` {
		t.Fatalf("existing override RSVP step = %+v", steps)
	}
	if len(steps[0].Body) != 1 || steps[0].Body["attendees"] == nil {
		t.Fatalf("existing override guest-only PATCH must send only attendees, got %+v", steps[0].Body)
	}
}

func TestPlanGoogleWriteDeclineCommentAndUpdates(t *testing.T) {
	t.Parallel()
	pieces := planPieces(t, planMaster, planOverride)
	base := planBase(t, pieces, "series@google.com")

	// Whole-series decline with comment sets self attendee's responseStatus=declined
	// and comment on master and override, leaving other attendees' fields untouched.
	declined, err := calendar.Respond(base, planAccount, calendar.ParticipationDeclined)
	if err != nil {
		t.Fatalf("Respond(declined): %v", err)
	}
	steps, err := PlanGoogleWriteWithOptions(pieces, "series@google.com", declined.Raw, false,
		[]GoogleReminder{{Method: "popup", Minutes: 10}}, planAccount, GoogleWriteOptions{
			AttendeeComment: "Conflict with dentist",
		})
	if err != nil || len(steps) != 2 || steps[0].Op != GooglePatch || steps[1].Op != GooglePatch {
		t.Fatalf("steps = %+v, err = %v", steps, err)
	}
	if len(steps[0].Body) != 1 || steps[0].Body["attendees"] == nil {
		t.Fatalf("decline PATCH must send only attendees, got %+v", steps[0].Body)
	}
	attendeesJSON, _ := json.Marshal(steps[0].Body["attendees"])
	want := `[{"comment":"Conflict with dentist","email":"me@example.test","responseStatus":"declined","self":true},{"comment":"see you","email":"ann@example.test","responseStatus":"accepted"}]`
	if string(attendeesJSON) != want {
		t.Fatalf("attendees = %s, want %s", attendeesJSON, want)
	}

	// Single-occurrence decline with comment sends only attendees with self comment
	// on that occurrence alone (does NOT touch master).
	occDeclined, err := calendar.RespondOccurrence(base, planAccount, "2027-03-05T14:00:00Z", calendar.ParticipationDeclined)
	if err != nil {
		t.Fatalf("RespondOccurrence(declined): %v", err)
	}
	occSteps, err := PlanGoogleWriteWithOptions(pieces, "series@google.com", occDeclined.Raw, false,
		[]GoogleReminder{{Method: "popup", Minutes: 10}}, planAccount, GoogleWriteOptions{
			AttendeeComment: "Skipping Friday",
		})
	if err != nil || len(occSteps) != 1 || occSteps[0].Op != GooglePatch {
		t.Fatalf("occSteps = %+v, err = %v", occSteps, err)
	}
	if len(occSteps[0].Body) != 1 || occSteps[0].Body["attendees"] == nil {
		t.Fatalf("occ decline PATCH must send only attendees, got %+v", occSteps[0].Body)
	}
	occJSON, _ := json.Marshal(occSteps[0].Body["attendees"])
	wantOcc := `[{"comment":"Skipping Friday","email":"me@example.test","responseStatus":"declined","self":true},{"comment":"see you","email":"ann@example.test","responseStatus":"accepted"}]`
	if string(occJSON) != wantOcc {
		t.Fatalf("occ attendees = %s, want %s", occJSON, wantOcc)
	}

	// Re-planning against a remote piece that already has responseStatus=declined
	// and the same comment yields 0 steps (idempotent lost-reply check); a new
	// comment yields a PATCH updating the comment.
	alreadyDeclinedMaster := strings.Replace(planMaster, `"self":true,"responseStatus":"needsAction"`, `"self":true,"responseStatus":"declined","comment":"Conflict with dentist"`, 1)
	alreadyDeclinedOverride := strings.Replace(planOverride, `"self":true,"responseStatus":"needsAction"`, `"self":true,"responseStatus":"declined","comment":"Conflict with dentist"`, 1)
	alreadyPieces := planPieces(t, alreadyDeclinedMaster, alreadyDeclinedOverride)
	noopSteps, err := PlanGoogleWriteWithOptions(alreadyPieces, "series@google.com", declined.Raw, false,
		[]GoogleReminder{{Method: "popup", Minutes: 10}}, planAccount, GoogleWriteOptions{
			AttendeeComment: "Conflict with dentist",
		})
	if err != nil || len(noopSteps) != 0 {
		t.Fatalf("expected 0 steps when Google already has decline+comment, got %+v err=%v", noopSteps, err)
	}
	newCommentSteps, err := PlanGoogleWriteWithOptions(alreadyPieces, "series@google.com", declined.Raw, false,
		[]GoogleReminder{{Method: "popup", Minutes: 10}}, planAccount, GoogleWriteOptions{
			AttendeeComment: "Updated reason",
		})
	if err != nil || len(newCommentSteps) != 2 {
		t.Fatalf("expected 2 steps when comment changed on master+override, got %+v err=%v", newCommentSteps, err)
	}

	// Accepting later without a comment clears the prior self decline comment.
	accepted, err := calendar.Respond(base, planAccount, calendar.ParticipationAccepted)
	if err != nil {
		t.Fatalf("Respond(accepted): %v", err)
	}
	acceptSteps, err := PlanGoogleWriteWithOptions(alreadyPieces, "series@google.com", accepted.Raw, false,
		[]GoogleReminder{{Method: "popup", Minutes: 10}}, planAccount, GoogleWriteOptions{})
	if err != nil || len(acceptSteps) != 2 {
		t.Fatalf("acceptSteps = %+v, err = %v", acceptSteps, err)
	}
	acceptJSON, _ := json.Marshal(acceptSteps[0].Body["attendees"])
	wantAccept := `[{"email":"me@example.test","responseStatus":"accepted","self":true},{"comment":"see you","email":"ann@example.test","responseStatus":"accepted"}]`
	if string(acceptJSON) != wantAccept {
		t.Fatalf("accept attendees = %s, want %s", acceptJSON, wantAccept)
	}

	// Re-declining an already-declined single occurrence with a NEW comment and
	// explicit RecurrenceID patches ONLY that occurrence (never master or siblings).
	reDeclineSteps, err := PlanGoogleWriteWithOptions(alreadyPieces, "series@google.com", declined.Raw, false,
		[]GoogleReminder{{Method: "popup", Minutes: 10}}, planAccount, GoogleWriteOptions{
			AttendeeComment: "Changed note for moved day",
			RecurrenceID:    "2027-03-03T14:00:00Z",
		})
	if err != nil || len(reDeclineSteps) != 1 || reDeclineSteps[0].Op != GooglePatch || reDeclineSteps[0].EventID != "series_20270303T140000Z" {
		t.Fatalf("reDeclineSteps = %+v, err = %v", reDeclineSteps, err)
	}
	reDeclineJSON, _ := json.Marshal(reDeclineSteps[0].Body["attendees"])
	if !strings.Contains(string(reDeclineJSON), `"comment":"Changed note for moved day"`) {
		t.Fatalf("re-declined occurrence missing updated comment: %s", reDeclineJSON)
	}
}
