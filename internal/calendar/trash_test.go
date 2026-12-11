package calendar_test

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func strPtr(s string) *string { return &s }

func TestCalendarTrashLifecycleAndSearch(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	cal := h.createCalendar(t, "Work", false, false)

	// Create a standalone event and a recurring series.
	var standalone, series sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		standalone, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
			Summary:  strPtr("Dentist Appointment"),
			Start:    strPtr("2027-03-16T09:00:00"),
			End:      strPtr("2027-03-16T10:00:00"),
			Location: strPtr("Downtown Clinic"),
		})
		if err != nil {
			return err
		}
		series, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
			Summary: strPtr("Weekly Standup"),
			Start:   strPtr("2027-03-15T10:00:00"),
			End:     strPtr("2027-03-15T10:30:00"),
			Recurrence: &calendar.RecurrenceRule{
				Frequency: "WEEKLY",
				Count:     3,
			},
		})
		return err
	})
	if err != nil {
		t.Fatalf("create events: %v", err)
	}

	// Deleting a single occurrence of a recurring series is an EXDATE edit, NOT Trash.
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-03-15T10:00:00",
	}); err != nil {
		t.Fatalf("delete single occurrence: %v", err)
	}
	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash after EXDATE: %v", err)
	}
	if len(trash.Items) != 0 {
		t.Fatalf("expected 0 trashed items after single-occurrence EXDATE delete, got %d", len(trash.Items))
	}

	// Deleting the standalone event moves it to Trash and hides it from live reads and live search.
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, standalone.ID, calendar.CollectionETag(standalone.ID, standalone.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("delete standalone: %v", err)
	}
	trash, err = h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash: %v", err)
	}
	if len(trash.Items) != 1 || trash.Items[0].ID != standalone.ID {
		t.Fatalf("expected standalone %s in Trash, got %+v", standalone.ID, trash.Items)
	}
	if trash.Items[0].Location != "Downtown Clinic" || trash.RetentionDays != calendar.TrashRetentionDays {
		t.Fatalf("unexpected trash item metadata: %+v (retention=%d)", trash.Items[0], trash.RetentionDays)
	}

	// Normal search hides trashed events; in:trash finds them.
	liveSearch, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "Dentist", Limit: 20})
	if err != nil {
		t.Fatalf("live search: %v", err)
	}
	if len(liveSearch.Items) != 0 {
		t.Fatalf("expected trashed event hidden from live search, got %+v", liveSearch.Items)
	}
	trashSearch, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "in:trash Dentist", Limit: 20})
	if err != nil {
		t.Fatalf("in:trash search: %v", err)
	}
	if len(trashSearch.Items) != 1 || trashSearch.Items[0].ID != standalone.ID || !trashSearch.Items[0].Trashed {
		t.Fatalf("expected trashed Dentist hit from in:trash search, got %+v", trashSearch.Items)
	}

	// Restoring brings it back to live Calendar and removes it from Trash & in:trash search.
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, standalone.ID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent: %v", err)
	}
	if restored.Row.ID != standalone.ID || restored.Row.Summary != "Dentist Appointment" {
		t.Fatalf("unexpected restored event: %+v", restored.Row)
	}
	trashAfterRestore, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash after restore: %v", err)
	}
	if len(trashAfterRestore.Items) != 0 {
		t.Fatalf("expected empty Trash after restore, got %d", len(trashAfterRestore.Items))
	}
	liveAfterRestore, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "Dentist", Limit: 20})
	if err != nil || len(liveAfterRestore.Items) != 1 {
		t.Fatalf("expected restored event in live search, got %+v err=%v", liveAfterRestore.Items, err)
	}

	// Deleting the entire recurring series moves it to Trash.
	refreshedSeries, err := h.svc.GetEvent(ctx, wsID, series.ID, "")
	if err != nil {
		t.Fatalf("GetEvent series: %v", err)
	}
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(refreshedSeries.Row.ID, refreshedSeries.Row.Version), calendar.EventScope{
		Scope: "series",
	}); err != nil {
		t.Fatalf("delete entire series: %v", err)
	}
	// Also trash restored standalone via OriginDAV (native CalDAV client delete).
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteEventTx(ctx, q, calendar.OriginDAV(), restored.Row)
	}); err != nil {
		t.Fatalf("DAV delete: %v", err)
	}

	trash, err = h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 2 {
		t.Fatalf("expected 2 items in Trash (series + DAV-deleted event), got %d err=%v", len(trash.Items), err)
	}

	// Permanent delete removes one item; EmptyTrash removes the rest.
	if err := h.svc.PermanentDeleteTrashEvent(ctx, h.principal, series.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashEvent: %v", err)
	}
	emptyCount, err := h.svc.EmptyTrash(ctx, h.principal)
	if err != nil {
		t.Fatalf("EmptyTrash: %v", err)
	}
	if emptyCount != 1 {
		t.Fatalf("expected EmptyTrash deleted_count=1, got %d", emptyCount)
	}
	trash, err = h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 0 {
		t.Fatalf("expected empty Trash after EmptyTrash, got %d err=%v", len(trash.Items), err)
	}
}

