package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// A Sync Connection mirrors remote address books into Address Books, which
// are writable when the provider and the User allow it. Every card goes through the same Contact and Contact Group writers
// as browser edits, imports and native CardDAV, so search, the change log and
// group membership stay consistent.

func davFollowed(collection sqlcgen.DavCollection) bool {
	return collection.CalendarID.Valid || collection.AddressBookID.Valid
}

func davContacts(collection sqlcgen.DavCollection) bool {
	return collection.Pillar == string(providersync.PillarContacts)
}

// followDAVAddressBook creates the local mirror of a remote address book. It
// is read-only when the provider or the User does not allow changes.
func followDAVAddressBook(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection) error {
	bookID, err := id.New(id.PrefixAddressBook)
	if err != nil {
		return err
	}
	if _, err := createAddressBook(ctx, q, collection.WorkspaceID, bookID, collection.RemoteName); err != nil {
		return err
	}
	connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
	if err != nil {
		return err
	}
	if _, err := q.LinkDAVAddressBook(ctx, sqlcgen.LinkDAVAddressBookParams{
		WorkspaceID: collection.WorkspaceID, ID: bookID,
		ConnectionID: sql.NullString{String: collection.ConnectionID, Valid: true},
		ReadOnly:     davReadOnly(collection, connectionReadOnly),
	}); err != nil {
		return err
	}
	if _, err := q.FollowDAVAddressBookCollection(ctx, sqlcgen.FollowDAVAddressBookCollectionParams{
		WorkspaceID: collection.WorkspaceID, ID: collection.ID, AddressBookID: sql.NullString{String: bookID, Valid: true},
	}); err != nil {
		return err
	}
	return recordAddressBook(ctx, deps, q, collection.WorkspaceID, bookID, wsync.OpUpsert)
}

func recordAddressBook(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, bookID string, op wsync.Op) error {
	return appendContactChange(ctx, deps, q, wsync.AppendInput{
		WorkspaceID: workspace, ResourceType: "address_book", ResourceID: bookID, Op: op,
	})
}

// applyRemoteAddressBookName follows the provider's Address Book name.
func applyRemoteAddressBookName(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection) error {
	if !collection.AddressBookID.Valid || collection.NamePreference || collection.RemoteName == "" {
		return nil
	}
	book, err := q.GetAddressBook(ctx, sqlcgen.GetAddressBookParams{WorkspaceID: collection.WorkspaceID, ID: collection.AddressBookID.String})
	if err != nil {
		return err
	}
	if book.Name == collection.RemoteName {
		return nil
	}
	if err := q.SetSyncedAddressBookName(ctx, sqlcgen.SetSyncedAddressBookNameParams{
		WorkspaceID: book.WorkspaceID, ID: book.ID, Name: collection.RemoteName,
	}); err != nil {
		return err
	}
	return recordAddressBook(ctx, deps, q, book.WorkspaceID, book.ID, wsync.OpUpsert)
}

// davCardLocalID is the Contact or Contact Group a stored member points at.
func davCardLocalID(card sqlcgen.DavCard) string {
	switch {
	case card.Kind == "contact" && card.ContactID.Valid:
		return card.ContactID.String
	case card.Kind == "group" && card.GroupID.Valid:
		return card.GroupID.String
	}
	return ""
}

