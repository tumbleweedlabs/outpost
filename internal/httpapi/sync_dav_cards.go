package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

// Contacts and Contact Groups in a writable synced Address Book reach the
// provider through the same queue as Calendar events. Every Contact and
// Contact Group writer records its change here, in its own transaction, so
// browser edits, merges, moves, imports and bulk actions all upload.

const (
	itemEvent   = "event"
	itemContact = "contact"
	itemGroup   = "group"
)

// cardTarget is the followed collection behind a synced Address Book, when a
// change to a card of kind goes to its provider.
func cardTarget(ctx context.Context, q *sqlcgen.Queries, workspace, bookID, kind string) (sqlcgen.DavCollection, bool, error) {
	if off, _ := ctx.Value(davPushOff{}).(bool); off {
		return sqlcgen.DavCollection{}, false, nil
	}
	collection, err := q.GetDAVCollectionForAddressBook(ctx, sqlcgen.GetDAVCollectionForAddressBookParams{
		WorkspaceID: workspace, AddressBookID: sql.NullString{String: bookID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return collection, false, nil
	}
	if err != nil {
		return collection, false, err
	}
	provider, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: workspace, ID: collection.ConnectionID})
	if err != nil {
		return collection, false, err
	}
	// Google Contact Groups are not sent to Google yet: Outpost refuses
	// changes to them, and the ones a Contact change implies, such as a
	// removed member, follow from Google's own copy on the next sync.
	return collection, provider != googleKind || kind == itemContact, nil
}

// davCard is one Contact or Contact Group as the queue sees it.
type davCard struct {
	kind, id, workspace, bookID string
	davName                     sql.NullString
	card, summary               string
}

func contactCard(row sqlcgen.Contact) davCard {
	return davCard{kind: itemContact, id: row.ID, workspace: row.WorkspaceID, bookID: row.AddressBookID,
		davName: row.DavName, card: row.Card, summary: contacts.FormattedName(row.Card)}
}

func groupCard(row sqlcgen.ContactGroup) davCard {
	return davCard{kind: itemGroup, id: row.ID, workspace: row.WorkspaceID, bookID: row.AddressBookID,
		davName: row.DavName, card: row.Card, summary: row.Name}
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
	return strings.TrimSuffix(collection.Href, "/") + "/" + davMemberSegment(davCardName(item.id, item.davName)), "", false, nil
}

// noteCardPut records, in the transaction of a local change, that a card
// must be uploaded to its provider.
func noteCardPut(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, item davCard) error {
	collection, ok, err := cardTarget(ctx, q, item.workspace, item.bookID, item.kind)
	if !ok || err != nil {
		return err
	}
	href, etag, _, err := cardObjectFor(ctx, q, collection, item)
	if err != nil {
		return err
	}
	return savePush(ctx, deps, q, collection, sqlcgen.UpsertDAVPushParams{
		Href: href, ItemKind: item.kind, EventID: item.id, Op: pushPut, BaseEtag: etag, Ical: contacts.WireCard(item.card), Summary: item.summary,
	})
}

// noteCardDelete records that a card leaving a synced Address Book must be
// removed from the provider. It runs before the local row goes, while the
// stored provider member still points at it. A card that never reached the
// provider is simply forgotten.
func noteCardDelete(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, item davCard) error {
	collection, ok, err := cardTarget(ctx, q, item.workspace, item.bookID, item.kind)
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
	return savePush(ctx, deps, q, collection, sqlcgen.UpsertDAVPushParams{
		Href: href, ItemKind: item.kind, EventID: item.id, Op: pushDelete, BaseEtag: etag, Ical: item.card, Summary: item.summary,
	})
}

func loadCard(ctx context.Context, q *sqlcgen.Queries, item davCard) (string, error) {
	if item.kind == itemGroup {
		row, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: item.workspace, ID: item.id})
		return row.Card, err
	}
	row, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: item.workspace, ID: item.id})
	return row.Card, err
}

