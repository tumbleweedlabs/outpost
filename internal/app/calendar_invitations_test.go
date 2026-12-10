package app_test

import (
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
)

// waitSends reads the stream until n more send jobs succeed.
func waitSends(t *testing.T, stream *mailSSEStream, n int) {
	t.Helper()
	for n > 0 {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for %d more sends: %v", n, t.Context().Err())
		case err := <-stream.errCh:
			t.Fatalf("SSE stream error waiting for sends: %v", err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatalf("SSE stream closed waiting for %d more sends", n)
			}
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var ev sse.JobUpdatedEvent
			if json.Unmarshal([]byte(frame.Data), &ev) != nil || ev.Kind != mail.KindSendMessage {
				continue
			}
			switch ev.Status {
			case "succeeded":
				n--
			case "failed", "cancelled":
				t.Fatalf("send job %s finished with status %q (err=%s)", ev.JobID, ev.Status, jobError(ev.LastError))
			}
		}
	}
}

func eventWithInvitations(path, identityID string) string {
	if identityID == "" {
		return path
	}
	return path + "?send_invitations_from=" + url.QueryEscape(identityID)
}

// sentTo finds the one sent message whose calendar part has the method and
// whose envelope goes to exactly the given addresses.
func sentTo(t *testing.T, sent []fakemail.SMTPMessage, method string, to ...string) (fakemail.SMTPMessage, string) {
	t.Helper()
	for _, m := range sent {
		part, ct := sentCalendarPart(t, m.Data)
		got := slices.Clone(m.To)
		slices.Sort(got)
		want := slices.Clone(to)
		slices.Sort(want)
		if strings.Contains(ct, "method="+method) && slices.Equal(got, want) {
			return m, part
		}
	}
	t.Fatalf("no %s to %v among %d sent messages", method, to, len(sent))
	return fakemail.SMTPMessage{}, ""
}

var uidLine = regexp.MustCompile(`(?m)^UID:(.+)\r$`)

