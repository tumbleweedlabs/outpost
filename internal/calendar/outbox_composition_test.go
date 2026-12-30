package calendar_test

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func seedSyncedCalendarForOutboxTest(t *testing.T, h *testHarness, name, kind, accountEmail string) (calID, connID, colID string) {
	t.Helper()
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	connID = id.MustNew(id.PrefixSyncConnection)
	colID = id.MustNew(id.PrefixSyncCollection)
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		cal, err := h.svc.CreateCalendarTx(ctx, q, wsID, name, "#3b82f6")
		if err != nil {
			return err
		}
		calID = cal.ID
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: connID, WorkspaceID: wsID, Kind: kind,
		}); err != nil {
			return err
		}
		if err := q.CreateDAVConnection(ctx, sqlcgen.CreateDAVConnectionParams{
			ConnectionID:     connID,
			Provider:         kind,
			AccountLabel:     accountEmail,
			ServerUrl:        "https://dav.example.test",
			Origin:           "https://dav.example.test",
			AuthKind:         "password",
			CredentialCipher: "enc",
		}); err != nil {
			return err
		}
		if _, err := q.LinkDAVCalendar(ctx, sqlcgen.LinkDAVCalendarParams{
			WorkspaceID:  wsID,
			ID:           calID,
			Color:        cal.Color,
			ReadOnly:     false,
			ConnectionID: sql.NullString{String: connID, Valid: true},
		}); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatalf("seed synced calendar %s: %v", name, err)
	}
	if _, err := h.store.Writer().ExecContext(ctx, `
		INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, calendar_id)
		VALUES (?, ?, ?, 'calendar', ?, ?, '#3b82f6', 1, ?)`,
		colID, connID, wsID, "/cal/"+calID+"/", name, calID,
	); err != nil {
		t.Fatalf("seed dav_collections: %v", err)
	}
	return calID, connID, colID
}

func seedMirroredEvent(t *testing.T, h *testHarness, calID, rawICal string) sqlcgen.CalendarEvent {
	t.Helper()
	var row sqlcgen.CalendarEvent
	err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(rawICal)
		if err != nil {
			return err
		}
		row, err = h.svc.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), h.principal.WorkspaceID, calID, id.MustNew(id.PrefixEvent), "", payload)
		return err
	})
	if err != nil {
		t.Fatalf("seed mirrored event: %v", err)
	}
	return row
}

func TestOutboxLocalCalendarGatingSkipsCompositionAndStateReads(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	localCal := h.createCalendar(t, "Local Only", false, false)

	// Seed a stray suppression row matching the UID we are about to write to
	// prove local Calendar writes never consult suppression tables or recompose.
	strayOverride := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:local-gate-1@example.test",
		"RECURRENCE-ID:20270412T100000Z",
		"DTSTAMP:20270401T000000Z",
		"DTSTART:20270412T100000Z",
		"DTEND:20270412T110000Z",
		"SUMMARY:Stray Declined Override",
		"ORGANIZER:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=DECLINED:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
			WorkspaceID:  wsID,
			CalendarID:   localCal.ID,
			Uid:          "local-gate-1@example.test",
			RecurrenceID: "2027-04-12T10:00:00Z",
			DavHref:      "",
			OverrideIcal: strayOverride,
			SuppressedAt: db.FormatTime(h.clk.Now()),
		})
	}); err != nil {
		t.Fatalf("seed stray suppression: %v", err)
	}

	raw := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:local-gate-1@example.test",
		"DTSTAMP:20270401T000000Z",
		"DTSTART:20270405T100000Z",
		"DTEND:20270405T110000Z",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"EXDATE:20270412T100000Z",
		"SUMMARY:Local Invite-Like Series",
		"ORGANIZER:mailto:boss@example.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	// 1. Import into local Calendar (OriginImport pushes to outbox, but must
	// skip recomposition and EventOutboxStateTx reads).
	h.outbox.reset()
	var imported sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(raw)
		if err != nil {
			return err
		}
		imported, err = h.svc.InsertEventTx(ctx, q, calendar.OriginImport(), wsID, localCal.ID, id.MustNew(id.PrefixEvent), "", payload)
		return err
	}); err != nil {
		t.Fatalf("import local event: %v", err)
	}
	if reads := h.outbox.snapshotStateReads(); len(reads) != 0 {
		t.Fatalf("local import must skip EventOutboxStateTx reads, got %+v", reads)
	}
	pushes := h.outbox.snapshotPushes()
	if len(pushes) != 1 || pushes[0].Op != calendar.EventPushPut || !pushes[0].Notify {
		t.Fatalf("local import push = %+v", pushes)
	}
	if strings.Contains(pushes[0].Ical, "Stray Declined Override") || !strings.Contains(pushes[0].Ical, "EXDATE:20270412T100000Z") {
		t.Fatalf("local import unexpectedly recomposed synced suppression:\n%s", pushes[0].Ical)
	}

	// 2. Edit local event via both ReplaceEventTx and non-Tx EditEventWithLink ->
	// skips recomposition and EventOutboxStateTx reads (including post-write badge lookup).
	h.outbox.reset()
	updatedSummary := "Local Renamed"
	patched, err := calendar.Patch(imported.Ical, calendar.Fields{Summary: &updatedSummary}, true)
	if err != nil {
		t.Fatalf("patch: %v", err)
	}
	var edited sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		edited, err = h.svc.ReplaceEventTx(ctx, q, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), imported, localCal.ID, patched)
		return err
	}); err != nil {
		t.Fatalf("replace local event: %v", err)
	}
	if reads := h.outbox.snapshotStateReads(); len(reads) != 0 {
		t.Fatalf("local ReplaceEventTx must skip EventOutboxStateTx reads, got %+v", reads)
	}
	pushes = h.outbox.snapshotPushes()
	if len(pushes) != 1 || pushes[0].Op != calendar.EventPushPut || strings.Contains(pushes[0].Ical, "Stray Declined Override") {
		t.Fatalf("local edit push = %+v", pushes)
	}

	h.outbox.reset()
	renamedAgain := "Local Renamed via EditEventWithLink"
	editedDetail, err := h.svc.EditEventWithLink(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
		edited.ID, calendar.CollectionETag(edited.ID, edited.Version),
		calendar.EventScope{Scope: "series"}, calendar.Fields{Summary: &renamedAgain}, nil, calendar.LinkedEmailPatch{},
	)
	if err != nil {
		t.Fatalf("EditEventWithLink local event: %v", err)
	}
	if reads := h.outbox.snapshotStateReads(); len(reads) != 0 {
		t.Fatalf("local EditEventWithLink must skip EventOutboxStateTx reads, got %+v", reads)
	}
	edited = editedDetail.Row

	// 3. Delete and restore local event via non-Tx DeleteEvent + RestoreTrashEvent ->
	// zero EventOutboxStateTx reads and plain delete keeps Notify: true.
	h.outbox.reset()
	if err := h.svc.DeleteEvent(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
		edited.ID, calendar.CollectionETag(edited.ID, edited.Version), calendar.EventScope{Scope: "series"},
	); err != nil {
		t.Fatalf("DeleteEvent local event: %v", err)
	}
	if reads := h.outbox.snapshotStateReads(); len(reads) != 0 {
		t.Fatalf("local DeleteEvent must skip EventOutboxStateTx reads, got %+v", reads)
	}
	pushes = h.outbox.snapshotPushes()
	if len(pushes) != 1 || pushes[0].Op != calendar.EventPushDelete || !pushes[0].Notify {
		t.Fatalf("local delete push = %+v, want delete with Notify=true", pushes)
	}
	h.outbox.reset()
	if _, err := h.svc.RestoreTrashEvent(ctx, h.principal, edited.ID); err != nil {
		t.Fatalf("RestoreTrashEvent local event: %v", err)
	}
	if reads := h.outbox.snapshotStateReads(); len(reads) != 0 {
		t.Fatalf("local RestoreTrashEvent must skip EventOutboxStateTx reads, got %+v", reads)
	}
}

