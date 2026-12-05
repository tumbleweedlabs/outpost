package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"strconv"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func (d cardDAVRequest) readCard(w http.ResponseWriter, r *http.Request) error {
	var object davAddressObject
	var tag string
	err := d.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		book, err := d.addressBook(ctx, q)
		if err != nil {
			return err
		}
		object, err = d.object(ctx, q, book.ID)
		if err != nil {
			return err
		}
		tag = object.etag()
		_, err = d.checkCardDAVIf(r, q, book, tag)
		return err
	})
	if err != nil {
		return err
	}
	w.Header().Set("ETag", tag)
	status := davPreconditionStatus(r, tag, false, false)
	if status == http.StatusNotModified {
		w.WriteHeader(status)
		return nil
	}
	if status != 0 {
		return davFailure{status: status}
	}
	card := object.card()
	w.Header().Set("Content-Type", cardContentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(card)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = io.WriteString(w, card)
	}
	return nil
}

func (d cardDAVRequest) writeCard(w http.ResponseWriter, r *http.Request) error {
	var entry contacts.ImportEntry
	var payloadErr error
	if r.Method == http.MethodPut {
		entry, payloadErr = readDAVCard(w, r)
	}
	var etag, stored string
	var created bool
	err := d.store.WriteTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := d.authorizeWrite(ctx, q); err != nil {
			return err
		}
		book, err := d.addressBook(ctx, q)
		if err != nil {
			return err
		}
		// A mirror the provider, the account or the User keeps read-only
		// refuses native writes as it refuses the browser's.
		if book.ReadOnly {
			return davFailure{status: http.StatusForbidden}
		}
		current, err := d.object(ctx, q, book.ID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		created = errors.Is(err, sql.ErrNoRows)
		if created && r.Method == http.MethodDelete {
			return sql.ErrNoRows
		}
		tag := ""
		if !created {
			tag = current.etag()
		}
		ifMatch, err := d.checkCardDAVIf(r, q, book, tag)
		if err != nil {
			return err
		}
		if status := davPreconditionStatus(r, tag, true, ifMatch); status != 0 {
			return davFailure{status: status}
		}
		if r.Method == http.MethodDelete {
			return d.deleteCard(ctx, q, current)
		}
		if payloadErr != nil {
			return payloadErr
		}
		if created {
			etag, stored, err = d.createCard(ctx, q, book, entry)
		} else {
			etag, stored, err = d.replaceCard(ctx, q, current, entry)
		}
		return err
	})
	if err != nil {
		return err
	}
	// A synced Address Book may store a new card in its provider's vCard
	// version. The client then gets no ETag and reads the stored card back.
	if r.Method == http.MethodPut && stored == entry.Card {
		w.Header().Set("ETag", etag)
	}
	if created {
		w.Header().Set("Location", d.target.href)
		w.WriteHeader(http.StatusCreated)
	} else {
		w.WriteHeader(http.StatusNoContent)
	}
	return nil
}

// readDAVCard validates a PUT body before the write transaction starts.
func readDAVCard(w http.ResponseWriter, r *http.Request) (contacts.ImportEntry, error) {
	if !hasDAVMediaType(r, "text/vcard", "text/x-vcard", "text/directory") {
		return contacts.ImportEntry{}, cardDAVError(http.StatusForbidden, "supported-address-data")
	}
	raw, err := readDAVBody(w, r, contacts.MaxCardBytes)
	if err != nil {
		return contacts.ImportEntry{}, err
	}
	entry, err := contacts.InspectDAV(string(raw))
	if err != nil {
		return entry, cardDAVError(http.StatusForbidden, "valid-address-data")
	}
	return entry, nil
}

// davGroupCard projects a group card and trims its name as the browser does.
func davGroupCard(card string) (contacts.GroupCard, error) {
	projected, err := contacts.ParseGroupCard(card)
	if err == nil {
		projected.Name, err = contacts.ValidateGroupName(projected.Name)
	}
	if err != nil {
		return projected, cardDAVError(http.StatusForbidden, "valid-address-data")
	}
	return projected, nil
}

