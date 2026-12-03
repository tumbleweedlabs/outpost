package httpapi

import (
	"context"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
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
		name := strings.TrimSpace(in.Body.Name)
		if name == "" {
			return nil, NewProblem(422, "invalid_address_book_name", "Enter an Address Book name")
		}
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*bookOutput, error) {
			row, err := localAddressBookForEdit(ctx, q, workspace, in.ID)
			if err != nil {
				return nil, err
			}
			if row.Name != name {
				// The slug, and so the CardDAV URL, stays the same.
				if err := q.SetSyncedAddressBookName(ctx, sqlcgen.SetSyncedAddressBookNameParams{WorkspaceID: workspace, ID: row.ID, Name: name}); err != nil {
					return nil, err
				}
				if err := recordAddressBook(ctx, deps, q, workspace, row.ID, wsync.OpUpsert); err != nil {
					return nil, err
				}
				row.Name = name
			}
			book, err := addressBookJSON(ctx, q, row)
			return &bookOutput{Body: book}, err
		})
	})

	remove := contactsOperation("deleteAddressBook", http.MethodDelete, booksPath+"/{id}", "Delete a local Address Book with its Contacts and Contact Groups")
	remove.DefaultStatus = http.StatusNoContent
	remove.Errors = append(remove.Errors, http.StatusConflict)
	huma.Register(api, remove, func(ctx context.Context, in *ContactIDInput) (*struct{}, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			row, err := localAddressBookForEdit(ctx, q, workspace, in.ID)
			if err != nil {
				return nil, err
			}
			return nil, deleteLocalAddressBook(ctx, deps, q, workspace, row.ID)
		})
	})
}

func localAddressBookForEdit(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string) (sqlcgen.AddressBook, error) {
	row, err := getAddressBook(ctx, q, workspace, bookID)
	if err == nil && row.SyncConnectionID.Valid {
		err = NewProblem(409, "synced_address_book", "This Address Book follows a provider account. Change it there, or disconnect the account in Settings.")
	}
	return row, err
}

// deleteLocalAddressBook removes each Contact Group and Contact the way a
// single delete does, so native CardDAV clients and the Birthdays calendar
// see them go, and then the book itself.
func deleteLocalAddressBook(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, bookID string) error {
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
