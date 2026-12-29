package syncconn

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func conflictResourceFromRow(row sqlcgen.SyncConflict) ConflictResource {
	out := ConflictResource{
		ID: row.ID, ConnectionID: row.ConnectionID, CollectionID: row.CollectionID, Kind: row.ItemKind, ItemID: row.EventID,
		Summary: row.Summary, Reason: row.Reason, Detail: row.Detail, LocalOp: row.LocalOp, CreatedAt: row.CreatedAt,
		ETag: calendar.CollectionETag(row.ID, row.Version),
	}
	if row.ItemKind == ItemEvent {
		out.EventID = row.EventID
	}
	return out
}

func conflictLocalCopy(row sqlcgen.SyncConflict) string {
	if row.LocalOp == PushDelete {
		return ""
	}
	return row.LocalIcal
}

// conflictChanges lists the fields that differ in a conflict: event fields for
// an event, Contact or Contact Group fields for a card.
func conflictChanges(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.SyncConflict, collection sqlcgen.DavCollection) []ConflictChange {
	changes := []ConflictChange{}
	if row.ItemKind == ItemEvent {
		for _, change := range calendar.ChangedFields(row.RemoteIcal, conflictLocalCopy(row)) {
			changes = append(changes, ConflictChange(change))
		}
		return changes
	}
	memberName := func(uid string) string {
		card, err := q.GetContactCardByUID(ctx, sqlcgen.GetContactCardByUIDParams{
			WorkspaceID: row.WorkspaceID, AddressBookID: collection.AddressBookID.String, Uid: uid,
		})
		if err != nil {
			return ""
		}
		return contacts.FormattedName(card)
	}
	for _, change := range contacts.ChangedFields(row.RemoteIcal, conflictLocalCopy(row), memberName) {
		changes = append(changes, ConflictChange(change))
	}
	return changes
}

// ListConflicts returns one cursor-paginated page of open Sync Conflicts for
// connectionID.
func (s *Service) ListConflicts(ctx context.Context, workspaceID, connectionID, after string, limit int) (pagination.Page[ConflictResource], error) {
	cursor, err := calendar.ReadCursor(after, id.PrefixSyncConflict)
	if err != nil {
		return pagination.Page[ConflictResource]{}, err
	}
	var rows []sqlcgen.SyncConflict
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspaceID, ID: connectionID}); err != nil {
			return err
		}
		rows, err = q.ListSyncConflicts(ctx, sqlcgen.ListSyncConflictsParams{
			WorkspaceID: workspaceID, ConnectionID: connectionID, AfterID: cursor.ID, PageSize: int64(limit + 1),
		})
		return err
	})
	if err != nil {
		return pagination.Page[ConflictResource]{}, calendar.MapError(err)
	}
	items := make([]ConflictResource, 0, len(rows))
	for _, row := range rows {
		items = append(items, conflictResourceFromRow(row))
	}
	page, err := pagination.BuildPage(items, limit, func(row ConflictResource) pagination.Cursor {
		return pagination.Cursor{ID: row.ID, Timestamp: row.ID}
	})
	return page, calendar.MapError(err)
}

// GetConflict reads both sides and the field diff of one Sync Conflict.
func (s *Service) GetConflict(ctx context.Context, workspaceID, conflictID string) (ConflictDocument, string, error) {
	var doc ConflictDocument
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: workspaceID, ID: conflictID})
		if err != nil {
			return err
		}
		collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspaceID, ID: row.CollectionID})
		if err != nil {
			return err
		}
		connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
		if err != nil {
			return err
		}
		resource := conflictResourceFromRow(row)
		doc = ConflictDocument{
			ConflictResource: resource,
			CalendarID:       collection.CalendarID.String,
			AddressBookID:    collection.AddressBookID.String,
			Writable:         (collection.CalendarID.Valid || collection.AddressBookID.Valid) && !davReadOnly(collection, connectionReadOnly),
			LocalICalendar:   row.LocalIcal,
			RemoteICalendar:  row.RemoteIcal,
			Changes:          conflictChanges(ctx, q, row, collection),
		}
		return nil
	})
	return doc, doc.ETag, calendar.MapError(err)
}

