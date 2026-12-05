package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const groupsPath = "/api/v1/contact-groups/{id}"

const maxGroupCardBytes = 1 << 20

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

func registerContactGroups(api huma.API, deps Dependencies) {
	bookGroups := booksPath + "/{id}/groups"
	create := contactsOperation("createContactGroup", "POST", bookGroups, "Create a Contact Group")
	create.DefaultStatus = 201
	create.MaxBodyBytes = 6 << 20
	create.Errors = append(create.Errors, 409)
	create.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, create, func(ctx context.Context, in *createContactGroupInput) (*groupOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		if err := writableAddressBook(ctx, q, p.WorkspaceID, in.ID); err != nil {
			return nil, err
		}
		groupID := id.MustNew(id.PrefixContactGroup)
		style, err := nativeGroupStyle(ctx, q, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, err
		}
		card, projected, err := prepareGroupCard(groupID, in.Body, style)
		if err != nil {
			return nil, err
		}
		if err := ensureAvailableAddressObjectUID(ctx, q, p.WorkspaceID, in.ID, projected.UID); err != nil {
			return nil, err
		}
		if err := ensureGroupNameAvailable(ctx, q, p.WorkspaceID, in.ID, "", projected.Name); err != nil {
			return nil, err
		}
		row, err := insertContactGroupCard(ctx, deps, q, p.WorkspaceID, in.ID, groupID, "", card, projected)
		if err != nil {
			return nil, err
		}
		return groupResponse(row), nil
	})
	huma.Register(api, contactsOperation("listContactGroups", "GET", bookGroups, "List Contact Groups in an Address Book"), func(ctx context.Context, in *listContactGroupsInput) (*groupPageOutput, error) {
		p, store, err := contactsStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		q := store.Queries()
		if err := checkAddressBook(ctx, q, p.WorkspaceID, in.ID); err != nil {
			return nil, err
		}
		scope := in.ID + ":groups"
		cursor, err := contactsCursor(in.Cursor, scope, id.PrefixContactGroup)
		if err != nil {
			return nil, err
		}
		rows, err := q.ListContactGroups(ctx, sqlcgen.ListContactGroupsParams{
			WorkspaceID: p.WorkspaceID, AddressBookID: in.ID, ID: cursor.ID, Limit: int64(in.Limit + 1),
		})
		if err != nil {
			return nil, err
		}
		items := make([]groupSummary, 0, len(rows))
		for _, row := range rows {
			item := summarizeGroup(row.ID, row.AddressBookID, row.Name, row.Version)
			item.MemberCount = &row.MemberCount
			items = append(items, item)
		}
		page, err := contactPage(items, in.Limit, func(item groupSummary) (pagination.Cursor, error) {
			return pagination.Cursor{Timestamp: scope, ID: item.ID}, nil
		})
		return &groupPageOutput{Body: page}, err
	})
	huma.Register(api, contactsOperation("getContactGroup", "GET", groupsPath, "Get a Contact Group and its vCard"), func(ctx context.Context, in *ContactIDInput) (*groupOutput, error) {
		p, store, err := contactsStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := getContactGroup(ctx, store.Queries(), p.WorkspaceID, in.ID)
		if err != nil {
			return nil, err
		}
		return groupResponse(row), nil
	})
	huma.Register(api, contactsOperation("listContactMemberships", "GET", cardsPath+"/groups", "List a Contact's Contact Groups and imported categories"), func(ctx context.Context, in *listContactGroupsInput) (*contactMembershipsOutput, error) {
		return contactMemberships(ctx, deps, in)
	})
	edit := contactsOperation("editContactGroup", "PATCH", groupsPath, "Edit a Contact Group")
	edit.Errors = append(edit.Errors, 409, 412, 428)
	huma.Register(api, edit, func(ctx context.Context, in *editContactGroupInput) (*groupOutput, error) {
		row, err := mutateContactGroup(ctx, deps, in.ChangeContactInput, &in.Body)
		if err != nil {
			return nil, err
		}
		return groupResponse(row), nil
	})
	remove := contactsOperation("deleteContactGroup", "DELETE", groupsPath, "Delete a Contact Group")
	remove.DefaultStatus = 204
	remove.Errors = append(remove.Errors, 412, 428)
	huma.Register(api, remove, func(ctx context.Context, in *ChangeContactInput) (*struct{}, error) {
		_, err := mutateContactGroup(ctx, deps, *in, nil)
		return nil, err
	})
}

