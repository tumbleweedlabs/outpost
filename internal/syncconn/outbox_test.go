package syncconn_test

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

func seedSyncedCollectionForOutboxTest(t *testing.T, env *testEnv, name, kind, accountLabel string) (calID, connID, colID string) {
	t.Helper()
	connID = id.MustNew(id.PrefixSyncConnection)
	colID = id.MustNew(id.PrefixSyncCollection)
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		cal, err := env.cal.CreateCalendarTx(ctx, q, env.workspaceID, name, "#3b82f6")
		if err != nil {
			return err
		}
		calID = cal.ID
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: connID, WorkspaceID: env.workspaceID, Kind: kind,
		}); err != nil {
			return err
		}
		if err := q.CreateDAVConnection(ctx, sqlcgen.CreateDAVConnectionParams{
			ConnectionID:     connID,
			Provider:         kind,
			AccountLabel:     accountLabel,
			ServerUrl:        "https://dav.example.test",
			Origin:           "https://dav.example.test",
			AuthKind:         "password",
			CredentialCipher: "enc",
		}); err != nil {
			return err
		}
		if _, err := q.LinkDAVCalendar(ctx, sqlcgen.LinkDAVCalendarParams{
			WorkspaceID:  env.workspaceID,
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
	if _, err := env.store.Writer().ExecContext(env.ctx, `
		INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, calendar_id)
		VALUES (?, ?, ?, 'calendar', ?, ?, '#3b82f6', 1, ?)`,
		colID, connID, env.workspaceID, "/cal/"+calID+"/", name, calID,
	); err != nil {
		t.Fatalf("seed dav_collections: %v", err)
	}
	return calID, connID, colID
}

func TestSyncconnOutboxEventOutboxStateCrossCalendarMoveScoping(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t, nil)

	calA, _, colA := seedSyncedCollectionForOutboxTest(t, env, "Synced A", syncconn.KindDAV, "alice@synced.test")
	calB, _, colB := seedSyncedCollectionForOutboxTest(t, env, "Synced B", syncconn.KindDAV, "alice@synced.test")
	var localCal sqlcgen.Calendar
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		localCal, err = env.cal.CreateCalendarTx(ctx, q, env.workspaceID, "Local", "#10b981")
		return err
	}); err != nil {
		t.Fatalf("create local cal: %v", err)
	}

	raw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:move-badge-scope@example.test",
		"DTSTAMP:20270401T000000Z", "DTSTART:20270420T100000Z", "DTEND:20270420T110000Z",
		"SUMMARY:Moved Event",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	var row sqlcgen.CalendarEvent
	hrefA := "/cal/" + calA + "/move-badge-scope.ics"
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(raw)
		if err != nil {
			return err
		}
		row, err = env.cal.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), env.workspaceID, calA, id.MustNew(id.PrefixEvent), "move-badge-scope.ics", payload)
		if err != nil {
			return err
		}
		return q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: colA,
			Href:         hrefA,
			Etag:         `"etag-a-1"`,
			Kind:         "event",
			EventID:      sql.NullString{String: row.ID, Valid: true},
		})
	}); err != nil {
		t.Fatalf("seed event in A: %v", err)
	}

	// Move from synced Calendar A -> local Calendar. A delete push is queued on
	// colA; mark it failed so an unscoped lookup would leak "failed" onto the
	// moved copy.
	movedToLocal, err := env.cal.EditEvent(env.ctx, env.principal, calendar.OriginUser(env.userID, calendar.InvitationOptions{}),
		row.ID, calendar.CollectionETag(row.ID, row.Version), calendar.EventScope{}, calendar.Fields{}, &localCal.ID,
	)
	if err != nil {
		t.Fatalf("move A -> local: %v", err)
	}
	if _, err := env.store.Writer().ExecContext(env.ctx,
		`UPDATE dav_pushes SET error = '503 backend down' WHERE collection_id = ? AND href = ?`,
		colA, hrefA,
	); err != nil {
		t.Fatalf("mark colA delete failed: %v", err)
	}

	detailLocal, err := env.cal.GetEvent(env.ctx, env.workspaceID, movedToLocal.ID, "")
	if err != nil {
		t.Fatalf("GetEvent in local cal: %v", err)
	}
	if detailLocal.SyncState != "" || detailLocal.SyncDetail != "" {
		t.Fatalf("event moved to local cal leaked old synced badge: state=%q detail=%q", detailLocal.SyncState, detailLocal.SyncDetail)
	}

	// Verify old Calendar A still reports its failed delete when queried directly.
	var stateA calendar.EventOutboxState
	if err := env.store.ReadTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		stateA, err = env.svc.EventOutboxStateTx(ctx, q, env.workspaceID, calA, row.ID)
		return err
	}); err != nil {
		t.Fatalf("EventOutboxStateTx(calA): %v", err)
	}
	if stateA.SyncState != "failed" || stateA.SyncDetail != "503 backend down" || !stateA.HasPendingDelete {
		t.Fatalf("calA state = %+v, want failed delete", stateA)
	}

	// Move from local -> synced Calendar B, then drain colB's PUT (leaving
	// colA's failed delete in place). GetEvent must report SyncState == "".
	movedToB, err := env.cal.EditEvent(env.ctx, env.principal, calendar.OriginUser(env.userID, calendar.InvitationOptions{}),
		movedToLocal.ID, calendar.CollectionETag(movedToLocal.ID, movedToLocal.Version), calendar.EventScope{}, calendar.Fields{}, &calB,
	)
	if err != nil {
		t.Fatalf("move local -> B: %v", err)
	}
	if _, err := env.store.Writer().ExecContext(env.ctx, `DELETE FROM dav_pushes WHERE collection_id = ?`, colB); err != nil {
		t.Fatalf("drain colB push: %v", err)
	}
	detailB, err := env.cal.GetEvent(env.ctx, env.workspaceID, movedToB.ID, "")
	if err != nil {
		t.Fatalf("GetEvent in calB: %v", err)
	}
	if detailB.SyncState != "" || detailB.SyncDetail != "" {
		t.Fatalf("event in synced calB leaked failed delete badge from calA: state=%q detail=%q", detailB.SyncState, detailB.SyncDetail)
	}
}

