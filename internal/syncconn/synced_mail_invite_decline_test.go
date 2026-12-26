package syncconn_test

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func listAllCalendarEventsHTTP(t *testing.T, f syncFixture) []httpapi.CalendarEventResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource `json:"items"`
	}](t, body).Items
}

func googleQueryParam(t *testing.T, rawQuery, key string) string {
	t.Helper()
	vals, err := url.ParseQuery(rawQuery)
	if err != nil {
		t.Fatalf("ParseQuery(%q): %v", rawQuery, err)
	}
	return vals.Get(key)
}

func mailPrincipal(t *testing.T, f syncFixture) *authctx.Principal {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, f.TI.URL+"/", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.AddCookie(f.AliceCookie)
	p, err := f.TI.Auth.AuthenticateSession(t.Context(), req)
	if err != nil {
		t.Fatalf("AuthenticateSession: %v", err)
	}
	return p
}

func parseMailInvite(t *testing.T, raw string) calendar.Invitation {
	t.Helper()
	inv, err := calendar.ParseInvitation([]byte(raw))
	if err != nil {
		t.Fatalf("ParseInvitation: %v", err)
	}
	return inv
}

func TestGoogleMailInviteCardDeclineAndRestoreSyncedHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWriteFixture(t)
	w := f.twoWay
	ctx := t.Context()
	p := mailPrincipal(t, f.syncFixture)
	calSvc := f.TI.Instance.Calendar()

	// Seed a whole-event Received Invitation, a quiet-decline whole-event invite,
	// and a recurring Received Invitation on the synced Google Calendar.
	f.google.put(googlePrimary, googleReceivedInvite("mail_g_note", "Mail Google Note", "2027-05-10T10:00:00-04:00", "needsAction"))
	f.google.put(googlePrimary, googleReceivedInvite("mail_g_quiet", "Mail Google Quiet", "2027-05-11T10:00:00-04:00", "accepted"))
	f.google.put(googlePrimary, googleRecurringReceivedInvite("mail_g_rec", "Mail Google Weekly", "2027-05-10T14:00:00-04:00", "accepted"))
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.syncFixture)

	noteEvent := events["Mail Google Note"]
	quietEvent := events["Mail Google Quiet"]
	recEvent := events["Mail Google Weekly"]
	if noteEvent.ID == "" || quietEvent.ID == "" || recEvent.ID == "" {
		t.Fatalf("expected all 3 Google events synced, got %+v", events)
	}

	msg := calendar.EmailInvitationMessage{
		AccountID:      "mac_test",
		AccountEmail:   googlePrimary,
		AccountCanSend: false, // Synced Calendar notifies via provider even without local SMTP.
		From:           "boss@other.test",
	}

	// 1. Whole-event decline with notify:true + comment via Mail Invite Card.
	noteUID := f.google.get(googlePrimary, "mail_g_note")["iCalUID"].(string)
	noteInv := parseMailInvite(t, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nMETHOD:REQUEST\r\n"+
		"BEGIN:VEVENT\r\nUID:"+noteUID+"\r\nSEQUENCE:0\r\nDTSTAMP:20260101T000000Z\r\n"+
		"DTSTART:20270510T140000Z\r\nDTEND:20270510T150000Z\r\nSUMMARY:Mail Google Note\r\n"+
		"ORGANIZER;CN=Boss:mailto:boss@other.test\r\n"+
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:"+googlePrimary+"\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")

	notifyTrue := true
	_, postView, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, noteInv, calendar.ParticipationDeclined, "", calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: &notifyTrue, Comment: "Out on travel"},
	})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(google notify+comment): %v", err)
	}
	if postView.Status != calendar.ParticipationDeclined || postView.Saved == nil || !postView.Saved.Synced || !postView.Saved.Trashed || postView.Saved.EventID != noteEvent.ID {
		t.Fatalf("postView after synced decline = %+v", postView)
	}
	w.awaitIdle(t)

	// Event left live Calendar and entered Calendar Trash; Google got PATCH sendUpdates=all + comment (NEVER DELETE).
	if _, stillLive := subscriptionEvents(t, f.syncFixture)["Mail Google Note"]; stillLive {
		t.Fatalf("Mail Google Note should not remain on live Calendar after decline")
	}
	trashItems := listCalendarTrashHTTP(t, f.syncFixture)
	if _, ok := findTrashItemByID(trashItems, noteEvent.ID); !ok {
		t.Fatalf("Mail Google Note missing from Calendar Trash: %+v", trashItems)
	}
	noteWrites := googleWritesTo(f.google, googleEventPath(googlePrimary, "mail_g_note"))
	if len(noteWrites) != 1 || noteWrites[0].Method != http.MethodPatch || googleQueryParam(t, noteWrites[0].Query, "sendUpdates") != "all" {
		t.Fatalf("expected 1 Google PATCH sendUpdates=all, got %+v", noteWrites)
	}
	meNote := googleAttendee(f.google.get(googlePrimary, "mail_g_note"), googlePrimary)
	if meNote["responseStatus"] != "declined" || meNote["comment"] != "Out on travel" {
		t.Fatalf("Google attendee missing declined+comment: %+v", meNote)
	}

	// 2. ReadEmailInvitation sees the trashed synced copy ("You declined", saved.trashed=true, saved.synced=true, can_reply=true).
	readView, err := calSvc.ReadEmailInvitation(ctx, f.Alice.WorkspaceID, msg, noteInv)
	if err != nil {
		t.Fatalf("ReadEmailInvitation(trashed synced): %v", err)
	}
	if readView.Status != calendar.ParticipationDeclined || readView.Saved == nil || !readView.Saved.Synced || !readView.Saved.Trashed || !readView.CanReply {
		t.Fatalf("ReadEmailInvitation(trashed synced) = %+v", readView)
	}

	// 3. Choosing Accept on the trashed synced invite from Mail restores it live, re-links dav_objects,
	//    queues upstream ACCEPTED PATCH, and creates ZERO duplicate local events.
	_, accView, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, noteInv, calendar.ParticipationAccepted, "", calendar.RespondEmailInvitationOptions{})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(accept trashed google): %v", err)
	}
	if accView.Status != calendar.ParticipationAccepted || accView.Saved == nil || !accView.Saved.Synced || accView.Saved.Trashed {
		t.Fatalf("accView after accepting trashed synced = %+v", accView)
	}
	w.awaitIdle(t)

	if _, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), noteEvent.ID); ok {
		t.Fatalf("Mail Google Note should leave Calendar Trash after Accept")
	}
	liveCount := 0
	for _, ev := range listAllCalendarEventsHTTP(t, f.syncFixture) {
		if ev.Summary == "Mail Google Note" {
			liveCount++
		}
	}
	if liveCount != 1 {
		t.Fatalf("expected exactly 1 live copy of Mail Google Note after Accept, got %d", liveCount)
	}
	if got := googleAttendee(f.google.get(googlePrimary, "mail_g_note"), googlePrimary)["responseStatus"]; got != "accepted" {
		t.Fatalf("Google attendee responseStatus after Accept = %v, want accepted", got)
	}

	// 4. Whole-event silent decline (notify:false) -> PATCH sendUpdates=none + Trash, zero DELETE.
	quietUID := f.google.get(googlePrimary, "mail_g_quiet")["iCalUID"].(string)
	quietInv := parseMailInvite(t, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nMETHOD:REQUEST\r\n"+
		"BEGIN:VEVENT\r\nUID:"+quietUID+"\r\nSEQUENCE:0\r\nDTSTAMP:20260101T000000Z\r\n"+
		"DTSTART:20270511T140000Z\r\nDTEND:20270511T150000Z\r\nSUMMARY:Mail Google Quiet\r\n"+
		"ORGANIZER;CN=Boss:mailto:boss@other.test\r\n"+
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:"+googlePrimary+"\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")

	notifyFalse := false
	_, quietPost, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, quietInv, calendar.ParticipationDeclined, "", calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: &notifyFalse},
	})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(google notify=false): %v", err)
	}
	if quietPost.Saved == nil || !quietPost.Saved.Synced || !quietPost.Saved.Trashed {
		t.Fatalf("quietPost = %+v", quietPost)
	}
	w.awaitIdle(t)
	quietWrites := googleWritesTo(f.google, googleEventPath(googlePrimary, "mail_g_quiet"))
	if len(quietWrites) != 1 || quietWrites[0].Method != http.MethodPatch || googleQueryParam(t, quietWrites[0].Query, "sendUpdates") != "none" {
		t.Fatalf("expected 1 Google PATCH sendUpdates=none, got %+v", quietWrites)
	}

	// 5. Single-occurrence synced decline via Mail Invite Card -> partial Trash + Maybe restore.
	recUID := f.google.get(googlePrimary, "mail_g_rec")["iCalUID"].(string)
	occRID := "20270517T180000Z"
	occInv := parseMailInvite(t, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nMETHOD:REQUEST\r\n"+
		"BEGIN:VEVENT\r\nUID:"+recUID+"\r\nSEQUENCE:0\r\nDTSTAMP:20260101T000000Z\r\n"+
		"RECURRENCE-ID:"+occRID+"\r\nDTSTART:"+occRID+"\r\nDTEND:20270517T190000Z\r\nSUMMARY:Mail Google Weekly\r\n"+
		"ORGANIZER;CN=Boss:mailto:boss@other.test\r\n"+
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:"+googlePrimary+"\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")

	_, occDeclined, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, occInv, calendar.ParticipationDeclined, "", calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: &notifyTrue, Comment: "Skipping week 2"},
	})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(google occurrence decline): %v", err)
	}
	if occDeclined.Status != calendar.ParticipationDeclined || occDeclined.Saved == nil || !occDeclined.Saved.Synced || !occDeclined.Saved.Trashed || occDeclined.Saved.EventID == "" {
		t.Fatalf("occDeclined = %+v", occDeclined)
	}
	w.awaitIdle(t)

	// Occurrence is hidden from live grid while other occurrences remain live.
	liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, recEvent.ID, "2027-05-01", "2027-06-15")
	if containsString(liveDates, "2027-05-17T18:00:00Z") || !containsString(liveDates, "2027-05-24T18:00:00Z") {
		t.Fatalf("unexpected live occurrences after Google Mail occurrence decline: %v", liveDates)
	}

	// ReadEmailInvitation on the single-occurrence email sees trashed synced declined state.
	occRead, err := calSvc.ReadEmailInvitation(ctx, f.Alice.WorkspaceID, msg, occInv)
	if err != nil {
		t.Fatalf("ReadEmailInvitation(trashed google occurrence): %v", err)
	}
	if occRead.Status != calendar.ParticipationDeclined || occRead.Saved == nil || !occRead.Saved.Synced || !occRead.Saved.Trashed || !occRead.CanReply {
		t.Fatalf("occRead = %+v", occRead)
	}

	// Choosing Maybe on the trashed single-occurrence invite brings it back live on the synced series.
	_, occMaybe, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, occInv, calendar.ParticipationTentative, "", calendar.RespondEmailInvitationOptions{})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(maybe trashed google occurrence): %v", err)
	}
	if occMaybe.Status != calendar.ParticipationTentative || occMaybe.Saved == nil || !occMaybe.Saved.Synced || occMaybe.Saved.Trashed {
		t.Fatalf("occMaybe = %+v", occMaybe)
	}
	w.awaitIdle(t)
	liveDatesAfter := liveOccurrenceIDsForEvent(t, f.syncFixture, recEvent.ID, "2027-05-01", "2027-06-15")
	if !containsString(liveDatesAfter, "2027-05-17T18:00:00Z") {
		t.Fatalf("expected 2027-05-17 occurrence back live after Maybe, got %v", liveDatesAfter)
	}

	// Zero upstream DELETEs across the entire Google Mail Invite Card lifecycle.
	for _, req := range f.google.writes() {
		if req.Method == http.MethodDelete {
			t.Fatalf("Google must NEVER receive DELETE for Mail Invite Card decline: %+v", req)
		}
	}
}

