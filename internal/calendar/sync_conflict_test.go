package calendar_test

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestPrepareAndApplyDeclineRebaseWholeEvent(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("CAS success updates Trash in place without premature Phase 1 mutation or live resurrection", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "rebase-whole-ok@example.test"

		evt := seedMirroredEvent(t, h, calID, mirrorEventICal(uid, "Original Title", "20270415T100000Z", "20270415T110000Z", "", "NEEDS-ACTION"))
		declineWholeEvent(t, h, evt)

		var trashBefore sqlcgen.CalendarEventTrash
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			trashBefore, err = q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: wsID, ID: evt.ID, CalendarID: sql.NullString{String: calID, Valid: true},
			})
			return err
		}); err != nil {
			t.Fatalf("read initial trash: %v", err)
		}
		h.resetChanges()

		remoteUpdated := mirrorEventICal(uid, "Organizer Renamed", "20270415T120000Z", "20270415T130000Z", "", "NEEDS-ACTION")
		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID: wsID,
				CalendarID:  calID,
				DavHref:     "/cal/whole-ok.ics",
				HasRemote:   true,
				RemoteICal:  remoteUpdated,
				CanRebase:   true,
				EventID:     evt.ID,
				SentICal:    trashBefore.Ical,
				SentSummary: "Original Title",
				Notify:      false,
				Comment:     "Cannot attend",
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx: %v", err)
		}

		if plan.Decision != calendar.DeclineRebaseRebasePush {
			t.Fatalf("decision = %q, want %q", plan.Decision, calendar.DeclineRebaseRebasePush)
		}
		if plan.Notify || plan.Comment != "Cannot attend" || plan.RecurrenceID != "" || len(plan.OccurrenceRSVP) != 0 {
			t.Fatalf("unexpected metadata: notify=%v comment=%q rid=%q occ=%+v", plan.Notify, plan.Comment, plan.RecurrenceID, plan.OccurrenceRSVP)
		}
		if plan.RebasedSummary != "Organizer Renamed" || plan.TrashEventID != evt.ID || plan.LiveEventID != "" {
			t.Fatalf("unexpected plan targets: summary=%q trashID=%q liveID=%q", plan.RebasedSummary, plan.TrashEventID, plan.LiveEventID)
		}
		if !strings.Contains(plan.RebasedICal, "SUMMARY:Organizer Renamed") ||
			!strings.Contains(plan.RebasedICal, "PARTSTAT=DECLINED") ||
			!strings.Contains(plan.RebasedICal, "COMMENT;X-OUTPOST-RSVP=1:Cannot attend") {
			t.Fatalf("unexpected rebased ical:\n%s", plan.RebasedICal)
		}

		// Phase 1 must leave Trash, live events, and change log untouched!
		if changes := h.snapshotChanges(); len(changes) != 0 {
			t.Fatalf("Phase 1 emitted premature workspace changes: %+v", changes)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			afterP1, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: wsID, ID: evt.ID, CalendarID: sql.NullString{String: calID, Valid: true},
			})
			if err != nil {
				return err
			}
			if afterP1.Summary != "Original Title" || afterP1.Ical != trashBefore.Ical {
				t.Fatalf("Phase 1 mutated Trash prematurely: summary=%q", afterP1.Summary)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// Phase 2 (CAS won): Trash is updated with organizer details + PARTSTAT=DECLINED, zero live event.
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, plan, true)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx(true): %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: evt.ID}); !errors.Is(err, sql.ErrNoRows) {
				t.Fatalf("Phase 2 resurrected whole-event decline live: err=%v", err)
			}
			afterP2, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: wsID, ID: evt.ID, CalendarID: sql.NullString{String: calID, Valid: true},
			})
			if err != nil {
				return err
			}
			if afterP2.Summary != "Organizer Renamed" || !strings.Contains(afterP2.Ical, "PARTSTAT=DECLINED") {
				t.Fatalf("Phase 2 Trash = summary:%q ical:\n%s", afterP2.Summary, afterP2.Ical)
			}
			if strings.Contains(afterP2.Ical, "COMMENT;X-OUTPOST-RSVP=1:") {
				t.Fatalf("Trash stored wire-only RSVP comment:\n%s", afterP2.Ical)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("lost CAS race and hard rejection leave Trash copy untouched and zero live resurrection", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "rebase-whole-lost@example.test"

		evt := seedMirroredEvent(t, h, calID, mirrorEventICal(uid, "Original Title", "20270415T100000Z", "20270415T110000Z", "", "NEEDS-ACTION"))
		declineWholeEvent(t, h, evt)

		var trashBefore sqlcgen.CalendarEventTrash
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			trashBefore, err = q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: wsID, ID: evt.ID, CalendarID: sql.NullString{String: calID, Valid: true},
			})
			return err
		}); err != nil {
			t.Fatal(err)
		}

		remoteUpdated := mirrorEventICal(uid, "Organizer Renamed", "20270415T120000Z", "20270415T130000Z", "", "NEEDS-ACTION")
		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID: wsID,
				CalendarID:  calID,
				DavHref:     "/cal/whole-lost.ics",
				HasRemote:   true,
				RemoteICal:  remoteUpdated,
				CanRebase:   true,
				EventID:     evt.ID,
				SentICal:    trashBefore.Ical,
				SentSummary: "Original Title",
				Notify:      false,
				Comment:     "Lost race note",
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx: %v", err)
		}
		if plan.Decision != calendar.DeclineRebaseRebasePush {
			t.Fatalf("decision = %q, want rebase_push", plan.Decision)
		}
		// Simulate lost CAS race: ApplyDeclineRebaseTx with rebaseApplied=false.
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, plan, false)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx(false): %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: evt.ID}); !errors.Is(err, sql.ErrNoRows) {
				t.Fatalf("lost-race fallback resurrected event live: err=%v", err)
			}
			after, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: wsID, ID: evt.ID, CalendarID: sql.NullString{String: calID, Valid: true},
			})
			if err != nil {
				return err
			}
			if after.Summary != "Original Title" || after.Ical != trashBefore.Ical {
				t.Fatalf("lost-race fallback mutated Trash copy: summary=%q", after.Summary)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// Hard rejection (CanRebase: false) produces DeclineRebaseConflict with matching metadata.
		var conflictPlan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			conflictPlan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID: wsID,
				CalendarID:  calID,
				DavHref:     "/cal/whole-lost.ics",
				HasRemote:   true,
				RemoteICal:  remoteUpdated,
				CanRebase:   false,
				EventID:     evt.ID,
				SentICal:    trashBefore.Ical,
				SentSummary: "Original Title",
				Notify:      false,
				Comment:     "Rejected note",
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx(CanRebase=false): %v", err)
		}
		if conflictPlan.Decision != calendar.DeclineRebaseConflict || conflictPlan.ConflictEventID != evt.ID || conflictPlan.ConflictSummary != "Organizer Renamed" {
			t.Fatalf("unexpected conflict plan: %+v", conflictPlan)
		}
	})

	t.Run("remote delete and remote cancel drop push without Phase 1 mutations", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")

		// Remote delete (HasRemote: false)
		evtDel := seedMirroredEvent(t, h, calID, mirrorEventICal("del-rem@example.test", "Deleted Remotely", "20270415T100000Z", "20270415T110000Z", "", "NEEDS-ACTION"))
		declineWholeEvent(t, h, evtDel)
		var delPlan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			delPlan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID: wsID, CalendarID: calID, DavHref: "/cal/del.ics", HasRemote: false, EventID: evtDel.ID,
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx(remote delete): %v", err)
		}
		if delPlan.Decision != calendar.DeclineRebaseDropPush || !delPlan.RemoteDeleted || delPlan.TrashEventID != evtDel.ID {
			t.Fatalf("unexpected remote-delete plan: %+v", delPlan)
		}
		// Trash must NOT be marked cancelled before Phase 2.
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			row, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: wsID, ID: evtDel.ID, CalendarID: sql.NullString{String: calID, Valid: true},
			})
			if err != nil {
				return err
			}
			if row.CancelledAt != "" {
				t.Fatalf("Phase 1 marked Trash cancelled prematurely: %q", row.CancelledAt)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, delPlan, false)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx(remote delete): %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			row, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: wsID, ID: evtDel.ID, CalendarID: sql.NullString{String: calID, Valid: true},
			})
			if err != nil {
				return err
			}
			if row.CancelledAt == "" {
				t.Fatal("Phase 2 did not mark Trash cancelled on remote delete")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// Remote STATUS:CANCELLED
		evtCan := seedMirroredEvent(t, h, calID, mirrorEventICal("can-rem@example.test", "Cancelled Remotely", "20270416T100000Z", "20270416T110000Z", "", "NEEDS-ACTION"))
		declineWholeEvent(t, h, evtCan)
		cancelledRemote := mirrorEventICal("can-rem@example.test", "Cancelled Remotely", "20270416T100000Z", "20270416T110000Z", "CANCELLED", "NEEDS-ACTION")
		var canPlan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			canPlan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID: wsID, CalendarID: calID, DavHref: "/cal/can.ics", HasRemote: true, RemoteICal: cancelledRemote, CanRebase: true, EventID: evtCan.ID,
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx(remote cancel): %v", err)
		}
		if canPlan.Decision != calendar.DeclineRebaseDropPush || canPlan.RemoteDeleted || canPlan.RemoteIgnored {
			t.Fatalf("unexpected remote-cancel plan: %+v", canPlan)
		}
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, canPlan, false)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx(remote cancel): %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			row, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: wsID, ID: evtCan.ID, CalendarID: sql.NullString{String: calID, Valid: true},
			})
			if err != nil {
				return err
			}
			if row.CancelledAt == "" || !strings.Contains(row.Ical, "STATUS:CANCELLED") {
				t.Fatalf("Phase 2 did not mark Trash cancelled: cancelled_at=%q ical:\n%s", row.CancelledAt, row.Ical)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})
}

