package calendar_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func mirrorEventICal(uid, summary, start, end, status, partstat string) string {
	lines := []string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:" + uid,
		"DTSTAMP:20270401T000000Z",
		"DTSTART:" + start,
		"DTEND:" + end,
		"SUMMARY:" + summary,
		"ORGANIZER;CN=Boss:mailto:boss@example.org",
		"ATTENDEE;CN=Alice;PARTSTAT=" + partstat + ";RSVP=TRUE:mailto:alice@example.test",
	}
	if status != "" {
		lines = append(lines, "STATUS:"+status)
	}
	lines = append(lines, "END:VEVENT", "END:VCALENDAR", "")
	return strings.Join(lines, "\r\n")
}

func mirrorSeriesICal(uid, masterSummary, masterPartstat string, overrides ...string) string {
	lines := []string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:" + uid,
		"DTSTAMP:20270401T000000Z",
		"DTSTART:20270412T100000Z",
		"DTEND:20270412T110000Z",
		"RRULE:FREQ=WEEKLY;COUNT=4",
		"SUMMARY:" + masterSummary,
		"ORGANIZER;CN=Boss:mailto:boss@example.org",
		"ATTENDEE;CN=Alice;PARTSTAT=" + masterPartstat + ";RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT",
	}
	lines = append(lines, overrides...)
	lines = append(lines, "END:VCALENDAR", "")
	return strings.Join(lines, "\r\n")
}

func mirrorOccurrenceVEvent(uid, recID, dtStart, dtEnd, summary, status, partstat string) string {
	lines := []string{
		"BEGIN:VEVENT",
		"UID:" + uid,
		"RECURRENCE-ID:" + recID,
		"DTSTAMP:20270401T000000Z",
		"DTSTART:" + dtStart,
		"DTEND:" + dtEnd,
		"SUMMARY:" + summary,
		"ORGANIZER;CN=Boss:mailto:boss@example.org",
		"ATTENDEE;CN=Alice;PARTSTAT=" + partstat + ";RSVP=TRUE:mailto:alice@example.test",
	}
	if status != "" {
		lines = append(lines, "STATUS:"+status)
	}
	lines = append(lines, "END:VEVENT")
	return strings.Join(lines, "\r\n")
}

func (h *testHarness) resetChanges() {
	h.mu.Lock()
	h.changes = nil
	h.mu.Unlock()
}

func (h *testHarness) snapshotChanges() []wsync.Change {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]wsync.Change(nil), h.changes...)
}

func hasWorkspaceChange(changes []wsync.Change, resourceType, resourceID string, op wsync.Op) bool {
	for _, c := range changes {
		if c.ResourceType == resourceType && c.ResourceID == resourceID && c.Op == op {
			return true
		}
	}
	return false
}

func declineWholeEvent(t *testing.T, h *testHarness, row sqlcgen.CalendarEvent) {
	t.Helper()
	if _, _, err := h.svc.RespondToEventWithOptions(t.Context(), h.principal, calendar.OriginInvitation(), row.ID,
		calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
		calendar.EventScope{},
		calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true)}},
	); err != nil {
		t.Fatalf("decline whole event %s: %v", row.ID, err)
	}
}

func declineOccurrenceEvent(t *testing.T, h *testHarness, row sqlcgen.CalendarEvent, recID string) sqlcgen.CalendarEvent {
	t.Helper()
	detail, _, err := h.svc.RespondToEventWithOptions(t.Context(), h.principal, calendar.OriginInvitation(), row.ID,
		calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
		calendar.EventScope{Scope: "occurrence", RecurrenceID: recID},
		calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true)}},
	)
	if err != nil {
		t.Fatalf("decline occurrence %s on %s: %v", recID, row.ID, err)
	}
	return detail.Row
}

