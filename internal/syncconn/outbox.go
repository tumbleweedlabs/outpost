package syncconn

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// QueueEventPushTx implements calendar.ProviderOutbox. It persists a
// pre-composed, wire-ready outbound event PUT or DELETE inside the caller's
// SQLite write transaction (atomically linking dav_objects.trash_event_id when
// LinkTrashEventID is set, cleaning up never-uploaded deletes without queuing
// an upstream DELETE, and silently no-oping for non-synced Calendars).
func (s *Service) QueueEventPushTx(ctx context.Context, q *sqlcgen.Queries, intent calendar.EventPushIntent) error {
	collection, ok, err := davTarget(ctx, q, intent.WorkspaceID, intent.CalendarID)
	if !ok || err != nil {
		return err
	}
	href, etag, err := davObjectForIdentity(ctx, q, collection, intent.EventID, intent.UID, intent.DavName)
	if err != nil {
		return err
	}
	switch intent.Op {
	case calendar.EventPushPut:
		if intent.LinkTrashEventID != "" {
			if err := q.LinkDAVObjectTrash(ctx, sqlcgen.LinkDAVObjectTrashParams{
				CollectionID: collection.ID,
				Href:         href,
				TrashEventID: sql.NullString{String: intent.LinkTrashEventID, Valid: true},
			}); err != nil {
				return err
			}
		}
		return s.savePush(ctx, q, collection, davPushSpec{
			Href:           href,
			EventID:        intent.EventID,
			Op:             PushPut,
			BaseEtag:       etag,
			Ical:           intent.Ical,
			Summary:        intent.Summary,
			Quiet:          !intent.Notify,
			Comment:        strings.TrimSpace(intent.Comment),
			IsDecline:      intent.IsDecline,
			RecurrenceID:   calendar.NormalizeRecurrenceID(intent.RecurrenceID),
			OccurrenceRSVP: intent.OccurrenceRSVP,
		})
	case calendar.EventPushDelete:
		if etag == "" {
			if _, err := q.GetDAVObjectForEvent(ctx, sqlcgen.GetDAVObjectForEventParams{
				CollectionID: collection.ID,
				EventID:      sql.NullString{String: intent.EventID, Valid: true},
			}); errors.Is(err, sql.ErrNoRows) {
				// Never uploaded. A running upload that lands anyway is removed
				// again when its result is recorded.
				return q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: collection.ID, Href: href})
			} else if err != nil {
				return err
			}
		}
		return s.savePush(ctx, q, collection, davPushSpec{
			Href:     href,
			EventID:  intent.EventID,
			Op:       PushDelete,
			BaseEtag: etag,
			Ical:     intent.Ical,
			Summary:  intent.Summary,
			Quiet:    !intent.Notify,
		})
	default:
		return fmt.Errorf("syncconn: unknown event push op %q", intent.Op)
	}
}

// UpdateEventTrashLinkTx implements calendar.ProviderOutbox. It performs a
// local-only provider-object identity link update between live calendar_events
// and calendar_event_trash without queuing any upstream push or waking sync.
func (s *Service) UpdateEventTrashLinkTx(ctx context.Context, q *sqlcgen.Queries, link calendar.EventTrashLink) error {
	collection, ok, err := davTarget(ctx, q, link.WorkspaceID, link.CalendarID)
	if !ok || err != nil {
		return err
	}
	switch link.Action {
	case calendar.EventTrashLinkToTrash:
		trashID := link.TrashEventID
		if trashID == "" {
			trashID = link.EventID
		}
		href, _, err := davObjectForIdentity(ctx, q, collection, link.EventID, link.UID, link.DavName)
		if err != nil {
			return err
		}
		if err := q.LinkDAVObjectTrash(ctx, sqlcgen.LinkDAVObjectTrashParams{
			CollectionID: collection.ID,
			Href:         href,
			TrashEventID: sql.NullString{String: trashID, Valid: true},
		}); err != nil {
			return err
		}
		return q.MarkDAVPushDecline(ctx, sqlcgen.MarkDAVPushDeclineParams{
			CollectionID: collection.ID,
			Href:         href,
		})
	case calendar.EventTrashLinkRestore:
		relinked, err := q.RelinkDAVObjectFromTrash(ctx, sqlcgen.RelinkDAVObjectFromTrashParams{
			CollectionID: collection.ID,
			EventID:      sql.NullString{String: link.EventID, Valid: true},
			TrashEventID: sql.NullString{String: link.TrashEventID, Valid: true},
		})
		if err != nil {
			return err
		}
		if relinked == 0 && link.UID != "" {
			if _, err := q.RelinkDAVObjectByHref(ctx, sqlcgen.RelinkDAVObjectByHrefParams{
				CollectionID: collection.ID,
				EventID:      sql.NullString{String: link.EventID, Valid: true},
				Href:         link.UID,
			}); err != nil {
				return err
			}
		}
		if link.EventID != link.TrashEventID {
			if err := q.UpdateDAVPushEventID(ctx, sqlcgen.UpdateDAVPushEventIDParams{
				CollectionID: collection.ID,
				OldEventID:   link.TrashEventID,
				NewEventID:   link.EventID,
			}); err != nil {
				return err
			}
		}
		return nil
	default:
		return fmt.Errorf("syncconn: unknown event trash link action %q", link.Action)
	}
}