// KeepRemoteConflict resolves conflictID by keeping the provider's copy and
// discarding the saved local edit.
func (s *Service) KeepRemoteConflict(ctx context.Context, p *authctx.Principal, conflictID string) error {
	return s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: workspace, ID: conflictID})
		if err != nil {
			return err
		}
		// The provider's copy is already live, so keeping it only drops the
		// saved local edit.
		if err := q.DeleteSyncConflict(ctx, sqlcgen.DeleteSyncConflictParams{WorkspaceID: workspace, ID: row.ID}); err != nil {
			return err
		}
		return s.recordChangeTx(ctx, q, workspace, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert)
	})
}

// KeepRemoteConflictsThrough resolves all Sync Conflicts on connectionID up to
// and including throughID by keeping the provider's copies.
func (s *Service) KeepRemoteConflictsThrough(ctx context.Context, p *authctx.Principal, connectionID, throughID string) (int64, error) {
	if _, err := id.Parse(id.PrefixSyncConflict, throughID); err != nil {
		return 0, httpx.NewProblem(422, "invalid_sync_conflict", "Supply a valid Sync Conflict ID in through_id.")
	}
	var resolved int64
	err := s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		if _, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: connectionID}); err != nil {
			return err
		}
		var err error
		resolved, err = q.DeleteSyncConflictsThrough(ctx, sqlcgen.DeleteSyncConflictsThroughParams{
			WorkspaceID: workspace, ConnectionID: connectionID, ThroughID: throughID,
		})
		if err != nil {
			return err
		}
		return s.recordChangeTx(ctx, q, workspace, "sync_connection", connectionID, "", "", wsync.OpUpsert)
	})
	return resolved, err
}

// SetConflictPolicy sets how future version collisions on connectionID are
// settled (review, remote_wins, local_wins).
func (s *Service) SetConflictPolicy(ctx context.Context, p *authctx.Principal, connectionID, policy string) error {
	return s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		if _, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: connectionID}); err != nil {
			return err
		}
		if _, err := q.SetSyncConflictPolicy(ctx, sqlcgen.SetSyncConflictPolicyParams{
			ConflictPolicy: policy, WorkspaceID: workspace, ID: connectionID,
		}); err != nil {
			return err
		}
		return s.recordChangeTx(ctx, q, workspace, "sync_connection", connectionID, "", "", wsync.OpUpsert)
	})
}

// OverwriteRemoteConflict makes conflictID's local edit live again and queues
// it for the provider against the provider copy shown in the conflict.
func (s *Service) OverwriteRemoteConflict(ctx context.Context, p *authctx.Principal, conflictID, ifMatch string) error {
	return s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: workspace, ID: conflictID})
		if err != nil {
			return err
		}
		if err := calendar.CheckETag(ifMatch, calendar.CollectionETag(row.ID, row.Version)); err != nil {
			return err
		}
		if err := s.overwriteRemoteTx(ctx, q, row); err != nil {
			return err
		}
		if err := q.DeleteSyncConflict(ctx, sqlcgen.DeleteSyncConflictParams{WorkspaceID: workspace, ID: row.ID}); err != nil {
			return err
		}
		return s.recordChangeTx(ctx, q, workspace, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert)
	})
}