func TestOutboxSyncedRecompositionFromTrashExpiredTrashAndSuppression(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work CalDAV", "caldav", "alice@synced.test")

	// Series with 4 weekly occurrences (Apr 5, 12, 19, 26) and an unrelated
	// organizer EXDATE on Apr 26 that recomposition MUST preserve.
	raw := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:recompose-series@example.test",
		"DTSTAMP:20270401T000000Z",
		"SEQUENCE:0",
		"DTSTART:20270405T100000Z",
		"DTEND:20270405T110000Z",
		"RRULE:FREQ=WEEKLY;COUNT=4",
		"EXDATE:20270426T100000Z",
		"SUMMARY:Weekly Sync",
		"ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@synced.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	row := seedMirroredEvent(t, h, calID, raw)
	h.outbox.reset()

	// 1. Decline Apr 12 quietly with comment -> live series hides Apr 12 via
	// EXDATE, while outbound push recomposes Apr 12 as declined override with
	// wire COMMENT;X-OUTPOST-RSVP=1:Dentist and structured OccurrenceRSVP.
	const apr12 = "2027-04-12T10:00:00Z"
	const apr19 = "2027-04-19T10:00:00Z"
	detail, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID,
		calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
		calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
		calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Dentist"}},
	)
	if err != nil {
		t.Fatalf("decline Apr 12: %v", err)
	}
	if !strings.Contains(detail.Row.Ical, "20270412T100000Z") {
		t.Fatalf("expected live series to hide Apr 12 via EXDATE:\n%s", detail.Row.Ical)
	}
	pushes := h.outbox.snapshotPushes()
	if len(pushes) != 1 {
		t.Fatalf("expected 1 push, got %d", len(pushes))
	}
	p := pushes[0]
	if p.Op != calendar.EventPushPut || !p.IsDecline || p.Notify || p.Comment != "Dentist" || p.RecurrenceID != apr12 || p.LinkTrashEventID != "" {
		t.Fatalf("unexpected Apr 12 push metadata: %+v", p)
	}
	if len(p.OccurrenceRSVP) != 1 || p.OccurrenceRSVP[apr12] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Dentist"}) {
		t.Fatalf("OccurrenceRSVP = %+v", p.OccurrenceRSVP)
	}
	if strings.Contains(p.Ical, "EXDATE:20270412T100000Z") || strings.Contains(p.Ical, "20270412T100000Z,") {
		t.Fatalf("outbound wire payload must not keep local hide EXDATE for Apr 12:\n%s", p.Ical)
	}
	if !strings.Contains(p.Ical, "20270426T100000Z") {
		t.Fatalf("outbound wire payload must preserve unrelated organizer EXDATE for Apr 26:\n%s", p.Ical)
	}
	if !strings.Contains(p.Ical, "RECURRENCE-ID:20270412T100000Z") || calendar.ParticipationForOccurrence(p.Ical, "alice@synced.test", apr12) != calendar.ParticipationDeclined {
		t.Fatalf("outbound wire payload missing declined Apr 12 override:\n%s", p.Ical)
	}
	if !strings.Contains(p.Ical, "COMMENT;X-OUTPOST-RSVP=1:Dentist") {
		t.Fatalf("outbound wire payload missing RSVP comment:\n%s", p.Ical)
	}
	if strings.Contains(p.Ical, "X-OUTPOST-RSVP-NOTIFY") {
		t.Fatalf("outbound wire payload must never emit X-OUTPOST-RSVP-NOTIFY:\n%s", p.Ical)
	}

	// 2. Age Apr 12's partial Trash row past 30 days (>30-day expired-but-
	// unpurged Trash row), AND hide Apr 19 via post-purge suppression.
	oldDeletedAt := db.FormatTime(h.clk.Now().Add(-45 * 24 * time.Hour))
	if _, err := h.store.Writer().ExecContext(ctx, `UPDATE calendar_event_trash SET deleted_at = ? WHERE id = ?`, oldDeletedAt, detail.TrashID); err != nil {
		t.Fatalf("age partial trash row: %v", err)
	}
	// Decline Apr 19 and move it into post-purge suppression by removing its
	// Trash row and inserting the suppression marker directly.
	apr19Detail, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), detail.Row.ID,
		calendar.CollectionETag(detail.Row.ID, detail.Row.Version), calendar.ParticipationDeclined,
		calendar.EventScope{Scope: "occurrence", RecurrenceID: apr19},
		calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}},
	)
	if err != nil {
		t.Fatalf("decline Apr 19: %v", err)
	}
	apr19Override := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:recompose-series@example.test",
		"RECURRENCE-ID:20270419T100000Z",
		"DTSTAMP:20270401T000000Z",
		"DTSTART:20270419T100000Z",
		"DTEND:20270419T110000Z",
		"SUMMARY:Weekly Sync",
		"ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=DECLINED:mailto:alice@synced.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{WorkspaceID: wsID, ID: apr19Detail.TrashID}); err != nil {
			return err
		}
		return q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
			WorkspaceID:  wsID,
			CalendarID:   calID,
			Uid:          "recompose-series@example.test",
			RecurrenceID: apr19,
			DavHref:      "/cal/" + calID + "/recompose.ics",
			OverrideIcal: apr19Override,
			SuppressedAt: db.FormatTime(h.clk.Now()),
		})
	}); err != nil {
		t.Fatalf("convert Apr 19 to suppression: %v", err)
	}

	// 3. Edit the series with no queued decline pending -> outbound PUT must
	// recompose BOTH the >30-day expired-but-unpurged Trash row (Apr 12) AND
	// the post-purge suppression override (Apr 19), while preserving Apr 26's
	// unrelated organizer EXDATE and emitting empty OccurrenceRSVP.
	h.outbox.reset()
	h.outbox.clearStates()
	newSummary := "Weekly Sync Updated"
	if _, err := h.svc.EditEvent(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
		apr19Detail.Row.ID, calendar.CollectionETag(apr19Detail.Row.ID, apr19Detail.Row.Version),
		calendar.EventScope{Scope: "series"}, calendar.Fields{Summary: &newSummary}, nil,
	); err != nil {
		t.Fatalf("edit series: %v", err)
	}
	pushes = h.outbox.snapshotPushes()
	if len(pushes) != 1 {
		t.Fatalf("expected 1 push after edit, got %d", len(pushes))
	}
	editPush := pushes[0]
	if editPush.Op != calendar.EventPushPut || editPush.IsDecline || !editPush.Notify || len(editPush.OccurrenceRSVP) != 0 {
		t.Fatalf("unexpected edit push metadata: %+v", editPush)
	}
	for _, rid := range []string{apr12, apr19} {
		if calendar.ParticipationForOccurrence(editPush.Ical, "alice@synced.test", rid) != calendar.ParticipationDeclined {
			t.Fatalf("expected recomposed declined override for %s:\n%s", rid, editPush.Ical)
		}
	}
	if !strings.Contains(editPush.Ical, "EXDATE:20270426T100000Z") {
		t.Fatalf("expected unrelated organizer EXDATE preserved:\n%s", editPush.Ical)
	}
}