func TestMirrorRemoteEventWholeEventTrashUpdateCancelAndResurrection(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work Sync", "caldav", "alice@example.test")
	acctID := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")
	uid := "mirror-whole-trash@example.test"

	// Seed a mirrored received invite with a custom DAV name, email link, and
	// invitation link, then decline it into Calendar Trash via the real API.
	initial := mirrorEventICal(uid, "Weekly Sync", "20270415T100000Z", "20270415T110000Z", "", "NEEDS-ACTION")
	var liveEvt sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(initial)
		if err != nil {
			return err
		}
		liveEvt, err = h.svc.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, calID, id.MustNew(id.PrefixEvent), "weekly-sync.ics", payload)
		if err != nil {
			return err
		}
		now := db.FormatTime(h.clk.Now())
		if err := q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
			EventID:         liveEvt.ID,
			WorkspaceID:     wsID,
			MessageID:       "msg_mirror_1",
			MailAccountID:   acctID,
			MessageIDHeader: "<invite-1@example.org>",
			Subject:         "Invitation: Weekly Sync",
			Sender:          "boss@example.org",
			SentAt:          now,
			CreatedAt:       now,
			UpdatedAt:       now,
		}); err != nil {
			return err
		}
		refsJSON, _ := json.Marshal([]string{"<invite-1@example.org>"})
		return q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
			EventID:         liveEvt.ID,
			WorkspaceID:     wsID,
			MailAccountID:   acctID,
			AttendeeAddress: "alice@example.test",
			MessageIDHeader: "<invite-1@example.org>",
			ReferencesJson:  string(refsJSON),
			Now:             now,
		})
	}); err != nil {
		t.Fatalf("seed event + links: %v", err)
	}

	declineWholeEvent(t, h, liveEvt)

	// Verify the declined row lives in Calendar Trash with the original ID.
	trashed, err := h.store.Queries().GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
		WorkspaceID: wsID,
		ID:          liveEvt.ID,
		CalendarID:  sql.NullString{String: calID, Valid: true},
	})
	if err != nil {
		t.Fatalf("load trashed decline: %v", err)
	}

	// 1. Organizer reschedules and resets PARTSTAT to NEEDS-ACTION:
	// MirrorRemoteEventTx updates the Trash row in place while preserving
	// PARTSTAT=DECLINED, leaves calendar_events empty, and emits zero outbox pushes.
	h.outbox.reset()
	h.resetChanges()
	rescheduled := mirrorEventICal(uid, "Weekly Sync (Moved)", "20270415T140000Z", "20270415T150000Z", "", "NEEDS-ACTION")
	var res calendar.MirrorRemoteEventResult
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:          wsID,
			CalendarID:           calID,
			AccountAddress:       "alice@example.test",
			DavHref:              "/cal/weekly-sync.ics",
			RawICal:              rescheduled,
			PreviousTrashEventID: trashed.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror rescheduled invite: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorTrashed || res.TrashEventID != trashed.ID {
		t.Fatalf("rescheduled mirror = %+v, want Kind=trashed TrashEventID=%s", res, trashed.ID)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("expected zero outbox calls on mirror, got %d", len(h.outbox.snapshot()))
	}
	updatedTrash, err := h.store.Queries().GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
		WorkspaceID: wsID, ID: trashed.ID, CalendarID: sql.NullString{String: calID, Valid: true},
	})
	if err != nil {
		t.Fatalf("reload trashed decline: %v", err)
	}
	if updatedTrash.Summary != "Weekly Sync (Moved)" || updatedTrash.CancelledAt != "" {
		t.Fatalf("unexpected updated trash: summary=%q cancelledAt=%q", updatedTrash.Summary, updatedTrash.CancelledAt)
	}
	if got := calendar.Participation(updatedTrash.Ical, "alice@example.test"); got != calendar.ParticipationDeclined {
		t.Fatalf("trashed participation = %q, want %q", got, calendar.ParticipationDeclined)
	}
	if !hasWorkspaceChange(h.snapshotChanges(), "calendar_trash", trashed.ID, wsync.OpUpsert) {
		t.Fatalf("expected calendar_trash upsert change on Trash update")
	}

	// 2. Organizer cancels remotely (STATUS:CANCELLED): Trash row gets
	// CancelledAt stamped and STATUS:CANCELLED stored, stays in Trash.
	h.resetChanges()
	cancelled := mirrorEventICal(uid, "Weekly Sync (Moved)", "20270415T140000Z", "20270415T150000Z", "CANCELLED", "DECLINED")
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:          wsID,
			CalendarID:           calID,
			AccountAddress:       "alice@example.test",
			DavHref:              "/cal/weekly-sync.ics",
			RawICal:              cancelled,
			PreviousTrashEventID: trashed.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror cancelled invite: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorTrashed || res.TrashEventID != trashed.ID {
		t.Fatalf("cancelled mirror = %+v, want Kind=trashed TrashEventID=%s", res, trashed.ID)
	}
	cancelledTrash, err := h.store.Queries().GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
		WorkspaceID: wsID, ID: trashed.ID, CalendarID: sql.NullString{String: calID, Valid: true},
	})
	if err != nil {
		t.Fatalf("reload cancelled trash: %v", err)
	}
	if cancelledTrash.CancelledAt == "" || !hasStatusCancelled(cancelledTrash.Ical) {
		t.Fatalf("expected cancelled Trash row, got cancelledAt=%q ical=%s", cancelledTrash.CancelledAt, cancelledTrash.Ical)
	}
	if !hasWorkspaceChange(h.snapshotChanges(), "calendar_trash", trashed.ID, wsync.OpUpsert) {
		t.Fatalf("expected calendar_trash upsert change on cancellation")
	}

	// Seed a stray suppression marker for the same UID to confirm resurrection clears it.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
			WorkspaceID:  wsID,
			CalendarID:   calID,
			Uid:          uid,
			RecurrenceID: "",
			OverrideIcal: "",
			DavHref:      "/cal/weekly-sync.ics",
			SuppressedAt: db.FormatTime(h.clk.Now()),
		})
	}); err != nil {
		t.Fatalf("seed stray suppression: %v", err)
	}

	// 3. Accepted on another device: resurrects live under OriginProviderMirror(),
	// reuses trashed.ID & DavName, restores email & invitation links, deletes
	// Trash row & suppressions, and records calendar_trash OpDelete.
	h.outbox.reset()
	h.resetChanges()
	accepted := mirrorEventICal(uid, "Weekly Sync (Accepted)", "20270415T140000Z", "20270415T150000Z", "", "ACCEPTED")
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:          wsID,
			CalendarID:           calID,
			AccountAddress:       "alice@example.test",
			DavHref:              "/cal/weekly-sync.ics",
			RawICal:              accepted,
			PreviousTrashEventID: trashed.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror accepted resurrection: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorLive || res.EventID != trashed.ID {
		t.Fatalf("resurrection result = %+v, want Kind=live EventID=%s", res, trashed.ID)
	}
	if res.Event.DavName.String != "weekly-sync.ics" {
		t.Fatalf("expected preserved dav_name weekly-sync.ics, got %q", res.Event.DavName.String)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("expected zero outbox pushes on resurrection, got %d", len(h.outbox.snapshot()))
	}
	if _, err := h.store.Queries().GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
		WorkspaceID: wsID, ID: trashed.ID, CalendarID: sql.NullString{String: calID, Valid: true},
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected Trash row deleted on resurrection, got err=%v", err)
	}
	if _, err := h.store.Queries().GetCalendarDeclineSuppression(ctx, sqlcgen.GetCalendarDeclineSuppressionParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: uid, RecurrenceID: "",
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected suppression deleted on resurrection, got err=%v", err)
	}
	link, err := h.store.Queries().GetCalendarEventEmailLink(ctx, sqlcgen.GetCalendarEventEmailLinkParams{
		WorkspaceID: wsID, EventID: res.EventID,
	})
	if err != nil || link.MessageID != "msg_mirror_1" {
		t.Fatalf("expected restored email link msg_mirror_1, got %+v err=%v", link, err)
	}
	inv, err := h.store.Queries().GetCalendarEventInvitationRaw(ctx, sqlcgen.GetCalendarEventInvitationRawParams{
		WorkspaceID: wsID, EventID: res.EventID,
	})
	if err != nil || inv.MessageIDHeader != "<invite-1@example.org>" {
		t.Fatalf("expected restored invitation link, got %+v err=%v", inv, err)
	}
	if !hasWorkspaceChange(h.snapshotChanges(), "calendar_trash", trashed.ID, wsync.OpDelete) {
		t.Fatalf("expected calendar_trash delete change on resurrection")
	}
}

func TestMirrorRemoteEventPostPurgeSuppressionHrefRefreshAndResurrection(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work Sync", "caldav", "alice@example.test")
	uid := "mirror-suppressed-whole@example.test"

	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
			WorkspaceID:  wsID,
			CalendarID:   calID,
			Uid:          uid,
			RecurrenceID: "",
			OverrideIcal: "",
			DavHref:      "/cal/old.ics",
			SuppressedAt: db.FormatTime(h.clk.Now()),
		})
	}); err != nil {
		t.Fatalf("seed suppression: %v", err)
	}

	// 1. Still declined at a moved href -> remains suppressed and refreshes DavHref.
	h.outbox.reset()
	var res calendar.MirrorRemoteEventResult
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:    wsID,
			CalendarID:     calID,
			AccountAddress: "alice@example.test",
			DavHref:        "/cal/moved.ics",
			RawICal:        mirrorEventICal(uid, "Suppressed Meeting", "20270416T100000Z", "20270416T110000Z", "", "DECLINED"),
		})
		return err
	}); err != nil {
		t.Fatalf("mirror suppressed event: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorSuppressed {
		t.Fatalf("expected suppressed, got %+v", res)
	}
	sup, err := h.store.Queries().GetCalendarDeclineSuppression(ctx, sqlcgen.GetCalendarDeclineSuppressionParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: uid, RecurrenceID: "",
	})
	if err != nil || sup.DavHref != "/cal/moved.ics" {
		t.Fatalf("expected DavHref refreshed to /cal/moved.ics, got %+v err=%v", sup, err)
	}
	if _, err := h.store.Queries().GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: uid,
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected no live event while suppressed, got err=%v", err)
	}

	// 2. Cancelled with TENTATIVE status must still stay suppressed (never resurrect cancelled).
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:    wsID,
			CalendarID:     calID,
			AccountAddress: "alice@example.test",
			DavHref:        "/cal/moved.ics",
			RawICal:        mirrorEventICal(uid, "Suppressed Meeting", "20270416T100000Z", "20270416T110000Z", "CANCELLED", "TENTATIVE"),
		})
		return err
	}); err != nil {
		t.Fatalf("mirror cancelled suppressed event: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorSuppressed {
		t.Fatalf("expected cancelled event to stay suppressed, got %+v", res)
	}

	// 3. Marked TENTATIVE remotely (not cancelled) -> clears suppression and inserts live!
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:    wsID,
			CalendarID:     calID,
			AccountAddress: "alice@example.test",
			DavHref:        "/cal/moved.ics",
			RawICal:        mirrorEventICal(uid, "Suppressed Meeting (Maybe)", "20270416T100000Z", "20270416T110000Z", "", "TENTATIVE"),
		})
		return err
	}); err != nil {
		t.Fatalf("mirror tentative resurrection: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorLive || res.EventID == "" {
		t.Fatalf("expected live resurrection, got %+v", res)
	}
	if _, err := h.store.Queries().GetCalendarDeclineSuppression(ctx, sqlcgen.GetCalendarDeclineSuppressionParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: uid, RecurrenceID: "",
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected suppression cleared on resurrection, got err=%v", err)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("expected zero outbox calls on suppression resurrection, got %d", len(h.outbox.snapshot()))
	}
}

