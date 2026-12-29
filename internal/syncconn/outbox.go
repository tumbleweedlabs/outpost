package syncconn

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// OnEventUpsertTx implements calendar.ProviderOutbox. It records, inside the
// caller's write transaction, that a local Calendar event change must be
// uploaded to its upstream provider.
func (s *Service) OnEventUpsertTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	return s.noteDAVPut(ctx, q, event)
}

// OnEventDeclineTx implements calendar.ProviderOutbox. It durably records a
// synced Received Invitation decline push (with notify and optional comment).
// When opts.ToTrash is true for a whole event (opts.RecurrenceID == ""), it
// links dav_objects.trash_event_id to event.ID so whole-event Trash sync and
// restore preserve the provider identity. For single recurring occurrences
// (opts.RecurrenceID != ""), the parent series stays live and outbound sync
// re-composes the provider payload with all hidden declined RECURRENCE-ID
// overrides (removing local hide EXDATEs).
func (s *Service) OnEventDeclineTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent, opts calendar.EventDeclinePushOptions) error {
	collection, ok, err := davTarget(ctx, q, event.WorkspaceID, event.CalendarID)
	if !ok || err != nil {
		return err
	}
	href, etag, err := davObjectFor(ctx, q, collection, event)
	if err != nil {
		return err
	}
	rid := calendar.NormalizeRecurrenceID(opts.RecurrenceID)
	if opts.ToTrash && rid == "" {
		if err := q.LinkDAVObjectTrash(ctx, sqlcgen.LinkDAVObjectTrashParams{
			CollectionID: collection.ID,
			Href:         href,
			TrashEventID: sql.NullString{String: event.ID, Valid: true},
		}); err != nil {
			return err
		}
	}
	pushICal, err := s.recomposeSyncedEventICalTx(ctx, q, event)
	if err != nil {
		return err
	}
	trimmedComment := strings.TrimSpace(opts.Comment)
	pushICal = calendar.WithCommentForOccurrence(pushICal, rid, trimmedComment)
	notify := opts.Notify
	var occRSVP map[string]calendar.OccurrenceRSVPIntent
	if opts.ToTrash && rid != "" {
		occRSVP = map[string]calendar.OccurrenceRSVPIntent{
			rid: {Notify: opts.Notify, Comment: trimmedComment},
		}
		// If another unsent single-occurrence decline is already queued on
		// this series, preserve its RSVP comment(s) and notify preference(s)
		// in structured occurrence_rsvp_json and wire-ready pushICal, and for
		// CalDAV's single-PUT Schedule-Reply header never silently downgrade an
		// earlier notify=true on another still-declined occurrence.
		if existing, perr := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: href}); perr == nil && existing.Op == PushPut && existing.IsDecline {
			accountAddress, aerr := calendar.AccountAddressTx(ctx, q, event.WorkspaceID, event.CalendarID)
			if aerr != nil {
				return aerr
			}
			stillDeclined := map[string]bool{}
			if accountAddress != "" {
				for _, declinedRID := range calendar.DeclinedOverrideRecurrenceIDs(pushICal, accountAddress) {
					stillDeclined[declinedRID] = true
				}
			}
			prevOcc := queuedOccurrenceRSVP(existing, accountAddress)
			for _, prevRID := range sortedOccurrenceRSVPKeys(prevOcc) {
				if prevRID == rid {
					continue
				}
				if accountAddress != "" && !stillDeclined[prevRID] {
					continue
				}
				intent := prevOcc[prevRID]
				occRSVP[prevRID] = intent
				if intent.Notify {
					notify = true
				}
				pushICal = calendar.WithCommentForOccurrence(pushICal, prevRID, intent.Comment)
			}
		} else if perr != nil && !errors.Is(perr, sql.ErrNoRows) {
			return perr
		}
	}
	return s.savePush(ctx, q, collection, davPushSpec{
		Href:           href,
		EventID:        event.ID,
		Op:             PushPut,
		BaseEtag:       etag,
		Ical:           pushICal,
		Summary:        event.Summary,
		Quiet:          !notify,
		Comment:        trimmedComment,
		IsDecline:      opts.ToTrash,
		RecurrenceID:   rid,
		OccurrenceRSVP: occRSVP,
	})
}