func TestOutboxMasterlessSeriesDeclineRecomposeAndRestore(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@synced.test")
	const rid1 = "2027-05-03T09:00:00Z"
	const rid2 = "2027-05-10T09:00:00Z"
	masterlessRaw := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:masterless-outbox@example.test",
		"RECURRENCE-ID:20270503T090000Z",
		"DTSTAMP:20270401T000000Z",
		"SEQUENCE:0",
		"DTSTART:20270503T090000Z",
		"DTEND:20270503T100000Z",
		"SUMMARY:Session 1",
		"ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@synced.test",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:masterless-outbox@example.test",
		"RECURRENCE-ID:20270510T090000Z",
		"DTSTAMP:20270401T000000Z",
		"SEQUENCE:0",
		"DTSTART:20270510T090000Z",
		"DTEND:20270510T100000Z",
		"SUMMARY:Session 2",
		"ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@synced.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	row := seedMirroredEvent(t, h, calID, masterlessRaw)
	h.outbox.reset()

	detail, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID,
		calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
		calendar.EventScope{Scope: "occurrence", RecurrenceID: rid1},
		calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Conflict 1"}},
	)
	if err != nil {
		t.Fatalf("decline masterless session 1: %v", err)
	}
	if strings.Contains(detail.Row.Ical, "20270503T090000Z") {
		t.Fatalf("live masterless row should hide declined session 1:\n%s", detail.Row.Ical)
	}
	pushes := h.outbox.snapshotPushes()
	if len(pushes) != 1 {
		t.Fatalf("expected 1 push, got %d", len(pushes))
	}
	p := pushes[0]
	if !p.IsDecline || !p.Notify || p.RecurrenceID != rid1 || p.OccurrenceRSVP[rid1] != (calendar.OccurrenceRSVPIntent{Notify: true, Comment: "Conflict 1"}) {
		t.Fatalf("unexpected masterless decline push: %+v", p)
	}
	if calendar.ParticipationForOccurrence(p.Ical, "alice@synced.test", rid1) != calendar.ParticipationDeclined {
		t.Fatalf("masterless wire payload missing declined session 1:\n%s", p.Ical)
	}
	if calendar.ParticipationForOccurrence(p.Ical, "alice@synced.test", rid2) != calendar.ParticipationNeedsAction {
		t.Fatalf("masterless wire payload lost live session 2:\n%s", p.Ical)
	}
	if !strings.Contains(p.Ical, "COMMENT;X-OUTPOST-RSVP=1:Conflict 1") {
		t.Fatalf("masterless wire payload missing RSVP comment:\n%s", p.Ical)
	}

	// Subsequent non-decline edit on live session 2 still recomposes hidden
	// session 1 back into outbound payload.
	h.outbox.reset()
	h.outbox.clearStates()
	newTitle := "Session 2 Renamed"
	if _, err := h.svc.EditEvent(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
		detail.Row.ID, calendar.CollectionETag(detail.Row.ID, detail.Row.Version),
		calendar.EventScope{Scope: "occurrence", RecurrenceID: rid2}, calendar.Fields{Summary: &newTitle}, nil,
	); err != nil {
		t.Fatalf("edit masterless session 2: %v", err)
	}
	pushes = h.outbox.snapshotPushes()
	if len(pushes) != 1 || calendar.ParticipationForOccurrence(pushes[0].Ical, "alice@synced.test", rid1) != calendar.ParticipationDeclined {
		t.Fatalf("masterless edit push must recompose hidden session 1:\n%+v", pushes)
	}

	// Restore session 1 from partial Trash -> re-attaches to the original series
	// with zero push queued and keeps both rid1 and rid2 present and live.
	h.outbox.reset()
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, detail.TrashID)
	if err != nil {
		t.Fatalf("restore masterless session 1: %v", err)
	}
	if len(h.outbox.snapshot()) != 0 {
		t.Fatalf("partial synced declined restore must queue zero outbox calls, got %+v", h.outbox.snapshot())
	}
	if restored.Row.ID != detail.Row.ID {
		t.Fatalf("restored masterless row ID = %q, want original series ID %q", restored.Row.ID, detail.Row.ID)
	}
	if calendar.ParticipationForOccurrence(restored.Row.Ical, "alice@synced.test", rid1) != calendar.ParticipationDeclined {
		t.Fatalf("restored masterless row missing session 1:\n%s", restored.Row.Ical)
	}
	if calendar.ParticipationForOccurrence(restored.Row.Ical, "alice@synced.test", rid2) != calendar.ParticipationNeedsAction ||
		!strings.Contains(restored.Row.Ical, "RECURRENCE-ID:20270510T090000Z") {
		t.Fatalf("restored masterless row missing session 2:\n%s", restored.Row.Ical)
	}
	occPage, err := h.svc.ListOccurrences(ctx, h.principal.WorkspaceID, "2027-05-01", "2027-05-20", "UTC", "", 20)
	if err != nil {
		t.Fatalf("ListOccurrences after masterless restore: %v", err)
	}
	gotLive := map[string]bool{}
	for _, item := range occPage.Items {
		if item.ID == detail.Row.ID {
			gotLive[item.RecurrenceID] = true
		}
	}
	if !gotLive[rid1] || !gotLive[rid2] || len(gotLive) != 2 {
		t.Fatalf("expected both %s and %s live on %s after restore, got %+v", rid1, rid2, detail.Row.ID, occPage.Items)
	}
}