func TestMirrorRemoteEventRecurringOccurrenceReconciliationAndPendingOptions(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work Sync", "caldav", "alice@example.test")
	uid := "mirror-rec-occ@example.test"

	// Seed a 4-occurrence weekly series starting 2027-04-12T10:00:00Z
	// Occurrences: Apr 12, Apr 19, Apr 26, May 03.
	baseSeries := mirrorSeriesICal(uid, "Standup", "ACCEPTED")
	liveEvt := seedMirroredEvent(t, h, calID, baseSeries)

	// Decline Apr 19 (partial Trash) and Apr 26 (partial Trash -> then permanently
	// delete Apr 26 so it becomes a post-purge occurrence suppression marker).
	liveEvt = declineOccurrenceEvent(t, h, liveEvt, "2027-04-19T10:00:00Z")
	liveEvt = declineOccurrenceEvent(t, h, liveEvt, "2027-04-26T10:00:00Z")

	trashedRows, err := h.store.Queries().ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
		WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
	})
	if err != nil || len(trashedRows) != 2 {
		t.Fatalf("expected 2 trashed occurrences, got %d err=%v", len(trashedRows), err)
	}
	var apr19TrashID, apr26TrashID string
	for _, r := range trashedRows {
		switch calendar.NormalizeRecurrenceID(r.RecurrenceID) {
		case "2027-04-19T10:00:00Z":
			apr19TrashID = r.ID
		case "2027-04-26T10:00:00Z":
			apr26TrashID = r.ID
		}
	}
	if apr19TrashID == "" || apr26TrashID == "" {
		t.Fatalf("missing expected trash IDs: apr19=%q apr26=%q", apr19TrashID, apr26TrashID)
	}
	// Permanently purge Apr 26 so it turns into a post-purge suppression marker.
	if err := h.svc.PermanentDeleteTrashEvent(ctx, h.principal, apr26TrashID); err != nil {
		t.Fatalf("purge Apr 26 trash: %v", err)
	}

	// 1. PendingDeclineRIDs + PreserveTrashOnPending: remote series still has
	// inherited master PARTSTAT=ACCEPTED (decline hasn't landed remotely yet)
	// and a renamed summary ("Standup V2"). Both Apr 19 (Trash) and Apr 26
	// (suppression) must stay hidden with local EXDATEs, must NOT resurrect,
	// and PreserveTrashOnPending must leave Apr 19's Trash summary untouched!
	h.outbox.reset()
	remoteInheritedAccepted := mirrorSeriesICal(uid, "Standup V2", "ACCEPTED")
	var res calendar.MirrorRemoteEventResult
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:            wsID,
			CalendarID:             calID,
			AccountAddress:         "alice@example.test",
			DavHref:                "/cal/standup.ics",
			RawICal:                remoteInheritedAccepted,
			PreviousEventID:        liveEvt.ID,
			PendingDeclineRIDs:     map[string]bool{"2027-04-19T10:00:00Z": true, "2027-04-26T06:00:00-04:00": true},
			PreserveTrashOnPending: true,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror with pending + preserveTrash: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorLive {
		t.Fatalf("expected live mirror, got %+v", res)
	}
	if !strings.Contains(res.Event.Ical, "20270419T100000Z") || !strings.Contains(res.Event.Ical, "20270426T100000Z") || !strings.Contains(res.Event.Ical, "EXDATE") {
		t.Fatalf("expected local hide EXDATEs for Apr 19 and Apr 26, got:\n%s", res.Event.Ical)
	}
	apr19Row, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: apr19TrashID,
	})
	if err != nil {
		t.Fatalf("reload Apr 19 trash: %v", err)
	}
	if apr19Row.Summary != "Standup" {
		t.Fatalf("PreserveTrashOnPending should keep Apr 19 Trash untouched, got summary=%q", apr19Row.Summary)
	}

	// 2. Organizer updates declined occurrences (still DECLINED on Apr 19 and
	// reset to NEEDS-ACTION on Apr 26): both stay hidden with local EXDATEs,
	// Apr 19 Trash updates in place preserving PARTSTAT=DECLINED, and Apr 26
	// suppression refreshes DavHref & OverrideIcal.
	h.resetChanges()
	remoteUpdated := mirrorSeriesICal(uid, "Standup V3", "ACCEPTED",
		mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T103000Z", "20270419T113000Z", "Standup Apr19 Moved", "", "DECLINED"),
		mirrorOccurrenceVEvent(uid, "20270426T100000Z", "20270426T103000Z", "20270426T113000Z", "Standup Apr26 Moved", "", "NEEDS-ACTION"),
	)
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:     wsID,
			CalendarID:      calID,
			AccountAddress:  "alice@example.test",
			DavHref:         "/cal/standup-v3.ics",
			RawICal:         remoteUpdated,
			PreviousEventID: liveEvt.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror updated occurrences: %v", err)
	}
	apr19Row, err = h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: apr19TrashID,
	})
	if err != nil {
		t.Fatalf("reload updated Apr 19 trash: %v", err)
	}
	if apr19Row.Summary != "Standup Apr19 Moved" {
		t.Fatalf("expected Apr 19 Trash updated to 'Standup Apr19 Moved', got %q", apr19Row.Summary)
	}
	if got := calendar.Participation(apr19Row.Ical, "alice@example.test"); got != calendar.ParticipationDeclined {
		t.Fatalf("Apr 19 Trash partstat = %q, want declined", got)
	}
	supRows, err := h.store.Queries().ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: uid,
	})
	if err != nil || len(supRows) != 1 {
		t.Fatalf("expected 1 occurrence suppression, got %d err=%v", len(supRows), err)
	}
	if supRows[0].DavHref != "/cal/standup-v3.ics" || !strings.Contains(supRows[0].OverrideIcal, "Standup Apr26 Moved") {
		t.Fatalf("expected refreshed suppression DavHref and OverrideIcal, got href=%q override=%s", supRows[0].DavHref, supRows[0].OverrideIcal)
	}

	// 3. Organizer cancels Apr 19 (STATUS:CANCELLED) and Alice accepts Apr 26
	// on another device (PARTSTAT=ACCEPTED):
	// - Apr 19 Trash is marked cancelled (CancelledAt set, calendar_trash OpUpsert)
	// - Apr 26 suppression is deleted and Apr 26 resurrects live (no hide EXDATE!)
	h.resetChanges()
	remoteCancelAndAccept := mirrorSeriesICal(uid, "Standup V3", "ACCEPTED",
		mirrorOccurrenceVEvent(uid, "20270419T100000Z", "20270419T103000Z", "20270419T113000Z", "Standup Apr19 Moved", "CANCELLED", "DECLINED"),
		mirrorOccurrenceVEvent(uid, "20270426T100000Z", "20270426T103000Z", "20270426T113000Z", "Standup Apr26 Accepted", "", "ACCEPTED"),
	)
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:     wsID,
			CalendarID:      calID,
			AccountAddress:  "alice@example.test",
			DavHref:         "/cal/standup-v3.ics",
			RawICal:         remoteCancelAndAccept,
			PreviousEventID: liveEvt.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror cancel + accept: %v", err)
	}
	apr19Row, err = h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: apr19TrashID,
	})
	if err != nil {
		t.Fatalf("reload cancelled Apr 19 trash: %v", err)
	}
	if apr19Row.CancelledAt == "" || !hasStatusCancelled(apr19Row.Ical) {
		t.Fatalf("expected Apr 19 Trash marked cancelled, got cancelledAt=%q", apr19Row.CancelledAt)
	}
	if !hasWorkspaceChange(h.snapshotChanges(), "calendar_trash", apr19TrashID, wsync.OpUpsert) {
		t.Fatalf("expected calendar_trash upsert change for cancelled Apr 19")
	}
	supRows, err = h.store.Queries().ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: uid,
	})
	if err != nil || len(supRows) != 0 {
		t.Fatalf("expected Apr 26 suppression deleted on accept, got %d err=%v", len(supRows), err)
	}
	if strings.Contains(res.Event.Ical, "EXDATE") {
		t.Fatalf("expected zero hide EXDATEs after cancel/resurrection, got:\n%s", res.Event.Ical)
	}
	if !strings.Contains(res.Event.Ical, "Standup Apr26 Accepted") {
		t.Fatalf("expected Apr 26 resurrected live in series, got:\n%s", res.Event.Ical)
	}

	// 4. Decline May 03 into Trash, then remotely accept May 03 -> deletes
	// partial Trash row and records calendar_trash OpDelete.
	liveEvt = declineOccurrenceEvent(t, h, res.Event, "2027-05-03T10:00:00Z")
	trashedAfter, err := h.store.Queries().ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
		WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: uid,
	})
	if err != nil {
		t.Fatalf("list trashed occurrences: %v", err)
	}
	var may03TrashID string
	for _, r := range trashedAfter {
		if calendar.NormalizeRecurrenceID(r.RecurrenceID) == "2027-05-03T10:00:00Z" {
			may03TrashID = r.ID
		}
	}
	if may03TrashID == "" {
		t.Fatalf("expected May 03 trash row")
	}
	h.resetChanges()
	remoteAcceptMay03 := mirrorSeriesICal(uid, "Standup V3", "ACCEPTED",
		mirrorOccurrenceVEvent(uid, "20270503T100000Z", "20270503T100000Z", "20270503T110000Z", "Standup May03 Accepted", "", "TENTATIVE"),
	)
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:     wsID,
			CalendarID:      calID,
			AccountAddress:  "alice@example.test",
			DavHref:         "/cal/standup-v3.ics",
			RawICal:         remoteAcceptMay03,
			PreviousEventID: liveEvt.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror tentative May 03: %v", err)
	}
	if _, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: may03TrashID,
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected May 03 partial Trash deleted on remote tentative, got err=%v", err)
	}
	if !hasWorkspaceChange(h.snapshotChanges(), "calendar_trash", may03TrashID, wsync.OpDelete) {
		t.Fatalf("expected calendar_trash delete change on May 03 resurrection")
	}
}