// OnEventTrashDeclinedLocalTx implements calendar.ProviderOutbox. It links
// dav_objects.trash_event_id to an already-declined synced event moving to
// Trash locally without queuing any upstream push or delete. If a PUT push is
// already queued for the same member (e.g. a retrying 503), it marks that row
// is_decline = TRUE so a subsequent 412 or pull never resurrects a duplicate
// live event beside Trash.
func (s *Service) OnEventTrashDeclinedLocalTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	collection, ok, err := davTarget(ctx, q, event.WorkspaceID, event.CalendarID)
	if !ok || err != nil {
		return err
	}
	href, _, err := davObjectFor(ctx, q, collection, event)
	if err != nil {
		return err
	}
	if err := q.LinkDAVObjectTrash(ctx, sqlcgen.LinkDAVObjectTrashParams{
		CollectionID: collection.ID,
		Href:         href,
		TrashEventID: sql.NullString{String: event.ID, Valid: true},
	}); err != nil {
		return err
	}
	return q.MarkDAVPushDecline(ctx, sqlcgen.MarkDAVPushDeclineParams{
		CollectionID: collection.ID,
		Href:         href,
	})
}

// OnEventRestoreDeclinedTx implements calendar.ProviderOutbox. It re-links
// dav_objects from trash_event_id back to the restored live event_id without
// queuing any upstream push.
func (s *Service) OnEventRestoreDeclinedTx(ctx context.Context, q *sqlcgen.Queries, trashID string, restored sqlcgen.CalendarEvent) error {
	collection, ok, err := davTarget(ctx, q, restored.WorkspaceID, restored.CalendarID)
	if !ok || err != nil {
		return err
	}
	relinked, err := q.RelinkDAVObjectFromTrash(ctx, sqlcgen.RelinkDAVObjectFromTrashParams{
		CollectionID: collection.ID,
		EventID:      sql.NullString{String: restored.ID, Valid: true},
		TrashEventID: sql.NullString{String: trashID, Valid: true},
	})
	if err != nil {
		return err
	}
	if relinked == 0 && restored.Uid != "" {
		if _, err := q.RelinkDAVObjectByHref(ctx, sqlcgen.RelinkDAVObjectByHrefParams{
			CollectionID: collection.ID,
			EventID:      sql.NullString{String: restored.ID, Valid: true},
			Href:         restored.Uid,
		}); err != nil {
			return err
		}
	}
	if restored.ID != trashID {
		if err := q.UpdateDAVPushEventID(ctx, sqlcgen.UpdateDAVPushEventIDParams{
			CollectionID: collection.ID,
			OldEventID:   trashID,
			NewEventID:   restored.ID,
		}); err != nil {
			return err
		}
	}
	return nil
}

// OnEventDeleteTx implements calendar.ProviderOutbox. It records, inside the
// caller's write transaction, that a deleted event leaving a synced Calendar
// must be removed from its upstream provider.
func (s *Service) OnEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	return s.noteDAVDelete(ctx, q, event)
}

// EventSyncStateTx implements calendar.ProviderOutbox. It reports whether the
// event currently has a pending or failing upload.
func (s *Service) EventSyncStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, eventID string) (string, string, error) {
	return eventSyncState(ctx, q, workspaceID, eventID)
}

// HasPendingEventDeleteTx implements calendar.ProviderOutbox. It reports
// whether a synced Calendar still has an unsent delete push queued for eventID.
func (s *Service) HasPendingEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, eventID string) (bool, error) {
	collection, ok, err := davTarget(ctx, q, workspaceID, calendarID)
	if !ok || err != nil {
		return false, err
	}
	push, err := q.GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: collection.ID,
		EventID:      eventID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return push.Op == PushDelete, nil
}

// OnContactUpsertTx implements contacts.ProviderOutbox. It records, inside the
// caller's write transaction, that a local Contact change must be uploaded to
// its upstream provider.
func (s *Service) OnContactUpsertTx(ctx context.Context, q *sqlcgen.Queries, contact sqlcgen.Contact) error {
	return s.noteCardPut(ctx, q, contactCard(contact))
}

// OnContactDeleteTx implements contacts.ProviderOutbox. It records, inside the
// caller's write transaction, that a deleted Contact leaving a synced Address
// Book must be removed from its upstream provider.
func (s *Service) OnContactDeleteTx(ctx context.Context, q *sqlcgen.Queries, contact sqlcgen.Contact) error {
	return s.noteCardDelete(ctx, q, contactCard(contact))
}