func TestOutboxWholeEventAndNonTrashDeclinesEmitEmptyOccurrenceRSVP(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Google", "google", "alice@synced.test")

	t.Run("whole-event decline-to-Trash emits empty OccurrenceRSVP and LinkTrashEventID", func(t *testing.T) {
		raw := strings.Join([]string{
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Test//EN",
			"BEGIN:VEVENT",
			"UID:whole-decline-rsvp@example.test",
			"DTSTAMP:20270401T000000Z",
			"SEQUENCE:0",
			"DTSTART:20270415T140000Z",
			"DTEND:20270415T150000Z",
			"SUMMARY:All Hands",
			"ORGANIZER:mailto:boss@synced.test",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@synced.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		}, "\r\n")
		row := seedMirroredEvent(t, h, calID, raw)
		h.outbox.reset()

		_, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID,
			calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "OOO"}},
		)
		if err != nil {
			t.Fatalf("whole-event decline: %v", err)
		}
		pushes := h.outbox.snapshotPushes()
		if len(pushes) != 1 {
			t.Fatalf("expected 1 push, got %d", len(pushes))
		}
		p := pushes[0]
		if p.Op != calendar.EventPushPut || !p.IsDecline || !p.Notify || p.Comment != "OOO" || p.RecurrenceID != "" || p.LinkTrashEventID != row.ID {
			t.Fatalf("unexpected whole-event decline push: %+v", p)
		}
		if len(p.OccurrenceRSVP) != 0 {
			t.Fatalf("whole-event decline must emit empty OccurrenceRSVP, got %+v", p.OccurrenceRSVP)
		}
		if !strings.Contains(p.Ical, "COMMENT;X-OUTPOST-RSVP=1:OOO") {
			t.Fatalf("whole-event decline push missing master RSVP comment:\n%s", p.Ical)
		}
	})

	t.Run("non-Trash declines emit IsDecline=false and empty OccurrenceRSVP", func(t *testing.T) {
		// Synced account is BOTH ORGANIZER and ATTENDEE -> not a Received Invitation,
		// so declining stays live (ToTrash: false, IsDecline: false).
		selfOrgRaw := strings.Join([]string{
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Test//EN",
			"BEGIN:VEVENT",
			"UID:self-org-decline@example.test",
			"DTSTAMP:20270401T000000Z",
			"SEQUENCE:0",
			"DTSTART:20270405T100000Z",
			"DTEND:20270405T110000Z",
			"RRULE:FREQ=WEEKLY;COUNT=3",
			"SUMMARY:Self-Organized Standup",
			"ORGANIZER:mailto:alice@synced.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@synced.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@synced.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		}, "\r\n")
		row := seedMirroredEvent(t, h, calID, selfOrgRaw)
		h.outbox.reset()

		const apr12 = "2027-04-12T10:00:00Z"
		occDetail, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID,
			calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Skipping"}},
		)
		if err != nil {
			t.Fatalf("non-trash occurrence decline: %v", err)
		}
		pushes := h.outbox.snapshotPushes()
		if len(pushes) != 1 {
			t.Fatalf("expected 1 push, got %d", len(pushes))
		}
		p := pushes[0]
		if p.Op != calendar.EventPushPut || p.IsDecline || p.Notify || p.Comment != "Skipping" || p.RecurrenceID != apr12 || p.LinkTrashEventID != "" {
			t.Fatalf("unexpected non-trash occurrence decline push: %+v", p)
		}
		if len(p.OccurrenceRSVP) != 0 {
			t.Fatalf("non-trash occurrence decline must emit empty OccurrenceRSVP, got %+v", p.OccurrenceRSVP)
		}
		if !strings.Contains(p.Ical, "COMMENT;X-OUTPOST-RSVP=1:Skipping") {
			t.Fatalf("non-trash occurrence decline missing RSVP comment:\n%s", p.Ical)
		}

		// Whole-series non-Trash decline via DeleteEventWithOptions with Decline.
		h.outbox.reset()
		if _, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
			occDetail.Row.ID, calendar.CollectionETag(occDetail.Row.ID, occDetail.Row.Version),
			calendar.EventScope{Scope: "series"}, calendar.EventFollowActionKeep,
			calendar.DeleteEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Cancelling my slot"}},
		); err != nil {
			t.Fatalf("non-trash series decline via delete: %v", err)
		}
		pushes = h.outbox.snapshotPushes()
		if len(pushes) != 1 {
			t.Fatalf("expected 1 push, got %d", len(pushes))
		}
		p = pushes[0]
		if p.Op != calendar.EventPushPut || p.IsDecline || p.Notify || p.Comment != "Cancelling my slot" || p.RecurrenceID != "" || len(p.OccurrenceRSVP) != 0 {
			t.Fatalf("unexpected non-trash series decline push: %+v", p)
		}
	})
}