// TestCalendarInvitationsByEmailHTTP organizes an event on a local
// Calendar: new attendees get an invitation, a change that matters bumps
// SEQUENCE and updates the others, removed attendees and a deleted event get
// a cancellation, all from the Sending Identity the User picked. Saving
// without that pick emails nobody, and a retried create sends nothing twice.
func TestCalendarInvitationsByEmailHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	// An Undo Send delay holds drafts, never Calendar's messages.
	f.setUndoDelay(t, 30)
	cal := createCalendarHTTP(t, f.isolationFixture)
	events := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "events@example.test", "display_name": "Alice's Events",
	}, http.StatusCreated, "")

	// A sending address from no account of the Workspace saves nothing.
	summary, start, end, zone, room := "Planning", "2026-12-10T10:00:00", "2026-12-10T11:00:00", "Europe/Oslo", "Room 4"
	fields := map[string]any{"calendar_id": cal.ID, "summary": summary, "start": start, "end": end, "timezone": zone,
		"location": room, "attendees": []string{"bob@example.org", "cy@example.org"}}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, "sid_00000000000000000000000000"), fields, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_sender")

	// Create and invite, from the chosen identity. A retry with the same
	// Idempotency-Key replays the answer and queues nothing more.
	key := "6f1d8f40-3c55-4a43-9d32-1f9a2b7c0e11"
	created := createCalendarEventHTTP(t, f.isolationFixture, fields, key)
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = key
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, events.ID), fields, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	if n := countOutbox(t, f.isolationFixture); n != 0 {
		t.Fatalf("a replayed create queued %d messages, want 0: the first create had no send", n)
	}
	getCalendarEventDoc(t, f.isolationFixture, created.ID, http.StatusOK)

	key = "6f1d8f40-3c55-4a43-9d32-1f9a2b7c0e12"
	headers["Idempotency-Key"] = key
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, events.ID), fields, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	event := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, events.ID), fields, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	// The send's Sent-copy sync settles before the replies arrive.
	waitSendAndFollowupSync(t, f.stream)
	if n := countOutbox(t, f.isolationFixture); n != 1 {
		t.Fatalf("Outbox holds %d entries after a retried create, want 1", n)
	}
	sent := f.fake.SMTPMessages()
	if len(sent) != 1 || sent[0].From != "events@example.test" {
		t.Fatalf("SMTP got %+v, want one invitation from events@example.test", sent)
	}
	_, invite := sentTo(t, sent, "REQUEST", "bob@example.org", "cy@example.org")
	if !strings.Contains(string(sent[0].Data), "Subject: Invitation: Planning") || !strings.Contains(string(sent[0].Data), `From: "Alice's Events" <events@example.test>`) {
		t.Fatalf("the invitation's headers:\n%s", sent[0].Data)
	}
	assertICal(t, "the invitation", invite, "METHOD:REQUEST", "SUMMARY:Planning", "LOCATION:Room 4",
		"ORGANIZER;CN=Alice's Events:mailto:events@example.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.org")
	if strings.Contains(invite, "X-OUTPOST") {
		t.Fatalf("Outpost's private marks were mailed:\n%s", invite)
	}
	uid := uidLine.FindStringSubmatch(invite)
	if uid == nil {
		t.Fatalf("the invitation has no UID:\n%s", invite)
	}

	// Bob's answer reaches the identity's address and applies to the event.
	// An older answer at the same SEQUENCE can't undo it.
	reply := func(stamp, partstat string) string {
		return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:" + uid[1] +
			"\r\nDTSTAMP:" + stamp + "\r\nSEQUENCE:0\r\nDTSTART:20261210T090000Z\r\nORGANIZER:mailto:events@example.test\r\n" +
			"ATTENDEE;PARTSTAT=" + partstat + ";CN=Bob:mailto:bob@example.org\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	}
	acceptID := f.deliverInvitation(t, "Bob <bob@example.org>", "Accepted: Planning", "accept-1@example.org", "REPLY", reply("20301201T090000Z", "ACCEPTED"))
	declineID := f.deliverInvitation(t, "Bob <bob@example.org>", "Declined: Planning", "decline-1@example.org", "REPLY", reply("20301130T090000Z", "DECLINED"))
	if v := getMailInvitation(t, f.isolationFixture, acceptID); !v.CanApply || v.Saved == nil || v.Saved.EventID != event.ID {
		t.Fatalf("Bob's acceptance = %+v", v)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(acceptID)+"/apply", nil, http.StatusOK, "")
	if v := getMailInvitation(t, f.isolationFixture, declineID); v.CanApply {
		t.Fatalf("an older decline would undo Bob's acceptance: %+v", v)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(declineID)+"/apply", nil, http.StatusConflict, "nothing_to_apply")
	event = getCalendarEventDoc(t, f.isolationFixture, event.ID, http.StatusOK)

	// A new note is no news to attendees: saved, nothing sent.
	edit := func(event httpapi.CalendarEventDocument, identityID string, patch map[string]any, status int, code string) httpapi.CalendarEventDocument {
		t.Helper()
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = event.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, eventWithInvitations(calendarEventsPath+"/"+event.ID, identityID), patch, f.aliceCookie, h)
		assertAccountStatus(t, resp, body, status, code)
		if status != http.StatusOK {
			return event
		}
		return decodeIsolation[httpapi.CalendarEventDocument](t, body)
	}
	event = edit(event, events.ID, map[string]any{"description": "Bring the slides"}, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 1 {
		t.Fatalf("a note queued %d more messages", n-1)
	}

	// Move the room, swap Cy for Dan: Dan is invited, Bob is updated at
	// SEQUENCE 1 and keeps his answer, Cy's invitation is cancelled.
	event = edit(event, events.ID, map[string]any{"location": "Room 9", "attendees": []string{"bob@example.org", "dan@example.org"}}, http.StatusOK, "")
	waitSends(t, f.stream, 3)
	sent = f.fake.SMTPMessages()[1:]
	_, invited := sentTo(t, sent, "REQUEST", "dan@example.org")
	assertICal(t, "Dan's invitation", invited, "SEQUENCE:1", "LOCATION:Room 9", "ORGANIZER;CN=Alice's Events:mailto:events@example.test")
	updated, update := sentTo(t, sent, "REQUEST", "bob@example.org")
	assertICal(t, "Bob's update", update, "SEQUENCE:1", "LOCATION:Room 9", "ATTENDEE;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:bob@example.org")
	if !strings.Contains(string(updated.Data), "Subject: Updated invitation: Planning") || strings.Contains(update, "X-OUTPOST") {
		t.Fatalf("Bob's update:\n%s", updated.Data)
	}
	cancelled, cancel := sentTo(t, sent, "CANCEL", "cy@example.org")
	assertICal(t, "Cy's cancellation", cancel, "METHOD:CANCEL", "SEQUENCE:1", "ATTENDEE:mailto:cy@example.org")
	// Taking Cy off the list doesn't call the event off for everyone.
	if cancelled.From != "events@example.test" || strings.Contains(cancel, "bob@example.org") || strings.Contains(cancel, "STATUS:CANCELLED") {
		t.Fatalf("Cy's cancellation:\n%s", cancelled.Data)
	}

	// Don't send: the change is saved and versioned, nobody is emailed.
	later, laterEnd := "2026-12-10T14:00:00", "2026-12-10T15:00:00"
	event = edit(event, "", map[string]any{"start": later, "end": laterEnd}, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 4 {
		t.Fatalf("a save without sending queued %d more messages", n-4)
	}
	if !strings.Contains(event.ICalendar, "SEQUENCE:2") {
		t.Fatalf("the unsent change was not versioned:\n%s", event.ICalendar)
	}

	// Calendar's messages can't go back to a draft.
	outbox := calendarOutbox(t, f)
	for _, o := range outbox {
		if !o.Calendar {
			t.Fatalf("a Calendar message is not marked as one: %+v", o)
		}
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+outbox[0].ID+"/undo", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "calendar_message")

	// Delete: everyone still invited gets a cancellation at a new SEQUENCE.
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = event.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, eventWithInvitations(calendarEventsPath+"/"+event.ID, events.ID), nil, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	waitSends(t, f.stream, 1)
	_, gone := sentTo(t, f.fake.SMTPMessages()[4:], "CANCEL", "bob@example.org", "dan@example.org")
	assertICal(t, "the cancellation", gone, "METHOD:CANCEL", "SEQUENCE:3", "STATUS:CANCELLED")
	getCalendarEventDoc(t, f.isolationFixture, event.ID, http.StatusNotFound)
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, eventWithInvitations(calendarEventsPath+"/"+event.ID, events.ID), nil, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "")
	if n := len(f.fake.SMTPMessages()); n != 5 {
		t.Fatalf("SMTP got %d messages, want 5", n)
	}

	// Someone else's event can't be sent from here.
	foreign := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:theirs@example.org\r\nDTSTAMP:20261101T000000Z\r\n" +
		"DTSTART:20261211T090000Z\r\nSUMMARY:Theirs\r\nORGANIZER:mailto:eve@example.org\r\nATTENDEE:mailto:alice@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	theirs := createCalendarEventHTTP(t, f.isolationFixture, map[string]any{"calendar_id": cal.ID, "icalendar": foreign}, "")
	edit(theirs, events.ID, map[string]any{"location": "Here"}, http.StatusConflict, "cannot_send_invitations")
}