func TestMirrorRemoteEventDuplicateClaimGuardsAndNonEvents(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work Sync", "caldav", "alice@example.test")

	liveUID := "dup-live@example.test"
	liveEvt := seedMirroredEvent(t, h, calID, mirrorEventICal(liveUID, "Original Live", "20270420T100000Z", "20270420T110000Z", "", "ACCEPTED"))

	trashUID := "dup-trash@example.test"
	trashSrc := seedMirroredEvent(t, h, calID, mirrorEventICal(trashUID, "Original Declined", "20270421T100000Z", "20270421T110000Z", "", "NEEDS-ACTION"))
	declineWholeEvent(t, h, trashSrc)

	// 1. Claimed via PreviousEventID -> Duplicate, live row untouched.
	var res calendar.MirrorRemoteEventResult
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:     wsID,
			CalendarID:      calID,
			AccountAddress:  "alice@example.test",
			DavHref:         "/cal/dup1.ics",
			RawICal:         mirrorEventICal(liveUID, "Overwritten Live", "20270420T100000Z", "20270420T110000Z", "", "ACCEPTED"),
			PreviousEventID: liveEvt.ID,
			IsEventClaimed:  func(id string) bool { return id == liveEvt.ID },
		})
		return err
	}); err != nil {
		t.Fatalf("mirror claimed previous live: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorDuplicate {
		t.Fatalf("expected duplicate on claimed previous live, got %+v", res)
	}

	// 2. Claimed via UID match (no PreviousEventID) -> Duplicate, live row untouched.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:    wsID,
			CalendarID:     calID,
			AccountAddress: "alice@example.test",
			DavHref:        "/cal/dup2.ics",
			RawICal:        mirrorEventICal(liveUID, "Overwritten Live", "20270420T100000Z", "20270420T110000Z", "", "ACCEPTED"),
			IsEventClaimed: func(id string) bool { return id == liveEvt.ID },
		})
		return err
	}); err != nil {
		t.Fatalf("mirror claimed UID live: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorDuplicate {
		t.Fatalf("expected duplicate on claimed UID live, got %+v", res)
	}
	gotLive, err := h.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: liveEvt.ID})
	if err != nil || gotLive.Summary != "Original Live" {
		t.Fatalf("live event should not have been mutated by duplicate href, got summary=%q err=%v", gotLive.Summary, err)
	}

	// 3. Claimed whole-event Trash row -> Duplicate, Trash row untouched.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:    wsID,
			CalendarID:     calID,
			AccountAddress: "alice@example.test",
			DavHref:        "/cal/dup-trash.ics",
			RawICal:        mirrorEventICal(trashUID, "Mutated Declined", "20270421T100000Z", "20270421T110000Z", "", "ACCEPTED"),
			IsTrashClaimed: func(id string) bool { return id == trashSrc.ID },
		})
		return err
	}); err != nil {
		t.Fatalf("mirror claimed trash: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorDuplicate {
		t.Fatalf("expected duplicate on claimed Trash row, got %+v", res)
	}
	gotTrash, err := h.store.Queries().GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
		WorkspaceID: wsID, ID: trashSrc.ID, CalendarID: sql.NullString{String: calID, Valid: true},
	})
	if err != nil || gotTrash.Summary != "Original Declined" {
		t.Fatalf("Trash row should not have been mutated or resurrected by duplicate href, got summary=%q err=%v", gotTrash.Summary, err)
	}

	// 4. Non-event (VTODO) -> Ignored; malformed VEVENT -> Invalid.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID: wsID,
			CalendarID:  calID,
			DavHref:     "/cal/todo.ics",
			RawICal:     "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:todo-1\r\nSUMMARY:Buy milk\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
		})
		return err
	}); err != nil {
		t.Fatalf("mirror VTODO: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorIgnored {
		t.Fatalf("expected ignored for VTODO, got %+v", res)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID: wsID,
			CalendarID:  calID,
			DavHref:     "/cal/broken.ics",
			RawICal:     "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:broken-1\r\nDTSTART:NOT-A-DATE\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
		})
		return err
	}); err != nil {
		t.Fatalf("mirror broken VEVENT: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorInvalid {
		t.Fatalf("expected invalid for broken VEVENT, got %+v", res)
	}
}