func TestOutboxMultiOccurrenceDeclineMergingAndNonDeclineEditPreservation(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	h.outbox.autoTrackPending = true
	ctx := t.Context()

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@synced.test")
	const apr12 = "2027-04-12T10:00:00Z"
	const apr19 = "2027-04-19T10:00:00Z"
	const apr26 = "2027-04-26T10:00:00Z"

	makeSeries := func(uid string) sqlcgen.CalendarEvent {
		raw := strings.Join([]string{
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Test//EN",
			"BEGIN:VEVENT",
			"UID:" + uid,
			"DTSTAMP:20270401T000000Z",
			"SEQUENCE:0",
			"DTSTART:20270405T100000Z",
			"DTEND:20270405T110000Z",
			"RRULE:FREQ=WEEKLY;COUNT=4",
			"SUMMARY:Weekly Planning",
			"ORGANIZER:mailto:boss@synced.test",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@synced.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		}, "\r\n")
		return seedMirroredEvent(t, h, calID, raw)
	}

	t.Run("co-queued loud then quiet declines preserve independent entries and never downgrade CalDAV notify", func(t *testing.T) {
		row := makeSeries("merge-loud-quiet@example.test")
		h.outbox.reset()
		h.outbox.clearStates()

		d1, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID,
			calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Flight"}},
		)
		if err != nil {
			t.Fatalf("decline Apr 12: %v", err)
		}

		h.outbox.reset()
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), d1.Row.ID,
			calendar.CollectionETag(d1.Row.ID, d1.Row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr19},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Conflict"}},
		); err != nil {
			t.Fatalf("decline Apr 19: %v", err)
		}
		pushes := h.outbox.snapshotPushes()
		if len(pushes) != 1 {
			t.Fatalf("expected 1 merged push, got %d", len(pushes))
		}
		p := pushes[0]
		if !p.IsDecline || !p.Notify || p.RecurrenceID != apr19 || p.Comment != "Conflict" {
			t.Fatalf("merged decline push must keep Notify=true from earlier Apr 12: %+v", p)
		}
		if len(p.OccurrenceRSVP) != 2 ||
			p.OccurrenceRSVP[apr12] != (calendar.OccurrenceRSVPIntent{Notify: true, Comment: "Flight"}) ||
			p.OccurrenceRSVP[apr19] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Conflict"}) {
			t.Fatalf("merged OccurrenceRSVP = %+v", p.OccurrenceRSVP)
		}
		if testOverrideRSVPComment(p.Ical, apr12) != "Flight" || testOverrideRSVPComment(p.Ical, apr19) != "Conflict" {
			t.Fatalf("merged wire payload missing independent RSVP comments:\n%s", p.Ical)
		}
	})

	t.Run("non-decline edit preserves queued quiet decline and restore+accept drops metadata", func(t *testing.T) {
		row := makeSeries("merge-nondecline-edit@example.test")
		h.outbox.reset()
		h.outbox.clearStates()

		d1, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID,
			calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Quiet reason"}},
		)
		if err != nil {
			t.Fatalf("decline Apr 12 quietly: %v", err)
		}

		// Mark Apr 26 tentative while Apr 12 quiet decline is still queued.
		h.outbox.reset()
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), d1.Row.ID,
			calendar.CollectionETag(d1.Row.ID, d1.Row.Version), calendar.ParticipationTentative,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr26},
			calendar.RespondEventOptions{},
		); err != nil {
			t.Fatalf("tentative Apr 26: %v", err)
		}
		pushes := h.outbox.snapshotPushes()
		if len(pushes) != 1 {
			t.Fatalf("expected 1 merged push, got %d", len(pushes))
		}
		p := pushes[0]
		if p.IsDecline || p.Notify || p.Comment != "Quiet reason" || p.RecurrenceID != apr12 {
			t.Fatalf("non-decline edit over quiet decline must clear IsDecline while preserving quiet decline metadata: %+v", p)
		}
		if len(p.OccurrenceRSVP) != 1 || p.OccurrenceRSVP[apr12] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Quiet reason"}) {
			t.Fatalf("OccurrenceRSVP after non-decline edit = %+v", p.OccurrenceRSVP)
		}
		if testOverrideRSVPComment(p.Ical, apr12) != "Quiet reason" {
			t.Fatalf("wire payload dropped Apr 12 RSVP comment:\n%s", p.Ical)
		}

		// Restore Apr 12 from Trash (zero push), then accept Apr 12 -> must
		// drop all stale decline metadata.
		restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, d1.TrashID)
		if err != nil {
			t.Fatalf("restore Apr 12: %v", err)
		}
		h.outbox.reset()
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), restored.Row.ID,
			calendar.CollectionETag(restored.Row.ID, restored.Row.Version), calendar.ParticipationAccepted,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{},
		); err != nil {
			t.Fatalf("accept restored Apr 12: %v", err)
		}
		pushes = h.outbox.snapshotPushes()
		if len(pushes) != 1 {
			t.Fatalf("expected 1 push after accept, got %d", len(pushes))
		}
		p = pushes[0]
		if p.IsDecline || !p.Notify || p.Comment != "" || p.RecurrenceID != "" || len(p.OccurrenceRSVP) != 0 {
			t.Fatalf("accepting restored occurrence must drop decline metadata, got %+v", p)
		}
		if testOverrideRSVPComment(p.Ical, apr12) != "" {
			t.Fatalf("accepted occurrence must not retain stale RSVP comment:\n%s", p.Ical)
		}
	})

	t.Run("quiet occurrence decline -> quiet whole-series decline -> restore -> rename preserves quiet occurrence decline", func(t *testing.T) {
		row := makeSeries("merge-whole-restore-rename@example.test")
		h.outbox.reset()
		h.outbox.clearStates()

		// 1. Quietly decline Apr 12.
		d1, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID,
			calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Dentist"}},
		)
		if err != nil {
			t.Fatalf("quiet decline Apr 12: %v", err)
		}

		// 2. Before push drains, quietly decline the whole series (emits empty OccurrenceRSVP per spec).
		h.outbox.reset()
		dWhole, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), d1.Row.ID,
			calendar.CollectionETag(d1.Row.ID, d1.Row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "series"},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Skipping series"}},
		)
		if err != nil {
			t.Fatalf("quiet whole-series decline: %v", err)
		}
		wholePushes := h.outbox.snapshotPushes()
		if len(wholePushes) != 1 || len(wholePushes[0].OccurrenceRSVP) != 0 || wholePushes[0].Notify || !wholePushes[0].IsDecline {
			t.Fatalf("whole-series decline must emit empty OccurrenceRSVP and Notify=false, got %+v", wholePushes)
		}

		// 3. Before push drains, restore whole series from Trash (local Trash link only).
		restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, dWhole.TrashID)
		if err != nil {
			t.Fatalf("restore whole series: %v", err)
		}

		// 4. Before push drains, rename the restored series -> must preserve quiet Apr 12 decline.
		h.outbox.reset()
		renamed := "Weekly Planning Renamed"
		if _, err := h.svc.EditEvent(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
			restored.Row.ID, calendar.CollectionETag(restored.Row.ID, restored.Row.Version),
			calendar.EventScope{Scope: "series"}, calendar.Fields{Summary: &renamed}, nil,
		); err != nil {
			t.Fatalf("rename restored series: %v", err)
		}
		pushes := h.outbox.snapshotPushes()
		if len(pushes) != 1 {
			t.Fatalf("expected 1 push after rename, got %d", len(pushes))
		}
		p := pushes[0]
		if p.IsDecline || p.Notify || p.RecurrenceID != apr12 {
			t.Fatalf("rename after whole-series quiet decline + restore must clear IsDecline while preserving quiet Apr 12, got %+v", p)
		}
		occ, ok := p.OccurrenceRSVP[apr12]
		if !ok || occ.Notify {
			t.Fatalf("OccurrenceRSVP must contain quiet Apr 12, got %+v", p.OccurrenceRSVP)
		}
	})

	t.Run("restore and quiet re-decline on sole occurrence stays quiet", func(t *testing.T) {
		row := makeSeries("merge-redecline-quiet@example.test")
		h.outbox.reset()
		h.outbox.clearStates()

		d1, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID,
			calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Loud"}},
		)
		if err != nil {
			t.Fatalf("loud decline Apr 12: %v", err)
		}
		restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, d1.TrashID)
		if err != nil {
			t.Fatalf("restore Apr 12: %v", err)
		}
		h.outbox.reset()
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), restored.Row.ID,
			calendar.CollectionETag(restored.Row.ID, restored.Row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Quiet now"}},
		); err != nil {
			t.Fatalf("quiet re-decline Apr 12: %v", err)
		}
		pushes := h.outbox.snapshotPushes()
		if len(pushes) != 1 {
			t.Fatalf("expected 1 push, got %d", len(pushes))
		}
		p := pushes[0]
		if !p.IsDecline || p.Notify || p.Comment != "Quiet now" || p.OccurrenceRSVP[apr12] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Quiet now"}) {
			t.Fatalf("deliberate quiet re-decline on sole occurrence must stay quiet, got %+v", p)
		}
	})

	t.Run("pre-upgrade PendingDecline with empty OccurrenceRSVP falls back to scalar columns", func(t *testing.T) {
		row := makeSeries("merge-preupgrade-scalar@example.test")
		h.outbox.reset()
		h.outbox.clearStates()

		d1, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID,
			calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Legacy quiet"}},
		)
		if err != nil {
			t.Fatalf("decline Apr 12: %v", err)
		}
		// Simulate pre-upgrade dav_pushes row where OccurrenceRSVP is nil.
		h.outbox.setState(calID, d1.Row.ID, calendar.EventOutboxState{
			SyncState: "pending",
			PendingDecline: &calendar.PendingEventDecline{
				Notify:       false,
				Comment:      "Legacy quiet",
				RecurrenceID: apr12,
			},
		})
		h.outbox.reset()
		newTitle := "Renamed After Upgrade"
		if _, err := h.svc.EditEvent(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
			d1.Row.ID, calendar.CollectionETag(d1.Row.ID, d1.Row.Version),
			calendar.EventScope{Scope: "series"}, calendar.Fields{Summary: &newTitle}, nil,
		); err != nil {
			t.Fatalf("edit series after pre-upgrade decline: %v", err)
		}
		pushes := h.outbox.snapshotPushes()
		if len(pushes) != 1 || pushes[0].IsDecline || pushes[0].Notify || pushes[0].Comment != "Legacy quiet" ||
			pushes[0].OccurrenceRSVP[apr12] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Legacy quiet"}) {
			t.Fatalf("pre-upgrade scalar fallback failed: %+v", pushes)
		}
	})

	t.Run("Order B (edit first, then occurrence decline) and Order C (decline -> edit -> second decline) keep IsDecline=false", func(t *testing.T) {
		// Order B: series Tentative queued first, then quiet occurrence decline Apr 12.
		rowB := makeSeries("merge-order-b@example.test")
		h.outbox.reset()
		h.outbox.clearStates()

		tentB, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), rowB.ID,
			calendar.CollectionETag(rowB.ID, rowB.Version), calendar.ParticipationTentative,
			calendar.EventScope{Scope: "series"}, calendar.RespondEventOptions{},
		)
		if err != nil {
			t.Fatalf("Order B tentative series: %v", err)
		}
		h.outbox.reset()
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), tentB.Row.ID,
			calendar.CollectionETag(tentB.Row.ID, tentB.Row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Order B 12"}},
		); err != nil {
			t.Fatalf("Order B decline Apr 12: %v", err)
		}
		pushesB := h.outbox.snapshotPushes()
		if len(pushesB) != 1 {
			t.Fatalf("Order B expected 1 push, got %d", len(pushesB))
		}
		pb := pushesB[0]
		if pb.IsDecline || pb.Notify || pb.Comment != "Order B 12" || pb.RecurrenceID != apr12 ||
			pb.OccurrenceRSVP[apr12] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Order B 12"}) {
			t.Fatalf("Order B push must keep IsDecline=false with occurrence RSVP metadata, got %+v", pb)
		}
		if testOverrideRSVPComment(pb.Ical, apr12) != "Order B 12" || !strings.Contains(pb.Ical, "PARTSTAT=TENTATIVE") {
			t.Fatalf("Order B wire Ical missing Tentative or Apr 12 RSVP comment:\n%s", pb.Ical)
		}

		// Order C: decline Apr 12 quietly -> series Tentative -> decline Apr 19 loudly.
		rowC := makeSeries("merge-order-c@example.test")
		h.outbox.reset()
		h.outbox.clearStates()

		d1, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), rowC.ID,
			calendar.CollectionETag(rowC.ID, rowC.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Order C 12"}},
		)
		if err != nil {
			t.Fatalf("Order C decline Apr 12: %v", err)
		}
		t1, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), d1.Row.ID,
			calendar.CollectionETag(d1.Row.ID, d1.Row.Version), calendar.ParticipationTentative,
			calendar.EventScope{Scope: "series"}, calendar.RespondEventOptions{},
		)
		if err != nil {
			t.Fatalf("Order C tentative series: %v", err)
		}
		h.outbox.reset()
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), t1.Row.ID,
			calendar.CollectionETag(t1.Row.ID, t1.Row.Version), calendar.ParticipationDeclined,
			calendar.EventScope{Scope: "occurrence", RecurrenceID: apr19},
			calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Order C 19"}},
		); err != nil {
			t.Fatalf("Order C decline Apr 19: %v", err)
		}
		pushesC := h.outbox.snapshotPushes()
		if len(pushesC) != 1 {
			t.Fatalf("Order C expected 1 push, got %d", len(pushesC))
		}
		pc := pushesC[0]
		if pc.IsDecline || !pc.Notify || len(pc.OccurrenceRSVP) != 2 ||
			pc.OccurrenceRSVP[apr12] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Order C 12"}) ||
			pc.OccurrenceRSVP[apr19] != (calendar.OccurrenceRSVPIntent{Notify: true, Comment: "Order C 19"}) {
			t.Fatalf("Order C push must keep IsDecline=false and both occurrence RSVP entries, got %+v", pc)
		}
		if testOverrideRSVPComment(pc.Ical, apr12) != "Order C 12" || testOverrideRSVPComment(pc.Ical, apr19) != "Order C 19" ||
			!strings.Contains(pc.Ical, "PARTSTAT=TENTATIVE") {
			t.Fatalf("Order C wire Ical missing Tentative or both RSVP comments:\n%s", pc.Ical)
		}
	})
}

