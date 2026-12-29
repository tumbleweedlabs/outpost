package syncconn_test

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func googleRecurringReceivedInvite(id, summary, start, status string) map[string]any {
	return googleEvent(id, summary, start, map[string]any{
		"recurrence": []string{"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=5"},
		"organizer":  map[string]any{"email": "boss@other.test", "displayName": "Boss"},
		"attendees": []map[string]any{
			{"email": "boss@other.test", "displayName": "Boss", "organizer": true, "responseStatus": "accepted"},
			{"email": googlePrimary, "self": true, "responseStatus": status},
			{"email": "bob@other.test", "displayName": "Bob", "responseStatus": "accepted"},
		},
	})
}

func caldavRecurringReceivedInvite(uid, summary, startDT, endDT, partstat string, extraOverrides ...string) string {
	var b strings.Builder
	b.WriteString("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Provider//EN\r\nBEGIN:VEVENT\r\nUID:")
	b.WriteString(uid)
	b.WriteString("\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:")
	b.WriteString(startDT)
	b.WriteString("\r\nDTEND:")
	b.WriteString(endDT)
	b.WriteString("\r\nRRULE:FREQ=WEEKLY;COUNT=5\r\nSUMMARY:")
	b.WriteString(summary)
	b.WriteString("\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=")
	b.WriteString(partstat)
	b.WriteString(":mailto:alice@provider.test\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@other.test\r\nEND:VEVENT\r\n")
	for _, ov := range extraOverrides {
		b.WriteString(ov)
	}
	b.WriteString("END:VCALENDAR\r\n")
	return b.String()
}

func liveOccurrenceIDsForEvent(t *testing.T, f syncFixture, eventID, start, end string) []string {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet,
		"/api/v1/calendar/occurrences?start="+url.QueryEscape(start)+"&end="+url.QueryEscape(end)+"&timezone=UTC",
		nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	page := apiclient.Decode[httpapi.CalendarOccurrencePage](t, body)
	var ids []string
	for _, item := range page.Items {
		if item.ID == eventID {
			ids = append(ids, item.RecurrenceID)
		}
	}
	return ids
}

func containsString(list []string, target string) bool {
	for _, v := range list {
		if v == target {
			return true
		}
	}
	return false
}

func TestGoogleSyncedOccurrenceDeclineRecomposeAndRestoreHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWriteFixture(t)
	w := f.twoWay

	// Seed a weekly recurring Received Invitation on Mondays in April 2027 (America/New_York EDT = -04:00).
	f.google.put(googlePrimary, googleRecurringReceivedInvite("rec_inv", "Weekly Sync", "2027-04-05T10:00:00-04:00", "accepted"))
	f.syncNow(t, "succeeded")
	series := subscriptionEvents(t, f.syncFixture)["Weekly Sync"]
	if series.ID == "" {
		t.Fatal("Weekly Sync not synced")
	}

	apr12 := "2027-04-12T14:00:00Z"
	apr19 := "2027-04-19T14:00:00Z"
	apr26 := "2027-04-26T14:00:00Z"

	// 1. Decline Apr 12 via POST /response with notify:true + comment.
	//    - Hidden on live Calendar grid via local EXDATE (other dates stay live)
	//    - Partial Trash row created with trash_kind=occurrence, trash_reason=decline
	//    - Google receives ONE instance PATCH with sendUpdates=all + comment (NEVER GoogleDelete or master EXDATE)
	respBody := w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
		"status":        "declined",
		"scope":         "occurrence",
		"recurrence_id": apr12,
		"notify":        true,
		"comment":       "Out at dentist",
	}, http.StatusOK, "")
	answered := apiclient.Decode[httpapi.CalendarEventDocument](t, respBody)
	if answered.Participation != "declined" || answered.SyncState != "pending" {
		t.Fatalf("occurrence decline response = %+v", answered)
	}
	w.awaitIdle(t)

	liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
	if containsString(liveDates, apr12) {
		t.Fatalf("declined Apr 12 must be hidden from live grid, got %v", liveDates)
	}
	if !containsString(liveDates, apr19) || !containsString(liveDates, apr26) {
		t.Fatalf("remaining occurrences should stay live, got %v", liveDates)
	}
	// Live iCalendar has local hide EXDATE for Apr 12 (hides from /dav/, reminders, live search).
	liveICal := f.event(t, series.ID).ICalendar
	if !strings.Contains(liveICal, "EXDATE") {
		t.Fatalf("live series missing local hide EXDATE:\n%s", liveICal)
	}

	// Verify Google writes: ONLY instance PATCH on rec_inv_20270412T140000Z, NEVER DELETE or master PATCH.
	for _, req := range f.google.writes() {
		if req.Method == http.MethodDelete {
			t.Fatalf("synced occurrence decline must NEVER send GoogleDelete: %+v", req)
		}
		if req.Path == googleEventPath(googlePrimary, "rec_inv") {
			t.Fatalf("synced occurrence decline must NEVER patch master recurrence/EXDATE: %+v", req)
		}
	}
	apr12Path := googleEventPath(googlePrimary, "rec_inv_20270412T140000Z")
	apr12Writes := googleWritesTo(f.google, apr12Path)
	if len(apr12Writes) != 1 {
		t.Fatalf("expected 1 instance PATCH for Apr 12, got %+v", apr12Writes)
	}
	assertGoogleWriteSendUpdates(t, apr12Writes[0], http.MethodPatch, apr12Writes[0].IfMatch, "all", []string{"attendees"}, []string{"start", "end", "summary"})
	if me := googleAttendee(f.google.get(googlePrimary, "rec_inv_20270412T140000Z"), googlePrimary); me == nil || me["responseStatus"] != "declined" || me["comment"] != "Out at dentist" {
		t.Fatalf("Google Apr 12 attendee = %+v, want declined + comment", me)
	}

	// Partial Trash row exists with trash_kind=occurrence, trash_reason=decline.
	trashItems := listCalendarTrashHTTP(t, f.syncFixture)
	var apr12Trash httpapi.CalendarTrashItemResource
	for _, item := range trashItems {
		if item.ParentEventID == series.ID && item.RecurrenceID == apr12 {
			apr12Trash = item
			break
		}
	}
	if apr12Trash.ID == "" || apr12Trash.TrashKind != "occurrence" || apr12Trash.TrashReason != "decline" {
		t.Fatalf("expected partial Trash row for Apr 12, got %+v", trashItems)
	}

	// 2. Decline a SECOND occurrence (Apr 19) via DELETE with notify:false.
	//    Outbound sync MUST re-compose Apr 12 so Google NEVER sees an EXDATE/GoogleDelete for Apr 12!
	latestSeries := f.event(t, series.ID)
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+series.ID+"?scope=occurrence&recurrence_id="+url.QueryEscape(apr19), latestSeries.ETag, map[string]any{
		"notify": false,
	}, http.StatusNoContent, "")
	w.awaitIdle(t)

	for _, req := range f.google.writes() {
		if req.Method == http.MethodDelete {
			t.Fatalf("declining 2nd occurrence must NEVER emit GoogleDelete for 1st occurrence: %+v", req)
		}
	}
	apr19Path := googleEventPath(googlePrimary, "rec_inv_20270419T140000Z")
	apr19Writes := googleWritesTo(f.google, apr19Path)
	if len(apr19Writes) != 1 {
		t.Fatalf("expected 1 instance PATCH for Apr 19, got %+v", apr19Writes)
	}
	assertGoogleWriteSendUpdates(t, apr19Writes[0], http.MethodPatch, apr19Writes[0].IfMatch, "none", []string{"attendees"}, []string{"start", "end"})
	if me := googleAttendee(f.google.get(googlePrimary, "rec_inv_20270419T140000Z"), googlePrimary); me == nil || me["responseStatus"] != "declined" {
		t.Fatalf("Google Apr 19 attendee = %+v, want declined", me)
	}
	// Apr 12 must STILL be declined (not cancelled/deleted) on Google!
	if g12 := f.google.get(googlePrimary, "rec_inv_20270412T140000Z"); g12 == nil || g12["status"] == "cancelled" {
		t.Fatalf("Google Apr 12 was unexpectedly deleted/cancelled: %+v", g12)
	}

	// 3. Restore Apr 12 from Calendar Trash -> removes local EXDATE, merges declined
	//    override back into live series preserving UID & provider identity, clears
	//    partial Trash row, and sends NOTHING upstream!
	writesBeforeRestore := len(f.google.writes())
	restored := restoreCalendarTrashHTTP(t, f.syncFixture, apr12Trash.ID)
	w.awaitIdle(t)
	if !restored.WasDeclined || restored.RecurrenceID != apr12 || restored.Participation != "declined" || restored.ID != series.ID {
		t.Fatalf("restored occurrence = %+v", restored)
	}
	if len(f.google.writes()) != writesBeforeRestore {
		t.Fatalf("restoring synced declined occurrence must send ZERO upstream writes, got %+v", f.google.writes()[writesBeforeRestore:])
	}
	liveDates = liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
	if !containsString(liveDates, apr12) || containsString(liveDates, apr19) {
		t.Fatalf("after restoring Apr 12, expected Apr 12 live and Apr 19 still hidden, got %v", liveDates)
	}
	if _, still := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), apr12Trash.ID); still {
		t.Fatal("Apr 12 partial Trash row should be cleared on restore")
	}

	// 4. Plain DELETE of already-declined restored Apr 12 moves it back to Trash
	//    locally with ZERO upstream writes, then restore again and click Accept!
	writesBeforeDel := len(f.google.writes())
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+series.ID+"?scope=occurrence&recurrence_id="+url.QueryEscape(apr12), restored.ETag, nil, http.StatusNoContent, "")
	w.awaitIdle(t)
	if len(f.google.writes()) != writesBeforeDel {
		t.Fatalf("plain DELETE of already-declined occurrence must send ZERO upstream writes, got %+v", f.google.writes()[writesBeforeDel:])
	}
	var apr12Trash2 httpapi.CalendarTrashItemResource
	for _, item := range listCalendarTrashHTTP(t, f.syncFixture) {
		if item.ParentEventID == series.ID && item.RecurrenceID == apr12 {
			apr12Trash2 = item
			break
		}
	}
	if apr12Trash2.ID == "" || apr12Trash2.TrashReason != "decline" {
		t.Fatalf("expected re-trashed Apr 12 with trash_reason=decline, got %+v", apr12Trash2)
	}

	// Restore again, then Accept Apr 12 -> pushes ONE instance PATCH for Apr 12
	// while keeping Apr 19 re-composed (NEVER deleting Apr 19 on Google!).
	restored2 := restoreCalendarTrashHTTP(t, f.syncFixture, apr12Trash2.ID)
	w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", restored2.ETag, map[string]any{
		"status":        "accepted",
		"scope":         "occurrence",
		"recurrence_id": apr12,
	}, http.StatusOK, "")
	w.awaitIdle(t)
	if me := googleAttendee(f.google.get(googlePrimary, "rec_inv_20270412T140000Z"), googlePrimary); me == nil || me["responseStatus"] != "accepted" {
		t.Fatalf("Google Apr 12 after restore+Accept = %+v, want accepted", me)
	}
	if g19 := f.google.get(googlePrimary, "rec_inv_20270419T140000Z"); g19 == nil || g19["status"] == "cancelled" {
		t.Fatalf("Google Apr 19 was deleted when accepting Apr 12: %+v", g19)
	}
	for _, req := range f.google.writes() {
		if req.Method == http.MethodDelete {
			t.Fatalf("Google must NEVER receive DELETE across decline/restore/accept flow: %+v", req)
		}
	}
}