// EventOutboxStateTx implements calendar.ProviderOutbox. It reports the upload
// state, pending-delete flag, and any queued decline metadata for eventID
// strictly scoped to calendarID's synced collection (including read-only
// grants so existing failed pushes still surface).
func (s *Service) EventOutboxStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, eventID string) (calendar.EventOutboxState, error) {
	collection, ok, err := davCollectionForCalendar(ctx, q, workspaceID, calendarID)
	if !ok || err != nil {
		return calendar.EventOutboxState{}, err
	}
	push, found, err := collectionPushForEventTx(ctx, q, collection.ID, eventID)
	if err != nil || !found {
		return calendar.EventOutboxState{}, err
	}
	var state calendar.EventOutboxState
	if push.Error != "" {
		state.SyncState = "failed"
		state.SyncDetail = push.Error
	} else {
		state.SyncState = "pending"
	}
	if push.Op == PushDelete {
		state.HasPendingDelete = true
	}
	if push.Op == PushPut && push.IsDecline {
		state.PendingDecline = &calendar.PendingEventDecline{
			Notify:         push.Notify,
			Comment:        strings.TrimSpace(push.Comment),
			RecurrenceID:   calendar.NormalizeRecurrenceID(push.RecurrenceID),
			OccurrenceRSVP: calendar.DecodeOccurrenceRSVP(push.OccurrenceRsvpJson),
			Ical:           push.Ical,
		}
	}
	return state, nil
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

// collectionPushForEventTx looks up any queued outbound push for eventID
// strictly within collectionID using indexed dav_objects lookups (live or
// Trash) before falling back to collection-scoped event_id lookup for
// never-uploaded or deleted events.
func collectionPushForEventTx(ctx context.Context, q *sqlcgen.Queries, collectionID, eventID string) (sqlcgen.DavPush, bool, error) {
	var href string
	if obj, err := q.GetDAVObjectForEvent(ctx, sqlcgen.GetDAVObjectForEventParams{
		CollectionID: collectionID,
		EventID:      sql.NullString{String: eventID, Valid: true},
	}); err == nil {
		href = obj.Href
	} else if !errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.DavPush{}, false, err
	} else if trashObj, terr := q.GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: collectionID,
		TrashEventID: sql.NullString{String: eventID, Valid: true},
	}); terr == nil {
		href = trashObj.Href
	} else if !errors.Is(terr, sql.ErrNoRows) {
		return sqlcgen.DavPush{}, false, terr
	}
	if href != "" {
		push, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{
			CollectionID: collectionID,
			Href:         href,
		})
		if err == nil {
			return push, true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.DavPush{}, false, err
		}
	}
	push, err := q.GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: collectionID,
		EventID:      eventID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.DavPush{}, false, nil
	}
	return push, err == nil, err
}

// davCollectionForCalendar is the followed collection behind a synced
// Calendar regardless of whether the account currently has write access.
func davCollectionForCalendar(ctx context.Context, q *sqlcgen.Queries, workspace, calendarID string) (sqlcgen.DavCollection, bool, error) {
	collection, err := q.GetDAVCollectionForCalendarAny(ctx, sqlcgen.GetDAVCollectionForCalendarAnyParams{
		WorkspaceID: workspace, CalendarID: sql.NullString{String: calendarID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return collection, false, nil
	}
	return collection, err == nil, err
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

// davObjectForIdentity finds where an event lives on the provider and which
// provider version Outpost last saw. A new event gets a fresh member URL.
func davObjectForIdentity(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, eventID, uid string, davName sql.NullString) (href, etag string, err error) {
	object, err := q.GetDAVObjectForEvent(ctx, sqlcgen.GetDAVObjectForEventParams{
		CollectionID: collection.ID, EventID: sql.NullString{String: eventID, Valid: true},
	})
	if err == nil {
		return object.Href, object.Etag, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	object, err = q.GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: collection.ID, TrashEventID: sql.NullString{String: eventID, Valid: true},
	})
	if err == nil {
		return object.Href, object.Etag, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	push, err := q.GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{CollectionID: collection.ID, EventID: eventID})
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
		return uid, "", nil
	}
	// A new event keeps the member name a native client chose, so a phone and
	// the provider agree on its URL.
	return strings.TrimSuffix(collection.Href, "/") + "/" + dav.MemberSegment(calendar.DAVEventName(eventID, davName)), "", nil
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
// Transitional helper retained for push.go / conflicts.go until #1605 delegates
// those callers to calendar.Service.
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