func TestOutboxPlainDeleteQuietClassification(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@synced.test")
	otherCal := h.createCalendar(t, "Local Dest", false, false)

	cases := []struct {
		name       string
		raw        string
		wantNotify bool
	}{
		{
			name: "non-declined synced Received Invitation deletes quietly",
			raw: strings.Join([]string{
				"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
				"BEGIN:VEVENT", "UID:plain-del-received@example.test",
				"DTSTAMP:20270401T000000Z", "DTSTART:20270415T100000Z", "DTEND:20270415T110000Z",
				"SUMMARY:Received Invite", "ORGANIZER:mailto:boss@synced.test",
				"ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@synced.test",
				"END:VEVENT", "END:VCALENDAR", "",
			}, "\r\n"),
			wantNotify: false,
		},
		{
			name: "ordinary solo event deletes with notify=true",
			raw: strings.Join([]string{
				"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
				"BEGIN:VEVENT", "UID:plain-del-solo@example.test",
				"DTSTAMP:20270401T000000Z", "DTSTART:20270415T120000Z", "DTEND:20270415T130000Z",
				"SUMMARY:Solo Focus",
				"END:VEVENT", "END:VCALENDAR", "",
			}, "\r\n"),
			wantNotify: true,
		},
		{
			name: "Sent Invitation organized by synced account deletes with notify=true",
			raw: strings.Join([]string{
				"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
				"BEGIN:VEVENT", "UID:plain-del-sent@example.test",
				"DTSTAMP:20270401T000000Z", "DTSTART:20270415T140000Z", "DTEND:20270415T150000Z",
				"SUMMARY:Sent Invite", "ORGANIZER:mailto:alice@synced.test",
				"ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@synced.test",
				"END:VEVENT", "END:VCALENDAR", "",
			}, "\r\n"),
			wantNotify: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			row := seedMirroredEvent(t, h, calID, tc.raw)
			h.outbox.reset()
			if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return h.svc.DeleteEventTx(ctx, q, calendar.OriginDAV(), row)
			}); err != nil {
				t.Fatalf("DeleteEventTx: %v", err)
			}
			pushes := h.outbox.snapshotPushes()
			if len(pushes) != 1 || pushes[0].Op != calendar.EventPushDelete || pushes[0].Notify != tc.wantNotify {
				t.Fatalf("delete push = %+v, want delete with Notify=%v", pushes, tc.wantNotify)
			}
		})
	}

	// Moving a non-declined synced Received Invitation out of synced Calendar
	// also classifies the source-Calendar DELETE as quiet (Notify: false).
	moveRow := seedMirroredEvent(t, h, calID, strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:move-received-quiet@example.test",
		"DTSTAMP:20270401T000000Z", "DTSTART:20270416T100000Z", "DTEND:20270416T110000Z",
		"SUMMARY:Move Received Invite", "ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@synced.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n"))
	h.outbox.reset()
	payload, err := calendar.Inspect(moveRow.Ical)
	if err != nil {
		t.Fatalf("inspect: %v", err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.ReplaceEventTx(ctx, q, calendar.OriginDAV(), moveRow, otherCal.ID, payload)
		return err
	}); err != nil {
		t.Fatalf("move event: %v", err)
	}
	pushes := h.outbox.snapshotPushes()
	if len(pushes) != 2 || pushes[0].Op != calendar.EventPushDelete || pushes[0].CalendarID != calID || pushes[0].Notify {
		t.Fatalf("expected source delete with Notify=false on cross-calendar move, got %+v", pushes)
	}
}