func TestPrepareAndApplyDeclineRebaseOccurrencePromotionAndLostRace(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("primary occurrence cancelled remotely promotes surviving sibling with recomputed notify/comment/recurrence_id", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "occ-promote@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		apr26 := "2027-04-26T10:00:00Z"

		// Decline Apr 19 (notify: true, primary) then Apr 26 (notify: false, sibling).
		series = declineOccurrenceEvent(t, h, series, apr19)
		series = declineOccurrenceEvent(t, h, series, apr26)
		// Capture the last queued push payload from recordingOutbox.
		h.outbox.mu.Lock()
		lastPush := h.outbox.pushes[len(h.outbox.pushes)-1]
		h.outbox.mu.Unlock()
		h.resetChanges()

		// Organizer cancels Apr 19 (via STATUS:CANCELLED override) AND renames the series.
		apr19Cancelled := mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Weekly Sync (Updated)", "CANCELLED", "ACCEPTED")
		remoteSeries := mirrorSeriesICal(uid, "Weekly Sync (Updated)", "ACCEPTED", apr19Cancelled)

		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				DavHref:      "/cal/occ-promote.ics",
				HasRemote:    true,
				RemoteICal:   remoteSeries,
				CanRebase:    true,
				EventID:      series.ID,
				SentICal:     lastPush.Ical,
				SentSummary:  "Weekly Sync",
				Notify:       true,
				Comment:      "Note 19",
				RecurrenceID: apr19,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr19: {Notify: true, Comment: "Note 19"},
					apr26: {Notify: false, Comment: "Note 26"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx: %v", err)
		}

		if plan.Decision != calendar.DeclineRebaseRebasePush {
			t.Fatalf("decision = %q, want rebase_push", plan.Decision)
		}
		if plan.RecurrenceID != apr26 {
			t.Fatalf("promoted RecurrenceID = %q, want %q", plan.RecurrenceID, apr26)
		}
		if plan.Notify {
			t.Fatal("recomputed Notify = true, want false from surviving quiet sibling Apr 26")
		}
		if plan.Comment != "Note 26" {
			t.Fatalf("recomputed Comment = %q, want %q", plan.Comment, "Note 26")
		}
		if len(plan.OccurrenceRSVP) != 1 || plan.OccurrenceRSVP[apr26] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Note 26"}) {
			t.Fatalf("filtered OccurrenceRSVP = %+v", plan.OccurrenceRSVP)
		}
		if strings.Contains(plan.RebasedICal, "EXDATE") {
			t.Fatalf("rebased wire payload leaked local EXDATE:\n%s", plan.RebasedICal)
		}
		if !strings.Contains(plan.RebasedICal, "SUMMARY:Weekly Sync (Updated)") ||
			!strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270426T100000Z") ||
			!strings.Contains(plan.RebasedICal, "COMMENT;X-OUTPOST-RSVP=1:Note 26") {
			t.Fatalf("rebased wire payload missing surviving sibling data:\n%s", plan.RebasedICal)
		}
		if strings.Contains(plan.RebasedICal, "Note 19") {
			t.Fatalf("rebased wire payload kept cancelled primary comment:\n%s", plan.RebasedICal)
		}

		// Phase 1 must NOT have mutated live event or Trash yet!
		if changes := h.snapshotChanges(); len(changes) != 0 {
			t.Fatalf("Phase 1 emitted premature changes: %+v", changes)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			if live.Summary != "Weekly Sync" {
				t.Fatalf("Phase 1 prematurely mutated live summary to %q", live.Summary)
			}
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if r.CancelledAt != "" || r.Summary != "Weekly Sync" {
					t.Fatalf("Phase 1 prematurely mutated Trash row %s: summary=%q cancelled_at=%q", r.RecurrenceID, r.Summary, r.CancelledAt)
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// Phase 2 (CAS succeeded): Apr 19 Trash marked cancelled, Apr 26 Trash updated to organizer rename, live hides Apr 26.
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, plan, true)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx(true): %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			if live.Summary != "Weekly Sync (Updated)" {
				t.Fatalf("Phase 2 live summary = %q", live.Summary)
			}
			if !strings.Contains(live.Ical, "EXDATE:20270426T100000Z") {
				t.Fatalf("Phase 2 live series missing hide EXDATE for Apr 26:\n%s", live.Ical)
			}
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			byRID := map[string]sqlcgen.CalendarEventTrash{}
			for _, r := range rows {
				byRID[calendar.NormalizeRecurrenceID(r.RecurrenceID)] = r
			}
			if byRID[apr19].CancelledAt == "" {
				t.Fatalf("Apr 19 Trash should be marked cancelled, got %+v", byRID[apr19])
			}
			if byRID[apr26].CancelledAt != "" || byRID[apr26].Summary != "Weekly Sync (Updated)" {
				t.Fatalf("Apr 26 Trash should be updated with organizer rename, got %+v", byRID[apr26])
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("already-synced quiet decline drops push when notifying sibling is only queued occurrence and cancelled remotely", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "occ-quiet-guard@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Quiet Guard", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		apr26 := "2027-04-26T10:00:00Z"

		// Decline Apr 19 quietly (already synced -> NOT in OccurrenceRSVP of later push),
		// then decline Apr 26 with Notify=true (ONLY entry in OccurrenceRSVP).
		series = declineOccurrenceEvent(t, h, series, apr19)
		series = declineOccurrenceEvent(t, h, series, apr26)
		h.outbox.mu.Lock()
		lastPush := h.outbox.pushes[len(h.outbox.pushes)-1]
		h.outbox.mu.Unlock()

		// Organizer cancels Apr 26 and renames series; Apr 19 remains declined remotely.
		apr19Declined := mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Quiet Guard (New)", "", "DECLINED")
		apr26Cancelled := mirrorOccurrenceVEvent(uid, "20270426T100000Z", "20270426T100000Z", "20270426T110000Z", "Quiet Guard (New)", "CANCELLED", "ACCEPTED")
		remoteSeries := mirrorSeriesICal(uid, "Quiet Guard (New)", "ACCEPTED", apr19Declined, apr26Cancelled)

		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				DavHref:      "/cal/quiet-guard.ics",
				HasRemote:    true,
				RemoteICal:   remoteSeries,
				CanRebase:    true,
				EventID:      series.ID,
				SentICal:     lastPush.Ical,
				SentSummary:  "Quiet Guard",
				Notify:       true,
				Comment:      "Sick on 26",
				RecurrenceID: apr26,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr26: {Notify: true, Comment: "Sick on 26"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx: %v", err)
		}

		if plan.Decision != calendar.DeclineRebaseDropPush {
			t.Fatalf("decision = %q, want drop_push (zero redundant PUT for already-synced Apr 19)", plan.Decision)
		}

		// Phase 2 keeps Apr 19 hidden in Trash and marks cancelled Apr 26 Trash cancelled.
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, plan, false)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx: %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			if live.Summary != "Quiet Guard (New)" || !strings.Contains(live.Ical, "EXDATE:20270419T100000Z") {
				t.Fatalf("live series lost organizer rename or Apr 19 hide EXDATE:\n%s", live.Ical)
			}
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			byRID := map[string]sqlcgen.CalendarEventTrash{}
			for _, r := range rows {
				byRID[calendar.NormalizeRecurrenceID(r.RecurrenceID)] = r
			}
			if byRID[apr19].CancelledAt != "" || byRID[apr19].Summary != "Quiet Guard (New)" {
				t.Fatalf("Apr 19 Trash should remain active & refreshed, got %+v", byRID[apr19])
			}
			if byRID[apr26].CancelledAt == "" {
				t.Fatalf("Apr 26 Trash should be marked cancelled, got %+v", byRID[apr26])
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("queued quiet occurrence promoted without inheriting Notify=true while already-synced quiet occurrence stays out of OccurrenceRSVP", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "occ-quiet-promote@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Quiet Promote", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		apr26 := "2027-04-26T10:00:00Z"
		may03 := "2027-05-03T10:00:00Z"

		// Apr 19 already synced (not in OccurrenceRSVP); Apr 26 (Notify=true) and May 3 (Notify=false) queued together.
		series = declineOccurrenceEvent(t, h, series, apr19)
		series = declineOccurrenceEvent(t, h, series, apr26)
		series = declineOccurrenceEvent(t, h, series, may03)
		h.outbox.mu.Lock()
		lastPush := h.outbox.pushes[len(h.outbox.pushes)-1]
		h.outbox.mu.Unlock()

		// Organizer cancels Apr 26; Apr 19 stays declined remotely; May 3 still exists.
		apr19Declined := mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Quiet Promote (New)", "", "DECLINED")
		apr26Cancelled := mirrorOccurrenceVEvent(uid, "20270426T100000Z", "20270426T100000Z", "20270426T110000Z", "Quiet Promote (New)", "CANCELLED", "ACCEPTED")
		remoteSeries := mirrorSeriesICal(uid, "Quiet Promote (New)", "ACCEPTED", apr19Declined, apr26Cancelled)

		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				DavHref:      "/cal/quiet-promote.ics",
				HasRemote:    true,
				RemoteICal:   remoteSeries,
				CanRebase:    true,
				EventID:      series.ID,
				SentICal:     lastPush.Ical,
				SentSummary:  "Quiet Promote",
				Notify:       true,
				Comment:      "Sick on 26",
				RecurrenceID: apr26,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr26: {Notify: true, Comment: "Sick on 26"},
					may03: {Notify: false, Comment: "Quiet May 3"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx: %v", err)
		}

		if plan.Decision != calendar.DeclineRebaseRebasePush {
			t.Fatalf("decision = %q, want rebase_push", plan.Decision)
		}
		if plan.RecurrenceID != may03 || plan.Notify || plan.Comment != "Quiet May 3" {
			t.Fatalf("unexpected promoted metadata: rid=%q notify=%v comment=%q", plan.RecurrenceID, plan.Notify, plan.Comment)
		}
		if len(plan.OccurrenceRSVP) != 1 || plan.OccurrenceRSVP[may03] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Quiet May 3"}) {
			t.Fatalf("expected only May 3 in surviving OccurrenceRSVP, got %+v", plan.OccurrenceRSVP)
		}
		if !strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270419T100000Z") ||
			!strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270503T100000Z") ||
			!strings.Contains(plan.RebasedICal, "COMMENT;X-OUTPOST-RSVP=1:Quiet May 3") {
			t.Fatalf("rebased wire payload missing already-synced Apr 19 or promoted May 3:\n%s", plan.RebasedICal)
		}
	})

	t.Run("structured rebase with already-synced declined override in SentICal resurrects remotely re-accepted occurrence", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "occ-case3-reaccept@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		apr26 := "2027-04-26T10:00:00Z"

		// Decline Apr 19 (already synced), then decline Apr 26 (queued -> SentICal contains
		// BOTH Apr 19 and Apr 26 declined overrides, while OccurrenceRSVP contains ONLY Apr 26).
		series = declineOccurrenceEvent(t, h, series, apr19)
		series = declineOccurrenceEvent(t, h, series, apr26)
		h.outbox.mu.Lock()
		lastPush := h.outbox.pushes[len(h.outbox.pushes)-1]
		h.outbox.mu.Unlock()

		// Remote: user re-accepted Apr 19 on another device.
		apr19Accepted := mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Weekly Sync", "", "ACCEPTED")
		remoteSeries := mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED", apr19Accepted)

		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				DavHref:      "/cal/case3.ics",
				HasRemote:    true,
				RemoteICal:   remoteSeries,
				CanRebase:    true,
				EventID:      series.ID,
				SentICal:     lastPush.Ical,
				SentSummary:  "Weekly Sync",
				Notify:       false,
				Comment:      "Skip 26",
				RecurrenceID: apr26,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr26: {Notify: false, Comment: "Skip 26"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx: %v", err)
		}
		if plan.Decision != calendar.DeclineRebaseRebasePush || len(plan.OccurrenceRSVP) != 1 || plan.RecurrenceID != apr26 {
			t.Fatalf("unexpected Case 3 rebase plan: %+v", plan)
		}
		// Verify Apr 19 stays ACCEPTED (not re-declined) and Apr 26 is DECLINED in RebasedICal.
		unfolded := strings.NewReplacer("\r\n ", "", "\r\n\t", "").Replace(plan.RebasedICal)
		var apr19Part, apr26Part string
		for _, block := range strings.Split(unfolded, "BEGIN:VEVENT\r\n")[1:] {
			body, _, _ := strings.Cut(block, "END:VEVENT")
			var rid, part string
			for _, line := range strings.Split(body, "\r\n") {
				if strings.HasPrefix(line, "RECURRENCE-ID:") {
					rid = strings.TrimPrefix(line, "RECURRENCE-ID:")
				}
				if strings.Contains(line, "mailto:alice@example.test") {
					switch {
					case strings.Contains(line, "PARTSTAT=ACCEPTED"):
						part = "ACCEPTED"
					case strings.Contains(line, "PARTSTAT=DECLINED"):
						part = "DECLINED"
					}
				}
			}
			switch rid {
			case "20270419T100000Z":
				apr19Part = part
			case "20270426T100000Z":
				apr26Part = part
			}
		}
		if apr19Part != "ACCEPTED" || apr26Part != "DECLINED" || !strings.Contains(plan.RebasedICal, "COMMENT;X-OUTPOST-RSVP=1:Skip 26") {
			t.Fatalf("RebasedICal unexpected (apr19=%q apr26=%q):\n%s", apr19Part, apr26Part, plan.RebasedICal)
		}
		// Apply Phase 2: Apr 19 resurrects live and its Trash row is deleted; Apr 26 stays hidden & trashed.
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, plan, true)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx: %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			if strings.Contains(live.Ical, "EXDATE:20270419T100000Z") {
				t.Fatalf("Apr 19 remained hidden via EXDATE:\n%s", live.Ical)
			}
			if !strings.Contains(live.Ical, "EXDATE:20270426T100000Z") {
				t.Fatalf("Apr 26 lost hide EXDATE:\n%s", live.Ical)
			}
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 || calendar.NormalizeRecurrenceID(rows[0].RecurrenceID) != apr26 {
				t.Fatalf("expected only Apr 26 left in Trash, got %+v", rows)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("lost CAS race on occurrence rebase preserves pending Trash snapshot and hides pending date on live", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "occ-lost-race@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Original Series", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		series = declineOccurrenceEvent(t, h, series, apr19)
		h.outbox.mu.Lock()
		lastPush := h.outbox.pushes[len(h.outbox.pushes)-1]
		h.outbox.mu.Unlock()

		var trashBefore sqlcgen.CalendarEventTrash
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 {
				t.Fatalf("expected 1 trashed occurrence, got %d", len(rows))
			}
			trashBefore = rows[0]
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// Organizer renames series keeping master ACCEPTED (no Apr 19 override remotely).
		remoteSeries := mirrorSeriesICal(uid, "Remote Renamed Series", "ACCEPTED")
		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				DavHref:      "/cal/lost-race.ics",
				HasRemote:    true,
				RemoteICal:   remoteSeries,
				CanRebase:    true,
				EventID:      series.ID,
				SentICal:     lastPush.Ical,
				SentSummary:  "Original Series",
				Notify:       false,
				Comment:      "Stay hidden",
				RecurrenceID: apr19,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr19: {Notify: false, Comment: "Stay hidden"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx: %v", err)
		}
		if plan.Decision != calendar.DeclineRebaseRebasePush {
			t.Fatalf("decision = %q, want rebase_push", plan.Decision)
		}

		// Lost revision race: call Phase 2 with rebaseApplied=false.
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, plan, false)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx(false): %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			// Live takes organizer rename, AND keeps Apr 19 hidden via EXDATE (not resurrected by master ACCEPTED!).
			if live.Summary != "Remote Renamed Series" || !strings.Contains(live.Ical, "EXDATE:20270419T100000Z") {
				t.Fatalf("lost-race live event = summary:%q ical:\n%s", live.Summary, live.Ical)
			}
			// Pending Trash copy MUST remain completely untouched (PreserveTrashOnPending=true)!
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 || rows[0].Summary != "Original Series" || rows[0].Ical != trashBefore.Ical {
				t.Fatalf("lost-race fallback mutated pending Trash row: got %+v", rows)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})
}

func TestPrepareKeepMineConflictDeclineAndNonDecline(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("whole-event decline strips wire RSVP lines before updating Trash and never resurrects live", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "km-whole-decline@example.test"

		evt := seedMirroredEvent(t, h, calID, mirrorEventICal(uid, "Original Whole", "20270415T100000Z", "20270415T110000Z", "", "NEEDS-ACTION"))
		declineWholeEvent(t, h, evt)

		localWithWireProps := strings.Replace(
			mirrorEventICal(uid, "Local Declined Copy", "20270415T100000Z", "20270415T110000Z", "", "DECLINED"),
			"END:VEVENT",
			"COMMENT:Organizer note stays\r\nCOMMENT;X-OUTPOST-RSVP=1:Stale wire note\r\nX-OUTPOST-RSVP-NOTIFY:0\r\nEND:VEVENT",
			1,
		)

		var res calendar.KeepMineConflictResult
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			res, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID:        wsID,
				CalendarID:         calID,
				EventID:            evt.ID,
				ObjectTrashEventID: evt.ID,
				Op:                 calendar.EventPushPut,
				LocalICal:          localWithWireProps,
				Summary:            "Local Declined Copy",
				Notify:             false,
				Comment:            "Private decline note",
				IsDecline:          true,
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx: %v", err)
		}

		if res.EventID != evt.ID || res.LinkTrashEventID != evt.ID || res.Notify || res.Comment != "Private decline note" || !res.IsDecline || len(res.OccurrenceRSVP) != 0 {
			t.Fatalf("unexpected Keep mine result: %+v", res)
		}
		if !strings.Contains(res.Ical, "COMMENT;X-OUTPOST-RSVP=1:Private decline note") ||
			!strings.Contains(res.Ical, "COMMENT:Organizer note stays") ||
			strings.Contains(res.Ical, "Stale wire note") ||
			strings.Contains(res.Ical, "X-OUTPOST-RSVP-NOTIFY") {
			t.Fatalf("unexpected wire Ical:\n%s", res.Ical)
		}

		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: evt.ID}); !errors.Is(err, sql.ErrNoRows) {
				t.Fatalf("whole-event decline Keep mine resurrected live event: err=%v", err)
			}
			trashed, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: wsID, ID: evt.ID, CalendarID: sql.NullString{String: calID, Valid: true},
			})
			if err != nil {
				return err
			}
			if trashed.Summary != "Local Declined Copy" ||
				!strings.Contains(trashed.Ical, "COMMENT:Organizer note stays") ||
				strings.Contains(trashed.Ical, "X-OUTPOST-RSVP") {
				t.Fatalf("Trash copy leaked wire RSVP props or missed update:\n%s", trashed.Ical)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// Permanently purge the Trash row and re-run Keep mine: must still NOT insert a duplicate live event.
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{WorkspaceID: wsID, ID: evt.ID})
			return err
		}); err != nil {
			t.Fatal(err)
		}
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			res, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID: wsID,
				CalendarID:  calID,
				EventID:     evt.ID,
				Op:          calendar.EventPushPut,
				LocalICal:   localWithWireProps,
				Summary:     "Local Declined Copy",
				Notify:      false,
				Comment:     "After purge note",
				IsDecline:   true,
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(purged): %v", err)
		}
		if res.LinkTrashEventID != "" || !strings.Contains(res.Ical, "COMMENT;X-OUTPOST-RSVP=1:After purge note") {
			t.Fatalf("unexpected purged Keep mine result: %+v", res)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: evt.ID}); !errors.Is(err, sql.ErrNoRows) {
				t.Fatalf("purged whole-event decline Keep mine resurrected live event: err=%v", err)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("multi-occurrence decline preserves all surviving occurrences and drops restored/accepted occurrences", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "km-multi-occ@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		apr26 := "2027-04-26T10:00:00Z"
		series = declineOccurrenceEvent(t, h, series, apr19)
		series = declineOccurrenceEvent(t, h, series, apr26)
		h.outbox.mu.Lock()
		lastPush := h.outbox.pushes[len(h.outbox.pushes)-1]
		h.outbox.mu.Unlock()

		// 1. Both occurrences still declined: Keep mine preserves BOTH in OccurrenceRSVP and wire Ical,
		//    and keeps live series EXDATEs intact (zero live resurrection!).
		var res calendar.KeepMineConflictResult
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			res, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				EventID:      series.ID,
				Op:           calendar.EventPushPut,
				LocalICal:    lastPush.Ical,
				Summary:      "Weekly Sync",
				Notify:       true,
				Comment:      "Note 19",
				IsDecline:    true,
				RecurrenceID: apr19,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr19: {Notify: false, Comment: "Note 19"},
					apr26: {Notify: true, Comment: "Note 26"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(both): %v", err)
		}
		if !res.IsDecline || !res.Notify || res.RecurrenceID != apr19 || res.Comment != "Note 19" || len(res.OccurrenceRSVP) != 2 {
			t.Fatalf("unexpected multi-occ Keep mine result: %+v", res)
		}
		if res.OccurrenceRSVP[apr19] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Note 19"}) ||
			res.OccurrenceRSVP[apr26] != (calendar.OccurrenceRSVPIntent{Notify: true, Comment: "Note 26"}) {
			t.Fatalf("unexpected OccurrenceRSVP: %+v", res.OccurrenceRSVP)
		}
		if strings.Contains(res.Ical, "EXDATE") ||
			!strings.Contains(res.Ical, "COMMENT;X-OUTPOST-RSVP=1:Note 19") ||
			!strings.Contains(res.Ical, "COMMENT;X-OUTPOST-RSVP=1:Note 26") {
			t.Fatalf("unexpected wire Ical:\n%s", res.Ical)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			if !strings.Contains(live.Ical, "20270419T100000Z") || !strings.Contains(live.Ical, "20270426T100000Z") || !strings.Contains(live.Ical, "EXDATE") {
				t.Fatalf("live series lost local hide EXDATEs:\n%s", live.Ical)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// 2. Restore and accept Apr 19 before running Keep mine: Apr 19 MUST be dropped
		//    from OccurrenceRSVP and Apr 26 promoted without stamping "Note 19"!
		var apr19TrashID string
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if calendar.NormalizeRecurrenceID(r.RecurrenceID) == apr19 {
					apr19TrashID = r.ID
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := h.svc.RestoreTrashEvent(ctx, h.principal, apr19TrashID); err != nil {
			t.Fatalf("restore Apr 19: %v", err)
		}
		// Refresh live row and mark Apr 19 accepted.
		var refreshed sqlcgen.CalendarEvent
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			refreshed, err = q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			return err
		}); err != nil {
			t.Fatal(err)
		}
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), refreshed.ID,
			calendar.CollectionETag(refreshed.ID, refreshed.Version), calendar.ParticipationAccepted,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr19}, calendar.RespondEventOptions{}); err != nil {
			t.Fatalf("accept restored Apr 19: %v", err)
		}

		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			res, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				EventID:      series.ID,
				Op:           calendar.EventPushPut,
				LocalICal:    lastPush.Ical,
				Summary:      "Weekly Sync",
				Notify:       true,
				Comment:      "Note 19",
				IsDecline:    true,
				RecurrenceID: apr19,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr19: {Notify: true, Comment: "Note 19"},
					apr26: {Notify: false, Comment: "Note 26"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(partial restored): %v", err)
		}
		if !res.IsDecline || res.Notify || res.RecurrenceID != apr26 || res.Comment != "Note 26" || len(res.OccurrenceRSVP) != 1 {
			t.Fatalf("partial restored Keep mine result = %+v", res)
		}
		if strings.Contains(res.Ical, "Note 19") || !strings.Contains(res.Ical, "COMMENT;X-OUTPOST-RSVP=1:Note 26") {
			t.Fatalf("partial restored wire Ical leaked stale Note 19 or missed Note 26:\n%s", res.Ical)
		}

		// 3. Restore and accept Apr 26 too: ALL occurrences restored -> IsDecline becomes false, zero RSVP comments!
		var apr26TrashID string
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if calendar.NormalizeRecurrenceID(r.RecurrenceID) == apr26 {
					apr26TrashID = r.ID
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := h.svc.RestoreTrashEvent(ctx, h.principal, apr26TrashID); err != nil {
			t.Fatalf("restore Apr 26: %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			refreshed, err = q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			return err
		}); err != nil {
			t.Fatal(err)
		}
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), refreshed.ID,
			calendar.CollectionETag(refreshed.ID, refreshed.Version), calendar.ParticipationAccepted,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr26}, calendar.RespondEventOptions{}); err != nil {
			t.Fatalf("accept restored Apr 26: %v", err)
		}

		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			res, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				EventID:      series.ID,
				Op:           calendar.EventPushPut,
				LocalICal:    lastPush.Ical,
				Summary:      "Weekly Sync",
				Notify:       false,
				Comment:      "Note 26",
				IsDecline:    true,
				RecurrenceID: apr26,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr26: {Notify: false, Comment: "Note 26"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(all restored): %v", err)
		}
		if res.IsDecline || !res.Notify || res.Comment != "" || res.RecurrenceID != "" || len(res.OccurrenceRSVP) != 0 {
			t.Fatalf("all restored Keep mine should clear decline metadata, got %+v", res)
		}
		if strings.Contains(res.Ical, "X-OUTPOST-RSVP") {
			t.Fatalf("all restored wire Ical leaked RSVP lines:\n%s", res.Ical)
		}
	})

	t.Run("non-decline conflict applies local hide EXDATEs and returns recomposed wire Ical without EXDATE", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "km-non-decline@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		series = declineOccurrenceEvent(t, h, series, apr19)

		// Local edit from conflict has wire-only RSVP junk and no EXDATE (e.g. a non-decline edit snapshot).
		localEdit := strings.Replace(
			mirrorSeriesICal(uid, "Weekly Sync (Local Edit)", "ACCEPTED"),
			"END:VEVENT",
			"COMMENT;X-OUTPOST-RSVP=1:Stray junk\r\nX-OUTPOST-RSVP-NOTIFY:0\r\nEND:VEVENT",
			1,
		)

		var res calendar.KeepMineConflictResult
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			res, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID: wsID,
				CalendarID:  calID,
				EventID:     series.ID,
				Op:          calendar.EventPushPut,
				LocalICal:   localEdit,
				Summary:     "Weekly Sync (Local Edit)",
				Notify:      true,
				IsDecline:   false,
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(non-decline): %v", err)
		}
		if res.EventID != series.ID || res.IsDecline || !res.Notify || res.Summary != "Weekly Sync (Local Edit)" {
			t.Fatalf("unexpected non-decline Keep mine result: %+v", res)
		}
		if strings.Contains(res.Ical, "EXDATE") || strings.Contains(res.Ical, "X-OUTPOST-RSVP") {
			t.Fatalf("non-decline wire Ical leaked EXDATE or wire RSVP junk:\n%s", res.Ical)
		}
		if !strings.Contains(res.Ical, "RECURRENCE-ID:20270419T100000Z") || !strings.Contains(res.Ical, "PARTSTAT=DECLINED") {
			t.Fatalf("non-decline wire Ical missing recomposed declined override:\n%s", res.Ical)
		}

		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			if live.Summary != "Weekly Sync (Local Edit)" ||
				!strings.Contains(live.Ical, "EXDATE:20270419T100000Z") ||
				strings.Contains(live.Ical, "X-OUTPOST-RSVP") {
				t.Fatalf("live copy missing hide EXDATE or leaked wire RSVP props:\n%s", live.Ical)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("mixed non-decline series edit + occurrence decline Keep mine preserves both and clears stale EXDATE after restore+accept", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "km-mixed-nondecline@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		series = declineOccurrenceEvent(t, h, series, apr19)

		// Simulate conflict creation: ReconcileRemoteDeclinedOccurrencesForConflictTx
		// strips Outpost's local hide EXDATE for active declined Apr 19 from local_ical.
		rawLocalMixed := strings.Replace(
			mirrorSeriesICal(uid, "Weekly Sync", "TENTATIVE"),
			"RRULE:FREQ=WEEKLY;COUNT=4\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20270419T100000Z\r\n",
			1,
		)
		remotePayload, isEvent, err := calendar.InspectRemote(mirrorSeriesICal(uid, "Weekly Sync (Org)", "ACCEPTED"))
		if err != nil || !isEvent {
			t.Fatalf("InspectRemote: isEvent=%v err=%v", isEvent, err)
		}
		var localMixed string
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var rerr error
			_, localMixed, rerr = h.svc.ReconcileRemoteDeclinedOccurrencesForConflictTx(
				ctx, q, wsID, calID, "alice@example.test", "/cal/mixed.ics",
				remotePayload, rawLocalMixed, calendar.ReconcileDeclinedOccurrencesOptions{
					PendingDeclineRIDs:     map[string]bool{apr19: true},
					PreserveTrashOnPending: true,
				},
			)
			return rerr
		}); err != nil {
			t.Fatalf("ReconcileRemoteDeclinedOccurrencesForConflictTx(mixed): %v", err)
		}
		if strings.Contains(localMixed, "EXDATE:20270419T100000Z") {
			t.Fatalf("ReconcileRemoteDeclinedOccurrencesForConflictTx did not strip active local hide EXDATE:\n%s", localMixed)
		}

		// 1. While Apr 19 is still declined in Trash: Keep mine preserves BOTH master TENTATIVE
		//    AND Apr 19 DECLINED + quiet RSVP comment + OccurrenceRSVP (with IsDecline=false).
		var res calendar.KeepMineConflictResult
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			res, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				EventID:      series.ID,
				Op:           calendar.EventPushPut,
				LocalICal:    localMixed,
				Summary:      "Weekly Sync",
				Notify:       false,
				Comment:      "cant make 19",
				IsDecline:    false,
				RecurrenceID: apr19,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr19: {Notify: false, Comment: "cant make 19"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(mixed): %v", err)
		}
		if res.IsDecline || res.Notify || res.Comment != "cant make 19" || res.RecurrenceID != apr19 ||
			len(res.OccurrenceRSVP) != 1 || res.OccurrenceRSVP[apr19] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "cant make 19"}) {
			t.Fatalf("unexpected mixed Keep mine result: %+v", res)
		}
		if strings.Contains(res.Ical, "EXDATE") ||
			!strings.Contains(res.Ical, "PARTSTAT=TENTATIVE") ||
			!strings.Contains(res.Ical, "RECURRENCE-ID:20270419T100000Z") ||
			!strings.Contains(res.Ical, "PARTSTAT=DECLINED") ||
			!strings.Contains(res.Ical, "COMMENT;X-OUTPOST-RSVP=1:cant make 19") {
			t.Fatalf("mixed Keep mine wire Ical unexpected:\n%s", res.Ical)
		}

		// 2. Restore and accept Apr 19 before Keep mine: because localMixed omitted the local
		//    hide EXDATE, Keep mine keeps Apr 19 live and clears stale decline metadata while master stays TENTATIVE!
		var apr19TrashID string
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if calendar.NormalizeRecurrenceID(r.RecurrenceID) == apr19 {
					apr19TrashID = r.ID
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, apr19TrashID)
		if err != nil {
			t.Fatalf("restore Apr 19: %v", err)
		}
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), restored.Row.ID,
			calendar.CollectionETag(restored.Row.ID, restored.Row.Version), calendar.ParticipationAccepted,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr19}, calendar.RespondEventOptions{}); err != nil {
			t.Fatalf("accept restored Apr 19: %v", err)
		}

		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			res, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				EventID:      series.ID,
				Op:           calendar.EventPushPut,
				LocalICal:    localMixed,
				Summary:      "Weekly Sync",
				Notify:       false,
				Comment:      "cant make 19",
				IsDecline:    false,
				RecurrenceID: apr19,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr19: {Notify: false, Comment: "cant make 19"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(mixed restored): %v", err)
		}
		if res.IsDecline || !res.Notify || res.Comment != "" || res.RecurrenceID != "" || len(res.OccurrenceRSVP) != 0 {
			t.Fatalf("restored mixed Keep mine should clear decline metadata, got %+v", res)
		}
		if strings.Contains(res.Ical, "EXDATE") || strings.Contains(res.Ical, "cant make 19") || !strings.Contains(res.Ical, "PARTSTAT=TENTATIVE") {
			t.Fatalf("restored mixed Keep mine leaked stale EXDATE or comment:\n%s", res.Ical)
		}
	})

	t.Run("mixed conflict Keep mine does not resurrect organizer-cancelled occurrence", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "km-mixed-cancelled@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		series = declineOccurrenceEvent(t, h, series, apr19)

		rawLocalMixed := strings.Replace(
			mirrorSeriesICal(uid, "Weekly Sync", "TENTATIVE"),
			"RRULE:FREQ=WEEKLY;COUNT=4\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20270419T100000Z\r\n",
			1,
		)
		apr19Cancelled := mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Weekly Sync", "CANCELLED", "ACCEPTED")
		remotePayload, isEvent, err := calendar.InspectRemote(mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED", apr19Cancelled))
		if err != nil || !isEvent {
			t.Fatalf("InspectRemote: isEvent=%v err=%v", isEvent, err)
		}

		// Reconcile marks Apr 19 Trash cancelled and MUST keep EXDATE:20270419T100000Z in cleanedLocal.
		var cleanedLocal string
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var rerr error
			_, cleanedLocal, rerr = h.svc.ReconcileRemoteDeclinedOccurrencesForConflictTx(
				ctx, q, wsID, calID, "alice@example.test", "/cal/mixed-cancel.ics",
				remotePayload, rawLocalMixed, calendar.ReconcileDeclinedOccurrencesOptions{
					PendingDeclineRIDs:     map[string]bool{apr19: true},
					PreserveTrashOnPending: true,
				},
			)
			return rerr
		}); err != nil {
			t.Fatalf("ReconcileRemoteDeclinedOccurrencesForConflictTx(cancelled): %v", err)
		}
		if !strings.Contains(cleanedLocal, "EXDATE:20270419T100000Z") {
			t.Fatalf("organizer-cancelled Apr 19 EXDATE was stripped from cleanedLocal:\n%s", cleanedLocal)
		}

		var res calendar.KeepMineConflictResult
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var kerr error
			res, kerr = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				EventID:      series.ID,
				Op:           calendar.EventPushPut,
				LocalICal:    cleanedLocal,
				Summary:      "Weekly Sync",
				Notify:       false,
				Comment:      "cant make 19",
				IsDecline:    false,
				RecurrenceID: apr19,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr19: {Notify: false, Comment: "cant make 19"},
				},
			})
			return kerr
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(cancelled): %v", err)
		}
		if res.IsDecline || !res.Notify || res.Comment != "" || res.RecurrenceID != "" || len(res.OccurrenceRSVP) != 0 {
			t.Fatalf("cancelled mixed Keep mine should clear decline metadata, got %+v", res)
		}
		if !strings.Contains(res.Ical, "EXDATE:20270419T100000Z") ||
			!strings.Contains(res.Ical, "PARTSTAT=TENTATIVE") ||
			strings.Contains(res.Ical, "PARTSTAT=DECLINED") ||
			strings.Contains(res.Ical, "cant make 19") {
			t.Fatalf("cancelled mixed Keep mine resurrected Apr 19 or leaked decline metadata:\n%s", res.Ical)
		}
	})

	t.Run("delete conflict removes live event under OriginProviderMirror", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "km-delete@example.test"

		evt := seedMirroredEvent(t, h, calID, mirrorEventICal(uid, "To Delete", "20270415T100000Z", "20270415T110000Z", "", "ACCEPTED"))
		h.outbox.mu.Lock()
		pushesBefore := len(h.outbox.pushes)
		h.outbox.mu.Unlock()

		var res calendar.KeepMineConflictResult
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			res, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID: wsID,
				CalendarID:  calID,
				EventID:     evt.ID,
				Op:          calendar.EventPushDelete,
				Summary:     "Fallback Summary",
				Notify:      false,
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(delete): %v", err)
		}
		if res.EventID != evt.ID || res.Summary != "To Delete" || res.Notify {
			t.Fatalf("unexpected delete Keep mine result: %+v", res)
		}
		// Must use OriginProviderMirror so no outbox push was queued directly.
		h.outbox.mu.Lock()
		pushesAfter := len(h.outbox.pushes)
		h.outbox.mu.Unlock()
		if pushesAfter != pushesBefore {
			t.Fatalf("Keep mine delete queued unexpected outbox push directly: before=%d after=%d", pushesBefore, pushesAfter)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: evt.ID}); !errors.Is(err, sql.ErrNoRows) {
				t.Fatalf("live event was not deleted: err=%v", err)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})
}

