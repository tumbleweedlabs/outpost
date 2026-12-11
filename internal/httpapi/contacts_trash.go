package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const contactsTrashPath = "/api/v1/contacts/trash"

type ContactsTrashSummaryResource struct {
	ID              string `json:"id"`
	AddressBookID   string `json:"address_book_id"`
	AddressBookName string `json:"address_book_name"`
	DisplayName     string `json:"display_name"`
	FirstName       string `json:"first_name,omitempty"`
	LastName        string `json:"last_name,omitempty"`
	Organization    string `json:"organization,omitempty"`
	HasPhoto        bool   `json:"has_photo,omitempty"`
	DeletedAt       string `json:"deleted_at"`
}

type ContactsTrashDetailResource struct {
	ContactsTrashSummaryResource
	Title     string                       `json:"title,omitempty"`
	Nickname  string                       `json:"nickname,omitempty"`
	Birthday  string                       `json:"birthday,omitempty"`
	Notes     string                       `json:"notes,omitempty"`
	Emails    []contacts.TrashLabeledValue `json:"emails" nullable:"false"`
	Phones    []contacts.TrashLabeledValue `json:"phones" nullable:"false"`
	Addresses []contacts.TrashAddressValue `json:"addresses" nullable:"false"`
	URLs      []contacts.TrashLabeledValue `json:"urls" nullable:"false"`
	Groups    []contacts.TrashGroupRef     `json:"groups" nullable:"false"`
}

type contactsTrashListBody struct {
	pagination.Page[ContactsTrashSummaryResource]
	RetentionDays int `json:"retention_days" doc:"Days trashed contacts are kept before automatic permanent deletion."`
}

type contactsTrashListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         contactsTrashListBody
}

type contactsTrashDetailOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         ContactsTrashDetailResource
}

type contactsEmptyTrashOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		DeletedCount int64 `json:"deleted_count"`
	}
}

func registerContactsTrash(api huma.API, deps Dependencies) {
	huma.Register(api, contactsOperation("listContactsTrash", http.MethodGet, contactsTrashPath, "List trashed Contacts"), func(ctx context.Context, in *ContactPageInput) (*contactsTrashListOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListTrash(ctx, p.WorkspaceID, in.Cursor, in.Limit)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		items := make([]ContactsTrashSummaryResource, 0, len(res.Items))
		for _, item := range res.Items {
			items = append(items, ContactsTrashSummaryResource{
				ID:              item.ID,
				AddressBookID:   item.AddressBookID,
				AddressBookName: item.AddressBookName,
				DisplayName:     item.DisplayName,
				FirstName:       item.FirstName,
				LastName:        item.LastName,
				Organization:    item.Organization,
				HasPhoto:        item.HasPhoto,
				DeletedAt:       item.DeletedAt,
			})
		}
		return &contactsTrashListOutput{
			CacheControl: "private, no-store",
			Body: contactsTrashListBody{
				Page: pagination.Page[ContactsTrashSummaryResource]{
					Items:      items,
					NextCursor: res.NextCursor,
					HasMore:    res.HasMore,
				},
				RetentionDays: res.RetentionDays,
			},
		}, nil
	})

	huma.Register(api, contactsOperation("getContactsTrashItem", http.MethodGet, contactsTrashPath+"/{id}", "Get a trashed Contact's read-only details"), func(ctx context.Context, in *ContactIDInput) (*contactsTrashDetailOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.GetTrashContact(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &contactsTrashDetailOutput{
			CacheControl: "private, no-store",
			Body: ContactsTrashDetailResource{
				ContactsTrashSummaryResource: ContactsTrashSummaryResource{
					ID:              detail.ID,
					AddressBookID:   detail.AddressBookID,
					AddressBookName: detail.AddressBookName,
					DisplayName:     detail.DisplayName,
					FirstName:       detail.FirstName,
					LastName:        detail.LastName,
					Organization:    detail.Organization,
					HasPhoto:        detail.HasPhoto,
					DeletedAt:       detail.DeletedAt,
				},
				Title:     detail.Title,
				Nickname:  detail.Nickname,
				Birthday:  detail.Birthday,
				Notes:     detail.Notes,
				Emails:    detail.Emails,
				Phones:    detail.Phones,
				Addresses: detail.Addresses,
				URLs:      detail.URLs,
				Groups:    detail.Groups,
			},
		}, nil
	})

	huma.Register(api, contactsOperation("restoreContactsTrashItem", http.MethodPost, contactsTrashPath+"/{id}/restore", "Restore a trashed Contact"), func(ctx context.Context, in *ContactIDInput) (*contactOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		restored, err := svc.RestoreTrashContact(ctx, p, contacts.OriginUser(p.UserID), in.ID)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return contactResponse(restored), nil
	})

	delOp := contactsOperation("deleteContactsTrashItem", http.MethodDelete, contactsTrashPath+"/{id}", "Permanently delete a trashed Contact")
	delOp.DefaultStatus = http.StatusNoContent
	huma.Register(api, delOp, func(ctx context.Context, in *ContactIDInput) (*struct{}, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.PermanentDeleteTrashContact(ctx, p, in.ID); err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return &struct{}{}, nil
	})

	huma.Register(api, contactsOperation("emptyContactsTrash", http.MethodPost, contactsTrashPath+"/empty", "Permanently delete all trashed Contacts"), func(ctx context.Context, _ *struct{}) (*contactsEmptyTrashOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		count, err := svc.EmptyTrash(ctx, p)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		out := &contactsEmptyTrashOutput{CacheControl: "private, no-store"}
		out.Body.DeletedCount = count
		return out, nil
	})
}
