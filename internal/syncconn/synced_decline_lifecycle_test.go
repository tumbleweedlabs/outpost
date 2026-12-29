package syncconn_test

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const calendarTrashPath = "/api/v1/calendar/trash"

func googleReceivedInvite(id, summary, start, status string) map[string]any {
	return googleEvent(id, summary, start, map[string]any{
		"organizer": map[string]any{"email": "boss@other.test", "displayName": "Boss"},
		"attendees": []map[string]any{
			{"email": "boss@other.test", "displayName": "Boss", "organizer": true, "responseStatus": "accepted"},
			{"email": googlePrimary, "self": true, "responseStatus": status},
			{"email": "bob@other.test", "displayName": "Bob", "responseStatus": "accepted"},
		},
	})
}

func caldavReceivedInvite(uid, summary, date, partstat string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Provider//EN\r\nBEGIN:VEVENT\r\nUID:" + uid +
		"\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:" + date + "\r\nSUMMARY:" + summary +
		"\r\nORGANIZER;CN=Boss:mailto:boss@other.test" +
		"\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=" + partstat + ":mailto:alice@provider.test" +
		"\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@other.test" +
		"\r\nX-PROVIDER-NOTE:keep me\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
}

func caldavOwnedInvite(uid, summary, date string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Provider//EN\r\nBEGIN:VEVENT\r\nUID:" + uid +
		"\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:" + date + "\r\nSUMMARY:" + summary +
		"\r\nORGANIZER;CN=Alice:mailto:alice@provider.test" +
		"\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test" +
		"\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:bob@other.test" +
		"\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
}

func listCalendarTrashHTTP(t *testing.T, f syncFixture) []httpapi.CalendarTrashItemResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarTrashPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	return apiclient.Decode[struct {
		Items []httpapi.CalendarTrashItemResource `json:"items"`
	}](t, body).Items
}

func findTrashItemByID(items []httpapi.CalendarTrashItemResource, id string) (httpapi.CalendarTrashItemResource, bool) {
	for _, item := range items {
		if item.ID == id {
			return item, true
		}
	}
	return httpapi.CalendarTrashItemResource{}, false
}

func restoreCalendarTrashHTTP(t *testing.T, f syncFixture, trashID string) httpapi.CalendarTrashRestoreDocument {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarTrashPath+"/"+trashID+"/restore", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 200, "")
	return apiclient.Decode[httpapi.CalendarTrashRestoreDocument](t, body)
}

func googleWritesTo(p *googleProvider, path string) []googleRequest {
	var out []googleRequest
	for _, req := range p.writes() {
		if req.Path == path {
			out = append(out, req)
		}
	}
	return out
}