func TestMirrorAndDeleteRemoteEventCalendarOwnershipGuards(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calA, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work A", "caldav", "alice@example.test")
	calB, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work B", "caldav", "alice@example.test")

	// Event currently lives in calB (for example after a local cross-Calendar move),
	// while calA's stale DAV link still references its ID.
	movedEvt := seedMirroredEvent(t, h, calB, mirrorEventICal("moved-uid@example.test", "Moved Event", "20270427T100000Z", "20270427T110000Z", "", "ACCEPTED"))

	// 1. MirrorRemoteEventTx on calA with stale PreviousEventID pointing into calB
	// must leave movedEvt intact in calB and create a separate mirrored event in calA.
	h.outbox.reset()
	var res calendar.MirrorRemoteEventResult
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:     wsID,
			CalendarID:      calA,
			AccountAddress:  "alice@example.test",
			DavHref:         "/calA/moved.ics",
			RawICal:         mirrorEventICal("moved-uid@example.test", "Remote Copy In A", "20270427T100000Z", "20270427T110000Z", "", "ACCEPTED"),
			PreviousEventID: movedEvt.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("MirrorRemoteEventTx cross-calendar guard: %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorLive || res.EventID == "" || res.EventID == movedEvt.ID {
		t.Fatalf("expected separate live event in calA, got %+v (movedEvt=%s)", res, movedEvt.ID)
	}
	if res.Event.CalendarID != calA {
		t.Fatalf("mirrored event calendar = %s, want %s", res.Event.CalendarID, calA)
	}
	stillInB, err := h.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: movedEvt.ID})
	if err != nil || stillInB.CalendarID != calB || stillInB.Summary != "Moved Event" {
		t.Fatalf("moved event in calB should remain intact, got %+v err=%v", stillInB, err)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("expected zero outbox calls on cross-calendar mirror, got %d", len(h.outbox.snapshot()))
	}

	// 2. DeleteRemoteEventTx on calA with stale EventID pointing into calB must
	// leave movedEvt untouched in calB.
	h.outbox.reset()
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteRemoteEventTx(ctx, q, calendar.DeleteRemoteEventInput{
			WorkspaceID: wsID,
			CalendarID:  calA,
			DavHref:     "/calA/moved.ics",
			EventID:     movedEvt.ID,
		})
	}); err != nil {
		t.Fatalf("DeleteRemoteEventTx cross-calendar guard: %v", err)
	}
	stillInB, err = h.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: movedEvt.ID})
	if err != nil || stillInB.CalendarID != calB || stillInB.Summary != "Moved Event" {
		t.Fatalf("moved event in calB should remain untouched after calA remote delete, got %+v err=%v", stillInB, err)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("expected zero outbox calls on cross-calendar delete, got %d", len(h.outbox.snapshot()))
	}
}

func TestMirrorRemoteEventChangedUIDDeletesOldAndMirrorsNew(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work Sync", "caldav", "alice@example.test")

	// Case 1: Linked href switches to a brand-new UID -> old event deleted under
	// OriginProviderMirror() and a new live event is inserted for the new UID.
	oldEvt := seedMirroredEvent(t, h, calID, mirrorEventICal("uid-old@example.test", "Old Event", "20270428T100000Z", "20270428T110000Z", "", "ACCEPTED"))
	h.outbox.reset()
	var res calendar.MirrorRemoteEventResult
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:     wsID,
			CalendarID:      calID,
			AccountAddress:  "alice@example.test",
			DavHref:         "/cal/reused-href.ics",
			RawICal:         mirrorEventICal("uid-new@example.test", "New Event", "20270428T120000Z", "20270428T130000Z", "", "ACCEPTED"),
			PreviousEventID: oldEvt.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror changed UID (new): %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorLive || res.EventID == "" || res.EventID == oldEvt.ID || res.Event.Uid != "uid-new@example.test" {
		t.Fatalf("expected new live event for uid-new, got %+v (old=%s)", res, oldEvt.ID)
	}
	if _, err := h.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: oldEvt.ID}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected oldEvt deleted on UID change, got err=%v", err)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("expected zero outbox calls on UID change, got %d", len(h.outbox.snapshot()))
	}

	// Case 2: Linked href switches to a UID that already matches another live
	// event in the same Calendar -> previously linked event is deleted under
	// OriginProviderMirror() and the existing matching event is updated in place.
	staleEvt := seedMirroredEvent(t, h, calID, mirrorEventICal("uid-stale@example.test", "Stale Event", "20270429T100000Z", "20270429T110000Z", "", "ACCEPTED"))
	targetEvt := seedMirroredEvent(t, h, calID, mirrorEventICal("uid-target@example.test", "Target Before", "20270429T140000Z", "20270429T150000Z", "", "ACCEPTED"))
	h.outbox.reset()
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		res, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:     wsID,
			CalendarID:      calID,
			AccountAddress:  "alice@example.test",
			DavHref:         "/cal/switched-href.ics",
			RawICal:         mirrorEventICal("uid-target@example.test", "Target After", "20270429T140000Z", "20270429T150000Z", "", "ACCEPTED"),
			PreviousEventID: staleEvt.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror changed UID (existing match): %v", err)
	}
	if res.Kind != calendar.RemoteEventMirrorLive || res.EventID != targetEvt.ID || res.Event.Summary != "Target After" {
		t.Fatalf("expected targetEvt updated in place, got %+v (target=%s)", res, targetEvt.ID)
	}
	if _, err := h.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: staleEvt.ID}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected staleEvt deleted on UID switch, got err=%v", err)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("expected zero outbox calls on UID switch to existing match, got %d", len(h.outbox.snapshot()))
	}
}

