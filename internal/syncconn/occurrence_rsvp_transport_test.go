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