// nativeCardVersion is the vCard version a synced Address Book already uses:
// that of its existing cards, or 3.0, which every CardDAV server accepts and
// some, such as iCloud, require. It is empty for an Address Book that is not
// synced, whose cards keep their own version.
func nativeCardVersion(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string, group bool) (string, error) {
	kind := itemContact
	if group {
		kind = itemGroup
	}
	if _, ok, err := cardTarget(ctx, q, workspace, bookID, kind); !ok || err != nil {
		return "", err
	}
	params := sqlcgen.SampleAddressBookCardHeadParams{WorkspaceID: workspace, AddressBookID: bookID}
	samples := []func() (string, error){
		func() (string, error) { return q.SampleAddressBookCardHead(ctx, params) },
		func() (string, error) {
			return q.SampleAddressBookGroupHead(ctx, sqlcgen.SampleAddressBookGroupHeadParams(params))
		},
	}
	if group {
		samples[0], samples[1] = samples[1], samples[0]
	}
	for _, sample := range samples {
		head, err := sample()
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return "", err
		}
		if version := contacts.CardVersion(head); version == "3.0" || version == "4.0" {
			return version, nil
		}
	}
	return "3.0", nil
}

// nativeContactCard rewrites a person card arriving in a synced Address Book
// in that book's vCard version.
func nativeContactCard(ctx context.Context, q *sqlcgen.Queries, workspace, bookID, card string) (string, error) {
	version, err := nativeCardVersion(ctx, q, workspace, bookID, false)
	if err != nil || version == "" || contacts.CardVersion(card) == version {
		return card, err
	}
	converted, err := contacts.ConvertCard(card, version)
	if err != nil {
		return card, nil // Not a card Outpost can rewrite; send it as it is.
	}
	return converted, nil
}

// nativeGroupStyle is the group format a new Contact Group in an Address Book
// uses: vCard 4.0 KIND:group when the book holds 4.0 cards, else Apple's 3.0
// X-ADDRESSBOOKSERVER-KIND, which Outpost also uses for local books.
func nativeGroupStyle(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string) (contacts.GroupStyle, error) {
	version, err := nativeCardVersion(ctx, q, workspace, bookID, true)
	if version == "4.0" {
		return contacts.GroupStyleKind, err
	}
	return contacts.GroupStyleApple, err
}

// noteContactLeaving and noteContactArrived record the provider side of
// moving a Contact between Address Books: a removal from the source's
// provider before the move, and an upload in the destination's format after.
func noteContactLeaving(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.Contact) error {
	return noteCardDelete(ctx, deps, q, contactCard(row))
}

func noteContactArrived(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.Contact) (sqlcgen.Contact, error) {
	card, err := nativeContactCard(ctx, q, row.WorkspaceID, row.AddressBookID, row.Card)
	if err != nil {
		return row, err
	}
	if card != row.Card {
		return replaceContactCard(ctx, deps, q, row, card) // Records the upload too.
	}
	return row, noteCardPut(ctx, deps, q, contactCard(row))
}

// cardSummary names a card for a Sync Conflict.
func cardSummary(raw string) string {
	entry, err := contacts.InspectDAV(raw)
	if err != nil {
		return ""
	}
	if entry.Group {
		if group, err := contacts.ParseGroupCard(entry.Card); err == nil {
			return group.Name
		}
		return ""
	}
	return contacts.FormattedName(entry.Card)
}

// sameRemote reports whether a provider copy holds what Outpost sent.
func sameRemote(kind, remote, sent string) bool {
	if kind == itemEvent {
		return calendar.SameRemote(remote, sent)
	}
	return contacts.SameRemote(remote, sent)
}

// itemNoun names the kind of item in Sync Conflict details.
func itemNoun(kind string) string {
	switch kind {
	case itemContact:
		return "Contact"
	case itemGroup:
		return "Contact Group"
	}
	return "event"
}

// recordCardUploaded stores the provider version of an uploaded card. It
// returns the card when it still lives in the Address Book.
func recordCardUploaded(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, etag string) (string, error) {
	if sent.Op == pushDelete {
		return "", q.DeleteDAVCard(ctx, sqlcgen.DeleteDAVCardParams{CollectionID: collection.ID, Href: sent.Href})
	}
	bookID, live := collection.AddressBookID.String, ""
	record := sqlcgen.UpsertDAVCardParams{CollectionID: collection.ID, Href: sent.Href, Etag: etag, Kind: sent.ItemKind}
	if sent.ItemKind == itemGroup {
		row, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: collection.WorkspaceID, ID: sent.EventID})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
		if err == nil && row.AddressBookID == bookID {
			live = row.ID
		}
		record.GroupID = sql.NullString{String: live, Valid: live != ""}
	} else {
		row, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: collection.WorkspaceID, ID: sent.EventID})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
		if err == nil && row.AddressBookID == bookID {
			live = row.ID
		}
		record.ContactID = sql.NullString{String: live, Valid: live != ""}
	}
	return live, q.UpsertDAVCard(ctx, record)
}