func TestGoogleSyncedDeclineTransportAndLifecycleHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWriteFixture(t)
	w := f.twoWay

	// Seed Received Invitations plus a Sent Invitation (organizer-owned) alongside
	// the existing solo event ("Garden day").
	f.google.put(googlePrimary, googleReceivedInvite("inv_notify", "Quarterly Review", "2027-04-10T10:00:00-04:00", "needsAction"))
	f.google.put(googlePrimary, googleReceivedInvite("inv_quiet", "Optional Demo", "2027-04-11T10:00:00-04:00", "accepted"))
	f.google.put(googlePrimary, googleReceivedInvite("inv_legacy_del", "Legacy Plain Delete", "2027-04-12T10:00:00-04:00", "needsAction"))
	f.google.put(googlePrimary, googleReceivedInvite("inv_resurrect_acc", "Resurrect Accept", "2027-04-13T10:00:00-04:00", "needsAction"))
	f.google.put(googlePrimary, googleReceivedInvite("inv_resurrect_tent", "Resurrect Maybe", "2027-04-14T10:00:00-04:00", "needsAction"))
	f.google.put(googlePrimary, googleReceivedInvite("inv_cancel", "Canceled While Trashed", "2027-04-15T10:00:00-04:00", "needsAction"))
	f.google.put(googlePrimary, googleReceivedInvite("inv_replace", "Queued Replacement", "2027-04-16T10:00:00-04:00", "needsAction"))
	f.google.put(googlePrimary, googleEvent("sent_owned", "Owned Planning", "2027-04-17T10:00:00-04:00", map[string]any{
		"organizer": map[string]any{"email": googlePrimary, "self": true},
		"attendees": []map[string]any{
			{"email": googlePrimary, "self": true, "responseStatus": "accepted"},
			{"email": "bob@other.test", "responseStatus": "needsAction"},
		},
	}))
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.syncFixture)

	// 1. Decline with notify:true + comment via POST /response -> moves to Trash,
	//    pushes PATCH with sendUpdates=all and attendees[self].comment, NEVER DELETE.
	invNotify := events["Quarterly Review"]
	invNotifyTag := f.google.get(googlePrimary, "inv_notify")["etag"].(string)
	notifyTrue := true
	respBody := w.change(t, http.MethodPost, calendarEventsPath+"/"+invNotify.ID+"/response", invNotify.ETag, map[string]any{
		"status":  "declined",
		"notify":  notifyTrue,
		"comment": "Conflict with travel",
	}, 200, "")
	answered := apiclient.Decode[httpapi.CalendarEventDocument](t, respBody)
	if answered.Participation != "declined" || answered.SyncState != "pending" {
		t.Fatalf("expected declined+pending response, got %+v", answered)
	}
	w.awaitIdle(t)
	notifyWrites := googleWritesTo(f.google, googleEventPath(googlePrimary, "inv_notify"))
	if len(notifyWrites) != 1 {
		t.Fatalf("expected 1 PATCH write for inv_notify, got %+v", notifyWrites)
	}
	assertGoogleWriteSendUpdates(t, notifyWrites[0], http.MethodPatch, invNotifyTag, "all", []string{"attendees"}, []string{"summary", "start", "end"})
	storedNotify := f.google.get(googlePrimary, "inv_notify")
	meNotify := googleAttendee(storedNotify, googlePrimary)
	if meNotify["responseStatus"] != "declined" || meNotify["comment"] != "Conflict with travel" {
		t.Fatalf("Google attendee did not record decline+comment: %+v", meNotify)
	}
	if _, live := subscriptionEvents(t, f.syncFixture)["Quarterly Review"]; live {
		t.Fatal("declined Google invite must leave live calendar_events")
	}
	trashItem, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), invNotify.ID)
	if !ok || trashItem.TrashReason != "decline" {
		t.Fatalf("expected inv_notify in Trash with trash_reason=decline, got ok=%v item=%+v", ok, trashItem)
	}
	// Next pull must keep it in Trash.
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.syncFixture)["Quarterly Review"]; live {
		t.Fatal("pull after decline must not resurrect inv_notify live")
	}

	// 2. Decline with notify:false via DELETE with decline options -> moves to Trash,
	//    pushes PATCH with sendUpdates=none, NEVER DELETE.
	invQuiet := events["Optional Demo"]
	invQuietTag := f.google.get(googlePrimary, "inv_quiet")["etag"].(string)
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+invQuiet.ID, invQuiet.ETag, map[string]any{"notify": false}, 204, "")
	w.awaitIdle(t)
	quietWrites := googleWritesTo(f.google, googleEventPath(googlePrimary, "inv_quiet"))
	if len(quietWrites) != 1 {
		t.Fatalf("expected 1 PATCH write for inv_quiet, got %+v", quietWrites)
	}
	assertGoogleWriteSendUpdates(t, quietWrites[0], http.MethodPatch, invQuietTag, "none", []string{"attendees"}, []string{"summary"})
	if me := googleAttendee(f.google.get(googlePrimary, "inv_quiet"), googlePrimary); me["responseStatus"] != "declined" {
		t.Fatalf("inv_quiet not declined on Google: %+v", me)
	}
	if _, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), invQuiet.ID); !ok {
		t.Fatal("inv_quiet should be in Calendar Trash")
	}

	// 3. Legacy plain DELETE of non-declined synced Received Invitation sends
	//    sendUpdates=none, whereas solo and organizer-owned deletes keep sendUpdates=all.
	invLegacy := events["Legacy Plain Delete"]
	legacyTag := f.google.get(googlePrimary, "inv_legacy_del")["etag"].(string)
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+invLegacy.ID, invLegacy.ETag, nil, 204, "")
	w.awaitIdle(t)
	assertGoogleWriteSendUpdates(t, f.lastWriteTo(t, googleEventPath(googlePrimary, "inv_legacy_del")), http.MethodDelete, legacyTag, "none", nil, nil)

	garden := events["Garden day"]
	gardenTag := f.google.get(googlePrimary, "garden")["etag"].(string)
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+garden.ID, garden.ETag, nil, 204, "")
	w.awaitIdle(t)
	assertGoogleWriteSendUpdates(t, f.lastWriteTo(t, googleEventPath(googlePrimary, "garden")), http.MethodDelete, gardenTag, "all", nil, nil)

	owned := events["Owned Planning"]
	ownedTag := f.google.get(googlePrimary, "sent_owned")["etag"].(string)
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+owned.ID, owned.ETag, nil, 204, "")
	w.awaitIdle(t)
	assertGoogleWriteSendUpdates(t, f.lastWriteTo(t, googleEventPath(googlePrimary, "sent_owned")), http.MethodDelete, ownedTag, "all", nil, nil)

	// 4. Whole-event lifecycle while trashed:
	//    (a) Organizer edit updates trashed copy in place without putting it back live.
	editedRemote := googleReceivedInvite("inv_notify", "Quarterly Review (Moved Room)", "2027-04-10T11:00:00-04:00", "declined")
	editedRemote["location"] = "Room 402"
	f.google.put(googlePrimary, editedRemote)
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.syncFixture)["Quarterly Review (Moved Room)"]; live {
		t.Fatal("organizer edit while trashed must NOT resurrect event live")
	}
	trashItem, ok = findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), invNotify.ID)
	if !ok || trashItem.Summary != "Quarterly Review (Moved Room)" || trashItem.Location != "Room 402" {
		t.Fatalf("trashed copy was not updated in place with organizer edits: %+v", trashItem)
	}

	//    (b) Full resync (expired sync token -> 410 Gone) keeps trashed declines in Trash.
	f.google.expireTokens()
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.syncFixture)["Quarterly Review (Moved Room)"]; live {
		t.Fatal("full resync must NOT resurrect trashed declined event")
	}
	if _, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), invNotify.ID); !ok {
		t.Fatal("full resync must keep trashed declined event in Trash")
	}

	//    (c) Remote accepted / tentative from another device resurrects live and clears Trash.
	invResAcc := events["Resurrect Accept"]
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+invResAcc.ID, invResAcc.ETag, map[string]any{"notify": false}, 204, "")
	invResTent := events["Resurrect Maybe"]
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+invResTent.ID, invResTent.ETag, map[string]any{"notify": false}, 204, "")
	w.awaitIdle(t)
	f.google.put(googlePrimary, googleReceivedInvite("inv_resurrect_acc", "Resurrect Accept", "2027-04-13T10:00:00-04:00", "accepted"))
	f.google.put(googlePrimary, googleReceivedInvite("inv_resurrect_tent", "Resurrect Maybe", "2027-04-14T10:00:00-04:00", "tentative"))
	f.syncNow(t, "succeeded")
	liveAfter := subscriptionEvents(t, f.syncFixture)
	if liveAfter["Resurrect Accept"].ID == "" || f.event(t, liveAfter["Resurrect Accept"].ID).Participation != "accepted" {
		t.Fatalf("remote accepted did not resurrect event live: %+v", liveAfter["Resurrect Accept"])
	}
	if liveAfter["Resurrect Maybe"].ID == "" || f.event(t, liveAfter["Resurrect Maybe"].ID).Participation != "tentative" {
		t.Fatalf("remote tentative did not resurrect event live: %+v", liveAfter["Resurrect Maybe"])
	}
	trashAfterRes := listCalendarTrashHTTP(t, f.syncFixture)
	if _, still := findTrashItemByID(trashAfterRes, invResAcc.ID); still {
		t.Fatal("resurrected accepted event still in Trash")
	}
	if _, still := findTrashItemByID(trashAfterRes, invResTent.ID); still {
		t.Fatal("resurrected tentative event still in Trash")
	}

	//    (d) Organizer deletion/cancellation on Google while trashed marks Trash canceled
	//        cleanly so restore does not revive a canceled meeting.
	invCancel := events["Canceled While Trashed"]
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+invCancel.ID, invCancel.ETag, map[string]any{"notify": false}, 204, "")
	w.awaitIdle(t)
	f.google.remove(googlePrimary, "inv_cancel")
	f.syncNow(t, "succeeded")
	cancelTrash, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), invCancel.ID)
	if !ok || cancelTrash.CancelledAt == "" {
		t.Fatalf("organizer removal while trashed should mark cancelled_at: ok=%v item=%+v", ok, cancelTrash)
	}
	cancelRestore := restoreCalendarTrashHTTP(t, f.syncFixture, invCancel.ID)
	if !cancelRestore.OrganizerCancelled || !cancelRestore.WasDeclined {
		t.Fatalf("restore of canceled trashed invite = %+v", cancelRestore)
	}
	if _, live := subscriptionEvents(t, f.syncFixture)["Canceled While Trashed"]; live {
		t.Fatal("canceled trashed invite must never revive live on restore")
	}

	// 5. Whole-event restore preserves UID & provider object, queues ZERO push,
	//    already-declined plain DELETE queues ZERO push/delete, and later Accept
	//    PATCHes the original Google event with ZERO duplicate insert.
	writesBeforeRestore := len(f.google.writes())
	restored := restoreCalendarTrashHTTP(t, f.syncFixture, invNotify.ID)
	if !restored.WasDeclined || restored.OrganizerCancelled || restored.Participation != "declined" || restored.SyncState != "" {
		t.Fatalf("restored Google declined invite = %+v", restored)
	}
	if !strings.Contains(restored.ICalendar, "UID:inv_notify@google.com\r\n") {
		t.Fatalf("restore changed UID:\n%s", restored.ICalendar)
	}
	w.awaitIdle(t)
	if len(f.google.writes()) != writesBeforeRestore {
		t.Fatalf("restore queued unexpected Google writes: %+v", f.google.writes()[writesBeforeRestore:])
	}

	// Deleting the already-declined restored event moves it to Trash locally
	// without queuing any upstream push or delete.
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+restored.ID, restored.ETag, nil, 204, "")
	w.awaitIdle(t)
	if len(f.google.writes()) != writesBeforeRestore {
		t.Fatalf("deleting already-declined Google invite must send zero upstream writes, got %+v", f.google.writes()[writesBeforeRestore:])
	}
	if _, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), restored.ID); !ok {
		t.Fatal("already-declined delete should move event back to Trash")
	}

	// Restore again and choose Accept -> PATCHes original Google event ID with
	// sendUpdates=all and creates ZERO duplicate insert.
	restored2 := restoreCalendarTrashHTTP(t, f.syncFixture, restored.ID)
	tagBeforeAccept := f.google.get(googlePrimary, "inv_notify")["etag"].(string)
	w.change(t, http.MethodPost, calendarEventsPath+"/"+restored2.ID+"/response", restored2.ETag, map[string]string{"status": "accepted"}, 200, "")
	w.awaitIdle(t)
	acceptWrites := f.google.writes()[writesBeforeRestore:]
	if len(acceptWrites) != 1 {
		t.Fatalf("expected exactly 1 PATCH on Accept after restore, got %+v", acceptWrites)
	}
	if acceptWrites[0].Path != googleEventPath(googlePrimary, "inv_notify") {
		t.Fatalf("Accept targeted %s instead of original inv_notify", acceptWrites[0].Path)
	}
	assertGoogleWriteSendUpdates(t, acceptWrites[0], http.MethodPatch, tagBeforeAccept, "all", []string{"attendees"}, []string{"summary"})
	if me := googleAttendee(f.google.get(googlePrimary, "inv_notify"), googlePrimary); me["responseStatus"] != "accepted" || me["comment"] != nil {
		t.Fatalf("Accept after restore did not update status and clear old decline comment: %+v", me)
	}

	// 6. Replacement behavior: a newer local edit (restore + Accept) supersedes
	//    a queued decline on the same event, replacing notify/comment/is_decline.
	invReplace := events["Queued Replacement"]
	f.google.fail(googleFailure{http.StatusServiceUnavailable, "backendError", "Temporary error"})
	w.change(t, http.MethodPost, calendarEventsPath+"/"+invReplace.ID+"/response", invReplace.ETag, map[string]any{
		"status":  "declined",
		"notify":  false,
		"comment": "Stale decline note",
	}, 200, "")
	w.awaitIdle(t)
	if f.connection(t).FailedChanges != 1 {
		t.Fatalf("expected 1 failed queued decline before replacement, got %+v", f.connection(t))
	}
	restoredRep := restoreCalendarTrashHTTP(t, f.syncFixture, invReplace.ID)
	w.change(t, http.MethodPost, calendarEventsPath+"/"+restoredRep.ID+"/response", restoredRep.ETag, map[string]string{"status": "accepted"}, 200, "")
	w.awaitIdle(t)
	repWrites := googleWritesTo(f.google, googleEventPath(googlePrimary, "inv_replace"))
	if len(repWrites) < 2 {
		t.Fatalf("expected failed decline + replacement accept writes, got %+v", repWrites)
	}
	lastRep := repWrites[len(repWrites)-1]
	if query, _ := url.ParseQuery(lastRep.Query); query.Get("sendUpdates") != "all" {
		t.Fatalf("replacement Accept must send sendUpdates=all, got %s", lastRep.Query)
	}
	if me := googleAttendee(f.google.get(googlePrimary, "inv_replace"), googlePrimary); me["responseStatus"] != "accepted" || me["comment"] != nil {
		t.Fatalf("replacement Accept leaked stale decline comment or wrong status: %+v", me)
	}
}