func TestCalDAVMailInviteCardDeclineAndRestoreSyncedHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	ctx := t.Context()
	p := mailPrincipal(t, f.syncFixture)
	calSvc := f.TI.Instance.Calendar()

	f.provider.put("home", "mail-whole.ics", caldavReceivedInvite("mail-whole@other.test", "CalDAV Mail Whole", "20270515", "NEEDS-ACTION"))
	f.provider.put("home", "mail-rec.ics", caldavRecurringReceivedInvite("mail-rec@other.test", "CalDAV Mail Weekly", "20270510T140000Z", "20270510T150000Z", "ACCEPTED"))
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.syncFixture)
	wholeEvent := events["CalDAV Mail Whole"]
	recEvent := events["CalDAV Mail Weekly"]
	if wholeEvent.ID == "" || recEvent.ID == "" {
		t.Fatalf("expected CalDAV events synced, got %+v", events)
	}

	msg := calendar.EmailInvitationMessage{
		AccountID:      "mac_test",
		AccountEmail:   "alice@provider.test",
		AccountCanSend: false,
		From:           "boss@other.test",
	}

	// 1. Whole-event CalDAV quiet decline (notify:false) -> PUT with Schedule-Reply: F + PARTSTAT=DECLINED, zero DELETE, moves to Trash.
	wholeInv := parseMailInvite(t, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nMETHOD:REQUEST\r\n"+
		"BEGIN:VEVENT\r\nUID:mail-whole@other.test\r\nSEQUENCE:0\r\nDTSTAMP:20260101T000000Z\r\n"+
		"DTSTART;VALUE=DATE:20270515\r\nSUMMARY:CalDAV Mail Whole\r\n"+
		"ORGANIZER;CN=Boss:mailto:boss@other.test\r\n"+
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@provider.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")

	notifyFalse := false
	_, declinedView, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, wholeInv, calendar.ParticipationDeclined, "", calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: &notifyFalse},
	})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(caldav quiet decline): %v", err)
	}
	if declinedView.Status != calendar.ParticipationDeclined || declinedView.Saved == nil || !declinedView.Saved.Synced || !declinedView.Saved.Trashed || declinedView.Saved.EventID != wholeEvent.ID {
		t.Fatalf("declinedView = %+v", declinedView)
	}
	f.awaitIdle(t)

	writes := f.writesTo("mail-whole.ics")
	if len(writes) != 1 || writes[0].Method != http.MethodPut || writes[0].ScheduleReply != "F" {
		t.Fatalf("expected 1 quiet CalDAV PUT with Schedule-Reply: F, got %+v", writes)
	}
	assertContains(t, writes[0].Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test")
	if _, stillLive := subscriptionEvents(t, f.syncFixture)["CalDAV Mail Whole"]; stillLive {
		t.Fatalf("CalDAV Mail Whole should be off live Calendar after decline")
	}

	// 2. Re-declining the trashed synced copy with notify:true + comment pushes PUT without Schedule-Reply: F + COMMENT.
	notifyTrue := true
	_, redeclinedView, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, wholeInv, calendar.ParticipationDeclined, "", calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: &notifyTrue, Comment: "Actually conflicting"},
	})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(caldav redecline with note): %v", err)
	}
	if redeclinedView.Saved == nil || !redeclinedView.Saved.Synced || !redeclinedView.Saved.Trashed {
		t.Fatalf("redeclinedView = %+v", redeclinedView)
	}
	f.awaitIdle(t)
	writes = f.writesTo("mail-whole.ics")
	if len(writes) != 2 || writes[1].Method != http.MethodPut || writes[1].ScheduleReply != "" {
		t.Fatalf("expected 2nd CalDAV PUT with notify=true (no Schedule-Reply: F), got %+v", writes)
	}
	assertContains(t, writes[1].Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test", "COMMENT;X-OUTPOST-RSVP=1:Actually conflicting")

	// 3. Choosing Accept on the trashed CalDAV invite restores it live and pushes PARTSTAT=ACCEPTED with zero duplicates.
	_, acceptedView, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, wholeInv, calendar.ParticipationAccepted, "", calendar.RespondEmailInvitationOptions{})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(accept trashed caldav): %v", err)
	}
	if acceptedView.Status != calendar.ParticipationAccepted || acceptedView.Saved == nil || !acceptedView.Saved.Synced || acceptedView.Saved.Trashed {
		t.Fatalf("acceptedView = %+v", acceptedView)
	}
	f.awaitIdle(t)
	writes = f.writesTo("mail-whole.ics")
	if len(writes) != 3 || writes[2].Method != http.MethodPut {
		t.Fatalf("expected 3rd CalDAV PUT for Accept, got %+v", writes)
	}
	assertContains(t, writes[2].Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test")
	if _, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), wholeEvent.ID); ok {
		t.Fatalf("CalDAV Mail Whole should leave Calendar Trash after Accept")
	}

	// 4. Single-occurrence CalDAV decline with note via Mail Invite Card -> partial Trash + Accept restore.
	occRID := "20270517T140000Z"
	occInv := parseMailInvite(t, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nMETHOD:REQUEST\r\n"+
		"BEGIN:VEVENT\r\nUID:mail-rec@other.test\r\nSEQUENCE:0\r\nDTSTAMP:20260101T000000Z\r\n"+
		"RECURRENCE-ID:"+occRID+"\r\nDTSTART:"+occRID+"\r\nDTEND:20270517T150000Z\r\nSUMMARY:CalDAV Mail Weekly\r\n"+
		"ORGANIZER;CN=Boss:mailto:boss@other.test\r\n"+
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")

	_, occDeclined, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, occInv, calendar.ParticipationDeclined, "", calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: &notifyTrue, Comment: "Doctor visit"},
	})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(caldav occurrence decline): %v", err)
	}
	if occDeclined.Status != calendar.ParticipationDeclined || occDeclined.Saved == nil || !occDeclined.Saved.Synced || !occDeclined.Saved.Trashed {
		t.Fatalf("occDeclined = %+v", occDeclined)
	}
	f.awaitIdle(t)
	recWrites := f.writesTo("mail-rec.ics")
	if len(recWrites) != 1 || recWrites[0].Method != http.MethodPut || recWrites[0].ScheduleReply != "" {
		t.Fatalf("expected 1 CalDAV occurrence PUT, got %+v", recWrites)
	}
	if strings.Contains(recWrites[0].Body, "EXDATE") {
		t.Fatalf("CalDAV occurrence PUT must never upload local hide EXDATE:\n%s", recWrites[0].Body)
	}
	assertContains(t, recWrites[0].Body, "RECURRENCE-ID:20270517T140000Z", "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test", "COMMENT;X-OUTPOST-RSVP=1:Doctor visit")

	// Choosing Accept on the trashed single-occurrence CalDAV invite brings it back live.
	_, occAccepted, _, err := calSvc.RespondToEmailInvitationWithOptions(ctx, p, msg, occInv, calendar.ParticipationAccepted, "", calendar.RespondEmailInvitationOptions{})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(accept trashed caldav occurrence): %v", err)
	}
	if occAccepted.Status != calendar.ParticipationAccepted || occAccepted.Saved == nil || !occAccepted.Saved.Synced || occAccepted.Saved.Trashed {
		t.Fatalf("occAccepted = %+v", occAccepted)
	}
	f.awaitIdle(t)
	liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, recEvent.ID, "2027-05-01", "2027-06-15")
	if !containsString(liveDates, "2027-05-17T14:00:00Z") {
		t.Fatalf("expected 2027-05-17 back live after CalDAV Mail Accept, got %v", liveDates)
	}
	for _, w := range append(f.writesTo("mail-whole.ics"), f.writesTo("mail-rec.ics")...) {
		if w.Method == http.MethodDelete {
			t.Fatalf("CalDAV must NEVER receive DELETE for Mail Invite Card decline: %+v", w)
		}
	}
}