func TestCalendarTrashProviderMirrorSkipsTrashAndSyncedRestoreReassignsUID(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	syncedCal := h.createCalendar(t, "Google Work", true, false)

	// 1. ProviderMirror delete bypasses Trash completely.
	var mirrored sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		mirrored, err = h.svc.CreateEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, syncedCal.ID, "", calendar.Fields{
			Summary: strPtr("Mirrored Remote Event"),
			Start:   strPtr("2027-03-17T11:00:00"),
			End:     strPtr("2027-03-17T12:00:00"),
		})
		return err
	})
	if err != nil {
		t.Fatalf("create mirrored event: %v", err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), mirrored)
	}); err != nil {
		t.Fatalf("mirror delete: %v", err)
	}
	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 0 {
		t.Fatalf("ProviderMirror delete must not enter Trash, got %d err=%v", len(trash.Items), err)
	}

	// 2. User delete on synced Calendar queues outbox delete AND enters Trash.
	// Restoring after the delete pushed (HasPendingEventDeleteTx == false) assigns a fresh UID
	// and queues an outbox upsert without triggering organizer emails.
	var syncedEvt sqlcgen.CalendarEvent
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		syncedEvt, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, syncedCal.ID, "", calendar.Fields{
			Summary: strPtr("Synced Recurring"),
			Start:   strPtr("2027-03-18T14:00:00"),
			End:     strPtr("2027-03-18T15:00:00"),
			Recurrence: &calendar.RecurrenceRule{
				Frequency: "DAILY",
				Count:     4,
			},
		})
		return err
	})
	if err != nil {
		t.Fatalf("create synced event: %v", err)
	}
	originalUID := syncedEvt.Uid
	h.outbox.reset()

	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, syncedEvt.ID, calendar.CollectionETag(syncedEvt.ID, syncedEvt.Version), calendar.EventScope{Scope: "series"}); err != nil {
		t.Fatalf("delete synced series: %v", err)
	}
	if len(h.outbox.calls) != 1 || h.outbox.calls[0].op != "delete" {
		t.Fatalf("expected 1 outbox delete call, got %+v", h.outbox.calls)
	}

	h.outbox.reset()
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, syncedEvt.ID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent synced: %v", err)
	}
	if restored.Row.Uid == originalUID {
		t.Fatalf("expected fresh UID when restoring synced event after push, still got %q", restored.Row.Uid)
	}
	if !strings.Contains(restored.Row.Ical, "UID:"+restored.Row.Uid) {
		t.Fatalf("expected rewritten UID in restored iCalendar payload")
	}
	if len(h.outbox.calls) != 1 || h.outbox.calls[0].op != "upsert" {
		t.Fatalf("expected 1 outbox upsert call on restore, got %+v", h.outbox.calls)
	}
}

func TestCalendarTrashRestoreRecordsChangeAndDropsInvitationOnUIDClash(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	cal := h.createCalendar(t, "Work", false, false)
	mailAccID := id.MustNew(id.PrefixMailAccount)

	var evt sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: mailAccID, WorkspaceID: wsID, Name: "Work Mail", Email: "me@example.test",
			Color: "#2563eb", Provider: "custom", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "me@example.test",
			SmtpHost: "smtp.example.test", SmtpPort: 465, SmtpSecurity: "tls", SmtpUsername: "me@example.test",
			CredentialCipher: "cipher", State: "ready",
			CreatedAt: "2027-01-01T00:00:00Z", UpdatedAt: "2027-01-01T00:00:00Z",
		}); err != nil {
			return err
		}
		var err error
		evt, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
			Summary: strPtr("Invited Review"),
			Start:   strPtr("2027-03-19T14:00:00"),
			End:     strPtr("2027-03-19T15:00:00"),
		})
		if err != nil {
			return err
		}
		return q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
			EventID:         evt.ID,
			WorkspaceID:     wsID,
			MailAccountID:   mailAccID,
			AttendeeAddress: "me@example.test",
			MessageIDHeader: "<invite-1@example.test>",
			ReferencesJson:  "[]",
			Now:             "2027-01-01T00:00:00Z",
		})
	})
	if err != nil {
		t.Fatalf("seed invited event: %v", err)
	}

	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("trash invited event: %v", err)
	}

	// Simulate another live event taking the same UID while the original sits in Trash.
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, inspectErr := calendar.Inspect(evt.Ical)
		if inspectErr != nil {
			return inspectErr
		}
		_, insertErr := h.svc.InsertEventTx(ctx, q, userOrigin, wsID, cal.ID, id.MustNew(id.PrefixEvent), "", payload)
		return insertErr
	})
	if err != nil {
		t.Fatalf("seed conflicting UID event: %v", err)
	}

	seqBefore, err := h.store.Queries().GetWorkspaceLatestSeq(ctx, wsID)
	if err != nil {
		t.Fatalf("GetWorkspaceLatestSeq: %v", err)
	}
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, evt.ID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent on UID clash: %v", err)
	}
	if restored.Row.ID == evt.ID || restored.Row.Uid == evt.Uid {
		t.Fatalf("expected fresh ID and UID on UID clash, got id=%q uid=%q (old id=%q uid=%q)",
			restored.Row.ID, restored.Row.Uid, evt.ID, evt.Uid)
	}
	if _, invErr := h.store.Queries().GetCalendarEventInvitationRaw(ctx, sqlcgen.GetCalendarEventInvitationRawParams{
		WorkspaceID: wsID, EventID: restored.Row.ID,
	}); !errors.Is(invErr, sql.ErrNoRows) {
		t.Fatalf("expected no invitation link after UID reassignment, got err=%v", invErr)
	}

	changes, err := h.store.Queries().ListWorkspaceChangesSince(ctx, sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: wsID, Seq: seqBefore, Limit: 20,
	})
	if err != nil {
		t.Fatalf("ListWorkspaceChangesSince: %v", err)
	}
	sawTrashDelete := false
	for _, ch := range changes {
		if ch.ResourceType == "calendar_trash" && ch.ResourceID == evt.ID && ch.Op == string(wsync.OpDelete) {
			sawTrashDelete = true
		}
	}
	if !sawTrashDelete {
		t.Fatalf("expected calendar_trash delete change on restore, got %+v", changes)
	}
}