func TestCalDAVSyncedDeclineTransportAndLifecycleHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)

	// Seed CalDAV Received Invitations with provider-chosen member names (distinct
	// from Outpost event IDs) plus an organizer-owned Sent Invitation.
	f.provider.put("home", "provider-notify.ics", caldavReceivedInvite("cd-notify@other.test", "CalDAV Review", "20270410", "NEEDS-ACTION"))
	f.provider.put("home", "provider-quiet.ics", caldavReceivedInvite("cd-quiet@other.test", "CalDAV Quiet", "20270411", "ACCEPTED"))
	f.provider.put("home", "provider-legacy.ics", caldavReceivedInvite("cd-legacy@other.test", "CalDAV Legacy Del", "20270412", "NEEDS-ACTION"))
	f.provider.put("home", "provider-native.ics", caldavReceivedInvite("cd-native@other.test", "CalDAV Native Del", "20270413", "NEEDS-ACTION"))
	f.provider.put("home", "provider-resurrect.ics", caldavReceivedInvite("cd-resurrect@other.test", "CalDAV Resurrect", "20270414", "NEEDS-ACTION"))
	f.provider.put("home", "provider-cancel.ics", caldavReceivedInvite("cd-cancel@other.test", "CalDAV Cancel", "20270415", "NEEDS-ACTION"))
	f.provider.put("home", "provider-owned.ics", caldavOwnedInvite("cd-owned@alice.test", "CalDAV Owned", "20270416"))
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.syncFixture)

	// 1. CalDAV decline with notify:true + comment -> PUT with PARTSTAT=DECLINED,
	//    COMMENT, NO Schedule-Reply: F, NEVER DELETE, moves to Trash.
	cdNotify := events["CalDAV Review"]
	notifyTag := f.providerETag(t, "provider-notify.ics")
	f.change(t, http.MethodPost, calendarEventsPath+"/"+cdNotify.ID+"/response", cdNotify.ETag, map[string]any{
		"status":  "declined",
		"notify":  true,
		"comment": "Dentist appointment",
	}, 200, "")
	f.awaitIdle(t)
	notifyWrites := f.writesTo("provider-notify.ics")
	if len(notifyWrites) != 1 {
		t.Fatalf("expected 1 PUT for provider-notify.ics, got %+v", notifyWrites)
	}
	assertWrite(t, notifyWrites[0], http.MethodPut, notifyTag, "", 204)
	if notifyWrites[0].ScheduleReply != "" {
		t.Fatalf("notify:true must omit Schedule-Reply: F, got %q", notifyWrites[0].ScheduleReply)
	}
	assertContains(t, notifyWrites[0].Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test")
	assertContains(t, notifyWrites[0].Body, "COMMENT;X-OUTPOST-RSVP=1:Dentist appointment")
	if _, live := subscriptionEvents(t, f.syncFixture)["CalDAV Review"]; live {
		t.Fatal("declined CalDAV invite must leave live calendar_events")
	}

	// 2. CalDAV decline with notify:false -> PUT with PARTSTAT=DECLINED and
	//    RFC 6638 Schedule-Reply: F, NEVER DELETE, moves to Trash.
	cdQuiet := events["CalDAV Quiet"]
	quietTag := f.providerETag(t, "provider-quiet.ics")
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+cdQuiet.ID, cdQuiet.ETag, map[string]any{"notify": false}, 204, "")
	f.awaitIdle(t)
	quietWrites := f.writesTo("provider-quiet.ics")
	if len(quietWrites) != 1 {
		t.Fatalf("expected 1 PUT for provider-quiet.ics, got %+v", quietWrites)
	}
	assertWrite(t, quietWrites[0], http.MethodPut, quietTag, "", 204)
	if quietWrites[0].ScheduleReply != "F" {
		t.Fatalf("notify:false must send Schedule-Reply: F, got %q", quietWrites[0].ScheduleReply)
	}
	assertContains(t, quietWrites[0].Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test")

	// 3. Legacy HTTP plain DELETE and native CalDAV /dav/ DELETE of a synced
	//    Received Invitation both send Schedule-Reply: F; solo and owned deletes omit it.
	cdLegacy := events["CalDAV Legacy Del"]
	legacyTag := f.providerETag(t, "provider-legacy.ics")
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+cdLegacy.ID, cdLegacy.ETag, nil, 204, "")
	f.awaitIdle(t)
	legacyWrites := f.writesTo("provider-legacy.ics")
	if len(legacyWrites) != 1 || legacyWrites[0].Method != http.MethodDelete || legacyWrites[0].IfMatch != legacyTag || legacyWrites[0].ScheduleReply != "F" {
		t.Fatalf("legacy plain DELETE of CalDAV Received Invitation must send DELETE with Schedule-Reply: F, got %+v", legacyWrites)
	}

	// Expose Home to Outpost's embedded /dav/ server and delete via native CalDAV client.
	resp, body := f.post(t, syncCollectionsPath+"/"+f.collection(t, "Home").ID+"/dav-exposure", map[string]bool{"dav_exposed": true})
	apiclient.AssertStatus(t, resp, body, 204, "")
	native := newDAVFixtureClient(t, f.syncFixture, "")
	homePath := native.home + f.cal.Slug + "/"
	nativeMember := calendarEventMember(t, f.syncFixture, f.cal.ID, "CalDAV Native Del")
	nativeTag := f.providerETag(t, "provider-native.ics")
	native.call(t, http.MethodDelete, homePath+nativeMember, "", map[string]string{"If-Match": events["CalDAV Native Del"].ETag}, 204)
	f.awaitIdle(t)
	nativeWrites := f.writesTo("provider-native.ics")
	if len(nativeWrites) != 1 || nativeWrites[0].Method != http.MethodDelete || nativeWrites[0].IfMatch != nativeTag || nativeWrites[0].ScheduleReply != "F" {
		t.Fatalf("native DAV DELETE of CalDAV Received Invitation must send DELETE with Schedule-Reply: F, got %+v", nativeWrites)
	}

	// Solo & organizer-owned deletes omit Schedule-Reply: F.
	cdOwned := events["CalDAV Owned"]
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+cdOwned.ID, cdOwned.ETag, nil, 204, "")
	dentist := events["Dentist visit"]
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+dentist.ID, dentist.ETag, nil, 204, "")
	f.awaitIdle(t)
	if ow := f.writesTo("provider-owned.ics"); len(ow) != 1 || ow[0].Method != http.MethodDelete || ow[0].ScheduleReply != "" {
		t.Fatalf("organizer-owned CalDAV DELETE must omit Schedule-Reply: F, got %+v", ow)
	}
	if dw := f.writesTo("dentist.ics"); len(dw) != 1 || dw[0].Method != http.MethodDelete || dw[0].ScheduleReply != "" {
		t.Fatalf("solo CalDAV DELETE must omit Schedule-Reply: F, got %+v", dw)
	}

	// 4. Whole-event CalDAV lifecycle:
	//    (a) Organizer edit while trashed updates Trash in place without resurrecting live.
	f.provider.put("home", "provider-notify.ics", caldavReceivedInvite("cd-notify@other.test", "CalDAV Review (Updated)", "20270410", "DECLINED"))
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.syncFixture)["CalDAV Review (Updated)"]; live {
		t.Fatal("organizer edit on CalDAV must NOT resurrect trashed declined event")
	}
	if item, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), cdNotify.ID); !ok || item.Summary != "CalDAV Review (Updated)" {
		t.Fatalf("trashed CalDAV copy was not updated in place: ok=%v item=%+v", ok, item)
	}

	//    (b) Full resync (expired sync token) keeps trashed decline in Trash.
	f.provider.expireTokens()
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.syncFixture)["CalDAV Review (Updated)"]; live {
		t.Fatal("CalDAV full resync must NOT resurrect trashed declined event")
	}
	if _, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), cdNotify.ID); !ok {
		t.Fatal("CalDAV full resync must keep trashed decline in Trash")
	}

	//    (c) Remote PARTSTAT=ACCEPTED resurrects live and clears Trash.
	cdRes := events["CalDAV Resurrect"]
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+cdRes.ID, cdRes.ETag, map[string]any{"notify": false}, 204, "")
	f.awaitIdle(t)
	f.provider.put("home", "provider-resurrect.ics", caldavReceivedInvite("cd-resurrect@other.test", "CalDAV Resurrect", "20270414", "ACCEPTED"))
	f.syncNow(t, "succeeded")
	if live := subscriptionEvents(t, f.syncFixture)["CalDAV Resurrect"]; live.ID == "" || f.event(t, live.ID).Participation != "accepted" {
		t.Fatalf("remote CalDAV ACCEPTED did not resurrect event live: %+v", live)
	}
	if _, still := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), cdRes.ID); still {
		t.Fatal("resurrected CalDAV event still in Trash")
	}

	//    (d) Organizer removes event on CalDAV while trashed -> marks trashed canceled cleanly.
	cdCancel := events["CalDAV Cancel"]
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+cdCancel.ID, cdCancel.ETag, map[string]any{"notify": false}, 204, "")
	f.awaitIdle(t)
	f.provider.remove("home", "provider-cancel.ics")
	f.syncNow(t, "succeeded")
	if item, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), cdCancel.ID); !ok || item.CancelledAt == "" {
		t.Fatalf("CalDAV organizer deletion while trashed should set cancelled_at: ok=%v item=%+v", ok, item)
	}
	cancelRes := restoreCalendarTrashHTTP(t, f.syncFixture, cdCancel.ID)
	if !cancelRes.OrganizerCancelled || !cancelRes.WasDeclined {
		t.Fatalf("CalDAV restore of canceled trashed invite = %+v", cancelRes)
	}

	//    (e) Organizer marks STATUS:CANCELLED in place on CalDAV while trashed ->
	//        marks trashed canceled cleanly without resurrecting live.
	inPlaceCancelled := strings.Replace(caldavReceivedInvite("cd-quiet@other.test", "CalDAV Quiet", "20270411", "DECLINED"),
		"END:VEVENT", "STATUS:CANCELLED\r\nEND:VEVENT", 1)
	f.provider.put("home", "provider-quiet.ics", inPlaceCancelled)
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.syncFixture)["CalDAV Quiet"]; live {
		t.Fatal("in-place STATUS:CANCELLED on CalDAV must NOT resurrect trashed decline")
	}
	if item, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), cdQuiet.ID); !ok || item.CancelledAt == "" {
		t.Fatalf("in-place STATUS:CANCELLED should set cancelled_at on Trash row: ok=%v item=%+v", ok, item)
	}
	if res := restoreCalendarTrashHTTP(t, f.syncFixture, cdQuiet.ID); !res.OrganizerCancelled || !res.WasDeclined {
		t.Fatalf("restore of in-place canceled CalDAV invite = %+v", res)
	}

	// 5. Whole-event CalDAV restore preserves original UID and provider member URL
	//    ("provider-notify.ics"), queues ZERO push, already-declined delete queues
	//    ZERO push/delete, and later Accept PUTs to "provider-notify.ics" (zero duplicates!).
	membersBefore := f.provider.members("home")
	writesBefore := len(f.provider.written())
	restored := restoreCalendarTrashHTTP(t, f.syncFixture, cdNotify.ID)
	if !restored.WasDeclined || restored.Participation != "declined" || restored.SyncState != "" {
		t.Fatalf("restored CalDAV declined invite = %+v", restored)
	}
	if !strings.Contains(restored.ICalendar, "UID:cd-notify@other.test\r\n") {
		t.Fatalf("CalDAV restore changed UID:\n%s", restored.ICalendar)
	}
	f.awaitIdle(t)
	if len(f.provider.written()) != writesBefore {
		t.Fatalf("CalDAV restore queued unexpected writes: %+v", f.provider.written()[writesBefore:])
	}

	// Deleting already-declined CalDAV invite (both HTTP API and native /dav/)
	// moves to Trash locally with zero upstream writes.
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+restored.ID, restored.ETag, nil, 204, "")
	f.awaitIdle(t)
	if len(f.provider.written()) != writesBefore {
		t.Fatalf("already-declined CalDAV HTTP delete sent upstream writes: %+v", f.provider.written()[writesBefore:])
	}
	restoredForDAV := restoreCalendarTrashHTTP(t, f.syncFixture, restored.ID)
	declinedMember := calendarEventMember(t, f.syncFixture, f.cal.ID, "CalDAV Review (Updated)")
	native.call(t, http.MethodDelete, homePath+declinedMember, "", map[string]string{"If-Match": restoredForDAV.ETag}, 204)
	f.awaitIdle(t)
	if len(f.provider.written()) != writesBefore {
		t.Fatalf("already-declined CalDAV native /dav/ delete sent upstream writes: %+v", f.provider.written()[writesBefore:])
	}
	if _, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), restoredForDAV.ID); !ok {
		t.Fatal("already-declined native /dav/ delete should park event in Trash")
	}

	// Restore again and choose Maybe (tentative) -> PUTs to original member URL
	// "provider-notify.ics" with zero duplicate members on the provider.
	restored2 := restoreCalendarTrashHTTP(t, f.syncFixture, restoredForDAV.ID)
	tagBeforeMaybe := f.providerETag(t, "provider-notify.ics")
	f.change(t, http.MethodPost, calendarEventsPath+"/"+restored2.ID+"/response", restored2.ETag, map[string]string{"status": "tentative"}, 200, "")
	f.awaitIdle(t)
	maybeWrites := f.provider.written()[writesBefore:]
	if len(maybeWrites) != 1 || maybeWrites[0].Member != "provider-notify.ics" {
		t.Fatalf("Maybe after restore should PUT original provider-notify.ics, got %+v", maybeWrites)
	}
	assertWrite(t, maybeWrites[0], http.MethodPut, tagBeforeMaybe, "", 204)
	assertContains(t, maybeWrites[0].Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test")
	if gotMembers := f.provider.members("home"); fmt.Sprint(gotMembers) != fmt.Sprint(membersBefore) {
		t.Fatalf("CalDAV restore+Maybe created duplicate member: before=%v after=%v", membersBefore, gotMembers)
	}
}