func (d cardDAVRequest) uidConflict(ctx context.Context, q *sqlcgen.Queries, book sqlcgen.AddressBook, uid string) error {
	person, group, err := contacts.AddressObjectByUIDTx(ctx, q, d.caller.workspaceID, book.ID, uid)
	if err != nil {
		return err
	}
	object := davAddressObject{contact: person, group: group}
	if person.ID == "" && group.ID == "" {
		return nil
	}
	href := davAddressBookPath(d.handle, book.Slug) + davMemberSegment(object.name())
	return cardDAVError(http.StatusForbidden, "no-uid-conflict", dav.TextProperty("href", href))
}

// createCard stores the client bytes under the client's member name. A new
// person card in a synced Address Book takes that book's vCard version, as a
// Contact created in the browser does. It returns the stored card.
func (d cardDAVRequest) createCard(ctx context.Context, q *sqlcgen.Queries, book sqlcgen.AddressBook, entry contacts.ImportEntry) (etag, stored string, err error) {
	svc, err := requireContactsService(d.deps)
	if err != nil {
		return "", "", err
	}
	if err := d.uidConflict(ctx, q, book, entry.UID); err != nil {
		return "", "", err
	}
	if entry.Group {
		projected, err := davGroupCard(entry.Card)
		if err != nil {
			return "", "", err
		}
		groupID, err := id.New(id.PrefixContactGroup)
		if err != nil {
			return "", "", err
		}
		row, err := svc.InsertContactGroupTx(ctx, q, contacts.OriginDAV(), d.caller.workspaceID, book.ID, groupID, d.target.name, entry.Card, projected)
		return contacts.GroupETag(row.ID, row.Version), row.Card, err
	}
	contactID, err := id.New(id.PrefixContact)
	if err != nil {
		return "", "", err
	}
	row, err := svc.InsertContactTx(ctx, q, contacts.OriginDAV(), d.caller.workspaceID, book.ID, contactID, entry.UID, d.target.name, entry.Card)
	return contacts.ContactETag(row.ID, row.Version), row.Card, err
}

// replaceCard keeps the card's identity. A Contact stays a Contact and a
// Contact Group stays a Contact Group.
func (d cardDAVRequest) replaceCard(ctx context.Context, q *sqlcgen.Queries, current davAddressObject, entry contacts.ImportEntry) (etag, stored string, err error) {
	svc, err := requireContactsService(d.deps)
	if err != nil {
		return "", "", err
	}
	if current.uid() != entry.UID {
		return "", "", cardDAVError(http.StatusForbidden, "no-uid-conflict", dav.TextProperty("href", d.target.href))
	}
	if current.isGroup() != entry.Group {
		return "", "", cardDAVError(http.StatusForbidden, "valid-address-data")
	}
	if !entry.Group {
		row, err := svc.ReplaceContactTx(ctx, q, contacts.OriginDAV(), current.contact, entry.Card)
		return contacts.ContactETag(row.ID, row.Version), row.Card, err
	}
	if entry.Card == current.group.Card {
		return current.etag(), current.group.Card, nil
	}
	before, err := contacts.ParseGroupCard(current.group.Card)
	if err != nil {
		return "", "", err
	}
	after, err := davGroupCard(entry.Card)
	if err != nil {
		return "", "", err
	}
	row, err := svc.UpdateContactGroupTx(ctx, q, contacts.OriginDAV(), current.group, after.Name, entry.Card,
		contacts.MemberDifference(after.MemberUIDs, before.MemberUIDs), contacts.MemberDifference(before.MemberUIDs, after.MemberUIDs))
	return contacts.GroupETag(row.ID, row.Version), row.Card, err
}

// Deleting a Contact also removes it from its Contact Groups, as in the
// browser. Deleting a Contact Group keeps its member Contacts.
func (d cardDAVRequest) deleteCard(ctx context.Context, q *sqlcgen.Queries, current davAddressObject) error {
	svc, err := requireContactsService(d.deps)
	if err != nil {
		return err
	}
	if current.isGroup() {
		return svc.DeleteContactGroupTx(ctx, q, contacts.OriginDAV(), current.group)
	}
	return svc.DeleteContactTx(ctx, q, contacts.OriginDAV(), current.contact)
}