// DuplicateEventConflictTx keeps an event conflict's local edit as a separate
// event with a new UID and resolves the conflict inside the caller's
// transactional-creation write transaction.
func (s *Service) DuplicateEventConflictTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, conflictID, targetCalendarID string) (sqlcgen.CalendarEvent, error) {
	if p == nil {
		return sqlcgen.CalendarEvent{}, authctx.ErrUnauthenticated
	}
	row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: p.WorkspaceID, ID: conflictID})
	if err != nil {
		return sqlcgen.CalendarEvent{}, calendar.MapError(err)
	}
	if row.ItemKind != ItemEvent {
		return sqlcgen.CalendarEvent{}, httpx.NewProblem(409, "wrong_conflict_kind", "This conflict is about a "+itemNoun(row.ItemKind)+". Use duplicateContactSyncConflict to keep a Contact's edit as a separate Contact.")
	}
	if row.LocalOp != PushPut {
		return sqlcgen.CalendarEvent{}, httpx.NewProblem(409, "nothing_to_duplicate", "The local change deleted this event, so there is no edit to copy.")
	}
	target := targetCalendarID
	if target == "" {
		collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: p.WorkspaceID, ID: row.CollectionID})
		if err != nil {
			return sqlcgen.CalendarEvent{}, calendar.MapError(err)
		}
		target = collection.CalendarID.String
	}
	if err := calendar.RequireWritableCalendarTx(ctx, q, p.WorkspaceID, target); err != nil {
		return sqlcgen.CalendarEvent{}, calendar.MapError(err)
	}
	eventID, err := id.New(id.PrefixEvent)
	if err != nil {
		return sqlcgen.CalendarEvent{}, calendar.MapError(err)
	}
	payload, err := calendar.Duplicate(row.LocalIcal, eventID)
	if err != nil {
		return sqlcgen.CalendarEvent{}, calendar.FieldsError(err)
	}
	created, err := s.calendar.InsertEventTx(ctx, q, calendar.OriginImport(), p.WorkspaceID, target, eventID, "", payload)
	if err != nil {
		return sqlcgen.CalendarEvent{}, calendar.MapError(err)
	}
	if err := q.DeleteSyncConflict(ctx, sqlcgen.DeleteSyncConflictParams{WorkspaceID: p.WorkspaceID, ID: row.ID}); err != nil {
		return sqlcgen.CalendarEvent{}, calendar.MapError(err)
	}
	if err := s.recordChangeTx(ctx, q, p.WorkspaceID, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert); err != nil {
		return sqlcgen.CalendarEvent{}, calendar.MapError(err)
	}
	return created, nil
}

// DuplicateContactConflictTx keeps a Contact conflict's local edit as a
// separate Contact with a new UID and resolves the conflict inside the caller's
// transactional-creation write transaction.
func (s *Service) DuplicateContactConflictTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, conflictID, targetBookID string) (sqlcgen.Contact, error) {
	if p == nil {
		return sqlcgen.Contact{}, authctx.ErrUnauthenticated
	}
	row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: p.WorkspaceID, ID: conflictID})
	if err != nil {
		return sqlcgen.Contact{}, calendar.MapError(err)
	}
	switch {
	case row.ItemKind == ItemEvent:
		return sqlcgen.Contact{}, httpx.NewProblem(409, "wrong_conflict_kind", "This conflict is about an event. Use duplicateSyncConflict to keep the edit as a separate event.")
	case row.ItemKind == ItemGroup:
		return sqlcgen.Contact{}, httpx.NewProblem(409, "nothing_to_duplicate", "A Contact Group cannot be kept as a separate copy. Keep the provider's copy, or overwrite it with your edit.")
	case row.LocalOp != PushPut:
		return sqlcgen.Contact{}, httpx.NewProblem(409, "nothing_to_duplicate", "The local change deleted this Contact, so there is no edit to copy.")
	}
	target := targetBookID
	if target == "" {
		collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: p.WorkspaceID, ID: row.CollectionID})
		if err != nil {
			return sqlcgen.Contact{}, calendar.MapError(err)
		}
		target = collection.AddressBookID.String
	}
	if err := contacts.WritableAddressBookTx(ctx, q, p.WorkspaceID, target); err != nil {
		return sqlcgen.Contact{}, err
	}
	entry, err := contacts.InspectDAV(row.LocalIcal)
	if err != nil || entry.Group {
		return sqlcgen.Contact{}, httpx.NewProblem(422, "invalid_vcard", "The saved local edit is not a Contact Outpost can copy.")
	}
	contactID := id.MustNew(id.PrefixContact)
	uid := contacts.NormalizeUID(contactID)
	if err := contacts.EnsureAvailableAddressObjectUIDTx(ctx, q, p.WorkspaceID, target, uid); err != nil {
		return sqlcgen.Contact{}, err
	}
	created, err := s.contacts.InsertContactTx(ctx, q, contacts.OriginImport(), p.WorkspaceID, target, contactID, uid, "",
		contacts.RewriteImportCard(entry.Card, uid, nil))
	if err != nil {
		return sqlcgen.Contact{}, err
	}
	if err := q.DeleteSyncConflict(ctx, sqlcgen.DeleteSyncConflictParams{WorkspaceID: p.WorkspaceID, ID: row.ID}); err != nil {
		return sqlcgen.Contact{}, calendar.MapError(err)
	}
	if err := s.recordChangeTx(ctx, q, p.WorkspaceID, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert); err != nil {
		return sqlcgen.Contact{}, calendar.MapError(err)
	}
	return created, nil
}