func TestDeleteRemoteEventTxCleansSuppressionsTrashAndLiveEvent(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work Sync", "caldav", "alice@example.test")

	// Case A: Live recurring series with one trashed declined occurrence and one
	// post-purge occurrence suppression (plus an href-linked suppression).
	seriesUID := "remote-del-series@example.test"
	seriesEvt := seedMirroredEvent(t, h, calID, mirrorSeriesICal(seriesUID, "Team Sync", "ACCEPTED"))
	seriesEvt = declineOccurrenceEvent(t, h, seriesEvt, "2027-04-19T10:00:00Z")
	occTrashRows, err := h.store.Queries().ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
		WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: seriesUID,
	})
	if err != nil || len(occTrashRows) != 1 {
		t.Fatalf("expected 1 trashed occurrence, got %d err=%v", len(occTrashRows), err)
	}
	occTrashID := occTrashRows[0].ID

	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
			WorkspaceID:  wsID,
			CalendarID:   calID,
			Uid:          seriesUID,
			RecurrenceID: "2027-04-26T10:00:00Z",
			OverrideIcal: "",
			DavHref:      "/cal/other-href.ics",
			SuppressedAt: db.FormatTime(h.clk.Now()),
		}); err != nil {
			return err
		}
		return q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
			WorkspaceID:  wsID,
			CalendarID:   calID,
			Uid:          "href-only-uid@example.test",
			RecurrenceID: "",
			OverrideIcal: "",
			DavHref:      "/cal/team-sync.ics",
			SuppressedAt: db.FormatTime(h.clk.Now()),
		})
	}); err != nil {
		t.Fatalf("seed suppressions: %v", err)
	}

	h.outbox.reset()
	h.resetChanges()
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteRemoteEventTx(ctx, q, calendar.DeleteRemoteEventInput{
			WorkspaceID: wsID,
			CalendarID:  calID,
			DavHref:     "/cal/team-sync.ics",
			EventID:     seriesEvt.ID,
		})
	}); err != nil {
		t.Fatalf("DeleteRemoteEventTx live series: %v", err)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("expected zero outbox calls on remote deletion, got %d", len(h.outbox.snapshot()))
	}
	if _, err := h.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
		WorkspaceID: wsID, ID: seriesEvt.ID,
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected live series deleted, got err=%v", err)
	}
	cancelledOcc, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: occTrashID,
	})
	if err != nil || cancelledOcc.CancelledAt == "" || !hasStatusCancelled(cancelledOcc.Ical) {
		t.Fatalf("expected trashed occurrence marked cancelled, got %+v err=%v", cancelledOcc, err)
	}
	if !hasWorkspaceChange(h.snapshotChanges(), "calendar_trash", occTrashID, wsync.OpUpsert) {
		t.Fatalf("expected calendar_trash upsert change for cancelled occurrence")
	}
	if _, err := h.store.Queries().GetCalendarDeclineSuppression(ctx, sqlcgen.GetCalendarDeclineSuppressionParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: seriesUID, RecurrenceID: "2027-04-26T10:00:00Z",
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected UID suppression deleted, got err=%v", err)
	}
	if _, err := h.store.Queries().GetCalendarDeclineSuppression(ctx, sqlcgen.GetCalendarDeclineSuppressionParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: "href-only-uid@example.test", RecurrenceID: "",
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected href suppression deleted, got err=%v", err)
	}

	// Case B: Whole-event declined Trash row deleted remotely -> marked cancelled.
	wholeUID := "remote-del-whole@example.test"
	wholeEvt := seedMirroredEvent(t, h, calID, mirrorEventICal(wholeUID, "Declined One-Off", "20270422T100000Z", "20270422T110000Z", "", "NEEDS-ACTION"))
	declineWholeEvent(t, h, wholeEvt)
	h.resetChanges()
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteRemoteEventTx(ctx, q, calendar.DeleteRemoteEventInput{
			WorkspaceID:  wsID,
			CalendarID:   calID,
			DavHref:      "/cal/declined-whole.ics",
			TrashEventID: wholeEvt.ID,
		})
	}); err != nil {
		t.Fatalf("DeleteRemoteEventTx whole trash: %v", err)
	}
	cancelledWhole, err := h.store.Queries().GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
		WorkspaceID: wsID, ID: wholeEvt.ID, CalendarID: sql.NullString{String: calID, Valid: true},
	})
	if err != nil || cancelledWhole.CancelledAt == "" || !hasStatusCancelled(cancelledWhole.Ical) {
		t.Fatalf("expected whole Trash marked cancelled, got %+v err=%v", cancelledWhole, err)
	}
	if !hasWorkspaceChange(h.snapshotChanges(), "calendar_trash", wholeEvt.ID, wsync.OpUpsert) {
		t.Fatalf("expected calendar_trash upsert change for cancelled whole Trash")
	}
}

func TestResolveUploadedEventTargetTx(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calA, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work A", "caldav", "alice@example.test")
	calB, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work B", "caldav", "alice@example.test")

	liveEvt := seedMirroredEvent(t, h, calA, mirrorEventICal("upload-live@example.test", "Live Event", "20270423T100000Z", "20270423T110000Z", "", "ACCEPTED"))
	declinedEvt := seedMirroredEvent(t, h, calA, mirrorEventICal("upload-trash@example.test", "Declined Event", "20270424T100000Z", "20270424T110000Z", "", "NEEDS-ACTION"))
	declineWholeEvent(t, h, declinedEvt)

	var liveTarget, trashTarget, wrongCalTarget, missingTarget calendar.UploadedEventTarget
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		liveTarget, err = h.svc.ResolveUploadedEventTargetTx(ctx, q, wsID, calA, liveEvt.ID)
		if err != nil {
			return err
		}
		trashTarget, err = h.svc.ResolveUploadedEventTargetTx(ctx, q, wsID, calA, declinedEvt.ID)
		if err != nil {
			return err
		}
		wrongCalTarget, err = h.svc.ResolveUploadedEventTargetTx(ctx, q, wsID, calB, liveEvt.ID)
		if err != nil {
			return err
		}
		missingTarget, err = h.svc.ResolveUploadedEventTargetTx(ctx, q, wsID, calA, id.MustNew(id.PrefixEvent))
		return err
	}); err != nil {
		t.Fatalf("ResolveUploadedEventTargetTx: %v", err)
	}

	if liveTarget.EventID != liveEvt.ID || liveTarget.TrashEventID != "" {
		t.Fatalf("live target = %+v, want EventID=%s TrashEventID=''", liveTarget, liveEvt.ID)
	}
	if trashTarget.EventID != "" || trashTarget.TrashEventID != declinedEvt.ID {
		t.Fatalf("trash target = %+v, want EventID='' TrashEventID=%s", trashTarget, declinedEvt.ID)
	}
	if wrongCalTarget != (calendar.UploadedEventTarget{}) {
		t.Fatalf("wrong-calendar target = %+v, want empty", wrongCalTarget)
	}
	if missingTarget != (calendar.UploadedEventTarget{}) {
		t.Fatalf("missing target = %+v, want empty", missingTarget)
	}
}

