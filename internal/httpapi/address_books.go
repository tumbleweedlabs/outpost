package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
)

// A User renames or deletes their own local Address Books here. An Address
// Book mirrored from a provider takes its name from the provider and leaves
// through Disconnect in Settings, so these refuse it.

type renameAddressBookInput struct {
	ContactIDInput
	Body struct {
		Name string `json:"name" minLength:"1" maxLength:"128"`
	}
}

func registerAddressBookEdits(api huma.API, deps Dependencies) {
	rename := contactsOperation("renameAddressBook", http.MethodPatch, booksPath+"/{id}", "Rename a local Address Book")
	rename.Errors = append(rename.Errors, http.StatusConflict, http.StatusUnprocessableEntity)
	huma.Register(api, rename, func(ctx context.Context, in *renameAddressBookInput) (*bookOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		book, err := svc.RenameAddressBook(ctx, p, contacts.OriginUser(p.UserID), in.ID, in.Body.Name)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &bookOutput{Body: addressBookFromView(book)}, nil
	})

	remove := contactsOperation("deleteAddressBook", http.MethodDelete, booksPath+"/{id}", "Delete a local Address Book with its Contacts and Contact Groups")
	remove.DefaultStatus = http.StatusNoContent
	remove.Errors = append(remove.Errors, http.StatusConflict)
	huma.Register(api, remove, func(ctx context.Context, in *ContactIDInput) (*struct{}, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		return nil, contactsError(ctx, deps, svc.DeleteAddressBook(ctx, p, contacts.OriginUser(p.UserID), in.ID))
	})
}