func TestSyncconnOutboxPersistenceTrashLinksAndPreUpgradeState(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t, nil)

	calID, connID, colID := seedSyncedCollectionForOutboxTest(t, env, "Google", syncconn.KindGoogle, "alice@synced.test")
	var localCal sqlcgen.Calendar
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		localCal, err = env.cal.CreateCalendarTx(ctx, q, env.workspaceID, "Local", "#10b981")
		return err
	}); err != nil {
		t.Fatalf("create local cal: %v", err)
	}

	// 1. Non-synced Calendar silently no-ops and writes zero dav_pushes rows.
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return env.svc.QueueEventPushTx(ctx, q, calendar.EventPushIntent{
			WorkspaceID: env.workspaceID,
			CalendarID:  localCal.ID,
			EventID:     id.MustNew(id.PrefixEvent),
			UID:         "local-noop@example.test",
			Op:          calendar.EventPushPut,
			Summary:     "Local No-Op",
			Ical:        "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
			Notify:      true,
		})
	}); err != nil {
		t.Fatalf("local QueueEventPushTx: %v", err)
	}
	var pushCount int
	if err := env.store.Reader().QueryRowContext(env.ctx, `SELECT COUNT(*) FROM dav_pushes`).Scan(&pushCount); err != nil {
		t.Fatalf("count dav_pushes after local no-op: %v", err)
	}
	if pushCount != 0 {
		t.Fatalf("local Calendar QueueEventPushTx wrote %d dav_pushes rows, want 0", pushCount)
	}

	// 2. Never-uploaded event deleted via EventPushDelete cleans up queued PUT
	// without enqueuing an upstream DELETE.
	neverID := id.MustNew(id.PrefixEvent)
	const neverUID = "never-uploaded@example.test"
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := env.svc.QueueEventPushTx(ctx, q, calendar.EventPushIntent{
			WorkspaceID: env.workspaceID,
			CalendarID:  calID,
			EventID:     neverID,
			UID:         neverUID,
			Op:          calendar.EventPushPut,
			Summary:     "Brand New",
			Ical:        "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
			Notify:      true,
		}); err != nil {
			return err
		}
		return env.svc.QueueEventPushTx(ctx, q, calendar.EventPushIntent{
			WorkspaceID: env.workspaceID,
			CalendarID:  calID,
			EventID:     neverID,
			UID:         neverUID,
			Op:          calendar.EventPushDelete,
			Summary:     "Brand New",
			Ical:        "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
			Notify:      true,
		})
	}); err != nil {
		t.Fatalf("never-uploaded put+delete: %v", err)
	}
	if _, err := env.store.Queries().GetDAVPush(env.ctx, sqlcgen.GetDAVPushParams{CollectionID: colID, Href: neverUID}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("never-uploaded delete should remove queued PUT instead of queuing DELETE, err=%v", err)
	}

	// 3. Atomic LinkTrashEventID on EventPushPut + EventOutboxStateTx lookup
	// via indexed GetDAVObjectForTrashEvent + UpdateEventTrashLinkTx(Restore)
	// including EventID reassignment and UID-based href fallback.
	raw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:trash-link-persist@example.test",
		"DTSTAMP:20270401T000000Z", "DTSTART:20270422T100000Z", "DTEND:20270422T110000Z",
		"SUMMARY:Declined Invite", "ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=DECLINED:mailto:alice@synced.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	var row sqlcgen.CalendarEvent
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(raw)
		if err != nil {
			return err
		}
		row, err = env.cal.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), env.workspaceID, calID, id.MustNew(id.PrefixEvent), "", payload)
		if err != nil {
			return err
		}
		if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: colID,
			Href:         row.Uid,
			Etag:         `"etag-1"`,
			Kind:         "event",
			EventID:      sql.NullString{String: row.ID, Valid: true},
		}); err != nil {
			return err
		}
		// Seed calendar_event_trash row for FK, then invoke QueueEventPushTx with LinkTrashEventID.
		if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
			ID:                  row.ID,
			WorkspaceID:         env.workspaceID,
			CalendarID:          sql.NullString{String: calID, Valid: true},
			OriginalCalendarID:  calID,
			CalendarName:        "Google",
			CalendarColor:       "#3b82f6",
			TrashKind:           calendar.TrashKindEvent,
			TrashReason:         calendar.TrashReasonDecline,
			Uid:                 row.Uid,
			Ical:                row.Ical,
			Summary:             row.Summary,
			StartsAt:            row.StartsAt,
			UnresolvedStartZone: row.UnresolvedStartZone,
			EndsAt:              row.EndsAt,
			UnresolvedEndZone:   row.UnresolvedEndZone,
			DeletedAt:           db.FormatTime(env.clk.Now()),
		}); err != nil {
			return err
		}
		if err := env.svc.QueueEventPushTx(ctx, q, calendar.EventPushIntent{
			WorkspaceID:      env.workspaceID,
			CalendarID:       calID,
			EventID:          row.ID,
			UID:              row.Uid,
			Op:               calendar.EventPushPut,
			Summary:          row.Summary,
			Ical:             row.Ical,
			Notify:           false,
			Comment:          "Cannot attend",
			IsDecline:        true,
			LinkTrashEventID: row.ID,
		}); err != nil {
			return err
		}
		// Simulate live row removal (sets dav_objects.event_id = NULL while
		// trash_event_id remains row.ID).
		return q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: env.workspaceID, ID: row.ID})
	}); err != nil {
		t.Fatalf("atomic link + push: %v", err)
	}

	// Verify dav_objects.trash_event_id is set, occurrence_rsvp_json is '{}',
	// and EventOutboxStateTx resolves the push via GetDAVObjectForTrashEvent.
	var trashObj sqlcgen.DavObject
	var trashState calendar.EventOutboxState
	var pushRow sqlcgen.DavPush
	if err := env.store.ReadTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		trashObj, err = q.GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
			CollectionID: colID,
			TrashEventID: sql.NullString{String: row.ID, Valid: true},
		})
		if err != nil {
			return err
		}
		pushRow, err = q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: colID, Href: row.Uid})
		if err != nil {
			return err
		}
		trashState, err = env.svc.EventOutboxStateTx(ctx, q, env.workspaceID, calID, row.ID)
		return err
	}); err != nil {
		t.Fatalf("inspect trashed decline state: %v", err)
	}
	if trashObj.EventID.Valid || trashObj.TrashEventID.String != row.ID {
		t.Fatalf("dav_objects after whole decline = %+v", trashObj)
	}
	if pushRow.OccurrenceRsvpJson != "{}" || !pushRow.IsDecline || pushRow.Notify || pushRow.Comment != "Cannot attend" {
		t.Fatalf("dav_pushes after whole decline = %+v", pushRow)
	}
	if trashState.SyncState != "pending" || trashState.PendingDecline == nil || trashState.PendingDecline.Comment != "Cannot attend" || trashState.PendingDecline.Notify {
		t.Fatalf("EventOutboxStateTx(trashed) = %+v", trashState)
	}

	// Restore with a NEW live event ID -> relinks dav_objects and updates dav_pushes.event_id.
	restoredID := id.MustNew(id.PrefixEvent)
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(raw)
		if err != nil {
			return err
		}
		if _, err := env.cal.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), env.workspaceID, calID, restoredID, "", payload); err != nil {
			return err
		}
		return env.svc.UpdateEventTrashLinkTx(ctx, q, calendar.EventTrashLink{
			WorkspaceID:  env.workspaceID,
			CalendarID:   calID,
			Action:       calendar.EventTrashLinkRestore,
			EventID:      restoredID,
			TrashEventID: row.ID,
			UID:          row.Uid,
		})
	}); err != nil {
		t.Fatalf("UpdateEventTrashLinkTx(Restore): %v", err)
	}
	relinkedObj, err := env.store.Queries().GetDAVObjectForEvent(env.ctx, sqlcgen.GetDAVObjectForEventParams{
		CollectionID: colID,
		EventID:      sql.NullString{String: restoredID, Valid: true},
	})
	if err != nil || relinkedObj.TrashEventID.Valid {
		t.Fatalf("expected relinked dav_objects for %s, got %+v err=%v", restoredID, relinkedObj, err)
	}
	updatedPush, err := env.store.Queries().GetDAVPush(env.ctx, sqlcgen.GetDAVPushParams{CollectionID: colID, Href: row.Uid})
	if err != nil || updatedPush.EventID != restoredID {
		t.Fatalf("expected dav_pushes.event_id updated to %s, got %+v err=%v", restoredID, updatedPush, err)
	}

	// Verify UID-based href fallback when trash_event_id was already NULL.
	if _, err := env.store.Writer().ExecContext(env.ctx, `UPDATE dav_objects SET event_id = NULL, trash_event_id = NULL WHERE collection_id = ? AND href = ?`, colID, row.Uid); err != nil {
		t.Fatalf("clear dav_objects links: %v", err)
	}
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return env.svc.UpdateEventTrashLinkTx(ctx, q, calendar.EventTrashLink{
			WorkspaceID:  env.workspaceID,
			CalendarID:   calID,
			Action:       calendar.EventTrashLinkRestore,
			EventID:      restoredID,
			TrashEventID: row.ID,
			UID:          row.Uid,
		})
	}); err != nil {
		t.Fatalf("UpdateEventTrashLinkTx(Restore UID fallback): %v", err)
	}
	if _, err := env.store.Queries().GetDAVObjectForEvent(env.ctx, sqlcgen.GetDAVObjectForEventParams{
		CollectionID: colID,
		EventID:      sql.NullString{String: restoredID, Valid: true},
	}); err != nil {
		t.Fatalf("expected UID-based href fallback to relink dav_objects, err=%v", err)
	}

	// Verify EventTrashLinkToTrash links trash_event_id and marks existing PUT
	// push is_decline = true without creating a new push.
	if _, err := env.store.Writer().ExecContext(env.ctx, `UPDATE dav_pushes SET is_decline = FALSE WHERE collection_id = ? AND href = ?`, colID, row.Uid); err != nil {
		t.Fatalf("clear is_decline: %v", err)
	}
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return env.svc.UpdateEventTrashLinkTx(ctx, q, calendar.EventTrashLink{
			WorkspaceID:  env.workspaceID,
			CalendarID:   calID,
			Action:       calendar.EventTrashLinkToTrash,
			EventID:      restoredID,
			TrashEventID: row.ID,
			UID:          row.Uid,
		})
	}); err != nil {
		t.Fatalf("UpdateEventTrashLinkTx(ToTrash): %v", err)
	}
	markedPush, err := env.store.Queries().GetDAVPush(env.ctx, sqlcgen.GetDAVPushParams{CollectionID: colID, Href: row.Uid})
	if err != nil || !markedPush.IsDecline {
		t.Fatalf("expected EventTrashLinkToTrash to mark existing PUT is_decline=true, got %+v err=%v", markedPush, err)
	}

	// 4. Pre-upgrade queued occurrence decline row (occurrence_rsvp_json == '{}')
	// populates PendingDecline scalar fields cleanly via EventOutboxStateTx.
	const preRID = "2027-04-29T10:00:00Z"
	if _, err := env.store.Writer().ExecContext(env.ctx, `
		UPDATE dav_pushes
		SET is_decline = TRUE, notify = FALSE, comment = 'Pre-upgrade note', recurrence_id = ?, occurrence_rsvp_json = '{}'
		WHERE collection_id = ? AND href = ?`,
		preRID, colID, row.Uid,
	); err != nil {
		t.Fatalf("seed pre-upgrade push row: %v", err)
	}
	var preState calendar.EventOutboxState
	if err := env.store.ReadTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		preState, err = env.svc.EventOutboxStateTx(ctx, q, env.workspaceID, calID, restoredID)
		return err
	}); err != nil {
		t.Fatalf("EventOutboxStateTx(pre-upgrade): %v", err)
	}
	if preState.PendingDecline == nil || preState.PendingDecline.Notify || preState.PendingDecline.Comment != "Pre-upgrade note" ||
		preState.PendingDecline.RecurrenceID != preRID || len(preState.PendingDecline.OccurrenceRSVP) != 0 || preState.PendingDecline.Ical == "" {
		t.Fatalf("unexpected pre-upgrade PendingDecline: %+v", preState.PendingDecline)
	}

	// 4b. Failed sync badge still surfaces via EventOutboxStateTx after the
	// account's connection loses write access (grant_read_only = TRUE).
	if _, err := env.store.Writer().ExecContext(env.ctx,
		`UPDATE dav_pushes SET error = '403 insufficient scope' WHERE collection_id = ? AND href = ?`,
		colID, row.Uid,
	); err != nil {
		t.Fatalf("mark push failed: %v", err)
	}
	if _, err := env.store.Writer().ExecContext(env.ctx,
		`UPDATE dav_connections SET grant_read_only = TRUE WHERE connection_id = ?`,
		connID,
	); err != nil {
		t.Fatalf("set grant_read_only: %v", err)
	}
	var roState calendar.EventOutboxState
	if err := env.store.ReadTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		roState, err = env.svc.EventOutboxStateTx(ctx, q, env.workspaceID, calID, restoredID)
		return err
	}); err != nil {
		t.Fatalf("EventOutboxStateTx(read-only): %v", err)
	}
	if roState.SyncState != "failed" || roState.SyncDetail != "403 insufficient scope" {
		t.Fatalf("read-only EventOutboxStateTx = %+v, want failed badge preserved", roState)
	}
	// Restore grant_read_only = FALSE before contact push check on the same connection.
	if _, err := env.store.Writer().ExecContext(env.ctx,
		`UPDATE dav_connections SET grant_read_only = FALSE WHERE connection_id = ?`,
		connID,
	); err != nil {
		t.Fatalf("clear grant_read_only: %v", err)
	}

	// 5. Contact pushes always persist '{}' in occurrence_rsvp_json.
	bookID := id.MustNew(id.PrefixAddressBook)
	contactColID := id.MustNew(id.PrefixSyncCollection)
	contactID := id.MustNew(id.PrefixContact)
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID:          bookID,
			WorkspaceID: env.workspaceID,
			Name:        "Synced People",
			Slug:        "synced-people",
			Color:       "#3b82f6",
		})
		return err
	}); err != nil {
		t.Fatalf("seed address_books: %v", err)
	}
	if _, err := env.store.Writer().ExecContext(env.ctx, `
		INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, address_book_id)
		VALUES (?, ?, ?, 'contacts', '/ab/synced-people/', 'Synced People', '#3b82f6', 1, ?)`,
		contactColID, connID, env.workspaceID, bookID,
	); err != nil {
		t.Fatalf("seed contact dav_collections: %v", err)
	}
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return env.svc.OnContactUpsertTx(ctx, q, sqlcgen.Contact{
			ID:            contactID,
			WorkspaceID:   env.workspaceID,
			AddressBookID: bookID,
			Card:          "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + contactID + "\r\nFN:Ada Lovelace\r\nEND:VCARD\r\n",
		})
	}); err != nil {
		t.Fatalf("OnContactUpsertTx: %v", err)
	}
	contactPush, err := env.store.Queries().GetCollectionPushForItem(env.ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: contactColID,
		ItemKind:     syncconn.ItemContact,
		ItemID:       contactID,
	})
	if err != nil || contactPush.OccurrenceRsvpJson != "{}" {
		t.Fatalf("contact push occurrence_rsvp_json = %q (err=%v), want '{}'", contactPush.OccurrenceRsvpJson, err)
	}
}