func TestDisconnectSyncedCalendarTxKeepTrueAndKeepFalse(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calKeep, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Keep Cal", "caldav", "alice@example.test")
	calDrop, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Drop Cal", "caldav", "alice@example.test")
	calOther, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Other Cal", "caldav", "alice@example.test")

	// Seed events, Trash rows, and suppressions on all calendars.
	keepEvt := seedMirroredEvent(t, h, calKeep, mirrorEventICal("keep-live@example.test", "Keep Live", "20270425T100000Z", "20270425T110000Z", "", "ACCEPTED"))
	dropEvt := seedMirroredEvent(t, h, calDrop, mirrorEventICal("drop-live@example.test", "Drop Live", "20270425T120000Z", "20270425T130000Z", "", "ACCEPTED"))
	dropDeclined := seedMirroredEvent(t, h, calDrop, mirrorEventICal("drop-trash@example.test", "Drop Declined", "20270425T140000Z", "20270425T150000Z", "", "NEEDS-ACTION"))
	declineWholeEvent(t, h, dropDeclined)

	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := db.FormatTime(h.clk.Now())
		for _, pair := range []struct{ calID, uid string }{
			{calKeep, "sup-keep@example.test"},
			{calDrop, "sup-drop@example.test"},
			{calOther, "sup-other@example.test"},
		} {
			if err := q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
				WorkspaceID:  wsID,
				CalendarID:   pair.calID,
				Uid:          pair.uid,
				RecurrenceID: "",
				OverrideIcal: "",
				DavHref:      "/cal/" + pair.uid + ".ics",
				SuppressedAt: now,
			}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed suppressions: %v", err)
	}

	// 1. Disconnect with keep == true:
	// - Clears suppressions on calKeep (leaves calOther intact)
	// - Detaches calKeep (sync_connection_id NULL)
	// - Keeps live event and records event + calendar OpUpsert changes
	h.outbox.reset()
	h.resetChanges()
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DisconnectSyncedCalendarTx(ctx, q, wsID, calKeep, true)
	}); err != nil {
		t.Fatalf("DisconnectSyncedCalendarTx(keep=true): %v", err)
	}
	if pushes := h.outbox.snapshotPushes(); len(pushes) != 0 {
		t.Fatalf("expected zero outbox pushes on disconnect(keep=true), got %d", len(pushes))
	}
	if links := h.outbox.snapshotLinks(); len(links) != 0 {
		t.Fatalf("expected zero outbox trash links on disconnect(keep=true), got %d", len(links))
	}
	if _, err := h.store.Queries().GetCalendarDeclineSuppression(ctx, sqlcgen.GetCalendarDeclineSuppressionParams{
		WorkspaceID: wsID, CalendarID: calKeep, Uid: "sup-keep@example.test", RecurrenceID: "",
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected calKeep suppression cleared, got err=%v", err)
	}
	detachedCal, err := h.store.Queries().GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: wsID, ID: calKeep})
	if err != nil {
		t.Fatalf("expected detached calendar to still exist: %v", err)
	}
	if detachedCal.SyncConnectionID.Valid {
		t.Fatalf("expected sync_connection_id NULL after detach, got %q", detachedCal.SyncConnectionID.String)
	}
	if _, err := h.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: keepEvt.ID}); err != nil {
		t.Fatalf("expected keepEvt preserved: %v", err)
	}
	keepChanges := h.snapshotChanges()
	if !hasWorkspaceChange(keepChanges, "event", keepEvt.ID, wsync.OpUpsert) {
		t.Fatalf("expected event upsert change on keep=true")
	}
	if !hasWorkspaceChange(keepChanges, "calendar", calKeep, wsync.OpUpsert) {
		t.Fatalf("expected calendar upsert change on keep=true")
	}

	// 2. Disconnect with keep == false:
	// - Clears suppressions on calDrop (leaves calOther intact)
	// - Deletes live events under OriginProviderMirror() (zero outbox pushes)
	// - Purges calendar_event_trash rows AND records calendar_trash OpDelete
	//   BEFORE deleting the Calendar (no orphaned Trash rows left with calendar_id IS NULL)
	// - Deletes Calendar row and records calendar OpDelete
	h.outbox.reset()
	h.resetChanges()
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DisconnectSyncedCalendarTx(ctx, q, wsID, calDrop, false)
	}); err != nil {
		t.Fatalf("DisconnectSyncedCalendarTx(keep=false): %v", err)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("expected zero outbox calls on disconnect(keep=false), got %d", len(h.outbox.snapshot()))
	}
	if _, err := h.store.Queries().GetCalendarDeclineSuppression(ctx, sqlcgen.GetCalendarDeclineSuppressionParams{
		WorkspaceID: wsID, CalendarID: calDrop, Uid: "sup-drop@example.test", RecurrenceID: "",
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected calDrop suppression cleared, got err=%v", err)
	}
	if _, err := h.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: dropEvt.ID}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected dropEvt deleted, got err=%v", err)
	}
	if _, err := h.store.Queries().GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: wsID, ID: calDrop}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected calDrop deleted, got err=%v", err)
	}
	// Confirm zero Trash rows remain in the workspace (not even orphaned with calendar_id NULL!).
	remainingTrashIDs, err := h.store.Queries().ListCalendarEventTrashIDsInWorkspace(ctx, wsID)
	if err != nil {
		t.Fatalf("list remaining trash IDs: %v", err)
	}
	if len(remainingTrashIDs) != 0 {
		t.Fatalf("expected zero orphaned calendar_event_trash rows after keep=false, got %v", remainingTrashIDs)
	}
	dropChanges := h.snapshotChanges()
	if !hasWorkspaceChange(dropChanges, "calendar_trash", dropDeclined.ID, wsync.OpDelete) {
		t.Fatalf("expected calendar_trash delete change for purged Trash row %s", dropDeclined.ID)
	}
	if !hasWorkspaceChange(dropChanges, "calendar", calDrop, wsync.OpDelete) {
		t.Fatalf("expected calendar delete change for %s", calDrop)
	}
	// Verify calOther's suppression is untouched.
	if _, err := h.store.Queries().GetCalendarDeclineSuppression(ctx, sqlcgen.GetCalendarDeclineSuppressionParams{
		WorkspaceID: wsID, CalendarID: calOther, Uid: "sup-other@example.test", RecurrenceID: "",
	}); err != nil {
		t.Fatalf("expected calOther suppression untouched, got err=%v", err)
	}
}

func hasStatusCancelled(raw string) bool {
	return strings.Contains(strings.ToUpper(calendar.NormalizeRemote(raw)), "STATUS:CANCELLED\r\n")
}

