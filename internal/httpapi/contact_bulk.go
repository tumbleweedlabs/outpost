package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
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
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items := make([]contacts.BulkSelection, len(in.Body.Contacts))
		for i, c := range in.Body.Contacts {
			items[i] = contacts.BulkSelection{ID: c.ID, IfMatch: c.IfMatch}
		}
		count, err := svc.BulkAction(ctx, p, contacts.OriginUser(p.UserID), in.ID, contacts.BulkActionRequest{
			Action:            in.Body.Action,
			DestinationBookID: in.Body.DestinationBookID,
			Contacts:          items,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		out := &bulkContactsOutput{}
		out.Body.Count = count
		return out, nil
	})
}