func TestOutboxTrashLinkLocalOnlyAndRestoreOrdering(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "google", "alice@synced.test")
	declinedRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:already-declined-link@example.test",
		"DTSTAMP:20270401T000000Z", "DTSTART:20270418T100000Z", "DTEND:20270418T110000Z",
		"SUMMARY:Already Declined", "ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=DECLINED:mailto:alice@synced.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	row := seedMirroredEvent(t, h, calID, declinedRaw)

	// 1. Plain user delete of an already-declined synced Received Invitation
	// must route strictly through UpdateEventTrashLinkTx(ToTrash) with zero pushes.
	h.outbox.reset()
	delRes, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
		row.ID, calendar.CollectionETag(row.ID, row.Version), calendar.EventScope{}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{},
	)
	if err != nil {
		t.Fatalf("delete already-declined: %v", err)
	}
	if len(h.outbox.snapshotPushes()) != 0 {
		t.Fatalf("already-declined Trash move must enqueue zero pushes, got %+v", h.outbox.snapshotPushes())
	}
	links := h.outbox.snapshotLinks()
	if len(links) != 1 || links[0].Action != calendar.EventTrashLinkToTrash || links[0].EventID != row.ID || links[0].TrashEventID != row.ID || links[0].UID != row.Uid {
		t.Fatalf("unexpected ToTrash link: %+v", links)
	}

	// 2. Restore declined synced event -> UpdateEventTrashLinkTx(Restore) MUST
	// run while calendar_event_trash row still exists (before DeleteCalendarEventTrash
	// triggers ON DELETE SET NULL), and enqueue zero pushes.
	h.outbox.reset()
	trashExistedDuringRelink := false
	h.outbox.onTrashLink = func(ctx context.Context, q *sqlcgen.Queries, link calendar.EventTrashLink) error {
		if link.Action != calendar.EventTrashLinkRestore {
			return nil
		}
		if _, err := q.GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
			WorkspaceID: wsID,
			ID:          link.TrashEventID,
			Cutoff:      "2000-01-01T00:00:00Z",
		}); err == nil {
			trashExistedDuringRelink = true
		}
		return nil
	}
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, delRes.TrashID)
	if err != nil {
		t.Fatalf("restore declined synced event: %v", err)
	}
	if !trashExistedDuringRelink {
		t.Fatalf("UpdateEventTrashLinkTx(Restore) ran after DeleteCalendarEventTrash; Trash row must still exist during relink")
	}
	if len(h.outbox.snapshotPushes()) != 0 {
		t.Fatalf("declined synced restore must enqueue zero pushes, got %+v", h.outbox.snapshotPushes())
	}
	links = h.outbox.snapshotLinks()
	if len(links) != 1 || links[0].Action != calendar.EventTrashLinkRestore || links[0].TrashEventID != delRes.TrashID || links[0].EventID != restored.Row.ID || links[0].UID != row.Uid {
		t.Fatalf("unexpected Restore link: %+v", links)
	}
	if _, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: delRes.TrashID, Cutoff: "2000-01-01T00:00:00Z",
	}); err == nil {
		t.Fatalf("Trash row should be deleted after restore completes")
	}
}