func applyFetchedAddressBook(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, item fetchedCollection) (string, error) {
	key := sqlcgen.SetDAVCollectionStateParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}
	if item.err != nil {
		key.State, key.Detail = "error", item.err.Error()
		return key.State, q.SetDAVCollectionState(ctx, key)
	}
	if item.unchanged {
		return collection.State, nil
	}
	bookID := collection.AddressBookID.String
	cards, err := q.ListDAVCards(ctx, collection.ID)
	if err != nil {
		return "", err
	}
	stored := make(map[string]sqlcgen.DavCard, len(cards))
	live := 0
	for _, card := range cards {
		stored[card.Href] = card
		if davCardLocalID(card) != "" {
			live++
		}
	}
	pending, err := pendingPushes(ctx, q, collection.ID)
	if err != nil {
		return "", err
	}
	var removed []string
	if item.full {
		present := make(map[string]bool, len(item.members))
		for _, member := range item.members {
			present[member.Href] = true
		}
		for href := range stored {
			if !present[href] {
				removed = append(removed, href)
			}
		}
	} else {
		for _, href := range item.removed {
			if _, ok := stored[href]; ok {
				removed = append(removed, href)
			}
		}
	}
	// A previously populated Address Book that suddenly reports no cards
	// keeps its local copies until the User confirms.
	removedLive := 0
	for _, href := range removed {
		if davCardLocalID(stored[href]) != "" {
			removedLive++
		}
	}
	if live > 0 && removedLive == live && len(item.objects) == 0 && !collection.AllowEmpty {
		key.State, key.Detail = stateEmptyGuard, "The provider unexpectedly reported this Address Book as empty. Local contacts were kept."
		return key.State, q.SetDAVCollectionState(ctx, key)
	}

	skipped := 0
	attached := make(map[string]bool)
	for _, object := range item.objects {
		// A provider change to a card with an unsent local change is a
		// collision: the provider copy stays live and the local edit is kept.
		if settled, err := settleIncoming(ctx, deps, q, collection, pending, object.Href, &object); settled || err != nil {
			if err != nil {
				return "", err
			}
			if kept, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: object.Href}); err == nil && davCardLocalID(kept) != "" {
				attached[davCardLocalID(kept)] = true
			}
			continue
		}
		ok, err := applyRemoteCard(ctx, deps, q, collection, bookID, stored, object, attached)
		if err != nil {
			return "", err
		}
		if !ok {
			skipped++
		}
		if err := refreshFetchedCardConflicts(ctx, q, collection.ID, object); err != nil {
			return "", err
		}
	}
	for _, href := range removed {
		card := stored[href]
		if settled, err := settleIncoming(ctx, deps, q, collection, pending, href, nil); settled || err != nil {
			if err != nil {
				return "", err
			}
			continue
		}
		if err := q.DeleteDAVCard(ctx, sqlcgen.DeleteDAVCardParams{CollectionID: collection.ID, Href: href}); err != nil {
			return "", err
		}
		if err := refreshConflicts(ctx, q, collection.ID, href, "", "", ""); err != nil {
			return "", err
		}
		local := davCardLocalID(card)
		if local == "" || attached[local] {
			continue // A renamed member kept its Contact or Contact Group.
		}
		if err := removeSyncedCard(ctx, deps, q, collection.WorkspaceID, card.Kind, local); err != nil {
			return "", err
		}
	}
	state, detail := "", ""
	if skipped > 0 {
		state, detail = "error", fmt.Sprintf("%d %s could not be imported and %s skipped.", skipped, plural(skipped, "card", "cards"), plural(skipped, "was", "were"))
	}
	if item.googleContacts != nil {
		if err := applyGoogleContacts(ctx, q, collection.ID, *item.googleContacts); err != nil {
			return "", err
		}
	}
	return state, q.SaveDAVCollectionCursor(ctx, sqlcgen.SaveDAVCollectionCursorParams{
		WorkspaceID: collection.WorkspaceID, ID: collection.ID, SyncToken: item.token, Ctag: item.ctag, State: state, Detail: detail,
	})
}

// refreshFetchedCardConflicts shows a fetched provider card in the open
// conflicts of its member, linked to the Contact or Contact Group that now
// mirrors it.
func refreshFetchedCardConflicts(ctx context.Context, q *sqlcgen.Queries, collectionID string, object providersync.Object) error {
	mirror, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collectionID, Href: object.Href})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return refreshConflicts(ctx, q, collectionID, object.Href, object.Data, object.ETag, davCardLocalID(mirror))
}

// removeSyncedCard deletes a mirrored Contact or Contact Group. Group cards
// are left as the provider sends them, so a removed Contact is not also
// rewritten out of its groups here; the provider's group update follows.
func removeSyncedCard(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, kind, localID string) error {
	if kind == "group" {
		group, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: workspace, ID: localID})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		return deleteContactGroupRowWithPush(ctx, deps, q, group, false)
	}
	person, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: workspace, ID: localID})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return deleteContactRowWithPush(ctx, deps, q, person, false)
}

