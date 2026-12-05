package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// SyncConflictChange is one field that differs between the provider's copy
// and the local edit of a Sync Conflict.
type SyncConflictChange struct {
	Field string `json:"field" enum:"summary,start,end,timezone,location,url,description,availability,recurrence,attendees,alarms,name,members,organization,emails,phones,addresses,urls,dates,title,nickname,note,other"`
	Label string `json:"label"`
	// Remote and Local are empty when that copy does not have the field.
	Remote string `json:"remote" doc:"The provider's value. Empty when the provider copy does not have it or was deleted."`
	Local  string `json:"local" doc:"The local value. Empty when the local edit does not have it."`
}

// conflictChanges lists the fields that differ in a conflict: event fields
// for an event, Contact or Contact Group fields for a card.
func conflictChanges(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.SyncConflict, collection sqlcgen.DavCollection) []SyncConflictChange {
	changes := []SyncConflictChange{}
	if row.ItemKind == itemEvent {
		for _, change := range calendar.ChangedFields(row.RemoteIcal, conflictLocalCopy(row)) {
			changes = append(changes, SyncConflictChange(change))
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
		changes = append(changes, SyncConflictChange(change))
	}
	return changes
}

// registerCardConflictResolutions adds keeping a Contact's local edit as a
// separate Contact. Overwriting the provider and keeping its copy share the
// event endpoints.
func registerCardConflictResolutions(api huma.API, deps Dependencies) {
	duplicate := syncOperation("duplicateContactSyncConflict", http.MethodPost, syncConflictsPath+"/{id}/duplicate-contact", "Keep the local edit of a Contact as a separate Contact")
	duplicate.Description = "Creates a new Contact with a new UID from the local edit and resolves the conflict. The provider copy stays as it is. " +
		"The new Contact goes to the conflict's own Address Book unless target_id names another writable Address Book; on a provider Address Book it is uploaded like any new Contact. " +
		"Contact Group conflicts cannot be duplicated, since a second group with the same name would collide; keep the provider copy or overwrite it instead."
	duplicate.DefaultStatus = http.StatusCreated
	duplicate.Errors = append(duplicate.Errors, 403, 409, 422)
	duplicate.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, duplicate, func(ctx context.Context, in *struct {
		CalendarPath
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
		Body           *struct {
			TargetID string `json:"target_id,omitempty" doc:"The writable Address Book to hold the copy. Defaults to the conflict's own Address Book."`
		}
	}) (*contactOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		switch {
		case row.ItemKind == itemEvent:
			return nil, NewProblem(409, "wrong_conflict_kind", "This conflict is about an event. Use duplicateSyncConflict to keep the edit as a separate event.")
		case row.ItemKind == itemGroup:
			return nil, NewProblem(409, "nothing_to_duplicate", "A Contact Group cannot be kept as a separate copy. Keep the provider's copy, or overwrite it with your edit.")
		case row.LocalOp != pushPut:
			return nil, NewProblem(409, "nothing_to_duplicate", "The local change deleted this Contact, so there is no edit to copy.")
		}
		target := ""
		if in.Body != nil {
			target = in.Body.TargetID
		}
		if target == "" {
			collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: p.WorkspaceID, ID: row.CollectionID})
			if err != nil {
				return nil, calendarError(ctx, deps, err)
			}
			target = collection.AddressBookID.String
		}
		if err := contacts.WritableAddressBookTx(ctx, q, p.WorkspaceID, target); err != nil {
			return nil, err
		}
		entry, err := contacts.InspectDAV(row.LocalIcal)
		if err != nil || entry.Group {
			return nil, NewProblem(422, "invalid_vcard", "The saved local edit is not a Contact Outpost can copy.")
		}
		contactID := id.MustNew(id.PrefixContact)
		uid := contacts.NormalizeUID(contactID)
		if err := contacts.EnsureAvailableAddressObjectUIDTx(ctx, q, p.WorkspaceID, target, uid); err != nil {
			return nil, err
		}
		contactsSvc, err := requireContactsService(deps)
		if err != nil {
			return nil, err
		}
		created, err := contactsSvc.InsertContactTx(ctx, q, contacts.OriginImport(), p.WorkspaceID, target, contactID, uid, "",
			contacts.RewriteImportCard(entry.Card, "urn:uuid:"+uid, nil))
		if err != nil {
			return nil, err
		}
		if err := q.DeleteSyncConflict(ctx, sqlcgen.DeleteSyncConflictParams{WorkspaceID: p.WorkspaceID, ID: row.ID}); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if err := recordCalendarChange(ctx, deps, q, p.WorkspaceID, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return contactResponse(created), nil
	})
}

// overwriteRemoteCard makes a card conflict's local edit live again and
// queues it for the provider against the provider copy the conflict shows,
// after checking that Outpost may still change the provider Address Book and
// that the provider copy is still the one the User compared against.
func overwriteRemoteCard(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.SyncConflict, collection sqlcgen.DavCollection) error {
	connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
	if err != nil {
		return err
	}
	if !collection.AddressBookID.Valid || davReadOnly(collection, connectionReadOnly) {
		return NewProblem(403, "read_only_address_book", "Outpost may not change this provider Address Book. Allow changes to it, or keep the edit as a separate Contact.")
	}
	bookID := collection.AddressBookID.String
	mirror, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: row.Href})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if mirror.Etag != row.RemoteEtag {
		return NewProblem(412, "precondition_failed", "The provider copy changed. Review the conflict again.")
	}
	if _, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: row.Href}); err == nil {
		return NewProblem(409, "sync_change_pending", "Another change to this "+itemNoun(row.ItemKind)+" is waiting to be sent to the provider. Try again once it is sent.")
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	// The local writes below must not queue uploads of their own: the one
	// upload is queued explicitly against the member and version the conflict
	// shows.
	push := sqlcgen.UpsertDAVPushParams{
		Href: row.Href, BaseEtag: mirror.Etag, ItemKind: row.ItemKind, Op: row.LocalOp, Ical: row.LocalIcal, Summary: row.Summary,
	}
	item := davCard{kind: row.ItemKind, id: davCardLocalID(mirror), workspace: row.WorkspaceID}
	if row.LocalOp == pushDelete {
		if item.id != "" {
			card, err := loadCard(ctx, q, item)
			if err != nil {
				return err
			}
			if err := removeSyncedCard(ctx, deps, q, row.WorkspaceID, row.ItemKind, item.id); err != nil {
				return err
			}
			push.EventID, push.Ical = item.id, contacts.WireCard(card)
		}
		if mirror.Etag == "" {
			return nil // The provider copy is gone too.
		}
		return savePush(ctx, deps, q, collection, push)
	}
	stored := map[string]sqlcgen.DavCard{}
	if mirror.Href != "" {
		stored[row.Href] = mirror
	}
	usable, err := applyRemoteCard(ctx, deps, q, collection, bookID, stored,
		providersync.Object{Href: row.Href, ETag: mirror.Etag, Data: row.LocalIcal}, map[string]bool{})
	if err != nil {
		return err
	}
	applied, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: row.Href})
	if err != nil {
		return err
	}
	if !usable || davCardLocalID(applied) == "" {
		return NewProblem(422, "invalid_vcard", "The saved local edit is not a "+itemNoun(row.ItemKind)+" Outpost can restore.")
	}
	item.id = davCardLocalID(applied)
	card, err := loadCard(ctx, q, item)
	if err != nil {
		return err
	}
	push.EventID, push.Ical, push.Summary = item.id, contacts.WireCard(card), cardSummary(card)
	return savePush(ctx, deps, q, collection, push)
}