func TestDeclineRebaseEdgeCases(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("sibling declined occurrence accepted remotely resurrects in both Phase 1 and Phase 2 while pending decline stays hidden", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "occ-sibling-accepted@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED"))
		apr12 := "2027-04-12T10:00:00Z"
		apr19 := "2027-04-19T10:00:00Z"
		apr26 := "2027-04-26T10:00:00Z"

		// Decline Apr 12 and Apr 19 (already in Trash), then Apr 26 (pending decline).
		series = declineOccurrenceEvent(t, h, series, apr12)
		series = declineOccurrenceEvent(t, h, series, apr19)
		series = declineOccurrenceEvent(t, h, series, apr26)

		// Construct a sent push whose SentICal only carries the pending decline Apr 26
		// (so Apr 12 and Apr 19 are non-pending trashed siblings).
		sentPayload, err := calendar.RespondOccurrence(mirrorSeriesICal(uid, "Weekly Sync", "ACCEPTED"), "alice@example.test", apr26, calendar.ParticipationDeclined)
		if err != nil {
			t.Fatalf("build sent payload: %v", err)
		}
		h.resetChanges()

		// Remote: organizer renamed series, user accepted Apr 12 and marked Apr 19
		// tentative on another device while Apr 26 stays unchanged.
		apr12Accepted := mirrorOccurrenceVEvent(uid, "20270412T100000Z", "20270412T100000Z", "20270412T110000Z", "Weekly Sync (Updated)", "", "ACCEPTED")
		apr19Tentative := mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Weekly Sync (Updated)", "", "TENTATIVE")
		remoteSeries := mirrorSeriesICal(uid, "Weekly Sync (Updated)", "NEEDS-ACTION", apr12Accepted, apr19Tentative)

		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				DavHref:      "/cal/sib-accepted.ics",
				HasRemote:    true,
				RemoteICal:   remoteSeries,
				CanRebase:    true,
				EventID:      series.ID,
				SentICal:     sentPayload.Raw,
				SentSummary:  "Weekly Sync",
				Notify:       false,
				Comment:      "Still skipping 26",
				RecurrenceID: apr26,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr26: {Notify: false, Comment: "Still skipping 26"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx: %v", err)
		}

		if plan.Decision != calendar.DeclineRebaseRebasePush {
			t.Fatalf("decision = %q, want rebase_push", plan.Decision)
		}
		if strings.Contains(plan.RebasedICal, "EXDATE") {
			t.Fatalf("rebased wire payload leaked local EXDATE:\n%s", plan.RebasedICal)
		}
		// Phase 1 must agree with Phase 2: Apr 12 stays ACCEPTED, Apr 19 stays
		// TENTATIVE (neither overwritten with DECLINED), and Apr 26 is DECLINED.
		if !strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270412T100000Z") ||
			!strings.Contains(plan.RebasedICal, "PARTSTAT=ACCEPTED") ||
			!strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270419T100000Z") ||
			!strings.Contains(plan.RebasedICal, "PARTSTAT=TENTATIVE") ||
			!strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270426T100000Z") ||
			!strings.Contains(plan.RebasedICal, "COMMENT;X-OUTPOST-RSVP=1:Still skipping 26") {
			t.Fatalf("Phase 1 RebasedICal disagreed on accepted/tentative siblings:\n%s", plan.RebasedICal)
		}
		// Phase 1 must not delete Apr 12 / Apr 19 Trash rows prematurely.
		if changes := h.snapshotChanges(); len(changes) != 0 {
			t.Fatalf("Phase 1 emitted premature changes: %+v", changes)
		}

		// Phase 2 (CAS won): Apr 12 and Apr 19 Trash rows are deleted (resurrected live),
		// while Apr 26 stays in Trash and hidden on live series.
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, plan, true)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx(true): %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			if strings.Contains(live.Ical, "EXDATE:20270412T100000Z") || strings.Contains(live.Ical, "EXDATE:20270419T100000Z") {
				t.Fatalf("Phase 2 kept accepted/tentative sibling hidden via EXDATE:\n%s", live.Ical)
			}
			if !strings.Contains(live.Ical, "EXDATE:20270426T100000Z") {
				t.Fatalf("Phase 2 lost hide EXDATE for still-declined Apr 26:\n%s", live.Ical)
			}
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 || calendar.NormalizeRecurrenceID(rows[0].RecurrenceID) != apr26 || rows[0].Summary != "Weekly Sync (Updated)" {
				t.Fatalf("expected only Apr 26 left in Trash with organizer rename, got %+v", rows)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("masterless recurring series rebases cleanly across Phase 1 and Phase 2", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "masterless-rebase@example.test"

		masterless := func(summary string) string {
			return strings.Join([]string{
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"PRODID:-//Test//EN",
				mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", summary, "", "ACCEPTED"),
				mirrorOccurrenceVEvent(uid, "20270426T100000Z", "20270426T100000Z", "20270426T110000Z", summary, "", "ACCEPTED"),
				"END:VCALENDAR",
				"",
			}, "\r\n")
		}

		series := seedMirroredEvent(t, h, calID, masterless("Masterless Invite"))
		apr19 := "2027-04-19T10:00:00Z"
		series = declineOccurrenceEvent(t, h, series, apr19)
		h.outbox.mu.Lock()
		lastPush := h.outbox.pushes[len(h.outbox.pushes)-1]
		h.outbox.mu.Unlock()
		h.resetChanges()

		remoteUpdated := masterless("Masterless Invite (Renamed)")
		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				DavHref:      "/cal/masterless.ics",
				HasRemote:    true,
				RemoteICal:   remoteUpdated,
				CanRebase:    true,
				EventID:      series.ID,
				SentICal:     lastPush.Ical,
				SentSummary:  "Masterless Invite",
				Notify:       true,
				Comment:      "Skip masterless 19",
				RecurrenceID: apr19,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr19: {Notify: true, Comment: "Skip masterless 19"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx(masterless): %v", err)
		}

		if plan.Decision != calendar.DeclineRebaseRebasePush || !plan.Notify || plan.RecurrenceID != apr19 || plan.Comment != "Skip masterless 19" {
			t.Fatalf("unexpected masterless plan: %+v", plan)
		}
		if !strings.Contains(plan.RebasedICal, "SUMMARY:Masterless Invite (Renamed)") ||
			!strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270419T100000Z") ||
			!strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270426T100000Z") ||
			!strings.Contains(plan.RebasedICal, "PARTSTAT=DECLINED") ||
			!strings.Contains(plan.RebasedICal, "COMMENT;X-OUTPOST-RSVP=1:Skip masterless 19") {
			t.Fatalf("unexpected masterless RebasedICal:\n%s", plan.RebasedICal)
		}
		if changes := h.snapshotChanges(); len(changes) != 0 {
			t.Fatalf("Phase 1 mutated masterless series prematurely: %+v", changes)
		}

		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, plan, true)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx(masterless): %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			// Live masterless series should keep only Apr 26 (renamed) and hide Apr 19.
			if live.Summary != "Masterless Invite (Renamed)" ||
				strings.Contains(live.Ical, "RECURRENCE-ID:20270419T100000Z") ||
				!strings.Contains(live.Ical, "RECURRENCE-ID:20270426T100000Z") {
				t.Fatalf("Phase 2 masterless live series unexpected:\n%s", live.Ical)
			}
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 || rows[0].Summary != "Masterless Invite (Renamed)" {
				t.Fatalf("Phase 2 masterless Trash row = %+v", rows)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("pre-upgrade empty OccurrenceRSVP falls back to scalar notify/comment/recurrence_id during rebase and Keep mine", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "pre-upgrade-scalar@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Legacy Series", "ACCEPTED"))
		apr19 := "2027-04-19T10:00:00Z"
		apr26 := "2027-04-26T10:00:00Z"
		series = declineOccurrenceEvent(t, h, series, apr19)
		series = declineOccurrenceEvent(t, h, series, apr26)
		h.outbox.mu.Lock()
		lastPush := h.outbox.pushes[len(h.outbox.pushes)-1]
		h.outbox.mu.Unlock()

		// Build a pre-upgrade sent payload carrying RSVP comments on both overrides
		// while passing OccurrenceRSVP: nil (decoded from '{}').
		sentLegacy := calendar.PrepareCalDAVPushICal(lastPush.Ical, apr19, "Scalar 19 note", "{}")
		sentLegacy = calendar.PrepareCalDAVPushICal(sentLegacy, apr26, "Legacy sibling 26 note", "{}")

		// 1. Rebase with primary Apr 19 cancelled remotely and nil OccurrenceRSVP:
		//    must promote Apr 26 preserving scalar Notify=false and its wire comment.
		apr19Cancelled := mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Legacy Series (Edited)", "CANCELLED", "ACCEPTED")
		remoteSeries := mirrorSeriesICal(uid, "Legacy Series (Edited)", "ACCEPTED", apr19Cancelled)

		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID:    wsID,
				CalendarID:     calID,
				DavHref:        "/cal/legacy-scalar.ics",
				HasRemote:      true,
				RemoteICal:     remoteSeries,
				CanRebase:      true,
				EventID:        series.ID,
				SentICal:       sentLegacy,
				SentSummary:    "Legacy Series",
				Notify:         false,
				Comment:        "Scalar 19 note",
				RecurrenceID:   apr19,
				OccurrenceRSVP: nil, // pre-upgrade '{}' row
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx(pre-upgrade): %v", err)
		}
		if plan.Decision != calendar.DeclineRebaseRebasePush || plan.Notify || plan.RecurrenceID != apr26 || plan.Comment != "Legacy sibling 26 note" {
			t.Fatalf("pre-upgrade rebase plan = %+v", plan)
		}
		if !strings.Contains(plan.RebasedICal, "COMMENT;X-OUTPOST-RSVP=1:Legacy sibling 26 note") ||
			strings.Contains(plan.RebasedICal, "Scalar 19 note") {
			t.Fatalf("pre-upgrade rebased Ical unexpected:\n%s", plan.RebasedICal)
		}

		// 2. Keep mine with nil OccurrenceRSVP (pre-upgrade sync_conflicts row):
		//    must fall back to scalar (Notify, Comment, RecurrenceID) cleanly.
		var km calendar.KeepMineConflictResult
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			km, err = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID:    wsID,
				CalendarID:     calID,
				EventID:        series.ID,
				Op:             calendar.EventPushPut,
				LocalICal:      sentLegacy,
				Summary:        "Legacy Series",
				Notify:         false,
				Comment:        "Scalar Keep mine note",
				IsDecline:      true,
				RecurrenceID:   apr19,
				OccurrenceRSVP: nil, // pre-upgrade '{}' row
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx(pre-upgrade): %v", err)
		}
		if !km.IsDecline || km.Notify || km.RecurrenceID != apr19 || km.Comment != "Scalar Keep mine note" {
			t.Fatalf("pre-upgrade Keep mine result = %+v", km)
		}
		if got := km.OccurrenceRSVP[apr19]; len(km.OccurrenceRSVP) != 1 || got != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Scalar Keep mine note"}) {
			t.Fatalf("pre-upgrade Keep mine OccurrenceRSVP = %+v", km.OccurrenceRSVP)
		}
		if strings.Contains(km.Ical, "EXDATE") || !strings.Contains(km.Ical, "COMMENT;X-OUTPOST-RSVP=1:Scalar Keep mine note") {
			t.Fatalf("pre-upgrade Keep mine wire Ical unexpected:\n%s", km.Ical)
		}
	})

	t.Run("post-purge calendar_decline_suppressions stay hidden and recomposed across Phase 1 and Phase 2 rebase", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "suppressed-rebase@example.test"

		series := seedMirroredEvent(t, h, calID, mirrorSeriesICal(uid, "Suppressed Series", "ACCEPTED"))
		apr12 := "2027-04-12T10:00:00Z"
		apr19 := "2027-04-19T10:00:00Z"

		// Decline Apr 12 and permanently delete it from Trash -> creates a
		// calendar_decline_suppressions row for Apr 12.
		series = declineOccurrenceEvent(t, h, series, apr12)
		var apr12TrashID string
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 {
				t.Fatalf("expected 1 trashed occurrence for Apr 12, got %d", len(rows))
			}
			apr12TrashID = rows[0].ID
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if err := h.svc.PermanentDeleteTrashEvent(ctx, h.principal, apr12TrashID); err != nil {
			t.Fatalf("PermanentDeleteTrashEvent(Apr 12): %v", err)
		}

		// Now decline Apr 19 (queued push) while organizer edits remote series
		// (keeping Apr 12 reset to NEEDS-ACTION on master so suppression must keep it hidden!).
		series = declineOccurrenceEvent(t, h, series, apr19)
		h.outbox.mu.Lock()
		lastPush := h.outbox.pushes[len(h.outbox.pushes)-1]
		h.outbox.mu.Unlock()

		var supBefore sqlcgen.CalendarDeclineSuppression
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			rows, err := q.ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
				WorkspaceID: wsID, CalendarID: calID, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 {
				t.Fatalf("expected 1 suppression marker for Apr 12, got %d", len(rows))
			}
			supBefore = rows[0]
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		h.resetChanges()

		remoteUpdated := mirrorSeriesICal(uid, "Suppressed Series (Org Edit)", "NEEDS-ACTION")
		var plan calendar.DeclineRebasePlan
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			plan, err = h.svc.PrepareDeclineRebaseTx(ctx, q, calendar.DeclineRebaseInput{
				WorkspaceID:  wsID,
				CalendarID:   calID,
				DavHref:      "/cal/suppressed-rebase.ics",
				HasRemote:    true,
				RemoteICal:   remoteUpdated,
				CanRebase:    true,
				EventID:      series.ID,
				SentICal:     lastPush.Ical,
				SentSummary:  "Suppressed Series",
				Notify:       true,
				Comment:      "Apr 19 note",
				RecurrenceID: apr19,
				OccurrenceRSVP: map[string]calendar.OccurrenceRSVPIntent{
					apr19: {Notify: true, Comment: "Apr 19 note"},
				},
			})
			return err
		}); err != nil {
			t.Fatalf("PrepareDeclineRebaseTx(suppressed): %v", err)
		}

		if plan.Decision != calendar.DeclineRebaseRebasePush || !plan.Notify || plan.RecurrenceID != apr19 || plan.Comment != "Apr 19 note" {
			t.Fatalf("unexpected suppressed rebase plan: %+v", plan)
		}
		if strings.Contains(plan.RebasedICal, "EXDATE") {
			t.Fatalf("rebased wire payload leaked local EXDATE:\n%s", plan.RebasedICal)
		}
		if !strings.Contains(plan.RebasedICal, "SUMMARY:Suppressed Series (Org Edit)") ||
			!strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270412T100000Z") ||
			!strings.Contains(plan.RebasedICal, "RECURRENCE-ID:20270419T100000Z") ||
			!strings.Contains(plan.RebasedICal, "COMMENT;X-OUTPOST-RSVP=1:Apr 19 note") {
			t.Fatalf("rebased wire payload missing suppressed Apr 12 or pending Apr 19:\n%s", plan.RebasedICal)
		}

		// Phase 1 must NOT mutate calendar_decline_suppressions prematurely!
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			rows, err := q.ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
				WorkspaceID: wsID, CalendarID: calID, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 || rows[0].OverrideIcal != supBefore.OverrideIcal || rows[0].DavHref != supBefore.DavHref {
				t.Fatalf("Phase 1 mutated suppression row prematurely: before=%+v after=%+v", supBefore, rows[0])
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// Phase 2 (CAS won): suppression marker refreshed with organizer edit + dav_href,
		// and live series hides BOTH suppressed Apr 12 and trashed Apr 19 via EXDATE.
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.ApplyDeclineRebaseTx(ctx, q, plan, true)
		}); err != nil {
			t.Fatalf("ApplyDeclineRebaseTx(suppressed): %v", err)
		}
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			live, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			if live.Summary != "Suppressed Series (Org Edit)" ||
				!strings.Contains(live.Ical, "20270412T100000Z") ||
				!strings.Contains(live.Ical, "20270419T100000Z") ||
				!strings.Contains(live.Ical, "EXDATE") {
				t.Fatalf("Phase 2 live series missing hide EXDATEs for suppressed Apr 12 or Apr 19:\n%s", live.Ical)
			}
			rows, err := q.ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
				WorkspaceID: wsID, CalendarID: calID, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 || rows[0].DavHref != "/cal/suppressed-rebase.ics" || !strings.Contains(rows[0].OverrideIcal, "SUMMARY:Suppressed Series (Org Edit)") {
				t.Fatalf("Phase 2 did not refresh suppression row cleanly: %+v", rows)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})
}

