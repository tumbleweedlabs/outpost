package syncconn_test

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestOccurrenceRSVPTransportAndWireReadyPushHTTP(t *testing.T) {
	t.Parallel()

	const (
		apr12 = "2027-04-12T14:00:00Z"
		apr19 = "2027-04-19T14:00:00Z"
	)

	t.Run("dav_pushes stores wire-ready ical and occurrence_rsvp_json without X-OUTPOST-RSVP-NOTIFY", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "occ-queue.ics", caldavRecurringReceivedInvite("occ-queue@other.test", "Weekly Queue", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.provider.put("home", "whole-queue.ics", caldavReceivedInvite("whole-queue@other.test", "Whole Queue", "20270601", "NEEDS-ACTION"))
		f.provider.put("home", "owned-queue.ics", caldavOwnedInvite("owned-queue@other.test", "Owned Queue", "20270602"))
		f.syncNow(t, "succeeded")
		events := subscriptionEvents(t, f.syncFixture)
		series := events["Weekly Queue"]
		whole := events["Whole Queue"]
		owned := events["Owned Queue"]
		if series.ID == "" || whole.ID == "" || owned.ID == "" {
			t.Fatalf("missing synced events: %+v", events)
		}

		// Hold the first write so we can inspect queued dav_pushes rows directly
		// after multi-occurrence declines and whole-event declines.
		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "occ-queue.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("occ-queue.ics", http.StatusServiceUnavailable)

		// 1. Decline Apr 12 quietly with a note.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Dentist Apr 12",
		}, http.StatusOK, "")
		<-started

		// Inspect queued push row for single occurrence decline.
		var occICal, occJSON string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT ical, occurrence_rsvp_json FROM dav_pushes WHERE href LIKE '%/occ-queue.ics'`,
		).Scan(&occICal, &occJSON); err != nil {
			t.Fatalf("query dav_pushes (occ1): %v", err)
		}
		if strings.Contains(occICal, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("dav_pushes.ical must not contain X-OUTPOST-RSVP-NOTIFY:\n%s", occICal)
		}
		assertContains(t, occICal, "COMMENT;X-OUTPOST-RSVP=1:Dentist Apr 12")
		wantOcc1 := calendar.EncodeOccurrenceRSVP(map[string]calendar.OccurrenceRSVPIntent{
			apr12: {Notify: false, Comment: "Dentist Apr 12"},
		})
		if occJSON != wantOcc1 {
			t.Fatalf("occurrence_rsvp_json (occ1) = %s, want %s", occJSON, wantOcc1)
		}

		// 2. While still queued, decline Apr 19 with notify=true and a second note.
		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        true,
			"comment":       "Flight Apr 19",
		}, http.StatusOK, "")

		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT ical, occurrence_rsvp_json FROM dav_pushes WHERE href LIKE '%/occ-queue.ics'`,
		).Scan(&occICal, &occJSON); err != nil {
			t.Fatalf("query dav_pushes (occ2): %v", err)
		}
		if strings.Contains(occICal, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("dav_pushes.ical must not contain X-OUTPOST-RSVP-NOTIFY after merge:\n%s", occICal)
		}
		assertContains(t, occICal,
			"COMMENT;X-OUTPOST-RSVP=1:Dentist Apr 12",
			"COMMENT;X-OUTPOST-RSVP=1:Flight Apr 19",
		)
		wantOcc2 := calendar.EncodeOccurrenceRSVP(map[string]calendar.OccurrenceRSVPIntent{
			apr12: {Notify: false, Comment: "Dentist Apr 12"},
			apr19: {Notify: true, Comment: "Flight Apr 19"},
		})
		if occJSON != wantOcc2 {
			t.Fatalf("occurrence_rsvp_json (occ2) = %s, want %s", occJSON, wantOcc2)
		}

		// 2b. While both occurrence declines are queued, a non-decline edit on
		//     another occurrence (Apr 26 tentative) merges through Calendar's
		//     outbound composition and MUST preserve occurrence_rsvp_json and
		//     both baked RSVP comments.
		const apr26 = "2027-04-26T14:00:00Z"
		latest = f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "tentative",
			"scope":         "occurrence",
			"recurrence_id": apr26,
		}, http.StatusOK, "")

		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT ical, occurrence_rsvp_json FROM dav_pushes WHERE href LIKE '%/occ-queue.ics'`,
		).Scan(&occICal, &occJSON); err != nil {
			t.Fatalf("query dav_pushes (merged non-decline edit): %v", err)
		}
		if strings.Contains(occICal, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("dav_pushes.ical leaked X-OUTPOST-RSVP-NOTIFY after non-decline merge:\n%s", occICal)
		}
		if occJSON != wantOcc2 {
			t.Fatalf("occurrence_rsvp_json after non-decline merge = %s, want %s", occJSON, wantOcc2)
		}
		assertContains(t, occICal,
			"COMMENT;X-OUTPOST-RSVP=1:Dentist Apr 12",
			"COMMENT;X-OUTPOST-RSVP=1:Flight Apr 19",
			"RECURRENCE-ID:20270426T140000Z",
		)

		// 3. Whole-event decline must emit '{}' in occurrence_rsvp_json and bake
		//    COMMENT;X-OUTPOST-RSVP=1: directly into dav_pushes.ical.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+whole.ID+"/response", whole.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Whole event note",
		}, http.StatusOK, "")

		var wholeICal, wholeJSON string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT ical, occurrence_rsvp_json FROM dav_pushes WHERE href LIKE '%/whole-queue.ics'`,
		).Scan(&wholeICal, &wholeJSON); err != nil {
			t.Fatalf("query dav_pushes (whole): %v", err)
		}
		if wholeJSON != "{}" {
			t.Fatalf("whole-event occurrence_rsvp_json = %q, want {}", wholeJSON)
		}
		if strings.Contains(wholeICal, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("whole-event dav_pushes.ical leaked X-OUTPOST-RSVP-NOTIFY:\n%s", wholeICal)
		}
		assertContains(t, wholeICal, "COMMENT;X-OUTPOST-RSVP=1:Whole event note")

		// 4. Non-Trash decline (Sent Invitation where Alice is organizer) must
		//    emit '{}' in occurrence_rsvp_json and bake COMMENT directly.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+owned.ID+"/response", owned.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Non-trash decline note",
		}, http.StatusOK, "")

		var ownedICal, ownedJSON string
		var ownedIsDecline bool
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT ical, occurrence_rsvp_json, is_decline FROM dav_pushes WHERE href LIKE '%/owned-queue.ics'`,
		).Scan(&ownedICal, &ownedJSON, &ownedIsDecline); err != nil {
			t.Fatalf("query dav_pushes (owned): %v", err)
		}
		if ownedJSON != "{}" || ownedIsDecline {
			t.Fatalf("non-Trash decline got occurrence_rsvp_json=%q is_decline=%v, want '{}' and false", ownedJSON, ownedIsDecline)
		}
		assertContains(t, ownedICal, "COMMENT;X-OUTPOST-RSVP=1:Non-trash decline note")

		unlock()
		f.awaitIdle(t)

		// Verify wire CalDAV payloads have comments and zero X-OUTPOST-RSVP-NOTIFY.
		occWrites := f.writesTo("occ-queue.ics")
		if len(occWrites) == 0 {
			t.Fatal("expected occ-queue.ics writes")
		}
		lastOcc := occWrites[len(occWrites)-1]
		if lastOcc.Status != http.StatusNoContent || strings.Contains(lastOcc.Body, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("bad final occ write: %+v", lastOcc)
		}
		assertContains(t, lastOcc.Body,
			"COMMENT;X-OUTPOST-RSVP=1:Dentist Apr 12",
			"COMMENT;X-OUTPOST-RSVP=1:Flight Apr 19",
		)
	})

	t.Run("pre-upgrade CalDAV row with occurrence_rsvp_json '{}' drains cleanly for send and SameRemote without wire leakage", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "legacy-send.ics", caldavRecurringReceivedInvite("legacy-send@other.test", "Legacy Send", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.provider.put("home", "legacy-same.ics", caldavRecurringReceivedInvite("legacy-same@other.test", "Legacy Same", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		events := subscriptionEvents(t, f.syncFixture)
		sendEvt := events["Legacy Send"]
		sameEvt := events["Legacy Same"]

		// Build pre-upgrade queued dav_pushes rows directly: occurrence_rsvp_json='{}',
		// scalar comment/recurrence_id/notify, stray X-OUTPOST-RSVP-NOTIFY:0 in ical,
		// and NO COMMENT;X-OUTPOST-RSVP=1: baked in yet.
		makeLegacyPushICal := func(uid, summary string) string {
			base := caldavRecurringReceivedInvite(uid, summary, "20270405T140000Z", "20270405T143000Z", "ACCEPTED")
			declined, err := calendar.RespondOccurrence(base, "alice@provider.test", apr12, calendar.ParticipationDeclined)
			if err != nil {
				t.Fatalf("RespondOccurrence: %v", err)
			}
			// Inject stray pre-upgrade X-OUTPOST-RSVP-NOTIFY line into the override.
			return strings.Replace(declined.Raw, "END:VEVENT\r\nEND:VCALENDAR", "X-OUTPOST-RSVP-NOTIFY:0\r\nEND:VEVENT\r\nEND:VCALENDAR", 1)
		}

		// Find collection ID, workspace ID, and current etags from dav_objects.
		var colID, wsID, sendHref, sendETag, sameHref, sameETag string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT o.collection_id, c.workspace_id, o.href, o.etag
			   FROM dav_objects o
			   JOIN dav_collections c ON c.id = o.collection_id
			  WHERE o.event_id = ?`, sendEvt.ID,
		).Scan(&colID, &wsID, &sendHref, &sendETag); err != nil {
			t.Fatalf("lookup send dav_object: %v", err)
		}
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT href, etag FROM dav_objects WHERE event_id = ?`, sameEvt.ID,
		).Scan(&sameHref, &sameETag); err != nil {
			t.Fatalf("lookup same dav_object: %v", err)
		}

		legacySendICal := makeLegacyPushICal("legacy-send@other.test", "Legacy Send")
		legacySameICal := makeLegacyPushICal("legacy-same@other.test", "Legacy Same")

		// For legacy-same.ics, simulate an earlier attempt that ALREADY landed
		// on the CalDAV server (with wire COMMENT and without X-OUTPOST-RSVP-NOTIFY)
		// so the retry hits 412 and must match via sameSentObject with zero conflict.
		wireLanded := calendar.PrepareCalDAVPushICal(legacySameICal, apr12, "Already landed note", "{}")
		f.provider.put("home", "legacy-same.ics", wireLanded)

		now := f.TI.Clock.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		if err := f.TI.DB.WriteTx(t.Context(), func(txCtx context.Context, q *sqlcgen.Queries) error {
			if err := q.UpsertDAVPush(txCtx, sqlcgen.UpsertDAVPushParams{
				CollectionID:       colID,
				Href:               sendHref,
				WorkspaceID:        wsID,
				ConnectionID:       f.connectionID,
				ItemKind:           "event",
				EventID:            sendEvt.ID,
				Op:                 "put",
				BaseEtag:           sendETag,
				Ical:               legacySendICal,
				Summary:            "Legacy Send",
				Notify:             false,
				Comment:            "Pre-upgrade send note",
				IsDecline:          true,
				RecurrenceID:       apr12,
				OccurrenceRsvpJson: "{}",
				Now:                now,
			}); err != nil {
				return err
			}
			return q.UpsertDAVPush(txCtx, sqlcgen.UpsertDAVPushParams{
				CollectionID:       colID,
				Href:               sameHref,
				WorkspaceID:        wsID,
				ConnectionID:       f.connectionID,
				ItemKind:           "event",
				EventID:            sameEvt.ID,
				Op:                 "put",
				BaseEtag:           sameETag, // stale ETag -> provider returns 412!
				Ical:               legacySameICal,
				Summary:            "Legacy Same",
				Notify:             false,
				Comment:            "Already landed note",
				IsDecline:          true,
				RecurrenceID:       apr12,
				OccurrenceRsvpJson: "{}",
				Now:                now,
			})
		}); err != nil {
			t.Fatalf("seed legacy dav_pushes: %v", err)
		}

		f.syncNow(t, "succeeded")

		// 1. legacy-send.ics sent cleanly with COMMENT;X-OUTPOST-RSVP=1:,
		//    Schedule-Reply: F, and ZERO X-OUTPOST-RSVP-NOTIFY on the wire.
		sendWrites := f.writesTo("legacy-send.ics")
		if len(sendWrites) != 1 || sendWrites[0].Status != http.StatusNoContent || sendWrites[0].ScheduleReply != "F" {
			t.Fatalf("legacy-send writes = %+v, want one 204 quiet PUT", sendWrites)
		}
		if strings.Contains(sendWrites[0].Body, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("legacy-send leaked X-OUTPOST-RSVP-NOTIFY:\n%s", sendWrites[0].Body)
		}
		assertContains(t, sendWrites[0].Body, "COMMENT;X-OUTPOST-RSVP=1:Pre-upgrade send note")

		// 2. legacy-same.ics hit 412, matched via sameSentObject, drained its
		//    push row, and produced ZERO sync conflicts.
		if conflicts := f.conflicts(t); len(conflicts) != 0 {
			t.Fatalf("legacy-same should have settled via sameSentObject with zero conflicts, got %+v", conflicts)
		}
		var remaining int
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM dav_pushes`).Scan(&remaining); err != nil {
			t.Fatal(err)
		}
		if remaining != 0 {
			t.Fatalf("expected all legacy pushes drained, %d remaining", remaining)
		}
	})

	t.Run("412 rebase promotes surviving sibling metadata when primary occurrence is cancelled remotely", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "rebase-sibling.ics", caldavRecurringReceivedInvite("rebase-sib@other.test", "Rebase Sibling", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Rebase Sibling"]

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "rebase-sibling.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("rebase-sibling.ics", http.StatusServiceUnavailable)

		// 1. Quietly decline Apr 12 (notify=false, "Quiet Apr 12").
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Quiet Apr 12",
		}, http.StatusOK, "")
		<-started

		// 2. While queued, decline Apr 19 with notify=true ("Loud Apr 19") ->
		//    Apr 19 becomes primary recurrence_id and notify flips to true.
		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        true,
			"comment":       "Loud Apr 19",
		}, http.StatusOK, "")

		// 3. Before the retry PUT lands, organizer edits the series AND cancels
		//    Apr 19 remotely (leaving Apr 12 active) -> retry hits 412 and rebases!
		cancelledApr19 := "BEGIN:VEVENT\r\nUID:rebase-sib@other.test\r\nRECURRENCE-ID:20270419T140000Z\r\nDTSTAMP:20260102T000000Z\r\nDTSTART:20270419T140000Z\r\nDTEND:20270419T143000Z\r\nSUMMARY:Rebase Sibling (Renamed)\r\nSTATUS:CANCELLED\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\nEND:VEVENT\r\n"
		f.provider.put("home", "rebase-sibling.ics", caldavRecurringReceivedInvite("rebase-sib@other.test", "Rebase Sibling (Renamed)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED", cancelledApr19))

		unlock()
		f.awaitIdle(t)

		writes := f.writesTo("rebase-sibling.ics")
		if len(writes) < 3 {
			t.Fatalf("expected 503 + 412 + rebased 204 PUT, got %+v", writes)
		}
		last := writes[len(writes)-1]
		if last.Method != http.MethodPut || last.Status != http.StatusNoContent {
			t.Fatalf("final rebased PUT = %+v, want 204", last)
		}
		// Because loud Apr 19 was cancelled remotely, only quiet Apr 12 survived
		// rebase: Schedule-Reply MUST switch back to "F", and Apr 12's comment
		// MUST be baked on the wire without Apr 19's comment or X-OUTPOST-RSVP-NOTIFY.
		if last.ScheduleReply != "F" {
			t.Fatalf("rebased PUT Schedule-Reply = %q, want \"F\" (only quiet Apr 12 survived)", last.ScheduleReply)
		}
		if strings.Contains(last.Body, "X-OUTPOST-RSVP-NOTIFY") || strings.Contains(last.Body, "Loud Apr 19") {
			t.Fatalf("rebased PUT leaked stale notify/comment:\n%s", last.Body)
		}
		assertContains(t, last.Body,
			"SUMMARY:Rebase Sibling (Renamed)",
			"RECURRENCE-ID:20270412T140000Z",
			"COMMENT;X-OUTPOST-RSVP=1:Quiet Apr 12",
		)
	})

	t.Run("Sync Conflict ChangedFields, Keep as copy, and Keep mine keep local/Trash clean and preserve multi-occurrence metadata", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "clean-whole.ics", caldavReceivedInvite("clean-whole@other.test", "Clean Whole", "20270606", "DECLINED"))
		f.provider.put("home", "clean-multi.ics", caldavRecurringReceivedInvite("clean-multi@other.test", "Clean Multi", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		events := subscriptionEvents(t, f.syncFixture)
		whole := events["Clean Whole"]
		multi := events["Clean Multi"]

		// 1. Whole-event decline rejected (403) against a remote copy that already
		//    has PARTSTAT=DECLINED (so the ONLY difference in sync_conflicts.local_ical
		//    vs remote_ical is the wire-only COMMENT;X-OUTPOST-RSVP=1: line!).
		f.provider.failNext("clean-whole.ics", http.StatusForbidden)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+whole.ID+"/response", whole.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Wire-only conflict comment",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		conflicts := f.conflicts(t)
		if len(conflicts) != 1 {
			t.Fatalf("expected 1 conflict for clean-whole, got %+v", conflicts)
		}
		doc := f.conflict(t, conflicts[0].ID)
		for _, ch := range doc.Changes {
			if ch.Field == "other" {
				t.Fatalf("ChangedFields emitted spurious 'other' diff for wire-only RSVP comment: %+v", doc.Changes)
			}
		}

		// Keep as copy (/duplicate) on a clone of the conflict: first test Keep mine
		// on this conflict, and test Keep as copy on a second rejected conflict below.
		// Verify Trash copy stays clean after Keep mine!
		f.change(t, http.MethodPost, syncConflictsPath+"/"+doc.ID+"/overwrite", doc.ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		var trashedICal string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT ical FROM calendar_event_trash WHERE id = ?`, whole.ID).Scan(&trashedICal); err != nil {
			t.Fatalf("read whole Trash ical: %v", err)
		}
		if strings.Contains(trashedICal, "COMMENT;X-OUTPOST-RSVP=1:") || strings.Contains(trashedICal, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("Keep mine leaked wire-only RSVP line into Calendar Trash:\n%s", trashedICal)
		}
		wholeWrites := f.writesTo("clean-whole.ics")
		if len(wholeWrites) != 2 || wholeWrites[1].Status != http.StatusNoContent {
			t.Fatalf("expected 403 + Keep-mine 204 PUT for clean-whole, got %+v", wholeWrites)
		}
		assertContains(t, wholeWrites[1].Body, "COMMENT;X-OUTPOST-RSVP=1:Wire-only conflict comment")

		// 2. Multi-occurrence decline rejected (403) -> sync_conflicts persists
		//    occurrence_rsvp_json; Keep mine preserves BOTH occurrences' comments
		//    and notify choices while keeping live/Trash copies clean!
		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "clean-multi.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("clean-multi.ics", http.StatusServiceUnavailable)

		f.change(t, http.MethodPost, calendarEventsPath+"/"+multi.ID+"/response", multi.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Multi note 12",
		}, http.StatusOK, "")
		<-started

		latest := f.event(t, multi.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+multi.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        true,
			"comment":       "Multi note 19",
		}, http.StatusOK, "")

		// Next retry hits 403 Forbidden -> creates multi-occurrence decline conflict.
		f.provider.failNext("clean-multi.ics", http.StatusForbidden)
		unlock()
		f.awaitIdle(t)

		multiConflicts := f.conflicts(t)
		if len(multiConflicts) != 1 {
			t.Fatalf("expected 1 multi-occurrence conflict, got %+v", multiConflicts)
		}
		multiDoc := f.conflict(t, multiConflicts[0].ID)

		var conflictOccJSON string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT occurrence_rsvp_json FROM sync_conflicts WHERE id = ?`, multiDoc.ID).Scan(&conflictOccJSON); err != nil {
			t.Fatalf("read sync_conflicts.occurrence_rsvp_json: %v", err)
		}
		wantConflictJSON := calendar.EncodeOccurrenceRSVP(map[string]calendar.OccurrenceRSVPIntent{
			apr12: {Notify: false, Comment: "Multi note 12"},
			apr19: {Notify: true, Comment: "Multi note 19"},
		})
		if conflictOccJSON != wantConflictJSON {
			t.Fatalf("sync_conflicts.occurrence_rsvp_json = %s, want %s", conflictOccJSON, wantConflictJSON)
		}

		// Keep mine on multi-occurrence conflict preserves BOTH comments and notify=true!
		f.change(t, http.MethodPost, syncConflictsPath+"/"+multiDoc.ID+"/overwrite", multiDoc.ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		multiWrites := f.writesTo("clean-multi.ics")
		lastMulti := multiWrites[len(multiWrites)-1]
		if lastMulti.Status != http.StatusNoContent || lastMulti.ScheduleReply != "" {
			t.Fatalf("Keep mine multi PUT = %+v, want 204 with Schedule-Reply enabled", lastMulti)
		}
		assertContains(t, lastMulti.Body,
			"COMMENT;X-OUTPOST-RSVP=1:Multi note 12",
			"COMMENT;X-OUTPOST-RSVP=1:Multi note 19",
		)
		if strings.Contains(lastMulti.Body, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("Keep mine multi PUT leaked X-OUTPOST-RSVP-NOTIFY:\n%s", lastMulti.Body)
		}

		// 3. Keep as copy (/duplicate) strips wire-only RSVP lines cleanly.
		f.provider.put("home", "dup-clean.ics", caldavReceivedInvite("dup-clean@other.test", "Dup Clean", "20270608", "NEEDS-ACTION"))
		f.syncNow(t, "succeeded")
		dupSrc := subscriptionEvents(t, f.syncFixture)["Dup Clean"]
		f.provider.failNext("dup-clean.ics", http.StatusForbidden)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+dupSrc.ID+"/response", dupSrc.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Must not leak into duplicate",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		dupConflicts := f.conflicts(t)
		if len(dupConflicts) != 1 {
			t.Fatalf("expected 1 dup conflict, got %+v", dupConflicts)
		}
		headers := apiclient.SameOriginHeaders(f.TI)
		headers["Idempotency-Key"] = "0193b4c0-0196-7000-8000-000000001602"
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, syncConflictsPath+"/"+dupConflicts[0].ID+"/duplicate", nil, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
		created := apiclient.Decode[httpapi.CalendarEventDocument](t, body)

		var dupICal string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT ical FROM calendar_events WHERE id = ?`, created.ID).Scan(&dupICal); err != nil {
			t.Fatalf("read duplicated event ical: %v", err)
		}
		if strings.Contains(dupICal, "COMMENT;X-OUTPOST-RSVP=1:") || strings.Contains(dupICal, "X-OUTPOST-RSVP-NOTIFY") || strings.Contains(dupICal, "Must not leak into duplicate") {
			t.Fatalf("Keep as copy leaked wire-only RSVP lines into local event:\n%s", dupICal)
		}
	})

	t.Run("412 rebase with already-synced quiet decline stays quiet when cancelled sibling was notifying", func(t *testing.T) {
		t.Parallel()
		const apr05 = "2027-04-05T14:00:00Z"
		f := newTwoWayFixture(t)
		f.provider.put("home", "rebase-prior-synced.ics", caldavRecurringReceivedInvite("rebase-prior@other.test", "Rebase Prior Synced", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Rebase Prior Synced"]

		// 1. Quietly decline Apr 05 and let it sync completely so Apr 05 is an
		//    already-synced declined occurrence in Calendar Trash (not in any
		//    queued push's occurrence_rsvp_json).
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr05,
			"notify":        false,
			"comment":       "Already synced quiet",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// 2. Now hold the next write and fail with 503 while queueing a quiet
		//    decline on Apr 12 + a notifying decline on Apr 19.
		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "rebase-prior-synced.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("rebase-prior-synced.ics", http.StatusServiceUnavailable)

		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Quiet Apr 12",
		}, http.StatusOK, "")
		<-started

		latest = f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        true,
			"comment":       "Loud Apr 19",
		}, http.StatusOK, "")

		// 3. Organizer updates the series AND cancels Apr 19 remotely (while
		//    keeping already-synced Apr 05 declined and Apr 12 active).
		declinedApr05 := "BEGIN:VEVENT\r\nUID:rebase-prior@other.test\r\nRECURRENCE-ID:20270405T140000Z\r\nDTSTAMP:20260102T000000Z\r\nDTSTART:20270405T140000Z\r\nDTEND:20270405T143000Z\r\nSUMMARY:Rebase Prior Synced (Edited)\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test\r\nEND:VEVENT\r\n"
		cancelledApr19 := "BEGIN:VEVENT\r\nUID:rebase-prior@other.test\r\nRECURRENCE-ID:20270419T140000Z\r\nDTSTAMP:20260102T000000Z\r\nDTSTART:20270419T140000Z\r\nDTEND:20270419T143000Z\r\nSUMMARY:Rebase Prior Synced (Edited)\r\nSTATUS:CANCELLED\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\nEND:VEVENT\r\n"
		f.provider.put("home", "rebase-prior-synced.ics", caldavRecurringReceivedInvite("rebase-prior@other.test", "Rebase Prior Synced (Edited)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED", declinedApr05, cancelledApr19))

		// Hold the post-rebase retry so we can inspect the rebased dav_pushes row
		// (notify + occurrence_rsvp_json) before it drains.
		rebasedStarted := make(chan struct{})
		rebasedRelease := make(chan struct{})
		var rebasedReleaseOnce sync.Once
		unlockRebased := func() { rebasedReleaseOnce.Do(func() { close(rebasedRelease) }) }
		defer unlockRebased()
		sawCount := 0
		f.provider.onWrite(func(member, _ string) {
			if member != "rebase-prior-synced.ics" {
				return
			}
			sawCount++
			if sawCount == 2 {
				// 1st write after unlock is the 412; 2nd write is the rebased PUT.
				close(rebasedStarted)
				<-rebasedRelease
			}
		})

		unlock()
		<-rebasedStarted

		var rebasedNotify bool
		var rebasedRID, rebasedComment, rebasedOccJSON string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT notify, recurrence_id, comment, occurrence_rsvp_json FROM dav_pushes WHERE href LIKE '%/rebase-prior-synced.ics'`,
		).Scan(&rebasedNotify, &rebasedRID, &rebasedComment, &rebasedOccJSON); err != nil {
			t.Fatalf("query rebased dav_pushes: %v", err)
		}
		wantRebasedJSON := calendar.EncodeOccurrenceRSVP(map[string]calendar.OccurrenceRSVPIntent{
			apr12: {Notify: false, Comment: "Quiet Apr 12"},
		})
		if rebasedNotify || rebasedRID != apr12 || rebasedComment != "Quiet Apr 12" || rebasedOccJSON != wantRebasedJSON {
			t.Fatalf("rebased dav_pushes = notify:%v rid:%q comment:%q json:%s; want notify:false rid:%q comment:'Quiet Apr 12' json:%s",
				rebasedNotify, rebasedRID, rebasedComment, rebasedOccJSON, apr12, wantRebasedJSON)
		}

		unlockRebased()
		f.awaitIdle(t)

		writes := f.writesTo("rebase-prior-synced.ics")
		last := writes[len(writes)-1]
		if last.Method != http.MethodPut || last.Status != http.StatusNoContent {
			t.Fatalf("final rebased PUT = %+v, want 204", last)
		}
		if last.ScheduleReply != "F" {
			t.Fatalf("rebased PUT Schedule-Reply = %q, want \"F\" (already-synced Apr 05 must not inherit cancelled Apr 19 notify=true)", last.ScheduleReply)
		}
		assertContains(t, last.Body,
			"RECURRENCE-ID:20270412T140000Z",
			"COMMENT;X-OUTPOST-RSVP=1:Quiet Apr 12",
		)
		if strings.Contains(last.Body, "Loud Apr 19") {
			t.Fatalf("rebased PUT leaked cancelled Apr 19 comment:\n%s", last.Body)
		}
	})

	t.Run("Keep mine filters out restored and accepted occurrence from stale decline metadata", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "keepmine-restored.ics", caldavRecurringReceivedInvite("keepmine-rest@other.test", "KeepMine Restored", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["KeepMine Restored"]

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "keepmine-restored.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("keepmine-restored.ics", http.StatusServiceUnavailable)

		// 1. Queue quiet decline on Apr 12 + notifying decline on Apr 19.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Quiet Apr 12",
		}, http.StatusOK, "")
		<-started

		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        true,
			"comment":       "Loud Apr 19",
		}, http.StatusOK, "")

		// 2. Provider rejects the retry with 403 -> creates open Sync Conflict
		//    carrying both Apr 12 (quiet) and Apr 19 (notifying).
		f.provider.failNext("keepmine-restored.ics", http.StatusForbidden)
		unlock()
		f.awaitIdle(t)

		conflicts := f.conflicts(t)
		if len(conflicts) != 1 {
			t.Fatalf("expected 1 conflict, got %+v", conflicts)
		}
		conflictID := conflicts[0].ID

		// 3. User restores Apr 19 from Calendar Trash and accepts Apr 19!
		trashItems := listCalendarTrashHTTP(t, f.syncFixture)
		var apr19TrashID string
		for _, item := range trashItems {
			if item.RecurrenceID == apr19 {
				apr19TrashID = item.ID
				break
			}
		}
		if apr19TrashID == "" {
			t.Fatalf("missing Apr 19 in Calendar Trash: %+v", trashItems)
		}
		restoreCalendarTrashHTTP(t, f.syncFixture, apr19TrashID)
		latest = f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "accepted",
			"scope":         "occurrence",
			"recurrence_id": apr19,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// 4. Now user resolves the still-open conflict via Keep mine (/overwrite).
		//    Apr 19 is now ACCEPTED, so Keep mine MUST NOT stamp "Loud Apr 19"
		//    onto the ACCEPTED occurrence and MUST stay quiet (Schedule-Reply: F)
		//    for the remaining quiet Apr 12 decline!
		freshConflict := f.conflict(t, conflictID)
		f.change(t, http.MethodPost, syncConflictsPath+"/"+freshConflict.ID+"/overwrite", freshConflict.ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		writes := f.writesTo("keepmine-restored.ics")
		last := writes[len(writes)-1]
		if last.Method != http.MethodPut || last.Status != http.StatusNoContent {
			t.Fatalf("Keep mine PUT = %+v, want 204", last)
		}
		if last.ScheduleReply != "F" {
			t.Fatalf("Keep mine PUT Schedule-Reply = %q, want \"F\" (notifying Apr 19 was restored & accepted)", last.ScheduleReply)
		}
		if strings.Contains(last.Body, "Loud Apr 19") {
			t.Fatalf("Keep mine stamped stale decline comment onto restored/accepted Apr 19:\n%s", last.Body)
		}
		assertContains(t, last.Body,
			"RECURRENCE-ID:20270412T140000Z",
			"COMMENT;X-OUTPOST-RSVP=1:Quiet Apr 12",
			"RECURRENCE-ID:20270419T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test",
		)
	})

	t.Run("notify then restore then quiet re-decline on sole queued occurrence switches to quiet", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "redecline-quiet.ics", caldavRecurringReceivedInvite("redecline@other.test", "Redeclined Quiet", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Redeclined Quiet"]

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "redecline-quiet.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("redecline-quiet.ics", http.StatusServiceUnavailable)

		// 1. Decline Apr 12 with notify=true.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        true,
			"comment":       "Initial loud note",
		}, http.StatusOK, "")
		<-started

		// 2. While still queued, restore Apr 12 from Trash and re-decline quietly.
		trashItems := listCalendarTrashHTTP(t, f.syncFixture)
		var apr12TrashID string
		for _, item := range trashItems {
			if item.RecurrenceID == apr12 {
				apr12TrashID = item.ID
				break
			}
		}
		if apr12TrashID == "" {
			t.Fatalf("missing Apr 12 in Calendar Trash: %+v", trashItems)
		}
		restoreCalendarTrashHTTP(t, f.syncFixture, apr12TrashID)
		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Quiet re-decline",
		}, http.StatusOK, "")

		unlock()
		f.awaitIdle(t)

		writes := f.writesTo("redecline-quiet.ics")
		if len(writes) < 2 {
			t.Fatalf("expected 503 + quiet retry PUT, got %+v", writes)
		}
		last := writes[len(writes)-1]
		if last.Status != http.StatusNoContent || last.ScheduleReply != "F" {
			t.Fatalf("re-decline PUT = %+v, want 204 with Schedule-Reply: F", last)
		}
		if strings.Contains(last.Body, "Initial loud note") {
			t.Fatalf("re-decline PUT leaked stale loud comment:\n%s", last.Body)
		}
		assertContains(t, last.Body, "COMMENT;X-OUTPOST-RSVP=1:Quiet re-decline")
	})
}