// HasPendingContactDeleteTx implements contacts.ProviderOutbox. It reports
// whether a synced Address Book still has an unsent delete push queued for
// contactID.
func (s *Service) HasPendingContactDeleteTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, contactID string) (bool, error) {
	collection, ok, err := cardTarget(ctx, q, workspaceID, bookID)
	if !ok || err != nil {
		return false, err
	}
	push, err := q.GetCollectionPushForItem(ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: collection.ID,
		ItemKind:     ItemContact,
		ItemID:       contactID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return push.Op == PushDelete, nil
}

// OnGroupUpsertTx implements contacts.ProviderOutbox. It records, inside the
// caller's write transaction, that a local Contact Group change must be
// uploaded to its upstream provider.
func (s *Service) OnGroupUpsertTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup) error {
	return s.noteCardPut(ctx, q, groupCard(group))
}

// OnGroupDeleteTx implements contacts.ProviderOutbox. It records, inside the
// caller's write transaction, that a deleted Contact Group leaving a synced
// Address Book must be removed from its upstream provider.
func (s *Service) OnGroupDeleteTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup) error {
	return s.noteCardDelete(ctx, q, groupCard(group))
}

// eventSyncState reports an unsent or failing upload of the event.
func eventSyncState(ctx context.Context, q *sqlcgen.Queries, workspace, eventID string) (state, detail string, err error) {
	push, err := q.GetDAVPushForEvent(ctx, sqlcgen.GetDAVPushForEventParams{WorkspaceID: workspace, EventID: eventID})
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	if push.Error != "" {
		return "failed", push.Error, nil
	}
	return "pending", "", nil
}

// davTarget is the followed collection behind a synced Calendar.
func davTarget(ctx context.Context, q *sqlcgen.Queries, workspace, calendarID string) (sqlcgen.DavCollection, bool, error) {
	collection, err := q.GetDAVCollectionForCalendar(ctx, sqlcgen.GetDAVCollectionForCalendarParams{
		WorkspaceID: workspace, CalendarID: sql.NullString{String: calendarID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return collection, false, nil
	}
	return collection, err == nil, err
}

// davObjectFor finds where an event lives on the provider and which provider
// version Outpost last saw. A new event gets a fresh member URL.
func davObjectFor(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, event sqlcgen.CalendarEvent) (href, etag string, err error) {
	object, err := q.GetDAVObjectForEvent(ctx, sqlcgen.GetDAVObjectForEventParams{
		CollectionID: collection.ID, EventID: sql.NullString{String: event.ID, Valid: true},
	})
	if err == nil {
		return object.Href, object.Etag, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	object, err = q.GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: collection.ID, TrashEventID: sql.NullString{String: event.ID, Valid: true},
	})
	if err == nil {
		return object.Href, object.Etag, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	push, err := q.GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{CollectionID: collection.ID, EventID: event.ID})
	if err == nil {
		return push.Href, push.BaseEtag, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	kind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: collection.WorkspaceID, ID: collection.ConnectionID})
	if err != nil {
		return "", "", err
	}
	if kind == KindGoogle {
		// A Google object is named by its iCalendar UID, which Google keeps
		// as the event's iCalUID.
		return event.Uid, "", nil
	}
	// A new event keeps the member name a native client chose, so a phone and
	// the provider agree on its URL.
	return strings.TrimSuffix(collection.Href, "/") + "/" + dav.MemberSegment(calendar.DAVEventName(event.ID, event.DavName)), "", nil
}

// davPushSpec describes one queued outbound provider change. Quiet defaults to
// false (notify = true) so normal creates, edits, and organizer deletes keep
// provider notifications enabled unless explicitly silenced.
type davPushSpec struct {
	Href           string
	ItemKind       string
	EventID        string
	Op             string
	BaseEtag       string
	Ical           string
	Summary        string
	Quiet          bool
	Comment        string
	IsDecline      bool
	RecurrenceID   string
	OccurrenceRSVP map[string]calendar.OccurrenceRSVPIntent
}