// restoredCardKey carries the davCard whose ID a returning provider copy
// takes, when Outpost deleted that card while the provider changed it.
type restoredCardKey struct{}

// newSyncedCardID is the ID for a provider card that has no local row: the ID
// of the card it restores, or a fresh one.
func newSyncedCardID(ctx context.Context, kind string, prefix id.Prefix) (string, error) {
	if restored, ok := ctx.Value(restoredCardKey{}).(davCard); ok && restored.kind == kind {
		return restored.id, nil
	}
	return id.New(prefix)
}

// keepRemoteCard settles a card change the provider did not take: the
// provider copy becomes the live local card and, when review is set, the local
// edit is saved as a Sync Conflict. A Contact that was deleted or moved away
// comes back in the synced Address Book.
func keepRemoteCard(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush,
	remote *providersync.Object, reason, detail string, review bool) error {
	workspace, bookID := collection.WorkspaceID, collection.AddressBookID.String
	item := davCard{kind: sent.ItemKind, id: sent.EventID, workspace: workspace}
	local, inBook := sent.Ical, false
	if card, err := loadCardIn(ctx, q, item, bookID); err != nil {
		return err
	} else if card != nil {
		inBook = true
		if sent.Op == pushPut {
			local = *card
		}
	}
	if err := q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
		return err
	}
	stored := map[string]sqlcgen.DavCard{}
	previous, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: sent.Href})
	switch {
	case err == nil && davCardLocalID(previous) != "" && (davCardLocalID(previous) != sent.EventID || inBook):
		stored[sent.Href] = previous
	case err != nil && !errors.Is(err, sql.ErrNoRows):
		return err
	}
	remoteRaw, remoteETag, summary := "", "", sent.Summary
	if remote != nil {
		remoteRaw, remoteETag = remote.Data, remote.ETag
		// The provider copy replaces the local card, matched by member URL or
		// UID within this Address Book. A deleted card returns under its old
		// ID, as a deleted Event does; a Contact moved to another book stays
		// there, and the provider copy returns here under a new ID.
		applyCtx := ctx
		if !inBook && sent.EventID != "" {
			if _, err := loadCard(ctx, q, item); errors.Is(err, sql.ErrNoRows) {
				applyCtx = context.WithValue(ctx, restoredCardKey{}, item)
			} else if err != nil {
				return err
			}
		}
		usable, err := applyRemoteCard(applyCtx, deps, q, collection, bookID, stored, *remote, map[string]bool{})
		if err != nil {
			return err
		}
		if name := cardSummary(remoteRaw); usable && name != "" {
			summary = name
		}
	} else {
		if inBook {
			if err := removeSyncedCard(ctx, deps, q, workspace, sent.ItemKind, sent.EventID); err != nil {
				return err
			}
		}
		if err := q.DeleteDAVCard(ctx, sqlcgen.DeleteDAVCardParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
			return err
		}
	}
	itemID := ""
	if card, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: sent.Href}); err == nil {
		itemID = davCardLocalID(card)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err := refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, itemID); err != nil {
		return err
	}
	if !review || (sent.Op == pushDelete && remote == nil) {
		return nil // Remote wins silently, or both sides agree the card is gone.
	}
	conflictID, err := id.New(id.PrefixSyncConflict)
	if err != nil {
		return err
	}
	return q.CreateSyncConflict(ctx, sqlcgen.CreateSyncConflictParams{
		ID: conflictID, WorkspaceID: workspace, ConnectionID: collection.ConnectionID, CollectionID: collection.ID,
		Href: sent.Href, ItemKind: sent.ItemKind, EventID: itemID, Summary: summary, Reason: reason, Detail: detail, LocalOp: sent.Op,
		LocalIcal: contacts.WireCard(local), RemoteIcal: remoteRaw, RemoteEtag: remoteETag, CreatedAt: davNow(deps),
	})
}

// loadCardIn returns a card's current text when it still lives in bookID.
func loadCardIn(ctx context.Context, q *sqlcgen.Queries, item davCard, bookID string) (*string, error) {
	if item.kind == itemGroup {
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