func TestTwoPhaseDeclineRebaseAndKeepMineHTTP(t *testing.T) {
	t.Parallel()

	const (
		apr12 = "2027-04-12T14:00:00Z"
		apr19 = "2027-04-19T14:00:00Z"
	)

	t.Run("CalDAV primary occurrence cancelled remotely on 412 promotes surviving sibling with exact wire headers and payload", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "primary-promote.ics", caldavRecurringReceivedInvite("primary-promote@other.test", "Primary Promote", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Primary Promote"]
		if series.ID == "" {
			t.Fatal("Primary Promote not synced")
		}

		// Hold first PUT so we can co-queue quiet sibling Apr 19 first and then
		// notifying primary Apr 12 second — ensuring dav_pushes.recurrence_id
		// is apr12 (notify=true, comment="Primary 12 note") before the 412!
		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "primary-promote.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})

		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        false,
			"comment":       "Sibling 19 note",
		}, http.StatusOK, "")
		<-started

		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        true,
			"comment":       "Primary 12 note",
		}, http.StatusOK, "")

		var preNotify bool
		var preRID, preComment string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT notify, recurrence_id, comment FROM dav_pushes WHERE href LIKE '%/primary-promote.ics'`,
		).Scan(&preNotify, &preRID, &preComment); err != nil {
			t.Fatalf("query pre-rebase dav_pushes: %v", err)
		}
		if !preNotify || preRID != apr12 || preComment != "Primary 12 note" {
			t.Fatalf("pre-rebase dav_pushes = notify:%v rid:%q comment:%q; want notify:true rid:%q comment:'Primary 12 note'",
				preNotify, preRID, preComment, apr12)
		}

		// Organizer cancels primary Apr 12 (STATUS:CANCELLED) and renames series,
		// causing 412 on the in-flight push whose primary RecurrenceID was Apr 12.
		cancelledApr12 := "BEGIN:VEVENT\r\nUID:primary-promote@other.test\r\nRECURRENCE-ID:20270412T140000Z\r\nDTSTAMP:20260102T000000Z\r\nDTSTART:20270412T140000Z\r\nDTEND:20270412T143000Z\r\nSUMMARY:Primary Promote (Renamed)\r\nSTATUS:CANCELLED\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\nATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\nEND:VEVENT\r\n"
		f.provider.put("home", "primary-promote.ics", caldavRecurringReceivedInvite("primary-promote@other.test", "Primary Promote (Renamed)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED", cancelledApr12))

		// Pause the rebased PUT so we can verify dav_pushes scalar promotion too.
		rebasedStarted := make(chan struct{})
		rebasedRelease := make(chan struct{})
		var rebasedOnce sync.Once
		unlockRebased := func() { rebasedOnce.Do(func() { close(rebasedRelease) }) }
		defer unlockRebased()
		sawCount := 0
		f.provider.onWrite(func(member, _ string) {
			if member != "primary-promote.ics" {
				return
			}
			sawCount++
			if sawCount == 1 {
				// The paused 1st write finishes with 412 upon unlock(); the very
				// first write reaching this new hook is the rebased retry PUT.
				close(rebasedStarted)
				<-rebasedRelease
			}
		})

		unlock()
		<-rebasedStarted

		var rebasedNotify bool
		var rebasedRID, rebasedComment, rebasedOccJSON string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT notify, recurrence_id, comment, occurrence_rsvp_json FROM dav_pushes WHERE href LIKE '%/primary-promote.ics'`,
		).Scan(&rebasedNotify, &rebasedRID, &rebasedComment, &rebasedOccJSON); err != nil {
			t.Fatalf("query rebased dav_pushes: %v", err)
		}
		wantOccJSON := calendar.EncodeOccurrenceRSVP(map[string]calendar.OccurrenceRSVPIntent{
			apr19: {Notify: false, Comment: "Sibling 19 note"},
		})
		if rebasedNotify || rebasedRID != apr19 || rebasedComment != "Sibling 19 note" || rebasedOccJSON != wantOccJSON {
			t.Fatalf("promoted dav_pushes = notify:%v rid:%q comment:%q json:%s; want notify:false rid:%q comment:'Sibling 19 note' json:%s",
				rebasedNotify, rebasedRID, rebasedComment, rebasedOccJSON, apr19, wantOccJSON)
		}

		unlockRebased()
		f.awaitIdle(t)

		writes := f.writesTo("primary-promote.ics")
		last := writes[len(writes)-1]
		if last.Method != http.MethodPut || last.Status != http.StatusNoContent {
			t.Fatalf("final rebased PUT = %+v, want 204", last)
		}
		if last.ScheduleReply != "F" {
			t.Fatalf("promoted quiet sibling PUT Schedule-Reply = %q, want \"F\"", last.ScheduleReply)
		}
		if strings.Contains(last.Body, "EXDATE") || strings.Contains(last.Body, "Primary 12 note") {
			t.Fatalf("rebased PUT leaked EXDATE or cancelled primary comment:\n%s", last.Body)
		}
		assertContains(t, last.Body,
			"SUMMARY:Primary Promote (Renamed)",
			"RECURRENCE-ID:20270419T140000Z",
			"COMMENT;X-OUTPOST-RSVP=1:Sibling 19 note",
		)

		t12, ok12 := findOccurrenceTrash(t, f.syncFixture, series.ID, apr12)
		t19, ok19 := findOccurrenceTrash(t, f.syncFixture, series.ID, apr19)
		if !ok12 || t12.CancelledAt == "" {
			t.Fatalf("cancelled primary Apr 12 Trash should be marked cancelled: ok=%v item=%+v", ok12, t12)
		}
		if !ok19 || t19.CancelledAt != "" || t19.Summary != "Primary Promote (Renamed)" {
			t.Fatalf("surviving sibling Apr 19 Trash = ok:%v item:%+v", ok19, t19)
		}
		if containsString(liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10"), apr19) {
			t.Fatal("surviving sibling Apr 19 resurrected live after 412 rebase")
		}
	})

	t.Run("CalDAV multi-occurrence Keep mine preserves both occurrences metadata and wire comments without live resurrection", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.provider.put("home", "km-multi-caldav.ics", caldavRecurringReceivedInvite("km-multi-caldav@other.test", "Multi KeepMine CalDAV", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Multi KeepMine CalDAV"]

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "km-multi-caldav.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("km-multi-caldav.ics", http.StatusServiceUnavailable)

		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "Quiet 12",
		}, http.StatusOK, "")
		<-started

		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        true,
			"comment":       "Loud 19",
		}, http.StatusOK, "")

		// Hard reject (403) so Sync Conflict captures both occurrences in occurrence_rsvp_json.
		f.provider.failNext("km-multi-caldav.ics", http.StatusForbidden)
		unlock()
		f.awaitIdle(t)

		conflicts := f.conflicts(t)
		if len(conflicts) != 1 {
			t.Fatalf("expected 1 conflict, got %+v", conflicts)
		}
		var conflictOccJSON string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT occurrence_rsvp_json FROM sync_conflicts WHERE id = ?`, conflicts[0].ID,
		).Scan(&conflictOccJSON); err != nil {
			t.Fatalf("query sync_conflicts.occurrence_rsvp_json: %v", err)
		}
		wantConflictJSON := calendar.EncodeOccurrenceRSVP(map[string]calendar.OccurrenceRSVPIntent{
			apr12: {Notify: false, Comment: "Quiet 12"},
			apr19: {Notify: true, Comment: "Loud 19"},
		})
		if conflictOccJSON != wantConflictJSON {
			t.Fatalf("sync_conflicts.occurrence_rsvp_json = %s, want %s", conflictOccJSON, wantConflictJSON)
		}

		// Resolve via Keep mine (/overwrite): both occurrences' comments survive and neither resurrects live.
		f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if containsString(liveDates, apr12) || containsString(liveDates, apr19) {
			t.Fatalf("Keep mine resurrected declined occurrences live: %v", liveDates)
		}
		writes := f.writesTo("km-multi-caldav.ics")
		last := writes[len(writes)-1]
		if last.Method != http.MethodPut || last.Status != http.StatusNoContent {
			t.Fatalf("Keep mine PUT = %+v, want 204", last)
		}
		if last.ScheduleReply != "" {
			t.Fatalf("Keep mine PUT Schedule-Reply = %q, want empty (Apr 19 notify=true)", last.ScheduleReply)
		}
		if strings.Contains(last.Body, "EXDATE") {
			t.Fatalf("Keep mine PUT leaked EXDATE:\n%s", last.Body)
		}
		assertContains(t, last.Body,
			"RECURRENCE-ID:20270412T140000Z",
			"COMMENT;X-OUTPOST-RSVP=1:Quiet 12",
			"RECURRENCE-ID:20270419T140000Z",
			"COMMENT;X-OUTPOST-RSVP=1:Loud 19",
		)
	})

	t.Run("Google multi-occurrence Keep mine preserves independent sendUpdates and comments", func(t *testing.T) {
		t.Parallel()
		f := newGoogleWriteFixture(t)
		w := f.twoWay

		f.google.put(googlePrimary, googleRecurringReceivedInvite("rec_km_multi", "Google Multi KeepMine", "2027-04-05T10:00:00-04:00", "accepted"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Google Multi KeepMine"]
		if series.ID == "" {
			t.Fatal("Google Multi KeepMine not synced")
		}

		// Hold first push with 503 so both occurrence declines merge into one push,
		// then reject with 403 to create a Sync Conflict carrying occurrence_rsvp_json.
		arrived, release := f.google.holdEvents()
		f.google.fail(googleFailure{status: http.StatusServiceUnavailable, reason: "backendError"})

		w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        true,
			"comment":       "Google notify 12",
		}, http.StatusOK, "")
		<-arrived

		latest := f.event(t, series.ID)
		w.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        false,
			"comment":       "Google silent 19",
		}, http.StatusOK, "")

		f.google.fail(googleFailure{status: http.StatusForbidden, reason: "forbiddenForNonOrganizer", message: "Rejected by provider."})
		release()
		w.awaitIdle(t)

		conflicts := w.conflicts(t)
		if len(conflicts) != 1 {
			t.Fatalf("expected 1 Google conflict, got %+v", conflicts)
		}

		// Resolve via Keep mine (/overwrite): Google must receive independent PATCHes
		// with sendUpdates=all for Apr 12 and sendUpdates=none for Apr 19.
		w.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, http.StatusNoContent, "")
		w.awaitIdle(t)

		liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if containsString(liveDates, apr12) || containsString(liveDates, apr19) {
			t.Fatalf("Google Keep mine resurrected declined occurrences live: %v", liveDates)
		}
		apr12Writes := googleWritesTo(f.google, googleEventPath(googlePrimary, "rec_km_multi_20270412T140000Z"))
		apr19Writes := googleWritesTo(f.google, googleEventPath(googlePrimary, "rec_km_multi_20270419T140000Z"))
		if len(apr12Writes) == 0 || len(apr19Writes) == 0 {
			t.Fatalf("expected Google PATCHes for both Apr 12 (%d) and Apr 19 (%d)", len(apr12Writes), len(apr19Writes))
		}
		last12 := apr12Writes[len(apr12Writes)-1]
		last19 := apr19Writes[len(apr19Writes)-1]
		assertGoogleWriteSendUpdates(t, last12, http.MethodPatch, last12.IfMatch, "all", []string{"attendees"}, []string{"start", "end"})
		assertGoogleWriteSendUpdates(t, last19, http.MethodPatch, last19.IfMatch, "none", []string{"attendees"}, []string{"start", "end"})
		if me12 := googleAttendee(f.google.get(googlePrimary, "rec_km_multi_20270412T140000Z"), googlePrimary); me12 == nil || me12["responseStatus"] != "declined" || me12["comment"] != "Google notify 12" {
			t.Fatalf("Google Apr 12 attendee = %+v", me12)
		}
		if me19 := googleAttendee(f.google.get(googlePrimary, "rec_km_multi_20270419T140000Z"), googlePrimary); me19 == nil || me19["responseStatus"] != "declined" || me19["comment"] != "Google silent 19" {
			t.Fatalf("Google Apr 19 attendee = %+v", me19)
		}
	})

	t.Run("Keep as copy strips COMMENT;X-OUTPOST-RSVP=1 and legacy X-OUTPOST-RSVP-NOTIFY while preserving organizer COMMENT", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		inviteWithOrgComment := strings.Replace(
			caldavReceivedInvite("keep-copy-clean@other.test", "Keep Copy Clean", "20270607", "NEEDS-ACTION"),
			"END:VEVENT",
			"COMMENT:Organizer agenda note\r\nEND:VEVENT",
			1,
		)
		f.provider.put("home", "keep-copy-clean.ics", inviteWithOrgComment)
		f.syncNow(t, "succeeded")
		evt := subscriptionEvents(t, f.syncFixture)["Keep Copy Clean"]

		// Reject decline with comment so sync_conflicts.local_ical carries
		// COMMENT;X-OUTPOST-RSVP=1:.
		f.provider.failNext("keep-copy-clean.ics", http.StatusForbidden)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+evt.ID+"/response", evt.ETag, map[string]any{
			"status":  "declined",
			"notify":  false,
			"comment": "Private RSVP note",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		conflicts := f.conflicts(t)
		if len(conflicts) != 1 {
			t.Fatalf("expected 1 conflict, got %+v", conflicts)
		}
		// Also inject a legacy X-OUTPOST-RSVP-NOTIFY line into local_ical to
		// verify Keep as copy strips both wire-only RSVP properties.
		var rawLocal string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT local_ical FROM sync_conflicts WHERE id = ?`, conflicts[0].ID,
		).Scan(&rawLocal); err != nil {
			t.Fatalf("read sync_conflicts.local_ical: %v", err)
		}
		assertContains(t, rawLocal, "COMMENT;X-OUTPOST-RSVP=1:Private RSVP note")
		legacyLocal := strings.Replace(rawLocal, "END:VEVENT", "X-OUTPOST-RSVP-NOTIFY:0\r\nEND:VEVENT", 1)
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
			`UPDATE sync_conflicts SET local_ical = ? WHERE id = ?`, legacyLocal, conflicts[0].ID,
		); err != nil {
			t.Fatalf("inject legacy notify prop: %v", err)
		}

		// Resolve conflict via "Keep as copy" (/duplicate) into a local Calendar.
		localCal := createCalendarHTTP(t, f.syncFixture)
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost,
			syncConflictsPath+"/"+conflicts[0].ID+"/duplicate",
			map[string]string{"target_id": localCal.ID}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
		copied := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
		if copied.ID == "" {
			t.Fatalf("expected created copy event, got %+v", copied)
		}
		if strings.Contains(copied.ICalendar, "COMMENT;X-OUTPOST-RSVP=1:") || strings.Contains(copied.ICalendar, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("Keep as copy API response leaked wire-only RSVP lines:\n%s", copied.ICalendar)
		}
		assertContains(t, copied.ICalendar, "COMMENT:Organizer agenda note")

		var copiedICal string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT ical FROM calendar_events WHERE id = ?`, copied.ID,
		).Scan(&copiedICal); err != nil {
			t.Fatalf("query copied event ical: %v", err)
		}
		if strings.Contains(copiedICal, "COMMENT;X-OUTPOST-RSVP=1:") || strings.Contains(copiedICal, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("Keep as copy leaked wire-only RSVP lines into copied local event:\n%s", copiedICal)
		}
		assertContains(t, copiedICal, "COMMENT:Organizer agenda note")
	})
}

func TestSyncConflictKeepMineAndRebaseEdgeCasesHTTP(t *testing.T) {
	t.Parallel()

	const (
		apr12 = "2027-04-12T14:00:00Z"
		apr19 = "2027-04-19T14:00:00Z"
		apr26 = "2027-04-26T14:00:00Z"
	)

	t.Run("Case 1: non-decline Keep mine never leaks local hide EXDATE for remotely re-accepted occurrence while preserving organizer EXDATE", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)

		baseWithOrgExdate := strings.Replace(
			caldavRecurringReceivedInvite("case1-reaccept@other.test", "Weekly Review", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"),
			"RRULE:FREQ=WEEKLY;COUNT=5\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=5\r\nEXDATE:20270426T140000Z\r\n",
			1,
		)
		f.provider.put("home", "case1-reaccept.ics", baseWithOrgExdate)
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Weekly Review"]
		if series.ID == "" {
			t.Fatal("Weekly Review not synced")
		}

		// 1. Decline Apr 12 in Outpost and let it sync.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// 2. Accept Apr 12 on another device (provider now has Apr 12 ACCEPTED and a new ETag,
		//    while preserving the genuine organizer EXDATE on Apr 26).
		apr12AcceptedOverride := "BEGIN:VEVENT\r\nUID:case1-reaccept@other.test\r\nRECURRENCE-ID:20270412T140000Z\r\n" +
			"DTSTAMP:20260102T000000Z\r\nDTSTART:20270412T140000Z\r\nDTEND:20270412T143000Z\r\n" +
			"SUMMARY:Weekly Review\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@other.test\r\nEND:VEVENT\r\n"
		remoteReaccepted := strings.Replace(
			caldavRecurringReceivedInvite("case1-reaccept@other.test", "Weekly Review", "20270405T140000Z", "20270405T143000Z", "ACCEPTED", apr12AcceptedOverride),
			"RRULE:FREQ=WEEKLY;COUNT=5\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=5\r\nEXDATE:20270426T140000Z\r\n",
			1,
		)
		f.provider.put("home", "case1-reaccept.ics", remoteReaccepted)

		// 3. Reply Tentative to the whole series in Outpost -> hits 412 and creates a Sync Conflict.
		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status": "tentative",
			"scope":  "series",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		conflicts := f.conflicts(t)
		if len(conflicts) != 1 || conflicts[0].Reason != "changed_remotely" {
			t.Fatalf("expected 1 changed_remotely conflict, got %+v", conflicts)
		}

		// 4. Choose Keep mine (/overwrite).
		f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		writes := f.writesTo("case1-reaccept.ics")
		if len(writes) == 0 {
			t.Fatal("expected writes to case1-reaccept.ics")
		}
		lastPut := writes[len(writes)-1]
		if lastPut.Status != http.StatusNoContent {
			t.Fatalf("expected Keep mine PUT to succeed, got %+v", lastPut)
		}
		if strings.Contains(lastPut.Body, "20270412T140000Z") && strings.Contains(lastPut.Body, "EXDATE") {
			// Verify specifically that Apr 12 is NOT in any EXDATE line.
			for _, line := range strings.Split(strings.ReplaceAll(lastPut.Body, "\r\n ", ""), "\r\n") {
				if strings.HasPrefix(line, "EXDATE") && strings.Contains(line, "20270412T140000Z") {
					t.Fatalf("Keep mine PUT leaked local hide EXDATE for remotely re-accepted Apr 12:\n%s", lastPut.Body)
				}
			}
		}
		assertContains(t, lastPut.Body,
			"EXDATE:20270426T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test",
		)

		// Apr 12 must remain live locally and intact upstream; Apr 26 stays excluded.
		liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if !containsString(liveDates, apr12) {
			t.Fatalf("Apr 12 must stay live after Keep mine, got %v", liveDates)
		}
		if containsString(liveDates, apr26) {
			t.Fatalf("genuine organizer EXDATE on Apr 26 was lost, got %v", liveDates)
		}
	})

	t.Run("Case 2 Order A (412 + Keep mine): mixed decline + series Tentative raises Sync Conflict and Keep mine preserves both", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)

		f.provider.put("home", "case2-412.ics", caldavRecurringReceivedInvite("case2-412@other.test", "Planning", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Planning"]
		if series.ID == "" {
			t.Fatal("Planning not synced")
		}

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "case2-412.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("case2-412.ics", http.StatusServiceUnavailable)

		// 1. Decline Apr 12 quietly with comment.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "cant make 12",
		}, http.StatusOK, "")
		<-started

		// 2. Before push drains, reply Tentative to the whole series.
		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status": "tentative",
			"scope":  "series",
		}, http.StatusOK, "")

		// 3. Organizer edits series remotely so the merged push hits 412.
		f.provider.put("home", "case2-412.ics", caldavRecurringReceivedInvite("case2-412@other.test", "Planning (Updated)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		unlock()
		f.awaitIdle(t)

		// Must raise a Sync Conflict instead of silently rebasing away Tentative,
		// and preserve Apr 12's Trash row.
		conflicts := f.conflicts(t)
		if len(conflicts) != 1 || conflicts[0].Reason != "changed_remotely" {
			t.Fatalf("expected 1 changed_remotely conflict for mixed push, got %+v", conflicts)
		}
		var apr12Trashed bool
		for _, item := range listCalendarTrashHTTP(t, f.syncFixture) {
			if item.ParentEventID == series.ID && item.RecurrenceID == apr12 && item.TrashReason == "decline" {
				apr12Trashed = true
				break
			}
		}
		if !apr12Trashed {
			t.Fatalf("expected Apr 12 Trash row preserved on 412 mixed conflict")
		}

		// 4. Choose Keep mine -> outbound PUT sends BOTH master TENTATIVE AND Apr 12 DECLINED + comment + Schedule-Reply: F!
		f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		writes := f.writesTo("case2-412.ics")
		lastPut := writes[len(writes)-1]
		if lastPut.Status != http.StatusNoContent || lastPut.ScheduleReply != "F" {
			t.Fatalf("Keep mine PUT = %+v, want 204 with Schedule-Reply: F", lastPut)
		}
		assertContains(t, lastPut.Body,
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test",
			"RECURRENCE-ID:20270412T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test",
			"COMMENT;X-OUTPOST-RSVP=1:cant make 12",
		)
	})

	t.Run("Case 2 Order A (403 + Keep mine): mixed decline + series Tentative preserves Tentative and occurrence decline", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)

		f.provider.put("home", "case2-403.ics", caldavRecurringReceivedInvite("case2-403@other.test", "Design Sync", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Design Sync"]
		if series.ID == "" {
			t.Fatal("Design Sync not synced")
		}

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "case2-403.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("case2-403.ics", http.StatusServiceUnavailable)

		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "cant make 12",
		}, http.StatusOK, "")
		<-started

		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status": "tentative",
			"scope":  "series",
		}, http.StatusOK, "")

		f.provider.failNext("case2-403.ics", http.StatusForbidden)
		unlock()
		f.awaitIdle(t)

		conflicts := f.conflicts(t)
		if len(conflicts) != 1 || conflicts[0].Reason != "rejected" {
			t.Fatalf("expected 1 rejected conflict, got %+v", conflicts)
		}

		f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		writes := f.writesTo("case2-403.ics")
		lastPut := writes[len(writes)-1]
		if lastPut.Status != http.StatusNoContent || lastPut.ScheduleReply != "F" {
			t.Fatalf("403 Keep mine PUT = %+v, want 204 with Schedule-Reply: F", lastPut)
		}
		assertContains(t, lastPut.Body,
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test",
			"RECURRENCE-ID:20270412T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test",
			"COMMENT;X-OUTPOST-RSVP=1:cant make 12",
		)
	})

	t.Run("Case 2 Order B (Tentative first, then Decline Apr 12): IsDecline stays false and 412 raises Sync Conflict", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)

		f.provider.put("home", "case2-orderb.ics", caldavRecurringReceivedInvite("case2-orderb@other.test", "Order B Sync", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Order B Sync"]
		if series.ID == "" {
			t.Fatal("Order B Sync not synced")
		}

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "case2-orderb.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("case2-orderb.ics", http.StatusServiceUnavailable)

		// 1. Reply Tentative to the whole series FIRST.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status": "tentative",
			"scope":  "series",
		}, http.StatusOK, "")
		<-started

		// 2. Before push drains, decline Apr 12 quietly.
		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "order B 12",
		}, http.StatusOK, "")

		var isDecline bool
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT is_decline FROM dav_pushes WHERE href LIKE '%/case2-orderb.ics'`,
		).Scan(&isDecline); err != nil {
			t.Fatalf("read dav_pushes.is_decline: %v", err)
		}
		if isDecline {
			t.Fatal("Order B mixed push set is_decline=true, which would drop Tentative on 412")
		}

		// 3. Organizer edits remotely -> 412 must raise Sync Conflict instead of silently dropping Tentative.
		f.provider.put("home", "case2-orderb.ics", caldavRecurringReceivedInvite("case2-orderb@other.test", "Order B Sync (Org)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		unlock()
		f.awaitIdle(t)

		conflicts := f.conflicts(t)
		if len(conflicts) != 1 || conflicts[0].Reason != "changed_remotely" {
			t.Fatalf("expected 1 changed_remotely conflict in Order B, got %+v", conflicts)
		}

		f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		writes := f.writesTo("case2-orderb.ics")
		lastPut := writes[len(writes)-1]
		if lastPut.Status != http.StatusNoContent || lastPut.ScheduleReply != "F" {
			t.Fatalf("Order B Keep mine PUT = %+v, want 204 with Schedule-Reply: F", lastPut)
		}
		assertContains(t, lastPut.Body,
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test",
			"RECURRENCE-ID:20270412T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test",
			"COMMENT;X-OUTPOST-RSVP=1:order B 12",
		)
	})

	t.Run("Case 2 mixed conflict + restore and accept Apr 12 before Keep mine clears stale hide EXDATE and decline comment", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)

		f.provider.put("home", "case2-restore.ics", caldavRecurringReceivedInvite("case2-restore@other.test", "Restore Mixed", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Restore Mixed"]
		if series.ID == "" {
			t.Fatal("Restore Mixed not synced")
		}

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "case2-restore.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("case2-restore.ics", http.StatusServiceUnavailable)

		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "stale 12 note",
		}, http.StatusOK, "")
		<-started

		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status": "tentative",
			"scope":  "series",
		}, http.StatusOK, "")

		f.provider.put("home", "case2-restore.ics", caldavRecurringReceivedInvite("case2-restore@other.test", "Restore Mixed (Org)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		unlock()
		f.awaitIdle(t)

		conflicts := f.conflicts(t)
		if len(conflicts) != 1 {
			t.Fatalf("expected 1 mixed conflict, got %+v", conflicts)
		}

		// Restore Apr 12 from Trash and accept it before clicking Keep mine.
		var apr12TrashID string
		for _, item := range listCalendarTrashHTTP(t, f.syncFixture) {
			if item.ParentEventID == series.ID && item.RecurrenceID == apr12 {
				apr12TrashID = item.ID
				break
			}
		}
		if apr12TrashID == "" {
			t.Fatal("expected Apr 12 Trash row")
		}
		restored := restoreCalendarTrashHTTP(t, f.syncFixture, apr12TrashID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", restored.ETag, map[string]any{
			"status":        "accepted",
			"scope":         "occurrence",
			"recurrence_id": apr12,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// Conflict was refreshed with the new remote ETag after Accept uploaded; now click Keep mine.
		freshConflict := f.conflict(t, conflicts[0].ID)
		f.change(t, http.MethodPost, syncConflictsPath+"/"+freshConflict.ID+"/overwrite", freshConflict.ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		writes := f.writesTo("case2-restore.ics")
		lastPut := writes[len(writes)-1]
		if lastPut.Status != http.StatusNoContent || lastPut.ScheduleReply != "" {
			t.Fatalf("restored Keep mine PUT = %+v, want 204 with Schedule-Reply enabled", lastPut)
		}
		assertContains(t, lastPut.Body, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test")
		if strings.Contains(lastPut.Body, "EXDATE") || strings.Contains(lastPut.Body, "stale 12 note") || strings.Contains(lastPut.Body, "PARTSTAT=DECLINED") {
			t.Fatalf("restored Keep mine PUT leaked stale EXDATE, decline, or comment:\n%s", lastPut.Body)
		}
		liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if !containsString(liveDates, apr12) {
			t.Fatalf("Apr 12 must remain live after Keep mine, got %v", liveDates)
		}
	})

	t.Run("Case 3: structured decline rebase scopes strictly to newly queued occurrence and preserves remotely re-accepted earlier occurrence", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)

		f.provider.put("home", "case3-rebase.ics", caldavRecurringReceivedInvite("case3-rebase@other.test", "Weekly Standup", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Weekly Standup"]
		if series.ID == "" {
			t.Fatal("Weekly Standup not synced")
		}

		// 1. Decline Apr 12 in Outpost and let it sync.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		// 2. Accept Apr 12 on another device (new provider ETag with Apr 12 ACCEPTED).
		apr12AcceptedOverride := "BEGIN:VEVENT\r\nUID:case3-rebase@other.test\r\nRECURRENCE-ID:20270412T140000Z\r\n" +
			"DTSTAMP:20260102T000000Z\r\nDTSTART:20270412T140000Z\r\nDTEND:20270412T143000Z\r\n" +
			"SUMMARY:Weekly Standup\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@other.test\r\nEND:VEVENT\r\n"
		f.provider.put("home", "case3-rebase.ics", caldavRecurringReceivedInvite("case3-rebase@other.test", "Weekly Standup", "20270405T140000Z", "20270405T143000Z", "ACCEPTED", apr12AcceptedOverride))

		// 3. Decline Apr 19 in Outpost -> hits 412 and rebases cleanly.
		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr19,
			"notify":        false,
			"comment":       "skip 19",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		if conflicts := f.conflicts(t); len(conflicts) != 0 {
			t.Fatalf("expected clean 412 rebase with 0 conflicts, got %+v", conflicts)
		}

		writes := f.writesTo("case3-rebase.ics")
		if len(writes) < 2 {
			t.Fatalf("expected 412 + rebased 204 PUT, got %+v", writes)
		}
		lastPut := writes[len(writes)-1]
		if lastPut.Status != http.StatusNoContent {
			t.Fatalf("rebased PUT = %+v, want 204", lastPut)
		}
		assertContains(t, lastPut.Body,
			"RECURRENCE-ID:20270419T140000Z",
			"COMMENT;X-OUTPOST-RSVP=1:skip 19",
		)
		// Inspect the VEVENT blocks in the final rebased PUT: Apr 12 MUST remain ACCEPTED
		// and Apr 19 MUST be DECLINED.
		unfolded := strings.NewReplacer("\r\n ", "", "\r\n\t", "").Replace(lastPut.Body)
		var apr12Partstat, apr19Partstat string
		for _, block := range strings.Split(unfolded, "BEGIN:VEVENT\r\n")[1:] {
			body, _, _ := strings.Cut(block, "END:VEVENT")
			var rid, part string
			for _, line := range strings.Split(body, "\r\n") {
				if strings.HasPrefix(line, "RECURRENCE-ID:") {
					rid = strings.TrimPrefix(line, "RECURRENCE-ID:")
				}
				if strings.Contains(line, "mailto:alice@provider.test") {
					switch {
					case strings.Contains(line, "PARTSTAT=ACCEPTED"):
						part = "ACCEPTED"
					case strings.Contains(line, "PARTSTAT=DECLINED"):
						part = "DECLINED"
					}
				}
			}
			switch rid {
			case "20270412T140000Z":
				apr12Partstat = part
			case "20270419T140000Z":
				apr19Partstat = part
			}
		}
		if apr12Partstat != "ACCEPTED" {
			t.Fatalf("Case 3 rebased PUT reversed remote Accept on Apr 12 (partstat=%q):\n%s", apr12Partstat, lastPut.Body)
		}
		if apr19Partstat != "DECLINED" {
			t.Fatalf("Case 3 rebased PUT did not decline Apr 19 (partstat=%q):\n%s", apr19Partstat, lastPut.Body)
		}

		// Apr 12 must be resurrected live locally and its Trash row deleted; Apr 19 stays hidden & trashed.
		liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if !containsString(liveDates, apr12) {
			t.Fatalf("remotely re-accepted Apr 12 was not resurrected live, got %v", liveDates)
		}
		if containsString(liveDates, apr19) {
			t.Fatalf("declined Apr 19 should stay hidden, got %v", liveDates)
		}
		for _, item := range listCalendarTrashHTTP(t, f.syncFixture) {
			if item.ParentEventID == series.ID && item.RecurrenceID == apr12 {
				t.Fatalf("remotely re-accepted Apr 12 Trash row was not deleted: %+v", item)
			}
		}
	})

	t.Run("Blocking 1: remote_wins drops conflicting series edit on 412 while rebasing and uploading co-queued occurrence decline", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		f.setConflictPolicy(t, "remote_wins")

		f.provider.put("home", "case-rw-mixed.ics", caldavRecurringReceivedInvite("case-rw-mixed@other.test", "Remote Wins Mixed", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Remote Wins Mixed"]
		if series.ID == "" {
			t.Fatal("Remote Wins Mixed not synced")
		}

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "case-rw-mixed.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("case-rw-mixed.ics", http.StatusServiceUnavailable)

		// 1. Decline Apr 12 quietly with comment.
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "remote wins 12",
		}, http.StatusOK, "")
		<-started

		// 2. Reply Tentative to whole series before push drains (creating a mixed push with IsDecline=false).
		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status": "tentative",
			"scope":  "series",
		}, http.StatusOK, "")

		// 3. Organizer edits series remotely -> mixed push hits 412 under remote_wins.
		f.provider.put("home", "case-rw-mixed.ics", caldavRecurringReceivedInvite("case-rw-mixed@other.test", "Remote Wins Mixed (Org)", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		unlock()
		f.awaitIdle(t)

		// Zero conflicts under remote_wins, AND Outpost rebased and uploaded Apr 12 DECLINED!
		if conflicts := f.conflicts(t); len(conflicts) != 0 {
			t.Fatalf("expected 0 conflicts under remote_wins, got %+v", conflicts)
		}
		writes := f.writesTo("case-rw-mixed.ics")
		if len(writes) < 2 {
			t.Fatalf("expected 412 + rebased 204 PUT, got %+v", writes)
		}
		lastPut := writes[len(writes)-1]
		if lastPut.Status != http.StatusNoContent || lastPut.ScheduleReply != "F" {
			t.Fatalf("remote_wins rebased PUT = %+v, want 204 with Schedule-Reply: F", lastPut)
		}
		assertContains(t, lastPut.Body,
			"SUMMARY:Remote Wins Mixed (Org)",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test",
			"RECURRENCE-ID:20270412T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test",
			"COMMENT;X-OUTPOST-RSVP=1:remote wins 12",
		)
	})

	t.Run("Medium 2: already-open non-decline conflict preserves Apr 12 after later pull resurrection or Trash restore", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)

		makeOrgSeries := func(uid, summary string, extraOverrides ...string) string {
			return strings.Replace(
				caldavRecurringReceivedInvite(uid, summary, "20270405T140000Z", "20270405T143000Z", "ACCEPTED", extraOverrides...),
				"RRULE:FREQ=WEEKLY;COUNT=5\r\n",
				"RRULE:FREQ=WEEKLY;COUNT=5\r\nEXDATE:20270426T140000Z\r\n",
				1,
			)
		}

		// Part A: Conflict opens while Apr 12 is STILL declined remotely -> later remote
		// re-accept + pull resurrects Apr 12 -> Keep mine must NOT leak EXDATE:20270412T140000Z.
		f.provider.put("home", "med2-pull.ics", makeOrgSeries("med2-pull@other.test", "Med2 Pull"))
		f.syncNow(t, "succeeded")
		seriesA := subscriptionEvents(t, f.syncFixture)["Med2 Pull"]
		f.change(t, http.MethodPost, calendarEventsPath+"/"+seriesA.ID+"/response", seriesA.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		apr12DeclinedOverride := "BEGIN:VEVENT\r\nUID:med2-pull@other.test\r\nRECURRENCE-ID:20270412T140000Z\r\n" +
			"DTSTAMP:20260102T000000Z\r\nDTSTART:20270412T140000Z\r\nDTEND:20270412T143000Z\r\n" +
			"SUMMARY:Med2 Pull (Org)\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:alice@provider.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@other.test\r\nEND:VEVENT\r\n"
		f.provider.put("home", "med2-pull.ics", makeOrgSeries("med2-pull@other.test", "Med2 Pull (Org)", apr12DeclinedOverride))

		latestA := f.event(t, seriesA.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+seriesA.ID+"/response", latestA.ETag, map[string]any{
			"status": "tentative",
			"scope":  "series",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		conflictsA := f.conflicts(t)
		if len(conflictsA) != 1 {
			t.Fatalf("expected 1 open conflict for Part A, got %+v", conflictsA)
		}

		// Now accept Apr 12 on another device and pull while the conflict is already open.
		apr12AcceptedOverride := strings.Replace(apr12DeclinedOverride, "PARTSTAT=DECLINED", "PARTSTAT=ACCEPTED", 1)
		f.provider.put("home", "med2-pull.ics", makeOrgSeries("med2-pull@other.test", "Med2 Pull (Org)", apr12AcceptedOverride))
		f.syncNow(t, "succeeded")

		refreshedA := f.conflict(t, conflictsA[0].ID)
		f.change(t, http.MethodPost, syncConflictsPath+"/"+refreshedA.ID+"/overwrite", refreshedA.ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		writesA := f.writesTo("med2-pull.ics")
		lastPutA := writesA[len(writesA)-1]
		if lastPutA.Status != http.StatusNoContent {
			t.Fatalf("Part A Keep mine PUT = %+v, want 204", lastPutA)
		}
		for _, line := range strings.Split(strings.ReplaceAll(lastPutA.Body, "\r\n ", ""), "\r\n") {
			if strings.HasPrefix(line, "EXDATE") && strings.Contains(line, "20270412T140000Z") {
				t.Fatalf("Part A Keep mine PUT leaked stale Apr 12 hide EXDATE:\n%s", lastPutA.Body)
			}
		}
		assertContains(t, lastPutA.Body,
			"EXDATE:20270426T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test",
		)
		liveDatesA := liveOccurrenceIDsForEvent(t, f.syncFixture, seriesA.ID, "2027-04-01", "2027-05-10")
		if !containsString(liveDatesA, apr12) || containsString(liveDatesA, apr26) {
			t.Fatalf("Part A live dates unexpected: %v", liveDatesA)
		}

		// Part B: Conflict opens while Apr 12 is declined -> user restores Apr 12 from Trash
		// while conflict is open -> Keep mine keeps Apr 12 live without leaking hide EXDATE!
		f.provider.put("home", "med2-restore.ics", makeOrgSeries("med2-restore@other.test", "Med2 Restore"))
		f.syncNow(t, "succeeded")
		seriesB := subscriptionEvents(t, f.syncFixture)["Med2 Restore"]
		f.change(t, http.MethodPost, calendarEventsPath+"/"+seriesB.ID+"/response", seriesB.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
		}, http.StatusOK, "")
		f.awaitIdle(t)

		apr12DeclinedB := strings.ReplaceAll(apr12DeclinedOverride, "med2-pull@other.test", "med2-restore@other.test")
		apr12DeclinedB = strings.ReplaceAll(apr12DeclinedB, "Med2 Pull (Org)", "Med2 Restore (Org)")
		f.provider.put("home", "med2-restore.ics", makeOrgSeries("med2-restore@other.test", "Med2 Restore (Org)", apr12DeclinedB))

		latestB := f.event(t, seriesB.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+seriesB.ID+"/response", latestB.ETag, map[string]any{
			"status": "tentative",
			"scope":  "series",
		}, http.StatusOK, "")
		f.awaitIdle(t)

		conflictsB := f.conflicts(t)
		if len(conflictsB) != 1 {
			t.Fatalf("expected 1 open conflict for Part B, got %+v", conflictsB)
		}
		var apr12TrashB string
		for _, item := range listCalendarTrashHTTP(t, f.syncFixture) {
			if item.ParentEventID == seriesB.ID && item.RecurrenceID == apr12 {
				apr12TrashB = item.ID
				break
			}
		}
		if apr12TrashB == "" {
			t.Fatal("expected Apr 12 Trash row for Part B")
		}
		restoreCalendarTrashHTTP(t, f.syncFixture, apr12TrashB)

		f.change(t, http.MethodPost, syncConflictsPath+"/"+conflictsB[0].ID+"/overwrite", conflictsB[0].ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		writesB := f.writesTo("med2-restore.ics")
		lastPutB := writesB[len(writesB)-1]
		if lastPutB.Status != http.StatusNoContent {
			t.Fatalf("Part B Keep mine PUT = %+v, want 204", lastPutB)
		}
		for _, line := range strings.Split(strings.ReplaceAll(lastPutB.Body, "\r\n ", ""), "\r\n") {
			if strings.HasPrefix(line, "EXDATE") && strings.Contains(line, "20270412T140000Z") {
				t.Fatalf("Part B Keep mine PUT leaked stale Apr 12 hide EXDATE after Trash restore:\n%s", lastPutB.Body)
			}
		}
		assertContains(t, lastPutB.Body,
			"EXDATE:20270426T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test",
		)
		liveDatesB := liveOccurrenceIDsForEvent(t, f.syncFixture, seriesB.ID, "2027-04-01", "2027-05-10")
		if !containsString(liveDatesB, apr12) || containsString(liveDatesB, apr26) {
			t.Fatalf("Part B live dates unexpected: %v", liveDatesB)
		}
	})

	t.Run("Medium 3: mixed push where organizer cancels Apr 12 remotely does not resurrect Apr 12 on Keep mine", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)

		f.provider.put("home", "med3-cancel.ics", caldavRecurringReceivedInvite("med3-cancel@other.test", "Med3 Cancel", "20270405T140000Z", "20270405T143000Z", "ACCEPTED"))
		f.syncNow(t, "succeeded")
		series := subscriptionEvents(t, f.syncFixture)["Med3 Cancel"]
		if series.ID == "" {
			t.Fatal("Med3 Cancel not synced")
		}

		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unlock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unlock()
		hooked := false
		f.provider.onWrite(func(member, _ string) {
			if member != "med3-cancel.ics" || hooked {
				return
			}
			hooked = true
			close(started)
			<-release
		})
		f.provider.failNext("med3-cancel.ics", http.StatusServiceUnavailable)

		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", series.ETag, map[string]any{
			"status":        "declined",
			"scope":         "occurrence",
			"recurrence_id": apr12,
			"notify":        false,
			"comment":       "cant make 12",
		}, http.StatusOK, "")
		<-started

		latest := f.event(t, series.ID)
		f.change(t, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", latest.ETag, map[string]any{
			"status": "tentative",
			"scope":  "series",
		}, http.StatusOK, "")

		// Organizer cancels Apr 12 remotely -> mixed push hits 412 and opens conflict.
		apr12CancelledOverride := "BEGIN:VEVENT\r\nUID:med3-cancel@other.test\r\nRECURRENCE-ID:20270412T140000Z\r\n" +
			"DTSTAMP:20260102T000000Z\r\nDTSTART:20270412T140000Z\r\nDTEND:20270412T143000Z\r\n" +
			"STATUS:CANCELLED\r\nSUMMARY:Med3 Cancel\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@provider.test\r\n" +
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@other.test\r\nEND:VEVENT\r\n"
		f.provider.put("home", "med3-cancel.ics", caldavRecurringReceivedInvite("med3-cancel@other.test", "Med3 Cancel", "20270405T140000Z", "20270405T143000Z", "ACCEPTED", apr12CancelledOverride))
		unlock()
		f.awaitIdle(t)

		conflicts := f.conflicts(t)
		if len(conflicts) != 1 || conflicts[0].Reason != "changed_remotely" {
			t.Fatalf("expected 1 changed_remotely conflict, got %+v", conflicts)
		}

		// Choose Keep mine -> Apr 12 must remain excluded (NOT resurrected live or upstream),
		// stale decline comment/notify cleared, and master TENTATIVE sent!
		f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, http.StatusNoContent, "")
		f.awaitIdle(t)

		writes := f.writesTo("med3-cancel.ics")
		lastPut := writes[len(writes)-1]
		if lastPut.Status != http.StatusNoContent || lastPut.ScheduleReply != "" {
			t.Fatalf("Med3 Keep mine PUT = %+v, want 204 with Schedule-Reply enabled", lastPut)
		}
		assertContains(t, lastPut.Body,
			"EXDATE:20270412T140000Z",
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:alice@provider.test",
		)
		if strings.Contains(lastPut.Body, "PARTSTAT=DECLINED") || strings.Contains(lastPut.Body, "cant make 12") {
			t.Fatalf("Med3 Keep mine PUT leaked declined override or stale comment:\n%s", lastPut.Body)
		}
		liveDates := liveOccurrenceIDsForEvent(t, f.syncFixture, series.ID, "2027-04-01", "2027-05-10")
		if containsString(liveDates, apr12) {
			t.Fatalf("Med3 Keep mine resurrected organizer-cancelled Apr 12: %v", liveDates)
		}
	})
}