func TestCalDAVSyncedOccurrenceDeclineRecomposeAndRestoreHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)

	f.provider.put("home", "weekly-inv.ics", caldavRecurringReceivedInvite("weekly-inv@other.test", "Team Standup", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
	f.syncNow(t, "succeeded")
	series := subscriptionEvents(t, f.syncFixture)["Team Standup"]
	if series.ID == "" {
		t.Fatal("Team Standup not synced")
	}

	apr12 := "2027-04-12T14:00:00Z"
	apr19 := "2027-04-19T14:00:00Z"

	// 1. Decline Apr 12 quietly with a note -> local EXDATE hides it, CalDAV PUT
	//    uploads declined RECURRENCE-ID override (NO EXDATE!) + Schedule-Reply: F + scoped COMMENT.
	f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
		"status":        "declined",
		"scope":         "occurrence",
		"recurrence_id": apr12,
		"notify":        false,
		"comment":       "Skipping week 2",
	}, http.StatusOK, "")
	f.awaitIdle(t)

	liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
	if containsString(liveDates, apr12) || !containsString(liveDates, apr19) {
		t.Fatalf("unexpected live occurrences after CalDAV decline: %v", liveDates)
	}
	writes := f.writesTo("weekly-inv.ics")
	if len(writes) != 1 || writes[0].Method != http.MethodPut || writes[0].ScheduleReply != "F" {
		t.Fatalf("expected 1 quiet CalDAV PUT, got %+v", writes)
	}
	if strings.Contains(writes[0].Body, "EXDATE") {
		t.Fatalf("CalDAV PUT must NEVER upload local hide EXDATE:\n%s", writes[0].Body)
	}
	assertContains(t, writes[0].Body, "RECURRENCE-ID:20270412T140000Z", "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test", "COMMENT;X-OUTPOST-RSVP=1:Skipping week 2")
	masterEnd := strings.Index(writes[0].Body, "END:VEVENT\r\n")
	if strings.Contains(writes[0].Body[:masterEnd], "PARTSTAT=DECLINED") || strings.Contains(writes[0].Body[:masterEnd], "Skipping week 2") {
		t.Fatalf("CalDAV occurrence decline leaked onto master VEVENT:\n%s", writes[0].Body)
	}

	// 2. Decline Apr 19 too -> CalDAV PUT has BOTH declined overrides and ZERO EXDATEs!
	latest := f.event(t, series.ID)
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+series.ID+"?scope=occurrence&recurrence_id="+url.QueryEscape(apr19), latest.ETag, map[string]any{
		"notify": true,
	}, http.StatusNoContent, "")
	f.awaitIdle(t)

	writes = f.writesTo("weekly-inv.ics")
	if len(writes) != 2 || writes[1].ScheduleReply != "" {
		t.Fatalf("expected 2nd notify=true CalDAV PUT, got %+v", writes)
	}
	if strings.Contains(writes[1].Body, "EXDATE") {
		t.Fatalf("2nd CalDAV PUT leaked local hide EXDATE:\n%s", writes[1].Body)
	}
	assertContains(t, writes[1].Body, "RECURRENCE-ID:20270412T140000Z", "RECURRENCE-ID:20270419T140000Z")

	// 3. Restore Apr 12 -> zero upstream writes, Apr 12 live as declined, Apr 19 still hidden.
	var apr12Trash httpapi.CalendarTrashItemResource
	for _, item := range listCalendarTrashHTTP(t, f.syncFixture) {
		if item.ParentEventID == series.ID && item.RecurrenceID == apr12 {
			apr12Trash = item
			break
		}
	}
	if apr12Trash.ID == "" {
		t.Fatal("Apr 12 Trash row missing")
	}
	writesBefore := len(f.provider.written())
	restored := restoreCalendarTrashHTTP(t, f.syncFixture, apr12Trash.ID)
	f.awaitIdle(t)
	if !restored.WasDeclined || restored.RecurrenceID != apr12 || restored.Participation != "declined" {
		t.Fatalf("CalDAV restored occurrence = %+v", restored)
	}
	if len(f.provider.written()) != writesBefore {
		t.Fatalf("CalDAV restore must send ZERO upstream writes, got %+v", f.provider.written()[writesBefore:])
	}

	// 4. Accept Apr 12 -> CalDAV PUT updates Apr 12 to ACCEPTED while STILL
	//    keeping Apr 19's declined override (NO EXDATE for Apr 19!).
	f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", restored.ETag, map[string]any{
		"status":        "accepted",
		"scope":         "occurrence",
		"recurrence_id": apr12,
	}, http.StatusOK, "")
	f.awaitIdle(t)
	writes = f.writesTo("weekly-inv.ics")
	lastPut := writes[len(writes)-1]
	if strings.Contains(lastPut.Body, "EXDATE") {
		t.Fatalf("CalDAV PUT after Accept leaked local hide EXDATE for Apr 19:\n%s", lastPut.Body)
	}
	assertContains(t, lastPut.Body, "RECURRENCE-ID:20270412T140000Z", "RECURRENCE-ID:20270419T140000Z")
}

func permanentDeleteTrashHTTP(t *testing.T, f syncFixture, trashID string) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodDelete, calendarTrashPath+"/"+trashID, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
}

func emptyCalendarTrashHTTP(t *testing.T, f syncFixture) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarTrashPath+"/empty", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
}