func TestOutboxPendingDeleteUIDPreservationAndCrossCalendarSyncBadgeScoping(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	calA, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Synced A", "caldav", "alice@synced.test")
	calB, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Synced B", "caldav", "alice@synced.test")
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	// 1. Pending delete preserves original UID on restore; absent pending delete
	// assigns a fresh UID.
	row := seedMirroredEvent(t, h, calA, strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:pending-delete-uid@example.test",
		"DTSTAMP:20270401T000000Z", "DTSTART:20270420T100000Z", "DTEND:20270420T110000Z",
		"SUMMARY:Pending Delete Event",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n"))
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, row.ID, calendar.CollectionETag(row.ID, row.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("delete synced event: %v", err)
	}
	h.outbox.reset()
	h.outbox.setState(calA, row.ID, calendar.EventOutboxState{
		SyncState:        "pending",
		HasPendingDelete: true,
	})
	restoredKeepUID, err := h.svc.RestoreTrashEvent(ctx, h.principal, row.ID)
	if err != nil {
		t.Fatalf("restore while delete pending: %v", err)
	}
	if restoredKeepUID.Row.Uid != "pending-delete-uid@example.test" {
		t.Fatalf("expected original UID preserved when HasPendingDelete=true, got %q", restoredKeepUID.Row.Uid)
	}

	// Delete again, now with HasPendingDelete=false -> fresh UID assigned.
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, restoredKeepUID.Row.ID, calendar.CollectionETag(restoredKeepUID.Row.ID, restoredKeepUID.Row.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("second delete: %v", err)
	}
	h.outbox.reset()
	h.outbox.clearStates()
	restoredFreshUID, err := h.svc.RestoreTrashEvent(ctx, h.principal, restoredKeepUID.Row.ID)
	if err != nil {
		t.Fatalf("restore after delete pushed: %v", err)
	}
	if restoredFreshUID.Row.Uid == "pending-delete-uid@example.test" {
		t.Fatalf("expected fresh UID when HasPendingDelete=false, still got original UID")
	}

	// 2. Cross-Calendar move sync-badge scoping: stale failed delete on old
	// Calendar A must not surface on GetEvent after moving to Calendar B.
	moved, err := h.svc.EditEvent(ctx, h.principal, userOrigin, restoredFreshUID.Row.ID,
		calendar.CollectionETag(restoredFreshUID.Row.ID, restoredFreshUID.Row.Version),
		calendar.EventScope{}, calendar.Fields{}, strPtr(calB),
	)
	if err != nil {
		t.Fatalf("move event A->B: %v", err)
	}
	h.outbox.reset()
	h.outbox.clearStates()
	h.outbox.setState(calA, moved.ID, calendar.EventOutboxState{
		SyncState:        "failed",
		SyncDetail:       "503 delete failed on A",
		HasPendingDelete: true,
	})
	detail, err := h.svc.GetEvent(ctx, wsID, moved.ID, "")
	if err != nil {
		t.Fatalf("GetEvent after move: %v", err)
	}
	if detail.SyncState != "" || detail.SyncDetail != "" {
		t.Fatalf("moved event leaked stale Calendar A sync badge: state=%q detail=%q", detail.SyncState, detail.SyncDetail)
	}
	reads := h.outbox.snapshotStateReads()
	if len(reads) != 1 || reads[0].calendarID != calB || reads[0].eventID != moved.ID {
		t.Fatalf("GetEvent must scope EventOutboxStateTx to current calendar %s, got %+v", calB, reads)
	}
}

func TestOutboxMailInvitationReplyReDeclinePaths(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()

	calID, _, _ := seedSyncedCalendarForOutboxTest(t, h, "Work", "caldav", "alice@synced.test")
	acctID := seedMailAccountForCalendarTest(t, h, "alice@synced.test", "smtp.example.test")

	// 1. Re-decline an already-trashed synced WHOLE event via ReplyEmailInvitation.
	wholeReq := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT", "UID:mail-redecline-whole@example.test",
		"DTSTAMP:20270401T000000Z", "SEQUENCE:0",
		"DTSTART:20270422T100000Z", "DTEND:20270422T110000Z",
		"SUMMARY:Whole Mail Invite", "ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@synced.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	wholeRow := seedMirroredEvent(t, h, calID, strings.ReplaceAll(wholeReq, "METHOD:REQUEST\r\n", ""))
	if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), wholeRow.ID,
		calendar.CollectionETag(wholeRow.ID, wholeRow.Version), calendar.ParticipationDeclined, calendar.EventScope{},
		calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}},
	); err != nil {
		t.Fatalf("initial whole decline: %v", err)
	}

	wholeInv, err := calendar.ParseInvitation([]byte(wholeReq))
	if err != nil {
		t.Fatalf("parse wholeReq invitation: %v", err)
	}
	h.outbox.reset()
	if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, calendar.EmailInvitationMessage{
		AccountID:       acctID,
		AccountEmail:    "alice@synced.test",
		AccountCanSend:  true,
		From:            "boss@synced.test",
		MessageIDHeader: "<whole-1@synced.test>",
	}, wholeInv, calendar.ParticipationDeclined, "", calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Updated note"},
	}); err != nil {
		t.Fatalf("RespondToEmailInvitation whole re-decline: %v", err)
	}
	pushes := h.outbox.snapshotPushes()
	if len(pushes) != 1 {
		t.Fatalf("expected 1 push on whole mail re-decline, got %d", len(pushes))
	}
	p := pushes[0]
	if p.Op != calendar.EventPushPut || !p.IsDecline || !p.Notify || p.Comment != "Updated note" ||
		p.LinkTrashEventID != wholeRow.ID || len(p.OccurrenceRSVP) != 0 ||
		!strings.Contains(p.Ical, "COMMENT;X-OUTPOST-RSVP=1:Updated note") {
		t.Fatalf("unexpected whole mail re-decline push: %+v", p)
	}

	// 2. Re-decline an already-trashed synced OCCURRENCE via ReplyEmailInvitation
	// while a sibling occurrence decline is queued.
	h.outbox.autoTrackPending = true
	h.outbox.clearStates()
	const apr12 = "2027-04-12T10:00:00Z"
	const apr19 = "2027-04-19T10:00:00Z"
	seriesRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:mail-redecline-occ@example.test",
		"DTSTAMP:20270401T000000Z", "SEQUENCE:0",
		"DTSTART:20270405T100000Z", "DTEND:20270405T110000Z",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"SUMMARY:Recurring Mail Invite", "ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@synced.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	seriesRow := seedMirroredEvent(t, h, calID, seriesRaw)
	d1, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), seriesRow.ID,
		calendar.CollectionETag(seriesRow.ID, seriesRow.Version), calendar.ParticipationDeclined,
		calendar.EventScope{Scope: "occurrence", RecurrenceID: apr12},
		calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "First"}},
	)
	if err != nil {
		t.Fatalf("decline Apr 12: %v", err)
	}
	if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), d1.Row.ID,
		calendar.CollectionETag(d1.Row.ID, d1.Row.Version), calendar.ParticipationDeclined,
		calendar.EventScope{Scope: "occurrence", RecurrenceID: apr19},
		calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Sibling"}},
	); err != nil {
		t.Fatalf("decline Apr 19: %v", err)
	}

	occReq := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT", "UID:mail-redecline-occ@example.test",
		"RECURRENCE-ID:20270412T100000Z",
		"DTSTAMP:20270401T000000Z", "SEQUENCE:0",
		"DTSTART:20270412T100000Z", "DTEND:20270412T110000Z",
		"SUMMARY:Recurring Mail Invite", "ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@synced.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	occInv, err := calendar.ParseInvitation([]byte(occReq))
	if err != nil {
		t.Fatalf("parse occReq invitation: %v", err)
	}
	h.outbox.reset()
	if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, calendar.EmailInvitationMessage{
		AccountID:       acctID,
		AccountEmail:    "alice@synced.test",
		AccountCanSend:  true,
		From:            "boss@synced.test",
		MessageIDHeader: "<occ-1@synced.test>",
	}, occInv, calendar.ParticipationDeclined, "", calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false), Comment: "Revised First"},
	}); err != nil {
		t.Fatalf("RespondToEmailInvitation occ re-decline: %v", err)
	}
	pushes = h.outbox.snapshotPushes()
	if len(pushes) != 1 {
		t.Fatalf("expected 1 push on occ mail re-decline, got %d", len(pushes))
	}
	p = pushes[0]
	if !p.IsDecline || !p.Notify || p.RecurrenceID != apr12 || p.Comment != "Revised First" || p.LinkTrashEventID != "" {
		t.Fatalf("unexpected occ mail re-decline push: %+v", p)
	}
	if len(p.OccurrenceRSVP) != 2 ||
		p.OccurrenceRSVP[apr12] != (calendar.OccurrenceRSVPIntent{Notify: false, Comment: "Revised First"}) ||
		p.OccurrenceRSVP[apr19] != (calendar.OccurrenceRSVPIntent{Notify: true, Comment: "Sibling"}) {
		t.Fatalf("unexpected occ mail re-decline OccurrenceRSVP: %+v", p.OccurrenceRSVP)
	}
	if testOverrideRSVPComment(p.Ical, apr12) != "Revised First" || testOverrideRSVPComment(p.Ical, apr19) != "Sibling" {
		t.Fatalf("occ mail re-decline wire payload missing merged comments:\n%s", p.Ical)
	}
}

func testOverrideRSVPComment(raw, recurrenceID string) string {
	want := calendar.NormalizeRecurrenceID(recurrenceID)
	wantCompact := strings.NewReplacer("-", "", ":", "").Replace(want)
	unfolded := strings.NewReplacer("\r\n ", "", "\r\n\t", "").Replace(calendar.NormalizeRemote(raw))
	for _, block := range strings.Split(unfolded, "BEGIN:VEVENT\r\n")[1:] {
		body, _, _ := strings.Cut(block, "END:VEVENT")
		var rid, comment string
		for _, line := range strings.Split(body, "\r\n") {
			if strings.HasPrefix(line, "RECURRENCE-ID") {
				if _, val, ok := strings.Cut(line, ":"); ok {
					rid = strings.TrimSpace(val)
				}
			}
			if val, ok := strings.CutPrefix(line, "COMMENT;X-OUTPOST-RSVP=1:"); ok {
				comment = strings.TrimSpace(val)
			}
		}
		if rid == wantCompact || calendar.NormalizeRecurrenceID(rid) == want {
			return comment
		}
	}
	return ""
}