// overwriteRemoteTx makes a conflict's local edit live again and queues it for
// the provider against the provider copy the conflict shows.
func (s *Service) overwriteRemoteTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.SyncConflict) error {
	collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: row.WorkspaceID, ID: row.CollectionID})
	if err != nil {
		return err
	}
	if row.ItemKind != ItemEvent {
		return s.overwriteRemoteCardTx(ctx, q, row, collection)
	}
	connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
	if err != nil {
		return err
	}
	if !collection.CalendarID.Valid || davReadOnly(collection, connectionReadOnly) {
		return httpx.NewProblem(403, "read_only_calendar", "Outpost may not change this provider Calendar. Allow changes to it, or keep the edit as a separate event.")
	}
	calendarID := collection.CalendarID.String
	var (
		etag      string
		davObj    sqlcgen.DavObject
		hasDAVObj bool
	)
	if object, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{CollectionID: collection.ID, Href: row.Href}); err == nil {
		etag, davObj, hasDAVObj = object.Etag, object, true
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if etag != row.RemoteEtag {
		return httpx.NewProblem(412, "precondition_failed", "The provider copy changed. Review the conflict again.")
	}
	if _, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: row.Href}); err == nil {
		return httpx.NewProblem(409, "sync_change_pending", "Another change to this event is waiting to be sent to the provider. Try again once it is sent.")
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	event := sqlcgen.CalendarEvent{}
	if row.EventID != "" {
		event, err = q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: row.WorkspaceID, ID: row.EventID})
		switch {
		case errors.Is(err, sql.ErrNoRows) || (err == nil && event.CalendarID != calendarID):
			event = sqlcgen.CalendarEvent{}
		case err != nil:
			return err
		}
	}
	// The local writes below must not queue uploads of their own: the one
	// upload is queued explicitly against the member and version the conflict
	// shows.
	push := davPushSpec{
		Href:         row.Href,
		BaseEtag:     etag,
		Op:           row.LocalOp,
		Ical:         row.LocalIcal,
		Summary:      row.Summary,
		EventID:      row.EventID,
		Quiet:        !row.Notify,
		Comment:      row.Comment,
		IsDecline:    row.IsDecline,
		RecurrenceID: row.RecurrenceID,
	}
	if row.LocalOp == PushDelete {
		if event.ID != "" {
			if err := s.calendar.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
				return err
			}
			push.EventID, push.Ical, push.Summary = event.ID, event.Ical, event.Summary
		}
		if etag == "" {
			return nil // The provider copy is gone too.
		}
		return s.savePush(ctx, q, collection, push)
	}
	payload, err := calendar.Inspect(calendar.StripWireRSVPProps(row.LocalIcal))
	if err != nil {
		return calendar.FieldsError(err)
	}
	if row.IsDecline {
		// "Keep mine" for a single-occurrence declined-to-Trash conflict keeps
		// the live series' local hide EXDATE intact (never resurrecting the
		// declined occurrence live) and re-queues the re-composed wire-ready
		// decline push preserving per-occurrence {notify, comment} metadata.
		if occRID := calendar.NormalizeRecurrenceID(row.RecurrenceID); occRID != "" {
			occRSVP := calendar.DecodeOccurrenceRSVP(row.OccurrenceRsvpJson)
			if len(occRSVP) == 0 {
				occRSVP = map[string]calendar.OccurrenceRSVPIntent{
					occRID: {Notify: row.Notify, Comment: strings.TrimSpace(row.Comment)},
				}
			}
			pushICal := payload.Raw
			push.Summary = payload.Summary
			if event.ID != "" {
				push.EventID = event.ID
				recomposed, rerr := s.recomposeSyncedEventICalTx(ctx, q, event)
				if rerr != nil {
					return rerr
				}
				pushICal = recomposed
			}
			accountAddress, aerr := calendar.AccountAddressTx(ctx, q, row.WorkspaceID, calendarID)
			if aerr != nil {
				return aerr
			}
			stillDeclined := map[string]bool{}
			if accountAddress != "" {
				for _, declinedRID := range calendar.DeclinedOverrideRecurrenceIDs(pushICal, accountAddress) {
					stillDeclined[declinedRID] = true
				}
			}
			ordered := make([]string, 0, len(occRSVP))
			if _, ok := occRSVP[occRID]; ok && (accountAddress == "" || stillDeclined[occRID]) {
				ordered = append(ordered, occRID)
			}
			for _, rid := range sortedOccurrenceRSVPKeys(occRSVP) {
				if rid == occRID || (accountAddress != "" && !stillDeclined[rid]) {
					continue
				}
				ordered = append(ordered, rid)
			}
			if len(ordered) == 0 {
				// All originally declined occurrences from this conflict were
				// already restored/accepted; do not stamp stale RSVP comments
				// or carry stale decline metadata onto the live event push.
				push.Ical = pushICal
				push.Quiet = false
				push.Comment = ""
				push.IsDecline = false
				push.RecurrenceID = ""
				push.OccurrenceRSVP = nil
				return s.savePush(ctx, q, collection, push)
			}
			filtered := make(map[string]calendar.OccurrenceRSVPIntent, len(ordered))
			anyNotify := false
			for _, rid := range ordered {
				intent := occRSVP[rid]
				filtered[rid] = intent
				if intent.Notify {
					anyNotify = true
				}
				pushICal = calendar.WithCommentForOccurrence(pushICal, rid, intent.Comment)
			}
			primaryRID := ordered[0]
			push.Ical = pushICal
			push.Quiet = !anyNotify
			push.Comment = filtered[primaryRID].Comment
			push.RecurrenceID = primaryRID
			push.OccurrenceRSVP = filtered
			return s.savePush(ctx, q, collection, push)
		}
		wireWholeDecline := func(raw string) string {
			return calendar.WithCommentForOccurrence(raw, "", strings.TrimSpace(row.Comment))
		}
		// "Keep mine" for a whole-event declined-to-Trash conflict updates the
		// linked Trash copy in place (sanitized of wire-only RSVP lines)
		// without inserting a duplicate live event, and re-queues the
		// wire-ready decline push preserving notify, comment, and is_decline.
		var trashed sqlcgen.CalendarEventTrash
		hasTrash := false
		if hasDAVObj && davObj.TrashEventID.Valid {
			if tRow, terr := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: row.WorkspaceID,
				ID:          davObj.TrashEventID.String,
				CalendarID:  collection.CalendarID,
			}); terr == nil {
				trashed, hasTrash = tRow, true
			} else if !errors.Is(terr, sql.ErrNoRows) {
				return terr
			}
		}
		if !hasTrash && row.EventID != "" {
			if tRow, terr := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: row.WorkspaceID,
				ID:          row.EventID,
				CalendarID:  collection.CalendarID,
			}); terr == nil {
				trashed, hasTrash = tRow, true
			} else if !errors.Is(terr, sql.ErrNoRows) {
				return terr
			}
		}
		if !hasTrash {
			if tRow, terr := q.FindTrashedDeclinedEventByCalendarUID(ctx, sqlcgen.FindTrashedDeclinedEventByCalendarUIDParams{
				WorkspaceID: row.WorkspaceID,
				CalendarID:  collection.CalendarID,
				Uid:         payload.UID,
			}); terr == nil {
				trashed, hasTrash = tRow, true
			} else if !errors.Is(terr, sql.ErrNoRows) {
				return terr
			}
		}
		if hasTrash {
			if err := s.calendar.UpdateTrashedDeclineTx(ctx, q, row.WorkspaceID, trashed.ID, payload, ""); err != nil {
				return err
			}
			if hasDAVObj {
				if err := q.LinkDAVObjectTrash(ctx, sqlcgen.LinkDAVObjectTrashParams{
					CollectionID: collection.ID,
					Href:         row.Href,
					TrashEventID: sql.NullString{String: trashed.ID, Valid: true},
				}); err != nil {
					return err
				}
			}
			push.EventID, push.Ical, push.Summary = trashed.ID, wireWholeDecline(payload.Raw), payload.Summary
			return s.savePush(ctx, q, collection, push)
		}
		if event.ID != "" {
			event, err = s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), event, calendarID, payload)
			if err != nil {
				return err
			}
			push.EventID, push.Ical, push.Summary = event.ID, wireWholeDecline(event.Ical), event.Summary
			return s.savePush(ctx, q, collection, push)
		}
		// Trash row was already permanently purged: re-queue the decline push
		// without inserting a duplicate live event.
		push.Ical, push.Summary = wireWholeDecline(payload.Raw), payload.Summary
		return s.savePush(ctx, q, collection, push)
	}
	livePayload, err := s.calendar.HideDeclinedOccurrencesOnLocalPayloadTx(ctx, q, row.WorkspaceID, calendarID, payload)
	if err != nil {
		return err
	}
	if event.ID != "" {
		event, err = s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), event, calendarID, livePayload)
	} else {
		var eventID string
		if eventID, err = id.New(id.PrefixEvent); err != nil {
			return err
		}
		event, err = s.calendar.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), row.WorkspaceID, calendarID, eventID, "", livePayload)
	}
	if err != nil {
		return err
	}
	pushICal, err := s.recomposeSyncedEventICalTx(ctx, q, event)
	if err != nil {
		return err
	}
	push.EventID, push.Ical, push.Summary = event.ID, pushICal, event.Summary
	return s.savePush(ctx, q, collection, push)
}