func TestSyncedDeclineDurable503And412RestartRetryHTTP(t *testing.T) {
	t.Parallel()

	t.Run("Google 503 + organizer 412 + restart preserves notify=false and comment", func(t *testing.T) {
		t.Parallel()
		key := newMasterKey(t)
		env := testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": key})
		f := newGoogleFixture(t, env)
		f.seed()
		f.google.put(googlePrimary, googleReceivedInvite("durable_g", "Board Sync", "2027-05-01T10:00:00-04:00", "needsAction"))
		f.connectGoogle(t, nil)
		connID := f.connection(t).ID
		cal := f.calendar(t, f.collection(t, "Personal").CalendarID)
		w := twoWayFixture{davConnectFixture: f.davConnectFixture, connectionID: connID, cal: cal}

		evt := subscriptionEvents(t, f.syncFixture)["Board Sync"]
		// First push fails with 503 so it stays durably queued in dav_pushes.
		f.google.fail(googleFailure{http.StatusServiceUnavailable, "backendError", "Temporary Google outage"})
		w.change(t, http.MethodPost, calendarEventsPath+"/"+evt.ID+"/response", evt.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Out of office",
		}, 200, "")
		w.awaitIdle(t)
		if f.connection(t).FailedChanges != 1 {
			t.Fatalf("expected 1 failed queued decline after 503, got %+v", f.connection(t))
		}
		if _, live := subscriptionEvents(t, f.syncFixture)["Board Sync"]; live {
			t.Fatal("failed decline push must NOT resurrect event live")
		}

		// Organizer updates the event on Google while the decline push is waiting,
		// AND a pull arrives while the decline push is still queued (another 503
		// prevents the push from succeeding during the pull) -> settleIncomingTx
		// rebases without resurrecting live AND preserves backoff so the push
		// survives the subsequent Instance restart!
		f.google.put(googlePrimary, googleReceivedInvite("durable_g", "Board Sync (Moved 2pm)", "2027-05-01T14:00:00-04:00", "needsAction"))
		// First syncNow hits 412 (organizer edited), rebases, then hits 503 on
		// the immediate rebased retry so the rebased decline waits out backoff!
		f.google.fail(googleFailure{http.StatusServiceUnavailable, "backendError", "Outage during pull"})
		f.syncNow(t, "succeeded")
		if _, live := subscriptionEvents(t, f.syncFixture)["Board Sync (Moved 2pm)"]; live {
			t.Fatal("pull arriving while decline push is still queued must NOT resurrect event live")
		}
		if f.connection(t).PendingChanges != 1 {
			t.Fatalf("decline push should remain queued after pull during outage: %+v", f.connection(t))
		}

		// Full Outpost Instance restart on the same DataDir.
		dataDir := f.TI.DataDir
		if err := f.TI.Instance.Close(); err != nil {
			t.Fatal(err)
		}
		f.TI = testutil.NewTestInstance(t, f.network, testutil.WithDataDir(dataDir), env)
		f.AliceCookie = apiclient.Login(t, f.TI, "alice", isolationPassword)
		f.BobCookie = apiclient.Login(t, f.TI, "bob", isolationPassword)
		w.davConnectFixture = f.davConnectFixture

		if f.connection(t).PendingChanges != 1 {
			t.Fatalf("restart lost queued decline push: %+v", f.connection(t))
		}
		// Organizer edits AGAIN after restart so the post-restart retry hits a
		// literal HTTP 412 Precondition Failed from Google, rebases via
		// keepRemoteDeclineTx without resurrecting live, and succeeds on the
		// immediate retry carrying exact durable notify=false and comment.
		f.google.put(googlePrimary, googleReceivedInvite("durable_g", "Board Sync (Moved 3pm)", "2027-05-01T15:00:00-04:00", "needsAction"))

		// Advance clock past backoff and trigger sync.
		job := w.connectionJob(t, connID)
		w.pollAfter(t, 31*time.Second)
		w.waitJobChange(t, connID, job)
		w.awaitIdle(t)

		if conn := f.connection(t); conn.PendingChanges != 0 || conn.FailedChanges != 0 || conn.Conflicts != 0 {
			t.Fatalf("durable Google decline retry did not settle cleanly: %+v", conn)
		}
		writes := googleWritesTo(f.google, googleEventPath(googlePrimary, "durable_g"))
		if len(writes) < 3 {
			t.Fatalf("expected 503 + 412 + rebased PATCH writes, got %+v", writes)
		}
		for _, req := range writes {
			if req.Method == http.MethodDelete {
				t.Fatalf("decline retry must NEVER send upstream DELETE: %+v", req)
			}
		}
		last := writes[len(writes)-1]
		if query, _ := url.ParseQuery(last.Query); last.Method != http.MethodPatch || query.Get("sendUpdates") != "none" {
			t.Fatalf("retried Google decline after restart = %s ?%s, want PATCH ?sendUpdates=none", last.Method, last.Query)
		}
		stored := f.google.get(googlePrimary, "durable_g")
		me := googleAttendee(stored, googlePrimary)
		if stored["summary"] != "Board Sync (Moved 3pm)" || me["responseStatus"] != "declined" || me["comment"] != "Out of office" {
			t.Fatalf("Google state after 503+412+restart retry = summary:%v attendee:%+v", stored["summary"], me)
		}
		if _, live := subscriptionEvents(t, f.syncFixture)["Board Sync (Moved 3pm)"]; live {
			t.Fatal("412 rebase after restart must NOT resurrect declined event live")
		}
		if item, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), evt.ID); !ok || item.Summary != "Board Sync (Moved 3pm)" {
			t.Fatalf("trashed copy should reflect organizer edit after 412 rebase: ok=%v item=%+v", ok, item)
		}
	})

	t.Run("CalDAV 503 + organizer 412 + restart preserves Schedule-Reply: F and COMMENT", func(t *testing.T) {
		t.Parallel()
		key := newMasterKey(t)
		provider := newDAVProvider("alice@provider.test", davProviderPassword)
		server, _, network := testFeed(t, provider.ServeHTTP)
		env := testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": key})
		f := connectTwoWay(t, davConnectFixture{syncFixture: newSyncFixture(t, network, env), provider: provider, server: server})
		f.provider.put("home", "durable-caldav.ics", caldavReceivedInvite("durable-cd@other.test", "Design Critique", "20270502", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")

		evt := subscriptionEvents(t, f.syncFixture)["Design Critique"]
		f.provider.failNext("durable-caldav.ics", http.StatusServiceUnavailable)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+evt.ID+"/response", evt.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Flight delayed",
		}, 200, "")
		f.awaitIdle(t)
		if f.connection(t).FailedChanges != 1 {
			t.Fatalf("expected 1 failed CalDAV decline push after 503, got %+v", f.connection(t))
		}

		// Organizer edits event on CalDAV while our decline push is waiting, and
		// a pull arrives while the decline push is still backing off (503) ->
		// settleIncomingTx must NOT resurrect the event live!
		f.provider.put("home", "durable-caldav.ics", caldavReceivedInvite("durable-cd@other.test", "Design Critique (Room B)", "20270502", "NEEDS-ACTION"))
		f.provider.failNext("durable-caldav.ics", http.StatusServiceUnavailable)
		f.syncNow(t, "succeeded")
		if _, live := subscriptionEvents(t, f.syncFixture)["Design Critique (Room B)"]; live {
			t.Fatal("CalDAV pull arriving while decline push is queued must NOT resurrect event live")
		}
		if f.connection(t).PendingChanges != 1 {
			t.Fatalf("CalDAV decline push should remain queued after pull during outage: %+v", f.connection(t))
		}

		// Full Instance restart on the same DataDir.
		dataDir := f.TI.DataDir
		if err := f.TI.Instance.Close(); err != nil {
			t.Fatal(err)
		}
		f.TI = testutil.NewTestInstance(t, network, testutil.WithDataDir(dataDir), env)
		f.AliceCookie = apiclient.Login(t, f.TI, "alice", isolationPassword)
		f.BobCookie = apiclient.Login(t, f.TI, "bob", isolationPassword)

		if f.connection(t).PendingChanges != 1 {
			t.Fatalf("restart lost queued CalDAV decline push: %+v", f.connection(t))
		}
		// Organizer edits AGAIN after restart so the post-restart retry hits a
		// literal HTTP 412 Precondition Failed from CalDAV, rebases via
		// keepRemoteDeclineTx without resurrecting live, and succeeds on the
		// immediate retry with Schedule-Reply: F and COMMENT preserved!
		f.provider.put("home", "durable-caldav.ics", caldavReceivedInvite("durable-cd@other.test", "Design Critique (Room C)", "20270502", "NEEDS-ACTION"))

		job := f.connectionJob(t, f.connectionID)
		f.pollAfter(t, 31*time.Second)
		f.waitJobChange(t, f.connectionID, job)
		f.awaitIdle(t)

		if conn := f.connection(t); conn.PendingChanges != 0 || conn.FailedChanges != 0 || conn.Conflicts != 0 {
			t.Fatalf("durable CalDAV decline retry did not settle cleanly: %+v", conn)
		}
		writes := f.writesTo("durable-caldav.ics")
		saw412 := false
		for _, w := range writes {
			if w.Method == http.MethodDelete {
				t.Fatalf("CalDAV decline retry must NEVER send upstream DELETE: %+v", w)
			}
			if w.Status == http.StatusPreconditionFailed {
				saw412 = true
			}
		}
		if !saw412 {
			t.Fatalf("expected post-restart retry to hit HTTP 412 before rebasing, got writes: %+v", writes)
		}
		last := writes[len(writes)-1]
		if last.Method != http.MethodPut || last.Status != 204 || last.ScheduleReply != "F" {
			t.Fatalf("retried CalDAV decline after restart = %+v, want 204 PUT with Schedule-Reply: F", last)
		}
		assertContains(t, last.Body, "SUMMARY:Design Critique (Room C)")
		assertContains(t, last.Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test")
		assertContains(t, last.Body, "COMMENT;X-OUTPOST-RSVP=1:Flight delayed")
		if _, live := subscriptionEvents(t, f.syncFixture)["Design Critique (Room C)"]; live {
			t.Fatal("CalDAV 412 rebase after restart must NOT resurrect declined event live")
		}
		if item, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), evt.ID); !ok || item.Summary != "Design Critique (Room C)" {
			t.Fatalf("trashed CalDAV copy should reflect organizer edit after 412 rebase: ok=%v item=%+v", ok, item)
		}
	})
}

