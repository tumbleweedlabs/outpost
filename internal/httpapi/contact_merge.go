package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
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
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items := make([]contacts.MergeSelection, len(in.Body.Contacts))
		for i, c := range in.Body.Contacts {
			items[i] = contacts.MergeSelection{ID: c.ID, IfMatch: c.IfMatch}
		}
		survivor, err := svc.MergeContacts(ctx, p, contacts.OriginUser(p.UserID), in.AddressBookID, contacts.MergeRequest{
			SurvivorID: in.Body.SurvivorID,
			Confirmed:  in.Body.Confirmed,
			Contacts:   items,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return contactResponse(survivor), nil
	})
}