func previewDisconnectCountsHTTP(t *testing.T, f syncFixture, connectionID string) (int, int) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, connectionsPath+"/"+connectionID+"/disconnect", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	got := apiclient.Decode[struct {
		Events   int `json:"events"`
		Contacts int `json:"contacts"`
	}](t, body)
	return got.Events, got.Contacts
}

func runCalendarTrashExpiryJob(t *testing.T, f syncFixture) {
	t.Helper()
	job, err := f.TI.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		Kind:        jobs.KindPurgeTrashedCalendarEvents,
		Pool:        jobs.PoolMaintenance,
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("enqueue calendar trash expiry job: %v", err)
	}
	var lastStatus string
	apiclient.EventuallyDesc(t, syncWaitLimit, func() string {
		return fmt.Sprintf("maintenance job %s to finish (last=%q)", job.ID, lastStatus)
	}, func() bool {
		var status string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT status FROM jobs WHERE id = ?`, job.ID).Scan(&status); err != nil {
			return false
		}
		lastStatus = status
		if status == string(jobs.StatusFailed) || status == string(jobs.StatusCancelled) {
			t.Fatalf("maintenance job %s ended with status %s", job.ID, status)
		}
		return status == string(jobs.StatusSucceeded)
	})
}

func findOccurrenceTrash(t *testing.T, f syncFixture, parentID, recurrenceID string) (httpapi.CalendarTrashItemResource, bool) {
	t.Helper()
	for _, item := range listCalendarTrashHTTP(t, f) {
		if item.TrashKind == "occurrence" && item.RecurrenceID == recurrenceID && (parentID == "" || item.ParentEventID == parentID) {
			return item, true
		}
	}
	return httpapi.CalendarTrashItemResource{}, false
}

func suppressionCountForCalendar(t *testing.T, f syncFixture, calendarID string) int {
	t.Helper()
	var n int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM calendar_decline_suppressions WHERE calendar_id = ?`, calendarID).Scan(&n); err != nil {
		t.Fatalf("count suppressions: %v", err)
	}
	return n
}

func TestGoogleSyncedOccurrencePullResyncAndSuppressionHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWriteFixture(t)
	w := f.twoWay

	// Seed a recurring Received Invitation plus three whole-event Received Invitations
	// (for permanent delete, Empty Trash, and 30-day expiry suppression checks).
	f.google.put(googlePrimary, googleRecurringReceivedInvite("rec_life", "Weekly Review", "2027-04-05T10:00:00-04:00", "accepted"))
	f.google.put(googlePrimary, googleReceivedInvite("sup_perm", "Suppressed Perm", "2027-04-06T10:00:00-04:00", "needsAction"))
	f.google.put(googlePrimary, googleReceivedInvite("sup_empty", "Suppressed Empty", "2027-04-07T10:00:00-04:00", "needsAction"))
	f.google.put(googlePrimary, googleReceivedInvite("sup_expire", "Suppressed Expire", "2027-04-08T10:00:00-04:00", "needsAction"))
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.syncFixture)
	series := events["Weekly Review"]

	apr12 := "2027-04-12T14:00:00Z"
	apr19 := "2027-04-19T14:00:00Z"
	apr26 := "2027-04-26T14:00:00Z"
	may03 := "2027-05-03T14:00:00Z"

	// Decline Apr 12, Apr 19, Apr 26.
	w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": apr12, "notify": false,
	}, http.StatusOK, "")
	w.awaitIdle(t)
	w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": apr19, "notify": false,
	}, http.StatusOK, "")
	w.awaitIdle(t)
	w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": apr26, "notify": false,
	}, http.StatusOK, "")
	w.awaitIdle(t)

	// 1. Organizer edits declined Apr 12 occurrence (moving room/title) AND edits
	//    the series master -> pull updates Trash in place and live series master
	//    while keeping Apr 12 hidden with ZERO upstream writes!
	writesBeforePull := len(f.google.writes())
	editedMaster := googleRecurringReceivedInvite("rec_life", "Weekly Review (Renamed)", "2027-04-05T10:00:00-04:00", "accepted")
	f.google.put(googlePrimary, editedMaster)
	editedApr12 := googleEvent("rec_life_20270412T140000Z", "Weekly Review (Special Room)", "2027-04-12T11:00:00-04:00", map[string]any{
		"iCalUID":           "rec_life@google.com",
		"recurringEventId":  "rec_life",
		"originalStartTime": map[string]any{"dateTime": "2027-04-12T10:00:00-04:00", "timeZone": "America/New_York"},
		"location":          "Boardroom B",
		"organizer":         map[string]any{"email": "boss@other.test", "displayName": "Boss"},
		"attendees": []map[string]any{
			{"email": "boss@other.test", "organizer": true, "responseStatus": "accepted"},
			{"email": googlePrimary, "self": true, "responseStatus": "declined"},
		},
	})
	f.google.put(googlePrimary, editedApr12)
	f.syncNow(t, "succeeded")
	if len(f.google.writes()) != writesBeforePull {
		t.Fatalf("pull after organizer edit must NOT push an EXDATE upstream, got %+v", f.google.writes()[writesBeforePull:])
	}
	liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
	if containsString(liveDates, apr12) || containsString(liveDates, apr19) || containsString(liveDates, apr26) {
		t.Fatalf("declined occurrences must stay hidden after organizer edit pull: %v", liveDates)
	}
	if got := f.event(t, series.ID).Summary; got != "Weekly Review (Renamed)" {
		t.Fatalf("master summary after pull = %q, want renamed", got)
	}
	apr12Trash, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr12)
	if !ok || apr12Trash.Summary != "Weekly Review (Special Room)" || apr12Trash.Location != "Boardroom B" {
		t.Fatalf("trashed Apr 12 was not updated in place: ok=%v item=%+v", ok, apr12Trash)
	}

	// 2. Full resync (410 Gone) keeps all declined occurrences hidden in Trash.
	f.google.expireTokens()
	f.syncNow(t, "succeeded")
	liveDates = liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
	if containsString(liveDates, apr12) || containsString(liveDates, apr19) || containsString(liveDates, apr26) {
		t.Fatalf("full resync resurrected declined occurrences: %v", liveDates)
	}

	// 3. Remote PARTSTAT changes to accepted (Apr 19) -> resurrects live and clears Trash.
	acceptedApr19 := googleEvent("rec_life_20270419T140000Z", "Weekly Review (Renamed)", "2027-04-19T10:00:00-04:00", map[string]any{
		"iCalUID":           "rec_life@google.com",
		"recurringEventId":  "rec_life",
		"originalStartTime": map[string]any{"dateTime": "2027-04-19T10:00:00-04:00", "timeZone": "America/New_York"},
		"organizer":         map[string]any{"email": "boss@other.test"},
		"attendees": []map[string]any{
			{"email": "boss@other.test", "organizer": true, "responseStatus": "accepted"},
			{"email": googlePrimary, "self": true, "responseStatus": "accepted"},
		},
	})
	f.google.put(googlePrimary, acceptedApr19)
	f.syncNow(t, "succeeded")
	liveDates = liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
	if !containsString(liveDates, apr19) {
		t.Fatalf("remote accepted Apr 19 did not resurrect live: %v", liveDates)
	}
	if _, still := findOccurrenceTrash(t, f.syncFixture, series.ID, apr19); still {
		t.Fatal("remote accepted Apr 19 still in Trash")
	}

	// 4. Organizer cancels declined Apr 26 remotely -> marks Apr 26 Trash row cancelled.
	f.google.put(googlePrimary, map[string]any{
		"kind":              "calendar#event",
		"id":                "rec_life_20270426T140000Z",
		"status":            "cancelled",
		"iCalUID":           "rec_life@google.com",
		"recurringEventId":  "rec_life",
		"originalStartTime": map[string]any{"dateTime": "2027-04-26T10:00:00-04:00", "timeZone": "America/New_York"},
	})
	f.syncNow(t, "succeeded")
	apr26Trash, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr26)
	if !ok || apr26Trash.CancelledAt == "" {
		t.Fatalf("organizer cancelled Apr 26 should mark cancelled_at: ok=%v item=%+v", ok, apr26Trash)
	}
	cancelRestore := restoreCalendarTrashHTTP(t, f.syncFixture, apr26Trash.ID)
	if !cancelRestore.OrganizerCancelled || !cancelRestore.WasDeclined {
		t.Fatalf("restore of cancelled occurrence = %+v", cancelRestore)
	}

	// 5. Post-purge suppression via PERMANENT DELETE (both whole-event and occurrence):
	//    - Permanently delete trashed Apr 12 occurrence and trashed sup_perm whole event.
	supPerm := events["Suppressed Perm"]
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+supPerm.ID, supPerm.ETag, map[string]any{"notify": false}, http.StatusNoContent, "")
	w.awaitIdle(t)
	permanentDeleteTrashHTTP(t, f.syncFixture, supPerm.ID)
	permanentDeleteTrashHTTP(t, f.syncFixture, apr12Trash.ID)

	//    - Organizer reschedules BOTH resetting remote PARTSTAT to needsAction,
	//      followed by incremental pull + full resync -> neither resurrects live nor recreates Trash!
	reschedPerm := googleReceivedInvite("sup_perm", "Suppressed Perm (Rescheduled)", "2027-04-06T12:00:00-04:00", "needsAction")
	f.google.put(googlePrimary, reschedPerm)
	editedApr12["summary"] = "Weekly Review (Still Suppressed)"
	editedApr12["attendees"] = []map[string]any{
		{"email": "boss@other.test", "organizer": true, "responseStatus": "accepted"},
		{"email": googlePrimary, "self": true, "responseStatus": "needsAction"},
	}
	f.google.put(googlePrimary, editedApr12)
	f.syncNow(t, "succeeded")
	f.google.expireTokens()
	f.syncNow(t, "succeeded")

	if _, live := subscriptionEvents(t, f.syncFixture)["Suppressed Perm (Rescheduled)"]; live {
		t.Fatal("suppressed whole event must NOT resurrect while declined/needsAction")
	}
	if _, inTrash := findTrashItemByID(listCalendarTrashHTTP(t, f.syncFixture), supPerm.ID); inTrash {
		t.Fatal("suppressed whole event must NOT recreate a Trash row")
	}
	liveDates = liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
	if containsString(liveDates, apr12) {
		t.Fatalf("suppressed Apr 12 occurrence resurrected live: %v", liveDates)
	}
	if _, inTrash := findOccurrenceTrash(t, f.syncFixture, series.ID, apr12); inTrash {
		t.Fatal("suppressed Apr 12 must NOT recreate a Trash row")
	}

	//    - Declining May 03 while Apr 12 is post-purge suppressed MUST STILL re-compose
	//      Apr 12's declined override so Google NEVER sends GoogleDelete for Apr 12!
	w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": may03, "notify": false,
	}, http.StatusOK, "")
	w.awaitIdle(t)
	for _, req := range f.google.writes() {
		if req.Method == http.MethodDelete {
			t.Fatalf("outbound push with suppressed Apr 12 must NEVER send GoogleDelete: %+v", req)
		}
	}

	//    - Accepting suppressed sup_perm and marking suppressed Apr 12 tentative elsewhere
	//      resurrects BOTH live and clears their suppression markers!
	f.google.put(googlePrimary, googleReceivedInvite("sup_perm", "Suppressed Perm (Rescheduled)", "2027-04-06T12:00:00-04:00", "accepted"))
	editedApr12["attendees"] = []map[string]any{
		{"email": "boss@other.test", "organizer": true, "responseStatus": "accepted"},
		{"email": googlePrimary, "self": true, "responseStatus": "tentative"},
	}
	f.google.put(googlePrimary, editedApr12)
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.syncFixture)["Suppressed Perm (Rescheduled)"]; !live {
		t.Fatal("remote accepted did not resurrect suppressed whole event live")
	}
	liveDates = liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
	if !containsString(liveDates, apr12) {
		t.Fatalf("remote tentative did not resurrect suppressed Apr 12 live: %v", liveDates)
	}

	// 6. Post-purge suppression via EMPTY TRASH (whole-event + occurrence):
	supEmpty := events["Suppressed Empty"]
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+supEmpty.ID, supEmpty.ETag, map[string]any{"notify": false}, http.StatusNoContent, "")
	w.awaitIdle(t)
	// May 03 is currently in Trash alongside supEmpty. Empty Trash purges both!
	emptyCalendarTrashHTTP(t, f.syncFixture)
	f.google.expireTokens()
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.syncFixture)["Suppressed Empty"]; live {
		t.Fatal("Empty Trash whole-event decline resurrected on full resync")
	}
	if containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), may03) {
		t.Fatal("Empty Trash occurrence decline resurrected on full resync")
	}

	// 7. Post-purge suppression via 30-DAY RETENTION EXPIRY (internal/jobs/maintenance.go):
	supExpire := events["Suppressed Expire"]
	w.change(t, http.MethodDelete, calendarEventsPath+"/"+supExpire.ID, supExpire.ETag, map[string]any{"notify": false}, http.StatusNoContent, "")
	w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": apr19, "notify": false,
	}, http.StatusOK, "")
	w.awaitIdle(t)
	expiredAt := db.FormatTime(f.TI.Clock.Now().UTC().Add(-31 * 24 * time.Hour))
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `UPDATE calendar_event_trash SET deleted_at = ?`, expiredAt); err != nil {
		t.Fatalf("backdate calendar_event_trash for 30-day expiry: %v", err)
	}
	runCalendarTrashExpiryJob(t, f.syncFixture)
	if len(listCalendarTrashHTTP(t, f.syncFixture)) != 0 {
		t.Fatalf("expected Trash empty after 30-day expiry, got %+v", listCalendarTrashHTTP(t, f.syncFixture))
	}
	f.google.expireTokens()
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.syncFixture)["Suppressed Expire"]; live {
		t.Fatal("30-day expired whole-event decline resurrected on full resync")
	}
	if containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), apr19) {
		t.Fatal("30-day expired occurrence decline resurrected on full resync")
	}

	// 8. Organizer deleting a suppressed whole event remotely clears its suppression marker!
	beforeDeleteSup := suppressionCountForCalendar(t, f.syncFixture, w.cal.ID)
	f.google.remove(googlePrimary, "sup_expire")
	f.syncNow(t, "succeeded")
	afterDeleteSup := suppressionCountForCalendar(t, f.syncFixture, w.cal.ID)
	if afterDeleteSup >= beforeDeleteSup {
		t.Fatalf("organizer remote delete did not clear suppression marker: before=%d after=%d", beforeDeleteSup, afterDeleteSup)
	}
}

