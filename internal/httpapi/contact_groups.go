package httpapi

import (
	"context"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const groupsPath = "/api/v1/contact-groups/{id}"

type groupCreate struct {
	Name  string `json:"name,omitempty" minLength:"1" maxLength:"128" doc:"Name of a new empty Contact Group. Supply either name or vcard."`
	VCard string `json:"vcard,omitempty" minLength:"1" maxLength:"1048576" doc:"A separate vCard 3.0 or 4.0 group card. Supply either vcard or name."`
}
type groupEdit struct {
	Name             *string  `json:"name,omitempty" minLength:"1" maxLength:"128"`
	AddContactIDs    []string `json:"add_contact_ids,omitempty" maxItems:"200" doc:"Contacts in the owning Address Book to add atomically."`
	RemoveContactIDs []string `json:"remove_contact_ids,omitempty" maxItems:"200" doc:"Contacts in the owning Address Book to remove atomically."`
}
type createContactGroupInput struct {
	ContactIDInput
	Key  string `header:"Idempotency-Key"`
	Body groupCreate
}
type listContactGroupsInput struct {
	ContactIDInput
	ContactPageInput
}
type editContactGroupInput struct {
	ChangeContactInput
	Body groupEdit
}
type groupSummary struct {
	ID            string `json:"id"`
	AddressBookID string `json:"address_book_id"`
	Name          string `json:"name"`
	ETag          string `json:"etag"`
	MemberCount   *int64 `json:"member_count,omitempty" doc:"How many of the book's Contacts are members. Set when listing an Address Book's Contact Groups."`
}
type groupDocument struct {
	groupSummary
	VCard string `json:"vcard"`
}
type groupOutput struct {
	ETag string `header:"ETag"`
	Body groupDocument
}
type groupPageOutput struct {
	Body pagination.Page[groupSummary]
}
type contactMembershipsOutput struct {
	Body struct {
		pagination.Page[groupSummary]
		InlineCategories []string `json:"inline_categories" doc:"Labels read from the original Contact vCard, independent of separate Contact Groups."`
	}
}

func groupSummaryFromDomain(s contacts.GroupSummary) groupSummary {
	return groupSummary{
		ID:            s.ID,
		AddressBookID: s.AddressBookID,
		Name:          s.Name,
		ETag:          s.ETag,
		MemberCount:   s.MemberCount,
	}
}

func groupResponse(row sqlcgen.ContactGroup) *groupOutput {
	etag := contacts.GroupETag(row.ID, row.Version)
	return &groupOutput{
		ETag: etag,
		Body: groupDocument{
			groupSummary: groupSummary{
				ID:            row.ID,
				AddressBookID: row.AddressBookID,
				Name:          row.Name,
				ETag:          etag,
			},
			VCard: row.Card,
		},
	}
}

func registerContactGroups(api huma.API, deps Dependencies) {
	bookGroups := booksPath + "/{id}/groups"
	create := contactsOperation("createContactGroup", "POST", bookGroups, "Create a Contact Group")
	create.DefaultStatus = 201
	create.MaxBodyBytes = 6 << 20
	create.Errors = append(create.Errors, 409)
	create.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, create, func(ctx context.Context, in *createContactGroupInput) (*groupOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		row, err := svc.CreateContactGroupTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, in.ID, contacts.GroupCreate{
			Name:  in.Body.Name,
			VCard: in.Body.VCard,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return groupResponse(row), nil
	})
	huma.Register(api, contactsOperation("listContactGroups", "GET", bookGroups, "List Contact Groups in an Address Book"), func(ctx context.Context, in *listContactGroupsInput) (*groupPageOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListContactGroups(ctx, p.WorkspaceID, in.ID, in.Cursor, in.Limit)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		items := make([]groupSummary, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, groupSummaryFromDomain(item))
		}
		return &groupPageOutput{Body: pagination.Page[groupSummary]{
			Items:      items,
			NextCursor: page.NextCursor,
			HasMore:    page.HasMore,
		}}, nil
	})
	huma.Register(api, contactsOperation("getContactGroup", "GET", groupsPath, "Get a Contact Group and its vCard"), func(ctx context.Context, in *ContactIDInput) (*groupOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := svc.GetContactGroup(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return groupResponse(row), nil
	})
	huma.Register(api, contactsOperation("listContactMemberships", "GET", cardsPath+"/groups", "List a Contact's Contact Groups and imported categories"), func(ctx context.Context, in *listContactGroupsInput) (*contactMembershipsOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListContactMemberships(ctx, p.WorkspaceID, in.ID, in.Cursor, in.Limit)
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		items := make([]groupSummary, 0, len(res.Items))
		for _, item := range res.Items {
			items = append(items, groupSummaryFromDomain(item))
		}
		out := &contactMembershipsOutput{}
		out.Body.Page = pagination.Page[groupSummary]{
			Items:      items,
			NextCursor: res.NextCursor,
			HasMore:    res.HasMore,
		}
		out.Body.InlineCategories = res.InlineCategories
		return out, nil
	})
	edit := contactsOperation("editContactGroup", "PATCH", groupsPath, "Edit a Contact Group")
	edit.Errors = append(edit.Errors, 409, 412, 428)
	huma.Register(api, edit, func(ctx context.Context, in *editContactGroupInput) (*groupOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := svc.EditContactGroup(ctx, p, contacts.OriginUser(p.UserID), in.ID, in.Match, contacts.GroupEdit{
			Name:             in.Body.Name,
			AddContactIDs:    in.Body.AddContactIDs,
			RemoveContactIDs: in.Body.RemoveContactIDs,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		return groupResponse(row), nil
	})
	remove := contactsOperation("deleteContactGroup", "DELETE", groupsPath, "Delete a Contact Group")
	remove.DefaultStatus = 204
	remove.Errors = append(remove.Errors, 412, 428)
	huma.Register(api, remove, func(ctx context.Context, in *ChangeContactInput) (*struct{}, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		return nil, contactsError(ctx, deps, svc.DeleteContactGroup(ctx, p, contacts.OriginUser(p.UserID), in.ID, in.Match))
	})
}