func insertContactGroupCard(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, bookID, groupID, davName, card string, projected contacts.GroupCard) (sqlcgen.ContactGroup, error) {
	return insertContactGroupCardWithPush(ctx, deps, q, workspace, bookID, groupID, davName, card, projected, true)
}

func insertContactGroupCardWithPush(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, bookID, groupID, davName, card string, projected contacts.GroupCard, push bool) (sqlcgen.ContactGroup, error) {
	row, err := q.CreateContactGroup(ctx, sqlcgen.CreateContactGroupParams{
		ID: groupID, WorkspaceID: workspace, AddressBookID: bookID,
		Uid: projected.UID, Name: projected.Name, Card: card, DavName: sql.NullString{String: davName, Valid: davName != ""},
	})
	if err != nil {
		return row, groupWriteError(err)
	}
	if err := updateGroupMembers(ctx, q, row.ID, projected.MemberUIDs, nil); err != nil {
		return row, err
	}
	if push {
		if err := noteCardPut(ctx, deps, q, groupCard(row)); err != nil {
			return row, err
		}
	}
	return row, recordContactGroup(ctx, deps, q, row, wsync.OpUpsert, projected.MemberUIDs)
}

func ensureGroupNameAvailable(ctx context.Context, q *sqlcgen.Queries, workspace, bookID, groupID, name string) error {
	used, err := q.IsGroupNameInUse(ctx, sqlcgen.IsGroupNameInUseParams{
		WorkspaceID: workspace, AddressBookID: bookID, ID: groupID, Name: name,
	})
	if err == nil && used {
		return groupWriteError(sql.ErrNoRows)
	}
	return err
}

func validateGroupName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" || utf8.RuneCountInString(name) > 128 || strings.ContainsAny(name, "\r\n\x00") {
		return "", NewProblem(422, "invalid_contact_group", "Enter a Contact Group name")
	}
	return name, nil
}

func groupWriteError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return NewProblem(409, "contact_group_conflict", "This Address Book already contains a Contact Group with that name or UID")
	}
	return err
}

func summarizeGroup(groupID, bookID, name string, version int64) groupSummary {
	return groupSummary{ID: groupID, AddressBookID: bookID, Name: name, ETag: contactGroupETag(groupID, version)}
}

func groupResponse(row sqlcgen.ContactGroup) *groupOutput {
	summary := summarizeGroup(row.ID, row.AddressBookID, row.Name, row.Version)
	return &groupOutput{ETag: summary.ETag, Body: groupDocument{groupSummary: summary, VCard: row.Card}}
}

func getContactGroup(ctx context.Context, q *sqlcgen.Queries, workspace, groupID string) (sqlcgen.ContactGroup, error) {
	if id.IsValid(id.PrefixContactGroup, groupID) {
		row, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: workspace, ID: groupID})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
	}
	return sqlcgen.ContactGroup{}, NewProblem(404, "not_found", "Contact Group not found")
}

func mutateContactGroup(ctx context.Context, deps Dependencies, in ChangeContactInput, edit *groupEdit) (row sqlcgen.ContactGroup, err error) {
	p, store, err := contactsStore(ctx, deps)
	if err != nil {
		return row, err
	}
	svc, err := availableAuth(deps)
	if err != nil {
		return row, err
	}
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := svc.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return mapAuthError(ctx, deps.Logger, err)
		}
		current, err := getContactGroup(ctx, q, p.WorkspaceID, in.ID)
		if err != nil {
			return err
		}
		if err := writableAddressBook(ctx, q, p.WorkspaceID, current.AddressBookID); err != nil {
			return err
		}
		etag := contactGroupETag(current.ID, current.Version)
		switch {
		case in.Match == "":
			return NewProblem(428, "precondition_required", "Supply the Contact Group ETag in If-Match")
		case in.Match != etag:
			return NewProblem(412, "precondition_failed", "The Contact Group has changed").WithExtension("current_etag", etag)
		}
		if edit == nil {
			return deleteContactGroupRow(ctx, deps, q, current)
		}
		row, err = editContactGroup(ctx, deps, q, current, *edit)
		return err
	})
	return row, err
}

// deleteContactGroupRow removes a group card and keeps its member Contacts.
func deleteContactGroupRow(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.ContactGroup) error {
	return deleteContactGroupRowWithPush(ctx, deps, q, row, true)
}

func deleteContactGroupRowWithPush(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.ContactGroup, push bool) error {
	if push {
		if err := noteCardDelete(ctx, deps, q, groupCard(row)); err != nil {
			return err
		}
	}
	if err := q.DeleteContactGroup(ctx, sqlcgen.DeleteContactGroupParams{WorkspaceID: row.WorkspaceID, ID: row.ID}); err != nil {
		return err
	}
	projected, err := contacts.ParseGroupCard(row.Card)
	if err != nil {
		return err
	}
	return recordContactGroup(ctx, deps, q, row, wsync.OpDelete, projected.MemberUIDs)
}