// queuedOccurrenceRSVP extracts per-occurrence {notify, comment} intents from
// an existing queued decline push. Post-upgrade rows store structured metadata
// in occurrence_rsvp_json; pre-upgrade rows (occurrence_rsvp_json == "{}" or
// empty) fall back cleanly to scalar (notify, comment, recurrence_id) plus any
// existing RSVP comments on other declined overrides in existing.Ical.
func queuedOccurrenceRSVP(existing sqlcgen.DavPush, accountAddress string) map[string]calendar.OccurrenceRSVPIntent {
	if occ := calendar.DecodeOccurrenceRSVP(existing.OccurrenceRsvpJson); len(occ) > 0 {
		return occ
	}
	out := map[string]calendar.OccurrenceRSVPIntent{}
	prevRID := calendar.NormalizeRecurrenceID(existing.RecurrenceID)
	if prevRID != "" {
		comment := strings.TrimSpace(existing.Comment)
		if comment == "" {
			comment = calendar.RSVPCommentForOccurrence(existing.Ical, prevRID)
		}
		out[prevRID] = calendar.OccurrenceRSVPIntent{
			Notify:  existing.Notify,
			Comment: comment,
		}
	}
	if accountAddress != "" {
		for _, rid := range calendar.DeclinedOverrideRecurrenceIDs(existing.Ical, accountAddress) {
			if _, seen := out[rid]; seen {
				continue
			}
			out[rid] = calendar.OccurrenceRSVPIntent{
				Notify:  existing.Notify,
				Comment: calendar.RSVPCommentForOccurrence(existing.Ical, rid),
			}
		}
	}
	return out
}

func sortedOccurrenceRSVPKeys(m map[string]calendar.OccurrenceRSVPIntent) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// recomposeSyncedEventICalTx builds the outbound provider iCalendar payload for
// event by removing local hide EXDATEs and merging back every active declined
// RECURRENCE-ID override retained in Calendar Trash or post-purge suppression.
func (s *Service) recomposeSyncedEventICalTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) (string, error) {
	overrides, err := calendar.LoadHiddenDeclinedOccurrenceOverridesTx(ctx, q, event.WorkspaceID, event.CalendarID, event.Uid)
	if err != nil {
		return "", err
	}
	if len(overrides) == 0 {
		return event.Ical, nil
	}
	return calendar.RecomposeDeclinedOccurrences(ctx, event.Ical, overrides)
}

// noteDAVPut records, in the transaction of a local change, that the event
// must be uploaded to its provider. If an unsent single-occurrence decline push
// is already queued for the same series, any occurrence that is still declined
// in the recomposed payload retains its notify/comment/recurrence_id metadata
// so a later non-decline edit never silently flips a quiet decline to notify
// or drops its note.
func (s *Service) noteDAVPut(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	collection, ok, err := davTarget(ctx, q, event.WorkspaceID, event.CalendarID)
	if !ok || err != nil {
		return err
	}
	href, etag, err := davObjectFor(ctx, q, collection, event)
	if err != nil {
		return err
	}
	pushICal, err := s.recomposeSyncedEventICalTx(ctx, q, event)
	if err != nil {
		return err
	}
	spec := davPushSpec{
		Href: href, EventID: event.ID, Op: PushPut, BaseEtag: etag, Ical: pushICal, Summary: event.Summary,
	}
	if existing, perr := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: href}); perr == nil && existing.Op == PushPut && existing.IsDecline {
		accountAddress, aerr := calendar.AccountAddressTx(ctx, q, event.WorkspaceID, event.CalendarID)
		if aerr != nil {
			return aerr
		}
		stillDeclined := map[string]bool{}
		if accountAddress != "" {
			for _, rid := range calendar.DeclinedOverrideRecurrenceIDs(pushICal, accountAddress) {
				stillDeclined[rid] = true
			}
		}
		prevOcc := queuedOccurrenceRSVP(existing, accountAddress)
		prevRID := calendar.NormalizeRecurrenceID(existing.RecurrenceID)
		ordered := make([]string, 0, len(prevOcc))
		if prevRID != "" && stillDeclined[prevRID] {
			if _, ok := prevOcc[prevRID]; ok {
				ordered = append(ordered, prevRID)
			}
		}
		for _, rid := range sortedOccurrenceRSVPKeys(prevOcc) {
			if rid == prevRID || !stillDeclined[rid] {
				continue
			}
			ordered = append(ordered, rid)
		}
		if len(ordered) > 0 {
			occRSVP := make(map[string]calendar.OccurrenceRSVPIntent, len(ordered))
			anyNotify := false
			for _, rid := range ordered {
				intent := prevOcc[rid]
				occRSVP[rid] = intent
				if intent.Notify {
					anyNotify = true
				}
				pushICal = calendar.WithCommentForOccurrence(pushICal, rid, intent.Comment)
			}
			primaryRID := ordered[0]
			spec.Ical = pushICal
			spec.Quiet = !anyNotify
			spec.Comment = occRSVP[primaryRID].Comment
			spec.IsDecline = true
			spec.RecurrenceID = primaryRID
			spec.OccurrenceRSVP = occRSVP
		}
	} else if perr != nil && !errors.Is(perr, sql.ErrNoRows) {
		return perr
	}
	return s.savePush(ctx, q, collection, spec)
}