func TestCalDAVSyncedOccurrencePullSuppressionDisconnectAndInFlightHTTP(t *testing.T) {
	t.Parallel()

	t.Run("in-flight occurrence decline 412 rebase, suppression, and disconnect cleanup", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "standup.ics", caldavRecurringReceivedInvite("standup-cd@other.test", "CalDAV Standup", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.provider.put("home", "whole-sup.ics", caldavReceivedInvite("whole-sup@other.test", "Whole CalDAV Invite", "20270406", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		events := subscriptionEvents(t, f.syncFixture)
		series := events["CalDAV Standup"]
		whole := events["Whole CalDAV Invite"]
		apr12 := "2027-04-12T14:00:00Z"
		apr19 := "2027-04-19T14:00:00Z"

		// 1. In-flight single-occurrence decline hits 412 because organizer edited
		//    the series remotely while decline was queued -> rebases cleanly
		//    preserving Schedule-Reply: F + scoped COMMENT, keeps Apr 12 hidden,
		//    updates Trash in place, NEVER uploads EXDATE!
		started := make(chan struct{})
		release := make(chan struct{})
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "standup.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Conflict with flight",
		}, http.StatusOK, "")
		<-started
		// Organizer updates remote series while decline is in flight.
		f.provider.put("home", "standup.ics", caldavRecurringReceivedInvite("standup-cd@other.test", "CalDAV Standup (New Agenda)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		close(release)
		f.awaitIdle(t)

		writes := f.writesTo("standup.ics")
		if len(writes) < 2 || writes[0].Status != http.StatusPreconditionFailed {
			t.Fatalf("expected 412 + rebased 204 PUT, got %+v", writes)
		}
		last := writes[len(writes)-1]
		if last.Method != http.MethodPut || last.Status != 204 || last.ScheduleReply != "F" {
			t.Fatalf("rebased CalDAV occurrence decline PUT = %+v", last)
		}
		if strings.Contains(last.Body, "EXDATE") {
			t.Fatalf("rebased CalDAV occurrence decline leaked EXDATE:\n%s", last.Body)
		}
		assertContains(t, last.Body, "SUMMARY:CalDAV Standup (New Agenda)", "RECURRENCE-ID:20270412T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test",
			"COMMENT;X-OUTPOST-RSVP=1:Conflict with flight")
		if containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), apr12) {
			t.Fatal("412 rebase must NOT resurrect declined Apr 12 occurrence live")
		}
		apr12Trash, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr12)
		if !ok || apr12Trash.Summary != "CalDAV Standup (New Agenda)" {
			t.Fatalf("trashed Apr 12 should reflect organizer edit after 412 rebase: ok=%v item=%+v", ok, apr12Trash)
		}

		// 2. Permanent delete both whole-event and Apr 12 occurrence -> suppressed
		//    across incremental pull and full resync!
		f.change(t, http.MethodDelete, calendarEventsPath+"/"+whole.ID, whole.ETag, map[string]any{"notify": false}, http.StatusNoContent, "")
		f.awaitIdle(t)
		permanentDeleteTrashHTTP(t, f.syncFixture, whole.ID)
		permanentDeleteTrashHTTP(t, f.syncFixture, apr12Trash.ID)
		if suppressionCountForCalendar(t, f.syncFixture, f.cal.ID) != 2 {
			t.Fatalf("expected 2 suppression markers, got %d", suppressionCountForCalendar(t, f.syncFixture, f.cal.ID))
		}
		f.provider.expireTokens()
		f.syncNow(t, "succeeded")
		if _, live := subscriptionEvents(t, f.syncFixture)["Whole CalDAV Invite"]; live {
			t.Fatal("CalDAV suppressed whole event resurrected on full resync")
		}
		if containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), apr12) {
			t.Fatal("CalDAV suppressed Apr 12 occurrence resurrected on full resync")
		}

		// 3. Declining Apr 19 while Apr 12 is suppressed STILL re-composes Apr 12 (NO EXDATE!).
		//    Also verify live search vs in:trash, remote ACCEPTED resurrection of
		//    suppressed Apr 12, and organizer EXDATE cancellation of trashed Apr 19.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr19, "notify": false,
		}, http.StatusOK, "")
		f.awaitIdle(t)
		writes = f.writesTo("standup.ics")
		last = writes[len(writes)-1]
		if strings.Contains(last.Body, "EXDATE") {
			t.Fatalf("CalDAV PUT with suppressed Apr 12 leaked EXDATE:\n%s", last.Body)
		}
		assertContains(t, last.Body, "RECURRENCE-ID:20270412T140000Z", "RECURRENCE-ID:20270419T140000Z")

		// Remote ACCEPTED on suppressed Apr 12 resurrects Apr 12 live & clears its
		// suppression marker; organizer EXDATE on trashed Apr 19 marks Apr 19 cancelled!
		apr12AcceptedOverride := "BEGIN:VEVENT\r\nUID:standup-cd@other.test\r\nDTSTAMP:20260101T000000Z\r\n" +
			"RECURRENCE-ID:20270412T140000Z\r\nDTSTART:20270412T140000Z\r\nDTEND:20270412T143000Z\r\n" +
			"SUMMARY:CalDAV Standup (New Agenda)\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\nEND:VEVENT\r\n"
		remoteUpdated := strings.Replace(
			caldavRecurringReceivedInvite("standup-cd@other.test", "CalDAV Standup (New Agenda)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED", apr12AcceptedOverride),
			"RRULE:FREQ=WEEKLY;COUNT=5\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=5\r\nEXDATE:20270419T140000Z\r\n",
			1,
		)
		f.provider.put("home", "standup.ics", remoteUpdated)
		f.syncNow(t, "succeeded")
		if !containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), apr12) {
			t.Fatal("CalDAV remote ACCEPTED did not resurrect suppressed Apr 12 live")
		}
		apr19Trash, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr19)
		if !ok || apr19Trash.CancelledAt == "" {
			t.Fatalf("CalDAV organizer EXDATE did not mark trashed Apr 19 cancelled: ok=%v item=%+v", ok, apr19Trash)
		}

		// 4. Disconnecting sync connection with keep_copies:true MUST clear all
		//    suppression markers for that connection's Calendars!
		evCount, ctCount := previewDisconnectCountsHTTP(t, f.syncFixture, f.connectionID)
		f.disconnectAll(t, f.connectionID, evCount, ctCount, true)
		if got := suppressionCountForCalendar(t, f.syncFixture, f.cal.ID); got != 0 {
			t.Fatalf("disconnect (keep_copies=true) left %d suppression markers behind", got)
		}
	})

	t.Run("disconnect with keep_copies=false clears suppression markers", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "disc-sup.ics", caldavReceivedInvite("disc-sup@other.test", "Disconnect Suppressed", "20270410", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		evt := subscriptionEvents(t, f.syncFixture)["Disconnect Suppressed"]
		f.change(t, http.MethodDelete, calendarEventsPath+"/"+evt.ID, evt.ETag, map[string]any{"notify": false}, http.StatusNoContent, "")
		f.awaitIdle(t)
		permanentDeleteTrashHTTP(t, f.syncFixture, evt.ID)
		if suppressionCountForCalendar(t, f.syncFixture, f.cal.ID) != 1 {
			t.Fatalf("expected 1 suppression marker before disconnect")
		}
		evCount, ctCount := previewDisconnectCountsHTTP(t, f.syncFixture, f.connectionID)
		f.disconnectAll(t, f.connectionID, evCount, ctCount, false)
		if got := suppressionCountForCalendar(t, f.syncFixture, f.cal.ID); got != 0 {
			t.Fatalf("disconnect (keep_copies=false) left %d suppression markers behind", got)
		}
	})

	t.Run("same-ETag pull while occurrence decline push is queued never resurrects live and /dav/ hides declined occurrence", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "queued-occ.ics", caldavRecurringReceivedInvite("queued-occ@other.test", "Queued Standup", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Queued Standup"]
		apr12 := "2027-04-12T14:00:00Z"

		// Expose the synced calendar over Outpost /dav/ so we can verify native
		// DAV clients see the local hide EXDATE (and no declined override).
		expResp, expBody := f.post(t, syncCollectionsPath+"/"+f.collection(t, "Home").ID+"/dav-exposure", map[string]bool{"dav_exposed": true})
		apiclient.AssertStatus(t, expResp, expBody, http.StatusNoContent, "")

		// Fail first TWO PUTs with 503 so the occurrence decline stays queued
		// through the subsequent full resync fetch (same remote ETag), then
		// succeeds on the third attempt.
		f.provider.failNext("queued-occ.ics", http.StatusServiceUnavailable, http.StatusServiceUnavailable)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Queued note",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// Verify Outpost /dav/ serves the live series WITH the local hide EXDATE
		// and WITHOUT the declined override while it sits in Calendar Trash.
		davClient := newDAVFixtureClient(t, f.syncFixture, "read_write")
		davResp, davBody := davRequest(t, f.TI, http.MethodGet, davClient.home+f.cal.Slug+"/"+series.ID+".ics", "", davClient.username, davClient.password, nil)
		assertDAVStatus(t, davResp, davBody, http.StatusOK)
		if !strings.Contains(davBody, "EXDATE:20270412T140000Z") || strings.Contains(davBody, "RECURRENCE-ID:20270412T140000Z") {
			t.Fatalf("Outpost /dav/ did not hide declined synced occurrence via local EXDATE:\n%s", davBody)
		}

		// Force a full resync (expired sync token) while the decline push is STILL
		// queued (2nd PUT returns 503, then fetch sees the same remote ETag) ->
		// must NOT resurrect Apr 12 live or lose the queued push!
		f.provider.expireTokens()
		f.syncNow(t, "succeeded")
		if containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), apr12) {
			t.Fatal("full resync while occurrence decline push is still queued resurrected Apr 12 live")
		}
		if _, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr12); !ok {
			t.Fatal("Apr 12 Trash row disappeared during in-flight pull")
		}

		// Next sync retries the queued decline and lands cleanly with
		// Schedule-Reply: F + COMMENT and NO EXDATE!
		f.syncNow(t, "succeeded")
		writes := f.writesTo("queued-occ.ics")
		if len(writes) != 3 || writes[0].Status != http.StatusServiceUnavailable || writes[1].Status != http.StatusServiceUnavailable {
			t.Fatalf("expected two 503s followed by 204 PUT, got %+v", writes)
		}
		last := writes[len(writes)-1]
		if last.Status != 204 || last.ScheduleReply != "F" || strings.Contains(last.Body, "EXDATE") {
			t.Fatalf("retried occurrence decline = %+v", last)
		}
		assertContains(t, last.Body, "RECURRENCE-ID:20270412T140000Z", "COMMENT;X-OUTPOST-RSVP=1:Queued note")
	})
}