// applyRemoteCard mirrors one fetched card. It returns false when the card
// could not be used.
func applyRemoteCard(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, bookID string,
	stored map[string]sqlcgen.DavCard, object providersync.Object, attached map[string]bool) (bool, error) {
	record := sqlcgen.UpsertDAVCardParams{CollectionID: collection.ID, Href: object.Href, Etag: object.ETag, Kind: "ignored"}
	entry, err := contacts.InspectDAV(object.Data)
	if err != nil {
		return false, q.UpsertDAVCard(ctx, record)
	}
	var projected contacts.GroupCard
	if entry.Group {
		if projected, err = davGroupCard(entry.Card); err != nil {
			return false, q.UpsertDAVCard(ctx, record)
		}
	}
	workspace := collection.WorkspaceID
	var person sqlcgen.Contact
	var group sqlcgen.ContactGroup
	if previous, ok := stored[object.Href]; ok {
		switch local := davCardLocalID(previous); {
		case local == "":
		case previous.Kind == "group":
			group, err = q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: workspace, ID: local})
		default:
			person, err = q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: workspace, ID: local})
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
	}
	previousKind, previousID := "contact", person.ID
	if group.ID != "" {
		previousKind, previousID = "group", group.ID
	}
	if previousID != "" && attached[previousID] {
		return false, q.UpsertDAVCard(ctx, record) // Another member already claimed it.
	}
	if previousID == "" || person.Uid+group.Uid != entry.UID {
		// Match by UID so a refreshed or renamed member keeps its identity.
		matchPerson, matchGroup, err := addressObjectWithUID(ctx, q, workspace, bookID, entry.UID)
		if err != nil {
			return false, err
		}
		matched := matchPerson.ID + matchGroup.ID
		if matched != "" && attached[matched] {
			return false, q.UpsertDAVCard(ctx, record) // Two members share a UID.
		}
		if previousID != "" && previousID != matched {
			if err := removeSyncedCard(ctx, deps, q, workspace, previousKind, previousID); err != nil {
				return false, err
			}
		}
		person, group = matchPerson, matchGroup
	}
	// A card that switched between a person and a group replaces the old row.
	if entry.Group && person.ID != "" {
		if err := deleteContactRowWithPush(ctx, deps, q, person, false); err != nil {
			return false, err
		}
		person = sqlcgen.Contact{}
	}
	if !entry.Group && group.ID != "" {
		if err := deleteContactGroupRowWithPush(ctx, deps, q, group, false); err != nil {
			return false, err
		}
		group = sqlcgen.ContactGroup{}
	}
	if entry.Group {
		group, err = upsertSyncedGroup(ctx, deps, q, workspace, bookID, group, entry.Card, projected)
		var problem *Problem
		if errors.As(err, &problem) {
			// Its UID clashes with another group. Imported groups may share
			// a name (migration 00031), so the name is never the cause.
			return false, q.UpsertDAVCard(ctx, record)
		}
		if err != nil {
			return false, err
		}
		attached[group.ID] = true
		record.Kind, record.GroupID = "group", sql.NullString{String: group.ID, Valid: true}
		return true, q.UpsertDAVCard(ctx, record)
	}
	if person.ID == "" {
		contactID, err := newSyncedCardID(ctx, itemContact, id.PrefixContact)
		if err != nil {
			return false, err
		}
		person, err = insertContactCardWithPush(ctx, deps, q, workspace, bookID, contactID, entry.UID, "", entry.Card, false)
		if err != nil {
			return false, err
		}
	} else {
		if providersync.GoogleCardResource(object.Data) != "" {
			// Google has no field for some vCard properties; the Contact
			// keeps its own.
			if kept, err := contacts.InspectDAV(providersync.KeepUnmappedProperties(entry.Card, person.Card)); err == nil {
				entry = kept
			}
		}
		if person, err = replaceContactCardWithPush(ctx, deps, q, person, entry.Card, false); err != nil {
			return false, err
		}
	}
	attached[person.ID] = true
	record.Kind, record.ContactID = "contact", sql.NullString{String: person.ID, Valid: true}
	return true, q.UpsertDAVCard(ctx, record)
}

func upsertSyncedGroup(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, bookID string,
	current sqlcgen.ContactGroup, card string, projected contacts.GroupCard) (sqlcgen.ContactGroup, error) {
	if current.ID == "" {
		groupID, err := newSyncedCardID(ctx, itemGroup, id.PrefixContactGroup)
		if err != nil {
			return current, err
		}
		return insertContactGroupCardWithPush(ctx, deps, q, workspace, bookID, groupID, "", card, projected, false)
	}
	if current.Card == card {
		return current, nil
	}
	before, err := contacts.ParseGroupCard(current.Card)
	if err != nil {
		before = contacts.GroupCard{}
	}
	return persistContactGroupUpdateWithPush(ctx, deps, q, current, projected.Name, card,
		memberDifference(projected.MemberUIDs, before.MemberUIDs), memberDifference(before.MemberUIDs, projected.MemberUIDs), false)
}

// disconnectSyncedAddressBook keeps a mirrored Address Book as an ordinary
// writable one, or removes it with its Contacts and Contact Groups.
func disconnectSyncedAddressBook(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, bookID string, keep bool) error {
	if keep {
		// Only the book changes: it turns writable and visible to native
		// CardDAV clients, which then read its Contacts as a new book. The
		// Contacts and Contact Groups themselves are untouched.
		if err := q.DetachSyncedAddressBook(ctx, sqlcgen.DetachSyncedAddressBookParams{WorkspaceID: workspace, ID: bookID}); err != nil {
			return err
		}
		return recordAddressBook(ctx, deps, q, workspace, bookID, wsync.OpUpsert)
	}
	groups, err := q.ListAddressBookGroupIDs(ctx, sqlcgen.ListAddressBookGroupIDsParams{WorkspaceID: workspace, AddressBookID: bookID})
	if err != nil {
		return err
	}
	for _, groupID := range groups {
		if err := removeSyncedCard(ctx, deps, q, workspace, "group", groupID); err != nil {
			return err
		}
	}
	people, err := q.ListAddressBookContactIDs(ctx, sqlcgen.ListAddressBookContactIDsParams{WorkspaceID: workspace, AddressBookID: bookID})
	if err != nil {
		return err
	}
	for _, contactID := range people {
		if err := removeSyncedCard(ctx, deps, q, workspace, "contact", contactID); err != nil {
			return err
		}
	}
	if err := q.DeleteAddressBook(ctx, sqlcgen.DeleteAddressBookParams{WorkspaceID: workspace, ID: bookID}); err != nil {
		return err
	}
	return recordAddressBook(ctx, deps, q, workspace, bookID, wsync.OpDelete)
}