// noteDAVDelete records that an event leaving a synced Calendar must be
// removed from the provider. A new event that never reached the provider is
// simply forgotten. Legacy/native plain DELETE of a synced Received Invitation
// suppresses provider notifications (sendUpdates=none / Schedule-Reply: F).
func (s *Service) noteDAVDelete(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	collection, ok, err := davTarget(ctx, q, event.WorkspaceID, event.CalendarID)
	if !ok || err != nil {
		return err
	}
	href, etag, err := davObjectFor(ctx, q, collection, event)
	if err != nil {
		return err
	}
	if etag == "" {
		if _, err := q.GetDAVObjectForEvent(ctx, sqlcgen.GetDAVObjectForEventParams{
			CollectionID: collection.ID, EventID: sql.NullString{String: event.ID, Valid: true},
		}); errors.Is(err, sql.ErrNoRows) {
			// Never uploaded. A running upload that lands anyway is removed
			// again when its result is recorded.
			return q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: collection.ID, Href: href})
		} else if err != nil {
			return err
		}
	}
	quiet := false
	if address, err := calendar.AccountAddressTx(ctx, q, event.WorkspaceID, event.CalendarID); err != nil {
		return err
	} else if address != "" && calendar.IsSyncedReceivedInvitation(event.Ical, address) {
		quiet = true
	}
	return s.savePush(ctx, q, collection, davPushSpec{
		Href: href, EventID: event.ID, Op: PushDelete, BaseEtag: etag, Ical: event.Ical, Summary: event.Summary, Quiet: quiet,
	})
}

func (s *Service) savePush(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, spec davPushSpec) error {
	itemKind := spec.ItemKind
	if itemKind == "" {
		itemKind = ItemEvent
	}
	push := sqlcgen.UpsertDAVPushParams{
		CollectionID:       collection.ID,
		Href:               spec.Href,
		WorkspaceID:        collection.WorkspaceID,
		ConnectionID:       collection.ConnectionID,
		ItemKind:           itemKind,
		EventID:            spec.EventID,
		Op:                 spec.Op,
		BaseEtag:           spec.BaseEtag,
		Ical:               spec.Ical,
		Summary:            spec.Summary,
		Notify:             !spec.Quiet,
		Comment:            spec.Comment,
		IsDecline:          spec.IsDecline,
		RecurrenceID:       spec.RecurrenceID,
		OccurrenceRsvpJson: calendar.EncodeOccurrenceRSVP(spec.OccurrenceRSVP),
		Now:                s.Now(),
	}
	if err := q.UpsertDAVPush(ctx, push); err != nil {
		return err
	}
	if _, err := s.EnqueueSyncTx(ctx, q, collection.WorkspaceID, collection.ConnectionID); err != nil {
		return err
	}
	return s.recordChangeTx(ctx, q, collection.WorkspaceID, "sync_connection", collection.ConnectionID, "", "", wsync.OpUpsert)
}

// isCard reports whether a queued change carries a Contact or Contact Group
// card rather than an event, which an older change names with no kind.
func isCard(kind string) bool {
	return kind != ItemEvent && kind != ""
}