// calendarOutbox reads every Outbox entry, sent ones included, through the
// API.
func calendarOutbox(t *testing.T, f composeFixture) []mail.MailOutboxResource {
	t.Helper()
	rows, err := f.ti.DB.Reader().QueryContext(t.Context(), `SELECT id FROM mail_outbox ORDER BY created_at, id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []mail.MailOutboxResource
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		out = append(out, f.outbox(t, id))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// TestCalendarInvitationsOnSyncedCalendarHTTP keeps a synced Calendar's
// attendees to its provider, and saves events with attendees quietly when
// no Mail Account can send.
func TestCalendarInvitationsOnSyncedCalendarHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	tw := connectTwoWay(t, f)
	local := createCalendarHTTP(t, f.isolationFixture)
	fields := func(calendarID string) map[string]any {
		return map[string]any{"calendar_id": calendarID, "summary": "Review", "start": "2027-03-15T10:00:00", "end": "2027-03-15T11:00:00",
			"timezone": "Europe/Oslo", "attendees": []string{"bob@example.org"}}
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, "sid_00000000000000000000000000"), fields(tw.cal.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "cannot_send_invitations")
	synced := createCalendarEventHTTP(t, f.isolationFixture, fields(tw.cal.ID), "")
	// Editing, moving to a local Calendar or deleting it can't email them
	// either.
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = synced.ETag
	syncedPath := eventWithInvitations(calendarEventsPath+"/"+synced.ID, "sid_00000000000000000000000000")
	for _, patch := range []map[string]any{{"location": "Room 2"}, {"calendar_id": local.ID, "location": "Room 2"}} {
		resp, body = doJSONReq(t, f.ti, http.MethodPatch, syncedPath, patch, f.aliceCookie, h)
		assertAccountStatus(t, resp, body, http.StatusConflict, "cannot_send_invitations")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, syncedPath, nil, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusConflict, "cannot_send_invitations")
	// No Mail Account: the event saves and nobody is emailed.
	saved := createCalendarEventHTTP(t, f.isolationFixture, fields(local.ID), "")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, "sid_00000000000000000000000000"), fields(local.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_sender")
	tw.awaitIdle(t)
	if n := countOutbox(t, f.isolationFixture); n != 0 {
		t.Fatalf("Outbox holds %d entries, want none", n)
	}
	if !strings.Contains(saved.ICalendar, "ATTENDEE") {
		t.Fatalf("the attendee was not saved:\n%s", saved.ICalendar)
	}
}

// TestCalendarInvitationsGoOnlyToWhoTheUserSawHTTP emails only the
// attendees the User was shown, though a series update concerns everyone on
// any occurrence, and only from the address that first invited them.
func TestCalendarInvitationsGoOnlyToWhoTheUserSawHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)
	events := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "events@example.test", "display_name": "Alice's Events",
	}, http.StatusCreated, "")
	other := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "other@example.test", "display_name": "Alice",
	}, http.StatusCreated, "")
	resp, body := doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, events.ID), map[string]any{
		"calendar_id": cal.ID, "summary": "Standup", "start": "2027-03-01T09:00", "end": "2027-03-01T09:15",
		"timezone": "America/New_York", "recurrence": map[string]any{"frequency": "daily", "count": 3},
		"attendees": []string{"bob@example.org"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	event := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	waitSends(t, f.stream, 1)

	// Cy joins one morning only, saved without emailing anyone.
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = event.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(event.ID, "occurrence", "2027-03-02T14:00:00Z"),
		map[string]any{"attendees": []string{"bob@example.org", "cy@example.org"}}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	event = readScopedEvent(t, f.isolationFixture, event.ID)

	// A new title for the series concerns Cy too, but the User was shown
	// only Bob, so only Bob is emailed.
	series := func(identityID string) string {
		query := url.Values{"scope": {"series"}, "send_invitations_from": {identityID}, "send_invitations_to": {"bob@example.org"}}
		return calendarEventsPath + "/" + event.ID + "?" + query.Encode()
	}
	h["If-Match"] = event.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, series(other.ID), map[string]any{"summary": "Daily standup"}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "organizer_mismatch")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, series(events.ID), map[string]any{"summary": "Daily standup"}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitSends(t, f.stream, 1)
	sent := f.fake.SMTPMessages()
	if len(sent) != 2 {
		t.Fatalf("SMTP got %d messages, want an invitation and one update", len(sent))
	}
	_, update := sentTo(t, sent[1:], "REQUEST", "bob@example.org")
	assertICal(t, "Bob's update", update, "SUMMARY:Daily standup", "ORGANIZER;CN=Alice's Events:mailto:events@example.test")
}

// TestCalendarInvitationsSingleOccurrenceRSVPHTTP answers one date of a
// recurring local email invitation, checks per-occurrence participation and
// attendee_statuses across GET /events/{id}, GET /occurrences, and the queued
// RFC 5546 single-occurrence METHOD:REPLY, then confirms a subsequent whole-
// series answer updates both the master and the overridden date.
func TestCalendarInvitationsSingleOccurrenceRSVPHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	recurringInvite := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VTIMEZONE",
		"TZID:America/New_York",
		"BEGIN:STANDARD",
		"DTSTART:20261101T020000",
		"TZOFFSETFROM:-0400",
		"TZOFFSETTO:-0500",
		"END:STANDARD",
		"BEGIN:DAYLIGHT",
		"DTSTART:20270314T020000",
		"TZOFFSETFROM:-0500",
		"TZOFFSETTO:-0400",
		"END:DAYLIGHT",
		"END:VTIMEZONE",
		"BEGIN:VEVENT",
		"UID:weekly-sync-occ@example.org",
		"DTSTAMP:20261120T120000Z",
		"SEQUENCE:0",
		"DTSTART;TZID=America/New_York:20270301T090000",
		"DTEND;TZID=America/New_York:20270301T093000",
		"RRULE:FREQ=DAILY;COUNT=4",
		"SUMMARY:Morning sync",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.org",
		"ATTENDEE;CN=Ada Organizer;ROLE=CHAIR;PARTSTAT=ACCEPTED:mailto:ada@example.org",
		"ATTENDEE;CN=Alice;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;ROLE=OPT-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:bob@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")

	msgID := f.deliverInvitation(t, "Ada Organizer <ada@example.org>", "Invitation: Morning sync", "weekly-sync-occ@example.org", "REQUEST", recurringInvite)
	answered := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msgID)+"/response", map[string]any{
		"status": "accepted", "calendar_id": cal.ID,
	}, http.StatusOK, "")
	if answered == nil || answered.Saved == nil || answered.Status != "accepted" {
		t.Fatalf("series accept = %+v", answered)
	}
	waitSendAndFollowupSync(t, f.stream)
	eventID := answered.Saved.EventID

	listOccurrences := func() []httpapi.CalendarEventResource {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet,
			"/api/v1/calendar/occurrences?start=2027-03-01&end=2027-03-06&timezone=America/New_York",
			nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[httpapi.CalendarOccurrencePage](t, body).Items
	}

	// All four occurrences start accepted.
	items := listOccurrences()
	if len(items) != 4 {
		t.Fatalf("occurrences = %d, want 4", len(items))
	}
	for _, item := range items {
		if item.Participation != "accepted" {
			t.Fatalf("occurrence %s participation = %q, want accepted", item.RecurrenceID, item.Participation)
		}
	}

	// Decline only the March 3 occurrence.
	doc := readScopedEvent(t, f.isolationFixture, eventID)
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = doc.ETag
	mar3 := "2027-03-03T14:00:00Z"
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+eventID+"/response", map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": mar3,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	declinedDoc := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if declinedDoc.Participation != "declined" {
		t.Fatalf("response participation = %q, want declined", declinedDoc.Participation)
	}
	if len(declinedDoc.AttendeeStatuses) != 3 || declinedDoc.AttendeeStatuses[1].Status != "declined" {
		t.Fatalf("response attendee_statuses = %+v", declinedDoc.AttendeeStatuses)
	}
	waitSendAndFollowupSync(t, f.stream)

	// Verify the emailed single-occurrence METHOD:REPLY preserves TZID and VTIMEZONE.
	sent := f.fake.SMTPMessages()
	if len(sent) != 2 {
		t.Fatalf("SMTP got %d messages, want 2 (series accept + occurrence decline)", len(sent))
	}
	_, occReply := sentTo(t, sent[1:], "REPLY", "ada@example.org")
	assertICal(t, "occurrence reply", occReply,
		"METHOD:REPLY",
		"BEGIN:VTIMEZONE",
		"TZID:America/New_York",
		"RECURRENCE-ID;TZID=America/New_York:20270303T090000",
		"DTSTART;TZID=America/New_York:20270303T090000",
		"DTEND;TZID=America/New_York:20270303T093000",
		"ATTENDEE;CN=Alice;PARTSTAT=DECLINED:mailto:alice@example.test",
	)
	if strings.Contains(occReply, "X-OUTPOST") {
		t.Fatalf("occurrence reply leaked private params:\n%s", occReply)
	}

	// GET /events/{id} without recurrence_id stays accepted; with ?recurrence_id=mar3 is declined.
	masterDoc := readScopedEvent(t, f.isolationFixture, eventID)
	if masterDoc.Participation != "accepted" || len(masterDoc.AttendeeStatuses) != 3 || masterDoc.AttendeeStatuses[1].Status != "accepted" {
		t.Fatalf("master doc after occurrence decline = participation:%q statuses:%+v", masterDoc.Participation, masterDoc.AttendeeStatuses)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet,
		calendarEventsPath+"/"+eventID+"?recurrence_id="+url.QueryEscape(mar3),
		nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	occDoc := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if occDoc.Participation != "declined" || len(occDoc.AttendeeStatuses) != 3 || occDoc.AttendeeStatuses[1].Status != "declined" {
		t.Fatalf("occurrence doc = participation:%q statuses:%+v", occDoc.Participation, occDoc.AttendeeStatuses)
	}

	// GET /occurrences shows declined only on Mar 3 and accepted on the other three dates.
	for _, item := range listOccurrences() {
		want := "accepted"
		if item.RecurrenceID == mar3 {
			want = "declined"
		}
		if item.Participation != want {
			t.Fatalf("occurrence %s participation = %q, want %q", item.RecurrenceID, item.Participation, want)
		}
	}

	// Repeating the same single-occurrence decline is a no-op (no duplicate email).
	headers["If-Match"] = masterDoc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+eventID+"/response", map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": mar3,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 2 {
		t.Fatalf("redundant occurrence decline queued extra email: outbox=%d", n)
	}

	// Answering a non-existent occurrence returns 404 occurrence_not_found.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+eventID+"/response", map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": "2027-03-10T14:00:00Z",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "occurrence_not_found")

	// Accepting the whole series afterwards must NOT short-circuit because Mar 3
	// was declined; it resets Mar 3 back to accepted and emails a series REPLY.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+eventID+"/response", map[string]any{
		"status": "accepted", "scope": "series",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)
	sent = f.fake.SMTPMessages()
	if len(sent) != 3 {
		t.Fatalf("series accept after occurrence decline sent %d total messages, want 3", len(sent))
	}
	_, seriesReply := sentTo(t, sent[2:], "REPLY", "ada@example.org")
	if strings.Contains(seriesReply, "RECURRENCE-ID") {
		t.Fatalf("series reply unexpectedly carried RECURRENCE-ID:\n%s", seriesReply)
	}
	for _, item := range listOccurrences() {
		if item.Participation != "accepted" {
			t.Fatalf("after series accept, occurrence %s participation = %q, want accepted", item.RecurrenceID, item.Participation)
		}
	}
}
