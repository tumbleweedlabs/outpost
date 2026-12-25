package contacts

import (
	"context"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// BulkSelection names one Contact and its observed ETag for a bulk action.
type BulkSelection struct {
	ID      string
	IfMatch string
}

// BulkActionRequest specifies an atomic move, copy, or delete across selected
// Contacts in one source Address Book.
type BulkActionRequest struct {
	Action            string
	DestinationBookID string
	Contacts          []BulkSelection
}

// BulkAction applies a move, copy, or delete atomically across all selected
// Contacts inside one authorized write transaction.
func (s *Service) BulkAction(ctx context.Context, p *authctx.Principal, origin Origin, bookID string, req BulkActionRequest) (int, error) {
	if err := origin.Validate(); err != nil {
		return 0, err
	}
	dest := req.DestinationBookID
	copying := req.Action == "copy"
	if (req.Action != "delete") != (dest != "") {
		return 0, httpx.NewProblem(422, "invalid_destination", "Supply a destination Address Book for moves and copies only")
	}

	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		// A copy only reads its source, so it may come from a read-only
		// Address Book. Moves and deletes change both sides.
		check := WritableAddressBookTx
		if copying || origin.AllowsReadOnlyAddressBook() {
			check = CheckAddressBookTx
		}
		if err := check(ctx, q, workspace, bookID); err != nil {
			return err
		}
		if dest != "" {
			if !origin.AllowsReadOnlyAddressBook() {
				if err := WritableAddressBookTx(ctx, q, workspace, dest); err != nil {
					return err
				}
			} else if err := CheckAddressBookTx(ctx, q, workspace, dest); err != nil {
				return err
			}
			if dest == bookID {
				return httpx.NewProblem(409, "same_address_book", "Choose a different Address Book")
			}
		}

		seen := make(map[string]bool, len(req.Contacts))
		selected := make([]sqlcgen.Contact, 0, len(req.Contacts))
		uids := make([]string, 0, len(req.Contacts))
		for _, item := range req.Contacts {
			if seen[item.ID] {
				return httpx.NewProblem(422, "duplicate_contact", "Select each Contact only once").WithExtension("contact_id", item.ID)
			}
			seen[item.ID] = true
			current, err := GetContactTx(ctx, q, workspace, item.ID)
			if err != nil {
				return withBulkContactID(err, item.ID)
			}
			if current.AddressBookID != bookID {
				return httpx.NewProblem(404, "not_found", "Contact not found in the source Address Book").WithExtension("contact_id", item.ID)
			}
			if err := CheckContactMatch(current, item.IfMatch); err != nil {
				return withBulkContactID(err, item.ID)
			}
			if copying {
				// Copy now so the selection never holds every card at once.
				if err := s.copyContactTx(ctx, q, origin, current, dest); err != nil {
					return withBulkContactID(err, item.ID)
				}
				continue
			}
			if dest != "" {
				if err := refuseGooglePhotoTx(ctx, q, workspace, dest, "", current.Card); err != nil {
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
		var groupsByUID map[string][]TrashGroupRef
		if dest == "" && origin.TrashesOnDelete() {
			var err error
			groupsByUID, err = listContactGroupRefsTx(ctx, q, workspace, bookID, uids)
			if err != nil {
				return err
			}
		}
		if origin.UpdatesGroupMembershipsOnDelete() {
			if err := s.removeContactsFromGroupsTx(ctx, q, origin, workspace, bookID, uids); err != nil {
				return err
			}
		}
		for _, current := range selected {
			var err error
			if dest == "" {
				err = s.deleteContactRowTx(ctx, q, origin, current, ContactFollowActionDefault, origin.TrashesOnDelete(), groupsByUID[current.Uid])
			} else {
				err = s.moveContactTx(ctx, q, origin, current, dest)
			}
			if err != nil {
				return withBulkContactID(err, current.ID)
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return len(req.Contacts), nil
}

func withBulkContactID(err error, contactID string) error {
	var problem *httpx.Problem
	if errors.As(err, &problem) {
		return problem.WithExtension("contact_id", contactID)
	}
	return err
}

// copyContactTx adds a writable copy of a Contact to another Address Book.
// The copy gets its own identity, so the source and any provider keep theirs.
// Custom properties and inline categories travel with the card; Contact Group
// membership stays with the source Address Book.
func (s *Service) copyContactTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, current sqlcgen.Contact, dest string) error {
	contactID, err := id.New(id.PrefixContact)
	if err != nil {
		return err
	}
	uid := NormalizeUID(contactID)
	if err := EnsureAvailableAddressObjectUIDTx(ctx, q, current.WorkspaceID, dest, uid); err != nil {
		return err
	}
	_, err = s.InsertContactTx(ctx, q, origin, current.WorkspaceID, dest, contactID, uid, "",
		RewriteImportCard(current.Card, uid, nil))
	return err
}

func (s *Service) moveContactTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, current sqlcgen.Contact, dest string) error {
	if err := EnsureAvailableAddressObjectUIDTx(ctx, q, current.WorkspaceID, dest, current.Uid); err != nil {
		return err
	}
	// The card keeps its DAV member name, so the name must be free at the destination.
	taken, err := q.HasDAVAddressObjectName(ctx, sqlcgen.HasDAVAddressObjectNameParams{
		WorkspaceID:   current.WorkspaceID,
		AddressBookID: dest,
		Name:          DAVCardName(current.ID, current.DavName),
	})
	if err != nil {
		return err
	}
	if taken.Bool {
		return httpx.NewProblem(409, "duplicate_contact_name", "The destination Address Book already contains a card at this DAV URL")
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnContactDeleteTx(ctx, q, current); err != nil {
			return err
		}
	}
	row, err := q.MoveContact(ctx, sqlcgen.MoveContactParams{
		WorkspaceID:   current.WorkspaceID,
		ID:            current.ID,
		AddressBookID: dest,
	})
	if err != nil {
		return err
	}
	// A Workspace delta upsert moves this ID out of its previous parent.
	// A future per-book DAV feed also needs a deletion at the source URL.
	if err := s.RecordContactChangeTx(ctx, q, row, wsync.OpUpsert); err != nil {
		return err
	}
	if err := s.syncBirthdayDAVTx(ctx, q, row, false); err != nil {
		return err
	}
	if !origin.PushesToProvider() {
		if hook := s.getContactFollowHook(); hook != nil {
			if err := hook.OnContactUpsertTx(ctx, q, origin, row); err != nil {
				return err
			}
		}
		return nil
	}
	card, err := NativeContactCardTx(ctx, q, row.WorkspaceID, row.AddressBookID, row.Card)
	if err != nil {
		return err
	}
	if card != row.Card {
		_, err = s.ReplaceContactTx(ctx, q, origin, row, card) // Records the upload and notifies follow hooks too.
		return err
	}
	if hook := s.getContactFollowHook(); hook != nil {
		if err := hook.OnContactUpsertTx(ctx, q, origin, row); err != nil {
			return err
		}
	}
	return s.outbox.OnContactUpsertTx(ctx, q, row)
}