func recordContactGroup(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.ContactGroup, op wsync.Op, affectedUIDs []string) error {
	if err := db.RefreshContactSearchGroups(ctx, q, row.WorkspaceID, row.AddressBookID, affectedUIDs); err != nil {
		return err
	}
	in := wsync.AppendInput{WorkspaceID: row.WorkspaceID, ResourceType: "contact_group", ResourceID: row.ID, ParentID: row.AddressBookID, Op: op}
	if op == wsync.OpUpsert {
		in.ETag = contactGroupETag(row.ID, row.Version)
	}
	return appendContactChange(ctx, deps, q, in)
}

// prepareGroupCard builds a named group in style, or checks a supplied group
// vCard, which keeps its own format.
func prepareGroupCard(groupID string, in groupCreate, style contacts.GroupStyle) (string, contacts.GroupCard, error) {
	var projected contacts.GroupCard
	if (in.Name == "") == (in.VCard == "") {
		return "", projected, NewProblem(422, "invalid_contact_group", "Supply either a Contact Group name or a group vCard")
	}
	if in.VCard == "" {
		name, err := validateGroupName(in.Name)
		if err != nil {
			return "", projected, err
		}
		return contacts.NewGroupCardStyle(groupID, name, style), contacts.GroupCard{UID: groupID, Name: name}, nil
	}
	if len(in.VCard) > maxGroupCardBytes {
		return "", projected, NewProblem(422, "contact_group_too_large", "The group vCard exceeds 1 MiB")
	}
	projected, err := contacts.ParseGroupCard(in.VCard)
	if err != nil {
		return "", projected, NewProblem(422, "invalid_contact_group", err.Error())
	}
	projected.Name, err = validateGroupName(projected.Name)
	return in.VCard, projected, err
}

// Check the shared Contact and group UID namespace inside the write transaction.
// Callers persist normalized index UIDs while retaining the original vCard.
func ensureAvailableAddressObjectUID(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, uid string) error {
	used, err := q.AddressObjectUIDInUse(ctx, sqlcgen.AddressObjectUIDInUseParams{
		WorkspaceID: workspaceID, AddressBookID: bookID, Uid: uid,
	})
	if err != nil {
		return err
	}
	if used.Bool {
		return NewProblem(409, "duplicate_contact_uid", "An address object with this UID already exists in this Address Book")
	}
	return nil
}

func contactGroupETag(groupID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, groupID, version)
}

func contactMemberships(ctx context.Context, deps Dependencies, in *listContactGroupsInput) (*contactMembershipsOutput, error) {
	p, store, err := contactsStore(ctx, deps)
	if err != nil {
		return nil, err
	}
	scope := in.ID + ":groups"
	cursor, err := contactsCursor(in.Cursor, scope, id.PrefixContactGroup)
	if err != nil {
		return nil, err
	}
	out := &contactMembershipsOutput{}
	err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		contact, err := getContact(ctx, q, p.WorkspaceID, in.ID)
		if err != nil {
			return err
		}
		rows, err := q.ListGroupsForContact(ctx, sqlcgen.ListGroupsForContactParams{
			WorkspaceID: p.WorkspaceID, AddressBookID: contact.AddressBookID, MemberUid: contact.Uid,
			IDCursor: cursor.ID, PageLimit: int64(in.Limit + 1),
		})
		if err != nil {
			return err
		}
		items := make([]groupSummary, 0, len(rows))
		for _, row := range rows {
			items = append(items, summarizeGroup(row.ID, row.AddressBookID, row.Name, row.Version))
		}
		out.Body.Page, err = contactPage(items, in.Limit, func(item groupSummary) (pagination.Cursor, error) {
			return pagination.Cursor{Timestamp: scope, ID: item.ID}, nil
		})
		out.Body.InlineCategories = contacts.InlineCategories(contact.Card)
		return err
	})
	return out, err
}

