package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

type mergeContactSelection struct {
	ID      string `json:"id" maxLength:"40"`
	IfMatch string `json:"if_match,omitempty" maxLength:"80" doc:"Strong ETag observed when this Contact was selected. Required for every Contact."`
}

type mergeContactsInput struct {
	AddressBookID string `path:"id" doc:"ID of the Address Book containing all selected Contacts."`
	Body          struct {
		SurvivorID string                  `json:"survivor_id" maxLength:"40" doc:"ID of the selected Contact to keep."`
		Confirmed  bool                    `json:"confirmed" doc:"Must be true to retire the other selected Contacts."`
		Contacts   []mergeContactSelection `json:"contacts" minItems:"2" maxItems:"200"`
	}
}

func registerMergeContacts(api huma.API, deps Dependencies) {
	op := contactsOperation("mergeContacts", http.MethodPost, booksPath+"/{id}/contacts/merge", "Merge selected Contacts")
	op.Description = "Keeps the chosen Contact in its Address Book, combines distinct details and Contact Group memberships, and retires the other selected Contacts atomically."
	op.Errors = append(op.Errors, http.StatusPreconditionFailed, http.StatusPreconditionRequired, http.StatusUnprocessableEntity)
	op.MaxBodyBytes = 64 << 10
	huma.Register(api, op, func(ctx context.Context, in *mergeContactsInput) (*contactOutput, error) {
		return mergeContacts(ctx, deps, in)
	})
}

func mergeContacts(ctx context.Context, deps Dependencies, in *mergeContactsInput) (*contactOutput, error) {
	p, store, err := contactsStore(ctx, deps)
	if err != nil {
		return nil, err
	}
	svc, err := availableAuth(deps)
	if err != nil {
		return nil, err
	}
	var survivor sqlcgen.Contact
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := svc.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return mapAuthError(ctx, deps.Logger, err)
		}
		if !in.Body.Confirmed {
			return NewProblem(422, "merge_confirmation_required", "Confirm the merge to retire the other selected Contacts")
		}
		// Current Address Books are local and writable by their Workspace's
		// authorized writers. Provider-backed books will also need a book-level
		// capability check here.
		if err := checkAddressBook(ctx, q, p.WorkspaceID, in.AddressBookID); err != nil {
			return err
		}
		seen := make(map[string]bool, len(in.Body.Contacts))
		var selectedSurvivor *mergeContactSelection
		for _, selection := range in.Body.Contacts {
			if seen[selection.ID] {
				return NewProblem(422, "duplicate_contact", "Select each Contact only once")
			}
			seen[selection.ID] = true
			if selection.ID == in.Body.SurvivorID {
				selectedSurvivor = &selection
			}
		}
		if selectedSurvivor == nil {
			return NewProblem(422, "invalid_merge_survivor", "Choose a Contact from the selection to keep")
		}
		getSelected := func(selection mergeContactSelection) (sqlcgen.Contact, error) {
			row, err := getContact(ctx, q, p.WorkspaceID, selection.ID)
			if err != nil {
				return row, err
			}
			if row.AddressBookID != in.AddressBookID {
				return row, NewProblem(404, "not_found", "Contact not found in the source Address Book")
			}
			return row, requireContactMatch(row, selection.IfMatch)
		}
		survivor, err = getSelected(*selectedSurvivor)
		if err != nil {
			return err
		}
		merge, err := contacts.NewCardMerge(survivor.Card)
		if err != nil {
			return contactMergeCardError(err)
		}
		duplicates := make([]sqlcgen.Contact, 0, len(in.Body.Contacts)-1)
		for _, selection := range in.Body.Contacts {
			if selection.ID == survivor.ID {
				continue
			}
			row, err := getSelected(selection)
			if err != nil {
				return err
			}
			if err := merge.Add(row.Card); err != nil {
				return contactMergeCardError(err)
			}
			row.Card = ""
			duplicates = append(duplicates, row)
		}
		survivor, err = replaceContactCard(ctx, deps, q, survivor, merge.Card())
		if err != nil {
			return err
		}
		if err := transferMergedContactGroups(ctx, deps, q, survivor, duplicates); err != nil {
			return err
		}
		for _, duplicate := range duplicates {
			if err := deleteContact(ctx, deps, q, duplicate); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return contactResponse(survivor), nil
}

func contactMergeCardError(err error) error {
	if errors.Is(err, contacts.ErrCardTooLarge) {
		return NewProblem(422, "contact_too_large", err.Error())
	}
	return NewProblem(422, "invalid_contact_merge", err.Error())
}

func transferMergedContactGroups(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, survivor sqlcgen.Contact, duplicates []sqlcgen.Contact) error {
	uids := make([]string, 0, len(duplicates))
	for _, duplicate := range duplicates {
		uids = append(uids, duplicate.Uid)
	}
	memberships, err := q.GroupMembershipsForContacts(ctx, sqlcgen.GroupMembershipsForContactsParams{
		WorkspaceID: survivor.WorkspaceID, AddressBookID: survivor.AddressBookID, MemberUids: uids,
	})
	if err != nil {
		return err
	}
	// Memberships arrive ordered by group, so each group is rewritten once.
	for len(memberships) > 0 {
		groupID := memberships[0].GroupID
		var remove []string
		for len(memberships) > 0 && memberships[0].GroupID == groupID {
			remove = append(remove, memberships[0].MemberUid)
			memberships = memberships[1:]
		}
		group, err := getContactGroup(ctx, q, survivor.WorkspaceID, groupID)
		if err != nil {
			return err
		}
		if _, err := updateContactGroup(ctx, deps, q, group, nil, []string{survivor.Uid}, remove); err != nil {
			return err
		}
	}
	return nil
}