func (s *Service) overwriteRemoteCardTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.SyncConflict, collection sqlcgen.DavCollection) error {
	connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
	if err != nil {
		return err
	}
	if !collection.AddressBookID.Valid || davReadOnly(collection, connectionReadOnly) {
		return httpx.NewProblem(403, "read_only_address_book", "Outpost may not change this provider Address Book. Allow changes to it, or keep the edit as a separate Contact.")
	}
	bookID := collection.AddressBookID.String
	mirror, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: row.Href})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if mirror.Etag != row.RemoteEtag {
		return httpx.NewProblem(412, "precondition_failed", "The provider copy changed. Review the conflict again.")
	}
	if _, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: row.Href}); err == nil {
		return httpx.NewProblem(409, "sync_change_pending", "Another change to this "+itemNoun(row.ItemKind)+" is waiting to be sent to the provider. Try again once it is sent.")
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	// The local writes below must not queue uploads of their own: the one
	// upload is queued explicitly against the member and version the conflict
	// shows.
	push := davPushSpec{
		Href: row.Href, BaseEtag: mirror.Etag, ItemKind: row.ItemKind, Op: row.LocalOp, Ical: row.LocalIcal, Summary: row.Summary,
	}
	item := davCard{kind: row.ItemKind, id: davCardLocalID(mirror), workspace: row.WorkspaceID}
	if row.LocalOp == PushDelete {
		if item.id != "" {
			card, err := loadCard(ctx, q, item)
			if err != nil {
				return err
			}
			if err := s.removeSyncedCardTx(ctx, q, row.WorkspaceID, row.ItemKind, item.id); err != nil {
				return err
			}
			push.EventID, push.Ical = item.id, contacts.WireCard(card)
		}
		if mirror.Etag == "" {
			return nil // The provider copy is gone too.
		}
		return s.savePush(ctx, q, collection, push)
	}
	stored := map[string]sqlcgen.DavCard{}
	if mirror.Href != "" {
		stored[row.Href] = mirror
	}
	usable, err := s.applyRemoteCardTx(ctx, q, collection, bookID, stored,
		providersync.Object{Href: row.Href, ETag: mirror.Etag, Data: row.LocalIcal}, map[string]bool{}, nil)
	if err != nil {
		return err
	}
	applied, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: row.Href})
	if err != nil {
		return err
	}
	if !usable || davCardLocalID(applied) == "" {
		return httpx.NewProblem(422, "invalid_vcard", "The saved local edit is not a "+itemNoun(row.ItemKind)+" Outpost can restore.")
	}
	item.id = davCardLocalID(applied)
	card, err := loadCard(ctx, q, item)
	if err != nil {
		return err
	}
	push.EventID, push.Ical, push.Summary = item.id, contacts.WireCard(card), cardSummary(card)
	return s.savePush(ctx, q, collection, push)
}