func editContactGroup(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.ContactGroup, edit groupEdit) (sqlcgen.ContactGroup, error) {
	if edit.Name != nil {
		name, err := validateGroupName(*edit.Name)
		if err != nil {
			return current, err
		}
		edit.Name = nil
		if name != current.Name {
			if err := ensureGroupNameAvailable(ctx, q, current.WorkspaceID, current.AddressBookID, current.ID, name); err != nil {
				return current, err
			}
			edit.Name = &name
		}
	}
	add, err := groupMemberUIDs(ctx, q, current, edit.AddContactIDs)
	if err != nil {
		return current, err
	}
	remove, err := groupMemberUIDs(ctx, q, current, edit.RemoveContactIDs)
	if err != nil {
		return current, err
	}
	added := make(map[string]bool, len(add))
	for _, uid := range add {
		added[uid] = true
	}
	for _, uid := range remove {
		if added[uid] {
			return current, NewProblem(422, "invalid_group_membership", "Add or remove each Contact only once")
		}
	}
	return updateContactGroup(ctx, deps, q, current, edit.Name, add, remove)
}

func groupMemberUIDs(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup, ids []string) ([]string, error) {
	uids := make([]string, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, contactID := range ids {
		if seen[contactID] {
			continue
		}
		seen[contactID] = true
		uid, err := q.GetContactUIDInBook(ctx, sqlcgen.GetContactUIDInBookParams{
			WorkspaceID: group.WorkspaceID, AddressBookID: group.AddressBookID, ID: contactID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil, NewProblem(422, "invalid_group_membership", "All selected Contacts must belong to this Address Book")
		}
		if err != nil {
			return nil, err
		}
		uids = append(uids, uid)
	}
	return uids, nil
}

func updateContactGroup(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.ContactGroup, name *string, add, remove []string) (sqlcgen.ContactGroup, error) {
	card := contacts.EditGroupCard(current.Card, name, add, remove)
	if card == current.Card {
		return current, nil
	}
	if len(card) > maxGroupCardBytes {
		return current, NewProblem(422, "contact_group_too_large", "The group vCard exceeds 1 MiB")
	}
	nextName := current.Name
	if name != nil {
		nextName = *name
	}
	return persistContactGroupUpdate(ctx, deps, q, current, nextName, card, add, remove)
}

func persistContactGroupUpdate(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.ContactGroup, name, card string, add, remove []string) (sqlcgen.ContactGroup, error) {
	return persistContactGroupUpdateWithPush(ctx, deps, q, current, name, card, add, remove, true)
}

func persistContactGroupUpdateWithPush(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.ContactGroup, name, card string, add, remove []string, push bool) (sqlcgen.ContactGroup, error) {
	row, err := q.UpdateContactGroup(ctx, sqlcgen.UpdateContactGroupParams{
		WorkspaceID: current.WorkspaceID, ID: current.ID, Name: name, Card: card,
	})
	if err != nil {
		return row, groupWriteError(err)
	}
	if err := updateGroupMembers(ctx, q, row.ID, add, remove); err != nil {
		return row, err
	}
	affected := slices.Concat(add, remove)
	if name != current.Name {
		projected, err := contacts.ParseGroupCard(row.Card)
		if err != nil {
			return row, err
		}
		affected = slices.Concat(projected.MemberUIDs, remove)
	}
	if push {
		if err := noteCardPut(ctx, deps, q, groupCard(row)); err != nil {
			return row, err
		}
	}
	return row, recordContactGroup(ctx, deps, q, row, wsync.OpUpsert, affected)
}

func updateGroupMembers(ctx context.Context, q *sqlcgen.Queries, groupID string, add, remove []string) error {
	for _, uid := range add {
		if err := q.InsertContactGroupMember(ctx, sqlcgen.InsertContactGroupMemberParams{GroupID: groupID, MemberUid: uid}); err != nil {
			return err
		}
	}
	for _, uid := range remove {
		if err := q.DeleteContactGroupMember(ctx, sqlcgen.DeleteContactGroupMemberParams{GroupID: groupID, MemberUid: uid}); err != nil {
			return err
		}
	}
	return nil
}

func removeContactsFromGroups(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, book string, uids []string) error {
	memberships, err := q.GroupMembershipsForContacts(ctx, sqlcgen.GroupMembershipsForContactsParams{
		WorkspaceID: workspace, AddressBookID: book, MemberUids: uids,
	})
	if err != nil {
		return err
	}
	for len(memberships) > 0 {
		groupID := memberships[0].GroupID
		var remove []string
		for len(memberships) > 0 && memberships[0].GroupID == groupID {
			remove = append(remove, memberships[0].MemberUid)
			memberships = memberships[1:]
		}
		group, err := getContactGroup(ctx, q, workspace, groupID)
		if err != nil {
			return err
		}
		if _, err := updateContactGroup(ctx, deps, q, group, nil, nil, remove); err != nil {
			return err
		}
	}
	return nil
}