func TestReconcileRemoteDeclinedOccurrencesForConflictStripsResurrectedEXDATEs(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("strips resurrected Trash EXDATE from comma-separated line while preserving still-declined and genuine organizer EXDATEs", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "reconcile-conflict-comma@example.test"

		apr19 := "2027-04-19T10:00:00Z"
		apr26 := "2027-04-26T10:00:00Z"

		baseWithOrgExdate := strings.Replace(
			mirrorSeriesICal(uid, "Weekly Review", "ACCEPTED"),
			"RRULE:FREQ=WEEKLY;COUNT=4\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20270503T100000Z\r\n",
			1,
		)
		series := seedMirroredEvent(t, h, calID, baseWithOrgExdate)
		series = declineOccurrenceEvent(t, h, series, apr19)
		series = declineOccurrenceEvent(t, h, series, apr26)

		// Craft localICal with a comma-separated EXDATE line combining:
		// - Apr 19 (will be resurrected remotely -> MUST be stripped)
		// - Apr 26 (still declined remotely -> MUST stay hidden)
		// - May 3 (genuine organizer EXDATE -> MUST stay untouched)
		localWithCommaExdate := strings.Replace(
			mirrorSeriesICal(uid, "Weekly Review", "TENTATIVE"),
			"RRULE:FREQ=WEEKLY;COUNT=4\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20270419T100000Z,20270426T100000Z,20270503T100000Z\r\n",
			1,
		)

		// Remote: Apr 19 re-accepted, Apr 26 still declined, May 3 organizer EXDATE kept.
		apr19Accepted := mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Weekly Review", "", "ACCEPTED")
		apr26Declined := mirrorOccurrenceVEvent(uid, "20270426T100000Z", "20270426T100000Z", "20270426T110000Z", "Weekly Review", "", "DECLINED")
		remoteRaw := strings.Replace(
			mirrorSeriesICal(uid, "Weekly Review", "ACCEPTED", apr19Accepted, apr26Declined),
			"RRULE:FREQ=WEEKLY;COUNT=4\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20270503T100000Z\r\n",
			1,
		)
		remotePayload, isEvent, err := calendar.InspectRemote(remoteRaw)
		if err != nil || !isEvent {
			t.Fatalf("InspectRemote: isEvent=%v err=%v", isEvent, err)
		}

		var cleanedLocal string
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var rerr error
			_, cleanedLocal, rerr = h.svc.ReconcileRemoteDeclinedOccurrencesForConflictTx(
				ctx, q, wsID, calID, "alice@example.test", "/cal/comma.ics",
				remotePayload, localWithCommaExdate, calendar.ReconcileDeclinedOccurrencesOptions{},
			)
			return rerr
		}); err != nil {
			t.Fatalf("ReconcileRemoteDeclinedOccurrencesForConflictTx: %v", err)
		}

		if strings.Contains(cleanedLocal, "20270419T100000Z") || strings.Contains(cleanedLocal, "20270426T100000Z") {
			t.Fatalf("cleaned local_ical leaked local hide EXDATE for resurrected Apr 19 or active declined Apr 26:\n%s", cleanedLocal)
		}
		if !strings.Contains(cleanedLocal, "EXDATE:20270503T100000Z") {
			t.Fatalf("cleaned local_ical did not preserve genuine organizer May 3 EXDATE:\n%s", cleanedLocal)
		}

		// Keep mine using cleanedLocal must keep Apr 19 live, recompose Apr 26 as declined,
		// and preserve genuine organizer EXDATE May 3.
		var km calendar.KeepMineConflictResult
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var kerr error
			km, kerr = h.svc.PrepareKeepMineConflictTx(ctx, q, calendar.KeepMineConflictInput{
				WorkspaceID: wsID,
				CalendarID:  calID,
				EventID:     series.ID,
				Op:          calendar.EventPushPut,
				LocalICal:   cleanedLocal,
				Summary:     "Weekly Review",
				Notify:      true,
				IsDecline:   false,
			})
			return kerr
		}); err != nil {
			t.Fatalf("PrepareKeepMineConflictTx: %v", err)
		}
		if strings.Contains(km.Ical, "20270419T100000Z") {
			t.Fatalf("Keep mine wire Ical should not exclude resurrected Apr 19:\n%s", km.Ical)
		}
		if !strings.Contains(km.Ical, "EXDATE:20270503T100000Z") ||
			!strings.Contains(km.Ical, "RECURRENCE-ID:20270426T100000Z") ||
			!strings.Contains(km.Ical, "PARTSTAT=TENTATIVE") {
			t.Fatalf("Keep mine wire Ical missing expected EXDATE/override/TENTATIVE:\n%s", km.Ical)
		}
	})

	t.Run("strips resurrected post-purge suppression EXDATE while preserving genuine organizer EXDATE", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		wsID := h.principal.WorkspaceID
		calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@example.test")
		uid := "reconcile-conflict-sup@example.test"

		apr19 := "2027-04-19T10:00:00Z"
		baseWithOrgExdate := strings.Replace(
			mirrorSeriesICal(uid, "Suppressed Review", "ACCEPTED"),
			"RRULE:FREQ=WEEKLY;COUNT=4\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20270503T100000Z\r\n",
			1,
		)
		series := seedMirroredEvent(t, h, calID, baseWithOrgExdate)
		series = declineOccurrenceEvent(t, h, series, apr19)

		// Permanently delete Apr 19 Trash row -> moves to post-purge calendar_decline_suppressions.
		var apr19TrashID string
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
				WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
			})
			if err != nil {
				return err
			}
			if len(rows) != 1 {
				t.Fatalf("expected 1 trashed row, got %d", len(rows))
			}
			apr19TrashID = rows[0].ID
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if err := h.svc.PermanentDeleteTrashEvent(ctx, h.principal, apr19TrashID); err != nil {
			t.Fatalf("PermanentDeleteTrashEvent: %v", err)
		}

		// Local live event has both Apr 19 hide EXDATE and May 3 organizer EXDATE.
		var localICal string
		if err := h.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			ev, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: series.ID})
			if err != nil {
				return err
			}
			localICal = ev.Ical
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// Remote re-accepts Apr 19 (keeps organizer May 3 EXDATE).
		apr19Accepted := mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Suppressed Review", "", "ACCEPTED")
		remoteRaw := strings.Replace(
			mirrorSeriesICal(uid, "Suppressed Review", "ACCEPTED", apr19Accepted),
			"RRULE:FREQ=WEEKLY;COUNT=4\r\n",
			"RRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20270503T100000Z\r\n",
			1,
		)
		remotePayload, isEvent, err := calendar.InspectRemote(remoteRaw)
		if err != nil || !isEvent {
			t.Fatalf("InspectRemote: isEvent=%v err=%v", isEvent, err)
		}

		var cleanedLocal string
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var rerr error
			_, cleanedLocal, rerr = h.svc.ReconcileRemoteDeclinedOccurrencesForConflictTx(
				ctx, q, wsID, calID, "alice@example.test", "/cal/sup.ics",
				remotePayload, localICal, calendar.ReconcileDeclinedOccurrencesOptions{},
			)
			return rerr
		}); err != nil {
			t.Fatalf("ReconcileRemoteDeclinedOccurrencesForConflictTx(sup): %v", err)
		}
		if strings.Contains(cleanedLocal, "20270419T100000Z") {
			t.Fatalf("cleaned local_ical leaked resurrected suppressed Apr 19 EXDATE:\n%s", cleanedLocal)
		}
		if !strings.Contains(cleanedLocal, "EXDATE:20270503T100000Z") {
			t.Fatalf("cleaned local_ical lost genuine organizer May 3 EXDATE:\n%s", cleanedLocal)
		}
	})
}
