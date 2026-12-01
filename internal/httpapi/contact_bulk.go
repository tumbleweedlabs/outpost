package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type bulkContactSelection struct {
	ID      string `json:"id" maxLength:"40"`
	IfMatch string `json:"if_match,omitempty" maxLength:"80" doc:"Strong ETag observed when this Contact was selected. Required for every Contact."`
}

type bulkContactsInput struct {
	ContactIDInput
	Body struct {
		Action            string                 `json:"action" enum:"move,copy,delete"`
		DestinationBookID string                 `json:"destination_book_id,omitempty" doc:"Required for a move or copy. Must differ from the source Address Book. A copy gets a new identity and leaves the source unchanged, so it also works from a read-only Address Book."`
		Contacts          []bulkContactSelection `json:"contacts" minItems:"1" maxItems:"200"`
	}
}

type bulkContactsOutput struct {
	Body struct {
		Count int `json:"count" doc:"Number of Contacts moved, copied or deleted"`
	}
}

func registerBulkContacts(api huma.API, deps Dependencies) {
	op := contactsOperation("bulkContacts", "POST", booksPath+"/{id}/contacts/bulk", "Move, copy or delete selected Contacts")
	op.Description = "Applies to one source Address Book. Every Contact requires its observed ETag. The whole selection is left unchanged if any Contact fails. A problem specific to a selected Contact includes a contact_id extension."
	op.Errors = append(op.Errors, http.StatusConflict, http.StatusPreconditionFailed, http.StatusPreconditionRequired)
	op.MaxBodyBytes = 64 << 10
	huma.Register(api, op, func(ctx context.Context, in *bulkContactsInput) (*bulkContactsOutput, error) {
		return bulkContacts(ctx, deps, in)
	})
}

func bulkContacts(ctx context.Context, deps Dependencies, in *bulkContactsInput) (*bulkContactsOutput, error) {
	p, store, err := contactsStore(ctx, deps)
	if err != nil {
		return nil, err
	}
	svc, err := availableAuth(deps)
	if err != nil {
		return nil, err
	}
	dest := in.Body.DestinationBookID
	copying := in.Body.Action == "copy"
	if (in.Body.Action != "delete") != (dest != "") {
		return nil, NewProblem(422, "invalid_destination", "Supply a destination Address Book for moves and copies only")
	}

	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := svc.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return mapAuthError(ctx, deps.Logger, err)
		}
		// A copy only reads its source, so it may come from a read-only
		// Address Book. Moves and deletes change both sides.
		check := writableAddressBook
		if copying {
			check = checkAddressBook
		}
		if err := check(ctx, q, p.WorkspaceID, in.ID); err != nil {
			return err
		}
		if dest != "" {
			if err := writableAddressBook(ctx, q, p.WorkspaceID, dest); err != nil {
				return err
			}
			if dest == in.ID {
				return NewProblem(409, "same_address_book", "Choose a different Address Book")
			}
		}

		seen := make(map[string]bool, len(in.Body.Contacts))
		selected := make([]sqlcgen.Contact, 0, len(in.Body.Contacts))
		uids := make([]string, 0, len(in.Body.Contacts))
		for _, item := range in.Body.Contacts {
			if seen[item.ID] {
				return NewProblem(422, "duplicate_contact", "Select each Contact only once").WithExtension("contact_id", item.ID)
			}
			seen[item.ID] = true
			current, err := getContact(ctx, q, p.WorkspaceID, item.ID)
			if err != nil {
				return withBulkContactID(err, item.ID)
			}
			if current.AddressBookID != in.ID {
				return NewProblem(404, "not_found", "Contact not found in the source Address Book").WithExtension("contact_id", item.ID)
			}
			if err := requireContactMatch(current, item.IfMatch); err != nil {
				return withBulkContactID(err, item.ID)
			}
			if copying {
				// Copy now so the selection never holds every card at once.
				if err := copyContact(ctx, deps, q, current, dest); err != nil {
					return withBulkContactID(err, item.ID)
				}
				continue
			}
			if dest != "" {
				if err := refuseGooglePhoto(ctx, q, p.WorkspaceID, dest, "", current.Card); err != nil {
					return withBulkContactID(err, item.ID)
				}
			}
			// Moves and deletes use the row's identity. Drop the vCard before
			// retaining the selection, since each card can include a photo.
			current.Card = ""
			selected = append(selected, current)
			uids = append(uids, current.Uid)
		}
		if copying {
			return nil
		}
		if err := removeContactsFromGroups(ctx, deps, q, p.WorkspaceID, in.ID, uids); err != nil {
			return err
		}
		for _, current := range selected {
			var err error
			if dest == "" {
				err = deleteContactRow(ctx, deps, q, current)
			} else {
				err = moveContact(ctx, deps, q, current, dest)
			}
			if err != nil {
				return withBulkContactID(err, current.ID)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	out := &bulkContactsOutput{}
	out.Body.Count = len(in.Body.Contacts)
	return out, nil
}

func withBulkContactID(err error, id string) error {
	var problem *Problem
	if errors.As(err, &problem) {
		return problem.WithExtension("contact_id", id)
	}
	return err
}

// copyContact adds a writable copy of a Contact to another Address Book. The
// copy gets its own identity, so the source and any provider keep theirs.
// Custom properties and inline categories travel with the card; Contact Group
// membership stays with the source Address Book.
func copyContact(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.Contact, dest string) error {
	contactID := id.MustNew(id.PrefixContact)
	uid := contacts.NormalizeUID(contactID)
	if err := ensureAvailableAddressObjectUID(ctx, q, current.WorkspaceID, dest, uid); err != nil {
		return err
	}
	_, err := insertContactCard(ctx, deps, q, current.WorkspaceID, dest, contactID, uid, "",
		contacts.RewriteImportCard(current.Card, "urn:uuid:"+uid, nil))
	return err
}

func moveContact(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.Contact, dest string) error {
	if err := ensureAvailableAddressObjectUID(ctx, q, current.WorkspaceID, dest, current.Uid); err != nil {
		return err
	}
	// The card keeps its DAV member name, so the name must be free at the destination.
	taken, err := q.HasDAVAddressObjectName(ctx, sqlcgen.HasDAVAddressObjectNameParams{
		WorkspaceID: current.WorkspaceID, AddressBookID: dest, Name: davCardName(current.ID, current.DavName),
	})
	if err != nil {
		return err
	}
	if taken.Bool {
		return NewProblem(409, "duplicate_contact_name", "The destination Address Book already contains a card at this DAV URL")
	}
	if err := noteContactLeaving(ctx, deps, q, current); err != nil {
		return err
	}
	row, err := q.MoveContact(ctx, sqlcgen.MoveContactParams{
		WorkspaceID: current.WorkspaceID, ID: current.ID, AddressBookID: dest,
	})
	if err != nil {
		return err
	}
	// A Workspace delta upsert moves this ID out of its previous parent.
	// A future per-book DAV feed also needs a deletion at the source URL.
	if err := recordContact(ctx, deps, q, row, wsync.OpUpsert); err != nil {
		return err
	}
	_, err = noteContactArrived(ctx, deps, q, row)
	return err
}