// cardTarget is the followed collection behind a synced Address Book, whose
// card changes go to its provider.
func cardTarget(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string) (sqlcgen.DavCollection, bool, error) {
	collection, err := q.GetDAVCollectionForAddressBook(ctx, sqlcgen.GetDAVCollectionForAddressBookParams{
		WorkspaceID: workspace, AddressBookID: sql.NullString{String: bookID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return collection, false, nil
	}
	if err != nil {
		return collection, false, err
	}
	return collection, true, nil
}

// davCard is one Contact or Contact Group as the queue sees it.
type davCard struct {
	kind, id, workspace, bookID string
	davName                     sql.NullString
	card, summary               string
}

func contactCard(row sqlcgen.Contact) davCard {
	return davCard{
		kind: ItemContact, id: row.ID, workspace: row.WorkspaceID, bookID: row.AddressBookID,
		davName: row.DavName, card: row.Card, summary: contacts.FormattedName(row.Card),
	}
}

func groupCard(row sqlcgen.ContactGroup) davCard {
	return davCard{
		kind: ItemGroup, id: row.ID, workspace: row.WorkspaceID, bookID: row.AddressBookID,
		davName: row.DavName, card: row.Card, summary: row.Name,
	}
}

// cardObjectFor finds where a card lives on the provider and which provider
// version Outpost last saw. A new card gets a fresh member URL.
func cardObjectFor(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, item davCard) (href, etag string, known bool, err error) {
	stored, err := q.GetDAVCardForItem(ctx, sqlcgen.GetDAVCardForItemParams{
		CollectionID: collection.ID, Kind: item.kind, ItemID: sql.NullString{String: item.id, Valid: true},
	})
	if err == nil {
		return stored.Href, stored.Etag, true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", false, err
	}
	push, err := q.GetCollectionPushForItem(ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: collection.ID, ItemKind: item.kind, ItemID: item.id,
	})
	if err == nil {
		return push.Href, push.BaseEtag, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", false, err
	}
	return strings.TrimSuffix(collection.Href, "/") + "/" + dav.MemberSegment(contacts.DAVCardName(item.id, item.davName)), "", false, nil
}

// noteCardPut records, in the transaction of a local change, that a card must
// be uploaded to its provider.
func (s *Service) noteCardPut(ctx context.Context, q *sqlcgen.Queries, item davCard) error {
	collection, ok, err := cardTarget(ctx, q, item.workspace, item.bookID)
	if !ok || err != nil {
		return err
	}
	href, etag, _, err := cardObjectFor(ctx, q, collection, item)
	if err != nil {
		return err
	}
	return s.savePush(ctx, q, collection, davPushSpec{
		Href: href, ItemKind: item.kind, EventID: item.id, Op: PushPut, BaseEtag: etag, Ical: contacts.WireCard(item.card), Summary: item.summary,
	})
}

// noteCardDelete records that a card leaving a synced Address Book must be
// removed from the provider. It runs before the local row goes, while the
// stored provider member still points at it. A card that never reached the
// provider is simply forgotten.
func (s *Service) noteCardDelete(ctx context.Context, q *sqlcgen.Queries, item davCard) error {
	collection, ok, err := cardTarget(ctx, q, item.workspace, item.bookID)
	if !ok || err != nil {
		return err
	}
	href, etag, known, err := cardObjectFor(ctx, q, collection, item)
	if err != nil {
		return err
	}
	if etag == "" && !known {
		pending, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: href})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && !pending.CreateSent) {
			return q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: collection.ID, Href: href})
		}
		if err != nil {
			return err
		}
		// A create was sent and its answer lost: the contact may be on the
		// provider, so the change becomes its deletion.
	}
	if item.card == "" {
		// Bulk actions drop large cards; the conflict copy needs the card.
		if item.card, err = loadCard(ctx, q, item); err != nil {
			return err
		}
	}
	return s.savePush(ctx, q, collection, davPushSpec{
		Href: href, ItemKind: item.kind, EventID: item.id, Op: PushDelete, BaseEtag: etag, Ical: item.card, Summary: item.summary,
	})
}

func loadCard(ctx context.Context, q *sqlcgen.Queries, item davCard) (string, error) {
	if item.kind == ItemGroup {
		row, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: item.workspace, ID: item.id})
		return row.Card, err
	}
	row, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: item.workspace, ID: item.id})
	return row.Card, err
}

// loadCardIn returns a card's current text when it still lives in bookID.
func loadCardIn(ctx context.Context, q *sqlcgen.Queries, item davCard, bookID string) (*string, error) {
	if item.kind == ItemGroup {
		row, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: item.workspace, ID: item.id})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && row.AddressBookID != bookID) {
			return nil, nil
		}
		return &row.Card, err
	}
	row, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: item.workspace, ID: item.id})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && row.AddressBookID != bookID) {
		return nil, nil
	}
	return &row.Card, err
}