func TestSyncedOccurrenceDeclineCriticRegressionsHTTP(t *testing.T) {
	t.Parallel()
	apr12 := "2027-04-12T14:00:00Z"
	apr19 := "2027-04-19T14:00:00Z"
	apr26 := "2027-04-26T14:00:00Z"

	t.Run("non-decline 412 with hidden declined date keeps it hidden and Keep mine recomposes without EXDATE", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "nondec-412.ics", caldavRecurringReceivedInvite("nondec-412@other.test", "Weekly Sync", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Weekly Sync"]

		// Decline Apr 12 (lands on CalDAV -> hidden locally via EXDATE).
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr12, "notify": false,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// Pause the next PUT (a non-decline tentative response on Apr 19) while
		// the organizer edits the series remotely, forcing a non-decline 412.
		started := make(chan struct{})
		release := make(chan struct{})
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "nondec-412.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
			"status": "tentative", "scope": "occurrence", "recurrence_id": apr19,
		}, http.StatusOK, "")
		<-started

		// Organizer renames series remotely (keeping Apr 12 declined override).
		apr12DeclinedOv := "BEGIN:VEVENT\r\nUID:nondec-412@other.test\r\nDTSTAMP:20260101T000000Z\r\n" +
			"RECURRENCE-ID:20270412T140000Z\r\nDTSTART:20270412T140000Z\r\nDTEND:20270412T143000Z\r\n" +
			"SUMMARY:Weekly Sync (Org Edit)\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test\r\nEND:VEVENT\r\n"
		f.provider.put("home", "nondec-412.ics", caldavRecurringReceivedInvite("nondec-412@other.test", "Weekly Sync (Org Edit)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED", apr12DeclinedOv))
		close(release)
		f.awaitIdle(t)

		// After the non-decline 412, Apr 12 MUST remain hidden on the live grid!
		if containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), apr12) {
			t.Fatal("non-decline 412 resurrected hidden declined Apr 12 live")
		}
		conflicts := f.conflicts(t)
		if len(conflicts) != 1 {
			t.Fatalf("expected 1 conflict from non-decline 412, got %+v", conflicts)
		}

		// Resolve conflict via "Keep mine" -> Apr 12 MUST stay hidden locally AND
		// outbound PUT MUST recompose Apr 12 (ZERO EXDATEs!).
		f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)
		if containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), apr12) {
			t.Fatal("Keep mine on non-decline conflict resurrected hidden declined Apr 12 live")
		}
		writes := f.writesTo("nondec-412.ics")
		lastPut := writes[len(writes)-1]
		if lastPut.Method != http.MethodPut || lastPut.Status != http.StatusNoContent {
			t.Fatalf("Keep mine PUT failed: %+v", lastPut)
		}
		if strings.Contains(lastPut.Body, "EXDATE") {
			t.Fatalf("Keep mine on non-decline conflict leaked local hide EXDATE:\n%s", lastPut.Body)
		}
		assertContains(t, lastPut.Body, "RECURRENCE-ID:20270412T140000Z", "RECURRENCE-ID:20270419T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test")
	})

	t.Run("two occurrence declines queued before first push completes both survive 412 rebase", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "multi-queue.ics", caldavRecurringReceivedInvite("multi-queue@other.test", "Multi Queue", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Multi Queue"]

		started := make(chan struct{})
		release := make(chan struct{})
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "multi-queue.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})

		// Queue Apr 12 decline (paused in flight).
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr12, "notify": false, "comment": "Note 12",
		}, http.StatusOK, "")
		<-started

		// BEFORE Apr 12 lands, queue Apr 19 decline AND organizer edits remote
		// series (keeping master ACCEPTED, bumping ETag -> triggers 412!).
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr19, "notify": false, "comment": "Note 19",
		}, http.StatusOK, "")
		f.provider.put("home", "multi-queue.ics", caldavRecurringReceivedInvite("multi-queue@other.test", "Multi Queue (Renamed)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		close(release)
		f.awaitIdle(t)

		liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if containsString(liveDates, apr12) || containsString(liveDates, apr19) {
			t.Fatalf("both queued declined occurrences must stay hidden after 412 rebase, got %v", liveDates)
		}
		t12, ok12 := findOccurrenceTrash(t, f.syncFixture, series.ID, apr12)
		t19, ok19 := findOccurrenceTrash(t, f.syncFixture, series.ID, apr19)
		if !ok12 || !ok19 || t12.Summary != "Multi Queue (Renamed)" || t19.Summary != "Multi Queue (Renamed)" {
			t.Fatalf("both queued declines must remain in Trash with organizer rename: ok12=%v (%+v) ok19=%v (%+v)", ok12, t12, ok19, t19)
		}
		writes := f.writesTo("multi-queue.ics")
		last := writes[len(writes)-1]
		if last.Status != http.StatusNoContent || last.ScheduleReply != "F" || strings.Contains(last.Body, "EXDATE") {
			t.Fatalf("rebased multi-decline PUT = %+v", last)
		}
		assertContains(t, last.Body,
			"SUMMARY:Multi Queue (Renamed)",
			"RECURRENCE-ID:20270412T140000Z",
			"RECURRENCE-ID:20270419T140000Z",
			"COMMENT;X-OUTPOST-RSVP=1:Note 12",
			"COMMENT;X-OUTPOST-RSVP=1:Note 19",
		)
	})

	t.Run("hard rejection on one decline keeps another declined date hidden", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "hard-reject.ics", caldavRecurringReceivedInvite("hard-reject@other.test", "Reject Series", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Reject Series"]

		// Decline Apr 12 cleanly.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr12, "notify": false,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// Hard-reject (403) the decline of Apr 19.
		f.provider.failNext("hard-reject.ics", http.StatusForbidden)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr19, "notify": false, "comment": "Rejected note",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if containsString(liveDates, apr12) || containsString(liveDates, apr19) {
			t.Fatalf("hard rejection on Apr 19 must keep BOTH Apr 12 and Apr 19 hidden, got %v", liveDates)
		}
		if _, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr12); !ok {
			t.Fatal("Apr 12 Trash row disappeared on Apr 19 rejection")
		}
		if _, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr19); !ok {
			t.Fatal("Apr 19 Trash row disappeared on Apr 19 rejection")
		}
		if len(f.conflicts(t)) != 1 {
			t.Fatalf("expected 1 rejected conflict, got %+v", f.conflicts(t))
		}
	})

	t.Run("purging organizer-cancelled Trash row creates no suppression and STATUS:CANCELLED clears existing suppression", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "org-cancel.ics", caldavRecurringReceivedInvite("org-cancel@other.test", "Org Cancel Series", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Org Cancel Series"]

		// Decline Apr 12 and Apr 19.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr12, "notify": false,
		}, http.StatusOK, "")
		f.awaitIdle(t)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr19, "notify": false,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// Permanently delete Apr 19 (NOT cancelled -> creates 1 suppression marker).
		t19, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr19)
		if !ok {
			t.Fatal("Apr 19 Trash missing")
		}
		permanentDeleteTrashHTTP(t, f.syncFixture, t19.ID)
		if got := suppressionCountForCalendar(t, f.syncFixture, f.cal.ID); got != 1 {
			t.Fatalf("expected 1 suppression marker for Apr 19, got %d", got)
		}

		// Organizer cancels BOTH Apr 12 (via EXDATE) and Apr 19 (via STATUS:CANCELLED override).
		apr19CancelledOv := "BEGIN:VEVENT\r\nUID:org-cancel@other.test\r\nDTSTAMP:20260101T000000Z\r\n" +
			"RECURRENCE-ID:20270419T140000Z\r\nDTSTART:20270419T140000Z\r\nDTEND:20270419T143000Z\r\n" +
			"STATUS:CANCELLED\r\nSUMMARY:Org Cancel Series\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test\r\nEND:VEVENT\r\n"
		remoteCancelled := strings.Replace(
			caldavRecurringReceivedInvite("org-cancel@other.test", "Org Cancel Series", "20270405T140000Z", "20270405T143000Z", "ACCEPTED", apr19CancelledOv),
			"RRULE:FREQ=WEEKLY;COUNT=5\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=5\r\nEXDATE:20270412T140000Z\r\n",
			1,
		)
		f.provider.put("home", "org-cancel.ics", remoteCancelled)
		f.syncNow(t, "succeeded")

		// STATUS:CANCELLED on Apr 19 MUST delete its suppression marker!
		if got := suppressionCountForCalendar(t, f.syncFixture, f.cal.ID); got != 0 {
			t.Fatalf("STATUS:CANCELLED did not clear Apr 19 suppression marker: got %d", got)
		}
		// Purging organizer-cancelled Apr 12 Trash row MUST NOT create a suppression marker!
		t12, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr12)
		if !ok || t12.CancelledAt == "" {
			t.Fatalf("expected cancelled Apr 12 Trash row, got ok=%v item=%+v", ok, t12)
		}
		permanentDeleteTrashHTTP(t, f.syncFixture, t12.ID)
		if got := suppressionCountForCalendar(t, f.syncFixture, f.cal.ID); got != 0 {
			t.Fatalf("purging cancelled Trash row created suppression marker: got %d", got)
		}

		// Answering Apr 26 MUST NOT re-inject an old declined override for cancelled Apr 12 or Apr 19!
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
			"status": "tentative", "scope": "occurrence", "recurrence_id": apr26,
		}, http.StatusOK, "")
		f.awaitIdle(t)
		writes := f.writesTo("org-cancel.ics")
		lastPut := writes[len(writes)-1]
		if strings.Contains(lastPut.Body, "RECURRENCE-ID:20270412T140000Z") {
			t.Fatalf("cancelled Apr 12 was re-injected into outbound PUT:\n%s", lastPut.Body)
		}
		assertContains(t, lastPut.Body, "EXDATE:20270412T140000Z", "STATUS:CANCELLED", "RECURRENCE-ID:20270426T140000Z")
	})

	t.Run("expired-but-unpurged Trash rows over 30 days old stay hidden and recomposed before maintenance runs", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "old-series.ics", caldavRecurringReceivedInvite("old-series@other.test", "Old Series", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.provider.put("home", "old-whole.ics", caldavReceivedInvite("old-whole@other.test", "Old Whole Invite", "20270406", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		events := subscriptionEvents(t, f.syncFixture)
		series := events["Old Series"]
		whole := events["Old Whole Invite"]

		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr12, "notify": false,
		}, http.StatusOK, "")
		f.change(t, http.MethodDelete, calendarEventsPath+"/"+whole.ID, whole.ETag, map[string]any{"notify": false}, http.StatusNoContent, "")
		f.awaitIdle(t)

		// Backdate deleted_at past 30 days WITHOUT running maintenance purge yet.
		expiredAt := db.FormatTime(f.TI.Clock.Now().UTC().Add(-31 * 24 * time.Hour))
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `UPDATE calendar_event_trash SET deleted_at = ?`, expiredAt); err != nil {
			t.Fatal(err)
		}

		// Full resync + organizer edit MUST NOT resurrect either expired-but-unpurged Trash row!
		f.provider.put("home", "old-whole.ics", caldavReceivedInvite("old-whole@other.test", "Old Whole Invite (Edited)", "20270406", "DECLINED"))
		f.provider.expireTokens()
		f.syncNow(t, "succeeded")
		if _, live := subscriptionEvents(t, f.syncFixture)["Old Whole Invite (Edited)"]; live {
			t.Fatal("expired-but-unpurged whole event resurrected before maintenance purge")
		}
		if containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), apr12) {
			t.Fatal("expired-but-unpurged Apr 12 occurrence resurrected before maintenance purge")
		}

		// Outbound edit on Apr 19 MUST STILL recompose expired-but-unpurged Apr 12 (NO EXDATE!).
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
			"status": "tentative", "scope": "occurrence", "recurrence_id": apr19,
		}, http.StatusOK, "")
		f.awaitIdle(t)
		writes := f.writesTo("old-series.ics")
		lastPut := writes[len(writes)-1]
		if strings.Contains(lastPut.Body, "EXDATE") {
			t.Fatalf("outbound PUT with expired-but-unpurged Apr 12 leaked EXDATE:\n%s", lastPut.Body)
		}
		assertContains(t, lastPut.Body, "RECURRENCE-ID:20270412T140000Z", "RECURRENCE-ID:20270419T140000Z")
	})

	t.Run("30-day expiry without DetachedOverrideRaw still preserves RECURRENCE-ID in suppression", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "no-meta-exp.ics", caldavRecurringReceivedInvite("no-meta-exp@other.test", "No Meta Series", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["No Meta Series"]

		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr12, "notify": false,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// Wipe recurrence_meta_json (removing DetachedOverrideRaw) and expire the row.
		expiredAt := db.FormatTime(f.TI.Clock.Now().UTC().Add(-31 * 24 * time.Hour))
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
			`UPDATE calendar_event_trash SET recurrence_meta_json = '', deleted_at = ? WHERE uid = 'no-meta-exp@other.test'`,
			expiredAt); err != nil {
			t.Fatal(err)
		}
		runCalendarTrashExpiryJob(t, f.syncFixture)

		var overrideICal string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT override_ical FROM calendar_decline_suppressions WHERE uid = 'no-meta-exp@other.test' AND recurrence_id = ?`, apr12).Scan(&overrideICal); err != nil {
			t.Fatalf("read suppression override_ical: %v", err)
		}
		if !strings.Contains(overrideICal, "RECURRENCE-ID:20270412T140000Z") {
			t.Fatalf("expired suppression override_ical missing RECURRENCE-ID:\n%s", overrideICal)
		}

		// Outbound edit on Apr 19 recomposes Apr 12 with its injected RECURRENCE-ID and ZERO EXDATEs!
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", f.event(t, series.ID).ETag, map[string]any{
			"status": "tentative", "scope": "occurrence", "recurrence_id": apr19,
		}, http.StatusOK, "")
		f.awaitIdle(t)
		writes := f.writesTo("no-meta-exp.ics")
		lastPut := writes[len(writes)-1]
		if strings.Contains(lastPut.Body, "EXDATE") {
			t.Fatalf("outbound PUT after metadata-less expiry leaked EXDATE:\n%s", lastPut.Body)
		}
		assertContains(t, lastPut.Body, "RECURRENCE-ID:20270412T140000Z", "RECURRENCE-ID:20270419T140000Z")
	})

	t.Run("masterless CalDAV multi-occurrence invite declines, recomposes, and restores cleanly", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		masterless := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Provider//EN\r\n" +
			"BEGIN:VEVENT\r\nUID:masterless@other.test\r\nDTSTAMP:20260101T000000Z\r\n" +
			"RECURRENCE-ID:20270412T140000Z\r\nDTSTART:20270412T140000Z\r\nDTEND:20270412T143000Z\r\n" +
			"SUMMARY:Masterless Meeting\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\nEND:VEVENT\r\n" +
			"BEGIN:VEVENT\r\nUID:masterless@other.test\r\nDTSTAMP:20260101T000000Z\r\n" +
			"RECURRENCE-ID:20270419T140000Z\r\nDTSTART:20270419T140000Z\r\nDTEND:20270419T143000Z\r\n" +
			"SUMMARY:Masterless Meeting\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\nEND:VEVENT\r\n" +
			"END:VCALENDAR\r\n"
		f.provider.put("home", "masterless.ics", masterless)
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Masterless Meeting"]
		if series.ID == "" {
			t.Fatal("Masterless Meeting not synced")
		}

		// Decline Apr 12 -> Apr 12 hidden locally, Apr 19 stays live, CalDAV PUT
		// includes BOTH RECURRENCE-ID VEVENTs (Apr 12 DECLINED, Apr 19 ACCEPTED).
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status": "declined", "scope": "occurrence", "recurrence_id": apr12, "notify": false, "comment": "Masterless note",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if containsString(liveDates, apr12) || !containsString(liveDates, apr19) {
			t.Fatalf("unexpected live dates for masterless invite: %v", liveDates)
		}
		writes := f.writesTo("masterless.ics")
		if len(writes) != 1 || writes[0].Method != http.MethodPut || writes[0].ScheduleReply != "F" {
			t.Fatalf("expected 1 CalDAV PUT for masterless decline, got %+v", writes)
		}
		assertContains(t, writes[0].Body,
			"RECURRENCE-ID:20270412T140000Z",
			"RECURRENCE-ID:20270419T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test",
			"COMMENT;X-OUTPOST-RSVP=1:Masterless note",
		)

		// Restore Apr 12 -> merges back into live masterless series with ZERO upstream writes!
		t12, ok := findOccurrenceTrash(t, f.syncFixture, series.ID, apr12)
		if !ok {
			t.Fatal("masterless Apr 12 Trash missing")
		}
		writesBefore := len(f.provider.written())
		restored := restoreCalendarTrashHTTP(t, f.syncFixture, t12.ID)
		f.awaitIdle(t)
		if restored.ID != series.ID || restored.Participation != "declined" || restored.RecurrenceID != apr12 {
			t.Fatalf("masterless restore = %+v", restored)
		}
		if len(f.provider.written()) != writesBefore {
			t.Fatalf("masterless restore sent unexpected upstream writes: %+v", f.provider.written()[writesBefore:])
		}
		liveDates = liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if !containsString(liveDates, apr12) || !containsString(liveDates, apr19) {
			t.Fatalf("expected both masterless dates live after restore, got %v", liveDates)
		}
	})

	t.Run("C1: CalDAV quiet occurrence decline preserves notify=false and comment across merged non-decline edit", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "c1-caldav.ics", caldavRecurringReceivedInvite("c1-caldav@other.test", "C1 Standup", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["C1 Standup"]
		if series.ID == "" {
			t.Fatal("C1 Standup not synced")
		}

		started := make(chan struct{})
		release := make(chan struct{})
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "c1-caldav.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("c1-caldav.ics", http.StatusServiceUnavailable)

		// 1. Quietly decline Apr 12 with a note -> first PUT hits 503 and stays queued.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Dentist quiet note",
		}, http.StatusOK, "")
		<-started

		// 2. While the quiet decline is still queued, perform a non-decline edit
		//    on the same series (e.g. mark Apr 19 tentative). Calendar's outbound
		//    composition merges into dav_pushes and MUST preserve notify=false and
		//    Apr 12's comment.
		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "tentative",
			"scope":         "occurrence",
			"recurrence_id": apr19,
		}, http.StatusOK, "")

		close(release)
		f.awaitIdle(t)

		writes := f.writesTo("c1-caldav.ics")
		if len(writes) < 2 {
			t.Fatalf("expected initial 503 + merged retry PUT, got %+v", writes)
		}
		last := writes[len(writes)-1]
		if last.Method != http.MethodPut || last.Status != http.StatusNoContent {
			t.Fatalf("final CalDAV PUT = %+v, want 204 PUT", last)
		}
		if last.ScheduleReply != "F" {
			t.Fatalf("merged CalDAV PUT flipped Schedule-Reply to %q, want \"F\"", last.ScheduleReply)
		}
		if strings.Contains(last.Body, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("internal X-OUTPOST-RSVP-NOTIFY leaked onto CalDAV wire:\n%s", last.Body)
		}
		assertContains(t, last.Body,
			"RECURRENCE-ID:20270412T140000Z",
			"COMMENT;X-OUTPOST-RSVP=1:Dentist quiet note",
			"RECURRENCE-ID:20270419T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test",
		)
	})
}

func TestGoogleMergedOccurrenceDeclineNotifyAndCommentC1C2HTTP(t *testing.T) {
	t.Parallel()

	t.Run("C1: quiet occurrence decline keeps sendUpdates=none and comment when merged with non-decline edit before push drains", func(t *testing.T) {
		t.Parallel()
		f := newGoogleWriteFixture(t)
		w := f.twoWay

		f.google.put(googlePrimary, googleRecurringReceivedInvite("rec_c1", "Weekly C1", "2027-04-05T10:00:00-04:00", "accepted"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Weekly C1"]
		if series.ID == "" {
			t.Fatal("Weekly C1 not synced")
		}
		apr12 := "2027-04-12T14:00:00Z"
		apr19 := "2027-04-19T14:00:00Z"

		// Hold the first write attempt so Apr 12's quiet decline stays queued
		// while a non-decline edit (answering Apr 19 tentative) merges on top.
		arrived, release := f.google.holdEvents()
		f.google.fail(googleFailure{status: http.StatusServiceUnavailable, reason: "backendError"})

		w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Quiet dentist note",
		}, http.StatusOK, "")
		<-arrived

		// Non-decline edit on the same series before the first push settles.
		latest := f.event(t, series.ID)
		w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "tentative",
			"scope":         "occurrence",
			"recurrence_id": apr19,
		}, http.StatusOK, "")

		release()
		w.awaitIdle(t)

		apr12Path := googleEventPath(googlePrimary, "rec_c1_20270412T140000Z")
		apr19Path := googleEventPath(googlePrimary, "rec_c1_20270419T140000Z")
		apr12Writes := googleWritesTo(f.google, apr12Path)
		apr19Writes := googleWritesTo(f.google, apr19Path)
		if len(apr12Writes) == 0 || len(apr19Writes) == 0 {
			t.Fatalf("expected PATCHes for both Apr 12 (%d) and Apr 19 (%d)", len(apr12Writes), len(apr19Writes))
		}
		last12 := apr12Writes[len(apr12Writes)-1]
		last19 := apr19Writes[len(apr19Writes)-1]
		assertGoogleWriteSendUpdates(t, last12, http.MethodPatch, last12.IfMatch, "none", []string{"attendees"}, []string{"start", "end"})
		assertGoogleWriteSendUpdates(t, last19, http.MethodPatch, last19.IfMatch, "all", []string{"attendees"}, []string{"start", "end"})

		if me12 := googleAttendee(f.google.get(googlePrimary, "rec_c1_20270412T140000Z"), googlePrimary); me12 == nil || me12["responseStatus"] != "declined" || me12["comment"] != "Quiet dentist note" {
			t.Fatalf("Google Apr 12 attendee = %+v, want declined + Quiet dentist note", me12)
		}
		if me19 := googleAttendee(f.google.get(googlePrimary, "rec_c1_20270419T140000Z"), googlePrimary); me19 == nil || me19["responseStatus"] != "tentative" || me19["comment"] != nil {
			t.Fatalf("Google Apr 19 attendee = %+v, want tentative with no leaked decline comment", me19)
		}
	})

	t.Run("C2: two co-queued occurrence declines keep independent sendUpdates and comments on Google", func(t *testing.T) {
		t.Parallel()
		f := newGoogleWriteFixture(t)
		w := f.twoWay

		f.google.put(googlePrimary, googleRecurringReceivedInvite("rec_c2", "Weekly C2", "2027-04-05T10:00:00-04:00", "accepted"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Weekly C2"]
		if series.ID == "" {
			t.Fatal("Weekly C2 not synced")
		}
		apr12 := "2027-04-12T14:00:00Z"
		apr19 := "2027-04-19T14:00:00Z"

		// Queue notify=true decline on Apr 12 (held + 503), then queue notify=false
		// decline on Apr 19 before the first push drains.
		arrived, release := f.google.holdEvents()
		f.google.fail(googleFailure{status: http.StatusServiceUnavailable, reason: "backendError"})

		w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        true,
			"comment":       "Notify note week 1",
		}, http.StatusOK, "")
		<-arrived

		latest := f.event(t, series.ID)
		w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        false,
			"comment":       "Silent note week 2",
		}, http.StatusOK, "")

		release()
		w.awaitIdle(t)

		apr12Path := googleEventPath(googlePrimary, "rec_c2_20270412T140000Z")
		apr19Path := googleEventPath(googlePrimary, "rec_c2_20270419T140000Z")
		apr12Writes := googleWritesTo(f.google, apr12Path)
		apr19Writes := googleWritesTo(f.google, apr19Path)
		if len(apr12Writes) == 0 || len(apr19Writes) == 0 {
			t.Fatalf("expected PATCHes for both Apr 12 (%d) and Apr 19 (%d)", len(apr12Writes), len(apr19Writes))
		}
		last12 := apr12Writes[len(apr12Writes)-1]
		last19 := apr19Writes[len(apr19Writes)-1]
		assertGoogleWriteSendUpdates(t, last12, http.MethodPatch, last12.IfMatch, "all", []string{"attendees"}, []string{"start", "end"})
		assertGoogleWriteSendUpdates(t, last19, http.MethodPatch, last19.IfMatch, "none", []string{"attendees"}, []string{"start", "end"})

		if me12 := googleAttendee(f.google.get(googlePrimary, "rec_c2_20270412T140000Z"), googlePrimary); me12 == nil || me12["responseStatus"] != "declined" || me12["comment"] != "Notify note week 1" {
			t.Fatalf("Google Apr 12 attendee = %+v, want declined + Notify note week 1", me12)
		}
		if me19 := googleAttendee(f.google.get(googlePrimary, "rec_c2_20270419T140000Z"), googlePrimary); me19 == nil || me19["responseStatus"] != "declined" || me19["comment"] != "Silent note week 2" {
			t.Fatalf("Google Apr 19 attendee = %+v, want declined + Silent note week 2", me19)
		}
	})
}