func TestSyncedDeclineEdgeCasesHTTP(t *testing.T) {
	t.Parallel()

	t.Run("in-flight decline superseded by restore + Accept before 412 returns", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "race-accept.ics", caldavReceivedInvite("race-acc@other.test", "Race Accept", "20270601", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		evt := subscriptionEvents(t, f.syncFixture)["Race Accept"]

		// Hold the first PUT to race-accept.ics: while the decline PUT is in
		// flight, the organizer edits remotely (causing 412 on the in-flight
		// decline) AND the user restores + clicks Accept locally (bumping
		// dav_pushes.revision with is_decline=false).
		started := make(chan struct{})
		release := make(chan struct{})
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "race-accept.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.change(t, http.MethodPost, calendarEventsPath+"/"+evt.ID+"/response", evt.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Obsolete decline",
		}, 200, "")
		<-started

		// Organizer bumps remote ETag (so in-flight decline gets 412), and user
		// restores + Accepts locally while the decline is still paused in flight.
		f.provider.put("home", "race-accept.ics", caldavReceivedInvite("race-acc@other.test", "Race Accept (Updated)", "20270601", "NEEDS-ACTION"))
		restored := restoreCalendarTrashHTTP(t, f.syncFixture, evt.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+restored.ID+"/response", restored.ETag, map[string]string{"status": "accepted"}, 200, "")
		close(release)
		f.awaitIdle(t)

		// The obsolete decline's 412 MUST NOT have overwritten the live event
		// back to declined or deleted the newer Accept push; the Accept settled
		// on its own revision (producing an Accept conflict against the remote
		// edit, never a declined event or a decline conflict).
		if _, inTrash := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), evt.ID); inTrash {
			t.Fatal("superseded decline must NOT leave event in Trash")
		}
		conflicts := f.conflicts(t)
		if len(conflicts) != 1 {
			t.Fatalf("expected 1 conflict for the newer Accept against organizer edit, got %+v", conflicts)
		}
		var localIcal string
		var isDecline bool
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT local_ical, is_decline FROM sync_conflicts WHERE id = ?`, conflicts[0].ID).Scan(&localIcal, &isDecline); err != nil {
			t.Fatal(err)
		}
		if isDecline || !strings.Contains(localIcal, "PARTSTAT=ACCEPTED") {
			t.Fatalf("conflict should reflect newer Accept (not superseded decline): isDecline=%v ical=%s", isDecline, localIcal)
		}
	})

	t.Run("in-flight ordinary Accept superseded by decline before 412 returns", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "race-decline.ics", caldavReceivedInvite("race-dec@other.test", "Race Decline", "20270602", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		evt := subscriptionEvents(t, f.syncFixture)["Race Decline"]

		started := make(chan struct{})
		release := make(chan struct{})
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "race-decline.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		// Start an ordinary Accept push.
		accepted := apiclient.Decode[httpapi.CalendarEventDocument](t, f.change(t, http.MethodPost, calendarEventsPath+"/"+evt.ID+"/response", evt.ETag, map[string]string{"status": "accepted"}, 200, ""))
		<-started

		// While Accept is in flight: organizer edits remotely (causing 412) AND
		// user declines quietly with a note (bumping revision with is_decline=true).
		f.provider.put("home", "race-decline.ics", caldavReceivedInvite("race-dec@other.test", "Race Decline (New Time)", "20270602", "NEEDS-ACTION"))
		f.change(t, http.MethodPost, calendarEventsPath+"/"+accepted.ID+"/response", accepted.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Changed mind",
		}, 200, "")
		close(release)
		f.awaitIdle(t)

		// The superseded Accept's 412 MUST NOT delete the queued decline or
		// resurrect the event live; it must rebase and push the decline with
		// Schedule-Reply: F and COMMENT;X-OUTPOST-RSVP=1:Changed mind!
		if _, live := subscriptionEvents(t, f.syncFixture)["Race Decline (New Time)"]; live {
			t.Fatal("superseded Accept 412 must NOT resurrect declined event live")
		}
		if item, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), evt.ID); !ok || item.Summary != "Race Decline (New Time)" {
			t.Fatalf("trashed copy should keep organizer update in place: ok=%v item=%+v", ok, item)
		}
		writes := f.writesTo("race-decline.ics")
		if len(writes) < 2 {
			t.Fatalf("expected 412 Accept + rebased decline PUT, got %+v", writes)
		}
		last := writes[len(writes)-1]
		if last.Method != http.MethodPut || last.Status != 204 || last.ScheduleReply != "F" {
			t.Fatalf("rebased decline after superseded Accept = %+v", last)
		}
		assertContains(t, last.Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test")
		assertContains(t, last.Body, "COMMENT;X-OUTPOST-RSVP=1:Changed mind")
		if len(f.conflicts(t)) != 0 {
			t.Fatalf("expected zero conflicts after decline rebase succeeded, got %+v", f.conflicts(t))
		}
	})

	t.Run("already-declined delete with retrying queued PUT never resurrects duplicate live event", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "retrying-del.ics", caldavReceivedInvite("retry-del@other.test", "Retry Already Declined", "20270603", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		evt := subscriptionEvents(t, f.syncFixture)["Retry Already Declined"]

		// Decline with a 503 failure so a PUT remains queued in dav_pushes.
		f.provider.failNext("retrying-del.ics", http.StatusServiceUnavailable)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+evt.ID+"/response", evt.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Wait note",
		}, 200, "")
		f.awaitIdle(t)
		// Restore live, simulate a non-decline flag on the queued PUT (as if an
		// ordinary retrying PUT existed while the event is already declined),
		// then plain-delete the already-declined live event.
		restored := restoreCalendarTrashHTTP(t, f.syncFixture, evt.ID)
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `UPDATE dav_pushes SET is_decline = 0 WHERE event_id = ?`, restored.ID); err != nil {
			t.Fatal(err)
		}
		writesBefore := len(f.provider.written())
		f.change(t, http.MethodDelete, calendarEventsPath+"/"+restored.ID, restored.ETag, nil, 204, "")
		f.awaitIdle(t)
		// Deleting an already-declined event must NOT enqueue a new push immediately.
		if len(f.provider.written()) != writesBefore {
			t.Fatalf("already-declined delete should not queue a new push, got writes: %+v", f.provider.written()[writesBefore:])
		}
		// Now organizer edits remotely and backoff expires -> 412 + pull MUST NOT
		// resurrect a duplicate live event beside Trash because UpdateEventTrashLinkTx(ToTrash)
		// marked the existing queued PUT is_decline = TRUE!
		f.provider.put("home", "retrying-del.ics", caldavReceivedInvite("retry-del@other.test", "Retry Already Declined (Edited)", "20270603", "NEEDS-ACTION"))
		job := f.connectionJob(t, f.connectionID)
		f.pollAfter(t, 31*time.Second)
		f.waitJobChange(t, f.connectionID, job)
		f.awaitIdle(t)
		if _, live := subscriptionEvents(t, f.syncFixture)["Retry Already Declined (Edited)"]; live {
			t.Fatal("retrying queued PUT after already-declined delete must NOT resurrect a duplicate live event")
		}
		if item, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), evt.ID); !ok || item.Summary != "Retry Already Declined (Edited)" {
			t.Fatalf("trashed copy should remain in Trash with organizer edit: ok=%v item=%+v", ok, item)
		}
	})

	t.Run("Keep mine conflict resolution on rejected quiet decline preserves notify=false, comment, and zero duplicate live event", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "rejected-decline.ics", caldavReceivedInvite("rej-dec@other.test", "Rejected Quiet Decline", "20270604", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		evt := subscriptionEvents(t, f.syncFixture)["Rejected Quiet Decline"]

		// Provider rejects the decline PUT with 403 Forbidden -> creates a
		// Sync Conflict while keeping the Trash copy declined and NOT resurrecting live.
		f.provider.failNext("rejected-decline.ics", http.StatusForbidden)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+evt.ID+"/response", evt.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Private conflict note",
		}, 200, "")
		f.awaitIdle(t)

		if _, live := subscriptionEvents(t, f.syncFixture)["Rejected Quiet Decline"]; live {
			t.Fatal("rejected decline must NOT resurrect event live")
		}
		conflicts := f.conflicts(t)
		if len(conflicts) != 1 || conflicts[0].Reason != "rejected" {
			t.Fatalf("expected 1 rejected conflict, got %+v", conflicts)
		}
		// Verify Trash copy kept PARTSTAT=DECLINED (was not overwritten with remote NEEDS-ACTION).
		var trashedICal string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT ical FROM calendar_event_trash WHERE id = ?`, evt.ID).Scan(&trashedICal); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(trashedICal, "PARTSTAT=DECLINED") {
			t.Fatalf("rejected decline overwrote Trash copy with non-declined remote:\n%s", trashedICal)
		}

		// Resolve conflict via "Keep mine" (/overwrite) -> updates Trash copy in
		// place (ZERO duplicate live event!) and re-queues decline PUT carrying
		// Schedule-Reply: F and COMMENT;X-OUTPOST-RSVP=1:Private conflict note!
		f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, 204, "")
		f.awaitIdle(t)

		if _, live := subscriptionEvents(t, f.syncFixture)["Rejected Quiet Decline"]; live {
			t.Fatal("Keep mine on a decline conflict must NOT insert a duplicate live event")
		}
		if _, ok := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), evt.ID); !ok {
			t.Fatal("Keep mine on a decline conflict should keep the event in Calendar Trash")
		}
		writes := f.writesTo("rejected-decline.ics")
		if len(writes) != 2 || writes[0].Status != http.StatusForbidden {
			t.Fatalf("expected 403 + Keep-mine 204 PUT, got %+v", writes)
		}
		if writes[1].Method != http.MethodPut || writes[1].Status != 204 || writes[1].ScheduleReply != "F" {
			t.Fatalf("Keep mine retry lost Schedule-Reply: F or failed: %+v", writes[1])
		}
		assertContains(t, writes[1].Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test")
		assertContains(t, writes[1].Body, "COMMENT;X-OUTPOST-RSVP=1:Private conflict note")
		if len(f.conflicts(t)) != 0 {
			t.Fatalf("conflict should be cleared after Keep mine: %+v", f.conflicts(t))
		}
	})

	t.Run("organizer reschedule resetting remote PARTSTAT to NEEDS-ACTION keeps Trash declined and remote accept restores email link", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "reschedule-link.ics", caldavReceivedInvite("resched-link@other.test", "Linked Invite", "20270605", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		evt := subscriptionEvents(t, f.syncFixture)["Linked Invite"]

		// Attach a private email link to the event before declining.
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `
			INSERT INTO calendar_event_email_links (event_id, workspace_id, message_id, mail_account_id, message_id_header, subject, sender, sent_at, created_at, updated_at)
			SELECT ?, workspace_id, 'msg_linked_1', 'acc_linked_1', '<linked@other.test>', 'Invite email', 'boss@other.test', '2027-06-01T00:00:00Z', '2027-06-01T00:00:00Z', '2027-06-01T00:00:00Z'
			FROM calendar_events WHERE id = ?`, evt.ID, evt.ID); err != nil {
			t.Fatalf("seed email link: %v", err)
		}

		// Decline (lands cleanly on CalDAV).
		f.change(t, http.MethodPost, calendarEventsPath+"/"+evt.ID+"/response", evt.ETag, map[string]any{
			"status": "declined",
			"notify": false,
		}, 200, "")
		f.awaitIdle(t)

		// Organizer reschedules and resets remote PARTSTAT back to NEEDS-ACTION!
		f.provider.put("home", "reschedule-link.ics", caldavReceivedInvite("resched-link@other.test", "Linked Invite (Rescheduled)", "20270606", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		if _, live := subscriptionEvents(t, f.syncFixture)["Linked Invite (Rescheduled)"]; live {
			t.Fatal("organizer reschedule resetting remote PARTSTAT to NEEDS-ACTION must NOT resurrect trashed decline")
		}
		// Restore -> must STILL show Participation == "declined", and plain
		// delete must STILL recognize it as already declined (zero upstream writes!).
		writesBefore := len(f.provider.written())
		restored := restoreCalendarTrashHTTP(t, f.syncFixture, evt.ID)
		if restored.Participation != "declined" || restored.Summary != "Linked Invite (Rescheduled)" {
			t.Fatalf("restored after NEEDS-ACTION reschedule = summary:%q part:%q", restored.Summary, restored.Participation)
		}
		f.change(t, http.MethodDelete, calendarEventsPath+"/"+restored.ID, restored.ETag, nil, 204, "")
		f.awaitIdle(t)
		if len(f.provider.written()) != writesBefore {
			t.Fatalf("plain delete after NEEDS-ACTION reschedule must queue zero upstream writes, got %+v", f.provider.written()[writesBefore:])
		}

		// Remote changes to ACCEPTED from another device -> resurrects live,
		// clears Trash, AND restores the preserved email link!
		f.provider.put("home", "reschedule-link.ics", caldavReceivedInvite("resched-link@other.test", "Linked Invite (Rescheduled)", "20270606", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		liveEvt := subscriptionEvents(t, f.syncFixture)["Linked Invite (Rescheduled)"]
		if liveEvt.ID == "" {
			t.Fatal("remote ACCEPTED did not resurrect event live")
		}
		var linkedMsgID string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT message_id FROM calendar_event_email_links WHERE event_id = ?`, liveEvt.ID).Scan(&linkedMsgID); err != nil {
			t.Fatalf("remote ACCEPTED resurrection did not restore calendar_event_email_links: %v", err)
		}
		if linkedMsgID != "msg_linked_1" {
			t.Fatalf("restored email link message_id = %q, want msg_linked_1", linkedMsgID)
		}
	})
}