func TestMirrorRemoteEventExpiredUnpurgedTrashAndCancelledSuppressionRules(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work Sync", "caldav", "alice@example.test")

	// 1. Expired-but-unpurged Trash rows (>30 days old, before maintenance purge
	// runs) must stay hidden without resurrecting during inbound resync for both
	// whole-event and recurring-occurrence declines.
	oldWholeUID := "expired-whole@example.test"
	oldWhole := seedMirroredEvent(t, h, calID, mirrorEventICal(oldWholeUID, "Old Whole", "20270415T100000Z", "20270415T110000Z", "", "NEEDS-ACTION"))
	declineWholeEvent(t, h, oldWhole)

	oldSeriesUID := "expired-series@example.test"
	oldSeries := seedMirroredEvent(t, h, calID, mirrorSeriesICal(oldSeriesUID, "Old Series", "ACCEPTED"))
	apr19 := "2027-04-19T10:00:00Z"
	oldSeries = declineOccurrenceEvent(t, h, oldSeries, apr19)

	expiredAt := db.FormatTime(h.clk.Now().UTC().Add(-31 * 24 * time.Hour))
	if _, err := h.store.Writer().ExecContext(ctx, `UPDATE calendar_event_trash SET deleted_at = ?`, expiredAt); err != nil {
		t.Fatalf("backdate trash rows: %v", err)
	}

	var wholeRes, seriesRes calendar.MirrorRemoteEventResult
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		wholeRes, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:    wsID,
			CalendarID:     calID,
			AccountAddress: "alice@example.test",
			DavHref:        "/cal/old-whole.ics",
			RawICal:        mirrorEventICal(oldWholeUID, "Old Whole (Edited)", "20270415T100000Z", "20270415T110000Z", "", "DECLINED"),
		})
		if err != nil {
			return err
		}
		seriesRes, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:     wsID,
			CalendarID:      calID,
			AccountAddress:  "alice@example.test",
			DavHref:         "/cal/old-series.ics",
			RawICal:         mirrorSeriesICal(oldSeriesUID, "Old Series (Edited)", "ACCEPTED", mirrorOccurrenceVEvent(oldSeriesUID, "20270419T100000Z", "20270419T100000Z", "20270419T110000Z", "Old Series (Edited)", "", "DECLINED")),
			PreviousEventID: oldSeries.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror expired-but-unpurged rows: %v", err)
	}
	if wholeRes.Kind != calendar.RemoteEventMirrorTrashed || wholeRes.TrashEventID != oldWhole.ID {
		t.Fatalf("expired-but-unpurged whole Trash resurrected: %+v", wholeRes)
	}
	if _, err := h.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: wsID, ID: oldWhole.ID}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expired-but-unpurged whole event must stay absent from live table, got err=%v", err)
	}
	if seriesRes.Kind != calendar.RemoteEventMirrorLive || !strings.Contains(seriesRes.Event.Ical, "20270419T100000Z") || !strings.Contains(seriesRes.Event.Ical, "EXDATE") {
		t.Fatalf("expired-but-unpurged Apr 19 must stay hidden via EXDATE, got %+v\n%s", seriesRes.Kind, seriesRes.Event.Ical)
	}

	// 2. Organizer cancellation suppression rules:
	// - Purging a non-cancelled Trash row creates a suppression marker.
	// - Incoming remote STATUS:CANCELLED override deletes that suppression marker.
	// - Incoming remote EXDATE marks the trashed occurrence cancelled.
	// - Purging an organizer-cancelled Trash row creates ZERO suppression markers.
	// - Subsequent outbound edit does NOT re-inject either cancelled occurrence.
	cancelUID := "cancel-suppression@example.test"
	cancelSeries := seedMirroredEvent(t, h, calID, mirrorSeriesICal(cancelUID, "Cancel Series", "ACCEPTED"))
	apr26 := "2027-04-26T10:00:00Z"
	may03 := "2027-05-03T10:00:00Z"
	cancelSeries = declineOccurrenceEvent(t, h, cancelSeries, apr19)
	cancelSeries = declineOccurrenceEvent(t, h, cancelSeries, apr26)

	trashedRows, err := h.store.Queries().ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
		WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true}, Uid: cancelUID,
	})
	if err != nil || len(trashedRows) != 2 {
		t.Fatalf("expected 2 trashed occurrences, got %d err=%v", len(trashedRows), err)
	}
	var apr19TrashID, apr26TrashID string
	for _, r := range trashedRows {
		switch calendar.NormalizeRecurrenceID(r.RecurrenceID) {
		case apr19:
			apr19TrashID = r.ID
		case apr26:
			apr26TrashID = r.ID
		}
	}
	// Permanently delete non-cancelled Apr 26 -> creates 1 suppression marker.
	if err := h.svc.PermanentDeleteTrashEvent(ctx, h.principal, apr26TrashID); err != nil {
		t.Fatalf("purge Apr 26: %v", err)
	}
	sups, err := h.store.Queries().ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: cancelUID,
	})
	if err != nil || len(sups) != 1 {
		t.Fatalf("expected 1 suppression after purging non-cancelled Apr 26, got %d err=%v", len(sups), err)
	}

	// Organizer cancels Apr 19 via EXDATE and Apr 26 via STATUS:CANCELLED override.
	remoteCancelled := strings.Replace(
		mirrorSeriesICal(cancelUID, "Cancel Series", "ACCEPTED",
			mirrorOccurrenceVEvent(cancelUID, "20270426T100000Z", "20270426T100000Z", "20270426T110000Z", "Cancel Series", "CANCELLED", "DECLINED"),
		),
		"RRULE:FREQ=WEEKLY;COUNT=4\r\n",
		"RRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20270419T100000Z\r\n",
		1,
	)
	var mirroredCancel calendar.MirrorRemoteEventResult
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		mirroredCancel, err = h.svc.MirrorRemoteEventTx(ctx, q, calendar.MirrorRemoteEventInput{
			WorkspaceID:     wsID,
			CalendarID:      calID,
			AccountAddress:  "alice@example.test",
			DavHref:         "/cal/cancel-series.ics",
			RawICal:         remoteCancelled,
			PreviousEventID: cancelSeries.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("mirror cancelled occurrences: %v", err)
	}

	// STATUS:CANCELLED on Apr 26 must delete its suppression marker.
	sups, err = h.store.Queries().ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: cancelUID,
	})
	if err != nil || len(sups) != 0 {
		t.Fatalf("STATUS:CANCELLED did not clear Apr 26 suppression marker: got %d err=%v", len(sups), err)
	}
	// EXDATE on Apr 19 must mark its Trash row cancelled; purging it must NOT
	// create a suppression marker.
	apr19Row, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: apr19TrashID,
	})
	if err != nil || apr19Row.CancelledAt == "" {
		t.Fatalf("expected Apr 19 Trash marked cancelled, got %+v err=%v", apr19Row, err)
	}
	if err := h.svc.PermanentDeleteTrashEvent(ctx, h.principal, apr19TrashID); err != nil {
		t.Fatalf("purge cancelled Apr 19: %v", err)
	}
	sups, err = h.store.Queries().ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
		WorkspaceID: wsID, CalendarID: calID, Uid: cancelUID,
	})
	if err != nil || len(sups) != 0 {
		t.Fatalf("purging cancelled Trash row created suppression marker: got %d err=%v", len(sups), err)
	}

	// Answering May 03 tentative must NOT re-inject cancelled Apr 19 or drop
	// organizer's EXDATE / STATUS:CANCELLED.
	h.outbox.reset()
	if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), mirroredCancel.Event.ID,
		calendar.CollectionETag(mirroredCancel.Event.ID, mirroredCancel.Event.Version), calendar.ParticipationTentative,
		calendar.EventScope{Scope: "occurrence", RecurrenceID: may03}, calendar.RespondEventOptions{},
	); err != nil {
		t.Fatalf("respond tentative May 03: %v", err)
	}
	pushes := h.outbox.snapshotPushes()
	if len(pushes) != 1 {
		t.Fatalf("expected 1 push after May 03 response, got %d", len(pushes))
	}
	if strings.Contains(pushes[0].Ical, "RECURRENCE-ID:20270419T100000Z") {
		t.Fatalf("cancelled Apr 19 was re-injected into outbound payload:\n%s", pushes[0].Ical)
	}
	if !strings.Contains(pushes[0].Ical, "EXDATE:20270419T100000Z") || !strings.Contains(pushes[0].Ical, "STATUS:CANCELLED") || !strings.Contains(pushes[0].Ical, "RECURRENCE-ID:20270503T100000Z") {
		t.Fatalf("outbound payload missing expected EXDATE/STATUS:CANCELLED/May 03:\n%s", pushes[0].Ical)
	}
}
