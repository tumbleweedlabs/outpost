package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const booksPath = "/api/v1/address-books"
const cardsPath = "/api/v1/contacts/{id}"

type addressBook struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Slug             string `json:"slug"`
	Writable         bool   `json:"writable" doc:"Whether this Address Book accepts Contact mutations"`
	SyncConnectionID string `json:"sync_connection_id,omitempty" doc:"Sync Connection this Address Book mirrors. It is writable when writable is true."`
	DAVExposed       bool   `json:"dav_exposed" doc:"Whether native CardDAV clients see this Address Book. Mirrors of a Sync Connection start hidden."`
	PhotosWritable   bool   `json:"photos_writable" doc:"Whether its Contacts accept photo changes. False when writable is false, and for Google Contacts."`
	ContactCount     int64  `json:"contact_count" doc:"How many Contacts it holds."`
}
type bookOutput struct{ Body addressBook }
type bookInput struct {
	Key  string `header:"Idempotency-Key"`
	Body struct {
		Name string `json:"name" minLength:"1" maxLength:"128"`
	}
}
type ContactIDInput struct {
	ID string `path:"id"`
}
type ContactPageInput struct {
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
	Cursor string `query:"cursor" maxLength:"8192"`
}
type listContactsInput struct {
	ContactIDInput
	ContactPageInput
	Sort    string `query:"sort" default:"first" enum:"first,last"`
	GroupID string `query:"group_id"`
}
type bookPageOutput struct{ Body pagination.Page[addressBook] }
type ContactSummary struct {
	ID       string `json:"id"`
	ETag     string `json:"etag"`
	PhotoURL string `json:"photo_url,omitempty" doc:"Same-origin URL for a supported embedded Contact photo."`
	contacts.Fields
	Email string `json:"email,omitempty" doc:"The Contact's first email address, shown in lists."`
	Phone string `json:"phone,omitempty" doc:"The Contact's first phone number, shown in lists."`
	// sortKeys are the list's sort keys, kept for the next page's cursor.
	sortKeys [2]string
}
type contactPageOutput struct {
	Body pagination.Page[ContactSummary]
}
type contactOutput struct {
	ETag string `header:"ETag"`
	Body struct {
		ContactSummary
		AddressBookID string            `json:"address_book_id"`
		Details       []contacts.Detail `json:"details"`
		HasPhoto      bool              `json:"has_photo,omitempty" doc:"Whether the canonical vCard has a PHOTO property, including photos unavailable for display."`
	}
}
type contactVCardOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		VCard string `json:"vcard"`
	}
}
type createContactInput struct {
	ContactIDInput
	Key  string `header:"Idempotency-Key"`
	Body contacts.Edit
}
type ChangeContactInput struct {
	ContactIDInput
	Match string `header:"If-Match"`
}
type editContactInput struct {
	ChangeContactInput
	Body contacts.Edit
}

func contactsOperation(operation, method, path, summary string) huma.Operation {
	op := accountOperation(operation, method, path, summary, "Contacts")
	op.Errors = []int{http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusServiceUnavailable}
	return op
}

func registerContacts(api huma.API, deps Dependencies) {
	registerBulkContacts(api, deps)
	registerAddressBookEdits(api, deps)
	book := contactsOperation("createAddressBook", "POST", booksPath, "Create an Address Book")
	book.DefaultStatus = 201
	book.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, book, func(ctx context.Context, in *bookInput) (*bookOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		name := strings.TrimSpace(in.Body.Name)
		if name == "" {
			return nil, NewProblem(422, "invalid_address_book_name", "Enter an Address Book name")
		}
		bookID := id.MustNew(id.PrefixAddressBook)
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		row, err := createAddressBook(ctx, q, p.WorkspaceID, bookID, name)
		if err != nil {
			return nil, err
		}
		err = appendContactChange(ctx, deps, q, wsync.AppendInput{
			WorkspaceID: p.WorkspaceID, ResourceType: "address_book", ResourceID: bookID, Op: wsync.OpUpsert,
		})
		return &bookOutput{Body: localAddressBook(row, false)}, err
	})
	huma.Register(api, contactsOperation("listAddressBooks", "GET", booksPath, "List Address Books"), func(ctx context.Context, in *ContactPageInput) (*bookPageOutput, error) {
		p, store, err := contactsStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		cursor, err := contactsCursor(in.Cursor, "books", id.PrefixAddressBook)
		if err != nil {
			return nil, err
		}
		rows, err := store.Queries().ListAddressBooks(ctx, sqlcgen.ListAddressBooksParams{WorkspaceID: p.WorkspaceID, ID: cursor.ID, Limit: int64(in.Limit + 1)})
		if err != nil {
			return nil, err
		}
		items := make([]addressBook, 0, len(rows))
		for _, r := range rows {
			book, err := addressBookJSON(ctx, store.Queries(), r)
			if err != nil {
				return nil, err
			}
			items = append(items, book)
		}
		page, err := contactPage(items, in.Limit, func(r addressBook) (pagination.Cursor, error) {
			return pagination.Cursor{Timestamp: "books", ID: r.ID}, nil
		})
		return &bookPageOutput{Body: page}, err
	})
	path := booksPath + "/{id}/contacts"
	huma.Register(api, contactsOperation("listContacts", "GET", path, "List Contacts in an Address Book"), func(ctx context.Context, in *listContactsInput) (*contactPageOutput, error) {
		return listContacts(ctx, deps, in)
	})
	create := contactsOperation("createContact", "POST", path, "Create a Contact")
	create.DefaultStatus = 201
	create.Errors = append(create.Errors, 409, 422)
	create.MaxBodyBytes = 5 << 20
	create.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, create, func(ctx context.Context, in *createContactInput) (*contactOutput, error) {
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
		contactID := id.MustNew(id.PrefixContact)
		uid := contacts.NormalizeUID(contactID)
		if err := ensureAvailableAddressObjectUID(ctx, q, p.WorkspaceID, in.ID, uid); err != nil {
			return nil, err
		}
		card, err := editCard(contacts.NewCard("urn:uuid:"+uid), in.Body)
		if err != nil {
			return nil, err
		}
		row, err := insertContactCard(ctx, deps, q, p.WorkspaceID, in.ID, contactID, uid, "", card)
		if err != nil {
			return nil, err
		}
		return contactResponse(row), nil
	})
	huma.Register(api, contactsOperation("getContact", "GET", cardsPath, "Get a Contact"), func(ctx context.Context, in *ContactIDInput) (*contactOutput, error) {
		p, store, err := contactsStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := getContact(ctx, store.Queries(), p.WorkspaceID, in.ID)
		if err != nil {
			return nil, err
		}
		return contactResponse(row), nil
	})
	huma.Register(api, contactsOperation("getContactVCard", "GET", cardsPath+"/vcard", "Inspect a Contact's canonical vCard"), func(ctx context.Context, in *ContactIDInput) (*contactVCardOutput, error) {
		p, store, err := contactsStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := getContact(ctx, store.Queries(), p.WorkspaceID, in.ID)
		if err != nil {
			return nil, err
		}
		out := &contactVCardOutput{ETag: contactETag(row), CacheControl: "no-store"}
		// The JSON representation preserves UTF-8. Raw ingest paths must
		// validate card encoding before storing canonical source.
		out.Body.VCard = row.Card
		return out, nil
	})
	registerContactPhoto(api, deps)
	edit := contactsOperation("editContact", "PATCH", cardsPath, "Edit a Contact")
	edit.Errors = append(edit.Errors, 412, 422, 428)
	edit.MaxBodyBytes = 5 << 20
	huma.Register(api, edit, func(ctx context.Context, in *editContactInput) (*contactOutput, error) {
		row, err := mutateContact(ctx, deps, in.ChangeContactInput, &in.Body)
		if err != nil {
			return nil, err
		}
		return contactResponse(row), nil
	})
	remove := contactsOperation("deleteContact", "DELETE", cardsPath, "Delete a Contact")
	remove.DefaultStatus = 204
	remove.Errors = append(remove.Errors, 412, 428)
	huma.Register(api, remove, func(ctx context.Context, in *ChangeContactInput) (*struct{}, error) {
		_, err := mutateContact(ctx, deps, *in, nil)
		return nil, err
	})
}

// Local Address Books are writable for their Workspace's authorized writers.
// Address Books mirrored from a Sync Connection change only through sync.
// google marks a mirror of Google Contacts, whose photos Outpost does not
// change yet.
func localAddressBook(row sqlcgen.AddressBook, google bool) addressBook {
	writable := !row.ReadOnly
	return addressBook{ID: row.ID, Name: row.Name, Slug: row.Slug, Writable: writable, SyncConnectionID: row.SyncConnectionID.String,
		DAVExposed: row.DavExposed, PhotosWritable: writable && !google}
}

func addressBookJSON(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.AddressBook) (addressBook, error) {
	google, err := googleAddressBook(ctx, q, row)
	if err != nil {
		return addressBook{}, err
	}
	book := localAddressBook(row, google)
	book.ContactCount, err = q.CountAddressBookContacts(ctx, sqlcgen.CountAddressBookContactsParams{WorkspaceID: row.WorkspaceID, AddressBookID: row.ID})
	return book, err
}

func createAddressBook(ctx context.Context, q *sqlcgen.Queries, workspace, bookID, name string) (sqlcgen.AddressBook, error) {
	base := strings.Join(strings.FieldsFunc(strings.ToLower(name), func(r rune) bool {
		return !(r >= 'a' && r <= 'z') && !(r >= '0' && r <= '9')
	}), "-")
	if base == "" {
		base = "address-book"
	}
	slug := base
	for suffix := 2; ; suffix++ {
		row, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID: bookID, WorkspaceID: workspace, Name: name, Slug: slug,
		})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
		slug = base + "-" + strconv.Itoa(suffix)
	}
}

func contactsStore(ctx context.Context, deps Dependencies) (*authctx.Principal, *db.Store, error) {
	p, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	if deps.Store != nil {
		if store := deps.Store(); store != nil {
			return p, store, nil
		}
	}
	return nil, nil, NewProblem(503, "service_unavailable", "Storage unavailable")
}

func checkAddressBook(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string) error {
	_, err := getAddressBook(ctx, q, workspace, bookID)
	return err
}

func getAddressBook(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string) (sqlcgen.AddressBook, error) {
	if !id.IsValid(id.PrefixAddressBook, bookID) {
		return sqlcgen.AddressBook{}, NewProblem(404, "not_found", "Address Book not found")
	}
	row, err := q.GetAddressBook(ctx, sqlcgen.GetAddressBookParams{WorkspaceID: workspace, ID: bookID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, NewProblem(404, "not_found", "Address Book not found")
	}
	return row, err
}

// writableAddressBook checks that an Address Book exists and accepts the
// User's changes. A synced Address Book is read-only when the provider does
// not allow changes or the User turned them off; it then changes only when
// the provider's copy does.
func writableAddressBook(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string) error {
	row, err := getAddressBook(ctx, q, workspace, bookID)
	if err == nil && row.ReadOnly {
		err = errReadOnlyAddressBook()
	}
	return err
}

// googleAddressBook reports whether an Address Book mirrors Google Contacts.
func googleAddressBook(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.AddressBook) (bool, error) {
	if !row.SyncConnectionID.Valid {
		return false, nil
	}
	kind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: row.WorkspaceID, ID: row.SyncConnectionID.String})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return kind == googleKind, err
}

// refuseGooglePhoto refuses a card for Google Contacts that adds or changes
// a photo, before is the card it replaces, or empty for a new one. Outpost
// sends Google no photo, and showing Google's copy after the change would
// drop it. Every write of a card into an Address Book checks this first, so
// no path loses a photo; a card that resends its unchanged photo passes.
func refuseGooglePhoto(ctx context.Context, q *sqlcgen.Queries, workspace, bookID, before, after string) error {
	if !contacts.AddsPhoto(before, after) {
		return nil
	}
	book, err := getAddressBook(ctx, q, workspace, bookID)
	if err != nil {
		return err
	}
	google, err := googleAddressBook(ctx, q, book)
	if err == nil && google {
		err = NewProblem(403, "contact_photo_read_only", "Outpost can't send photos to Google Contacts yet. Change the photo in Google Contacts.")
	}
	return err
}

func errReadOnlyAddressBook() error {
	return NewProblem(403, "read_only_address_book", "This Address Book is read-only: the provider does not allow changes, or changes are turned off in Settings. Copy Contacts to another Address Book to change them.")
}

func getContact(ctx context.Context, q *sqlcgen.Queries, workspace, contactID string) (sqlcgen.Contact, error) {
	if !id.IsValid(id.PrefixContact, contactID) {
		return sqlcgen.Contact{}, NewProblem(404, "not_found", "Contact not found")
	}
	row, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: workspace, ID: contactID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, NewProblem(404, "not_found", "Contact not found")
	}
	return row, err
}

func contactResponse(row sqlcgen.Contact) *contactOutput {
	out := &contactOutput{ETag: contactETag(row)}
	out.Body.ID = row.ID
	out.Body.ETag = out.ETag
	out.Body.AddressBookID = row.AddressBookID
	out.Body.Fields, out.Body.Details = contacts.Project(row.Card)
	out.Body.HasPhoto = contacts.HasPhoto(row.Card)
	if photo, _ := contacts.EmbeddedPhoto(row.Card); photo != nil {
		out.Body.PhotoURL = contactPhotoURL(row.ID, row.Version)
	}
	return out
}

func contactETag(row sqlcgen.Contact) string {
	return contactVersionETag(row.ID, row.Version)
}

func contactVersionETag(contactID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, contactID, version)
}

func editCard(card string, edit contacts.Edit) (string, error) {
	result, err := contacts.Patch(card, edit)
	if errors.Is(err, contacts.ErrInvalidPhoto) {
		return "", NewProblem(422, "invalid_contact_photo", err.Error())
	}
	if err != nil {
		return "", NewProblem(422, "invalid_contact", err.Error())
	}
	if len(result) > contacts.MaxCardBytes {
		return "", NewProblem(422, "contact_too_large", "The Contact exceeds 5 MiB")
	}
	fields, _ := contacts.Project(result)
	if strings.TrimSpace(fields.DisplayName) == "" {
		return "", NewProblem(422, "invalid_contact", "Enter a name, nickname, or organization")
	}
	return result, nil
}

func mutateContact(ctx context.Context, deps Dependencies, in ChangeContactInput, edit *contacts.Edit) (row sqlcgen.Contact, err error) {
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
		current, err := getContact(ctx, q, p.WorkspaceID, in.ID)
		if err != nil {
			return err
		}
		if err := writableAddressBook(ctx, q, p.WorkspaceID, current.AddressBookID); err != nil {
			return err
		}
		if err := requireContactMatch(current, in.Match); err != nil {
			return err
		}
		if edit == nil {
			return deleteContact(ctx, deps, q, current)
		}
		card, err := editCard(current.Card, *edit)
		if err != nil {
			return err
		}
		row, err = replaceContactCard(ctx, deps, q, current, card)
		return err
	})
	return row, err
}

func requireContactMatch(row sqlcgen.Contact, match string) error {
	if match == "" {
		return NewProblem(428, "precondition_required", "Supply the Contact ETag")
	}
	if etag := contactETag(row); match != etag {
		return NewProblem(412, "precondition_failed", "The Contact has changed").WithExtension("current_etag", etag)
	}
	return nil
}

func deleteContact(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.Contact) error {
	if err := removeContactsFromGroups(ctx, deps, q, row.WorkspaceID, row.AddressBookID, []string{row.Uid}); err != nil {
		return err
	}
	return deleteContactRow(ctx, deps, q, row)
}

func deleteContactRow(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.Contact) error {
	return deleteContactRowWithPush(ctx, deps, q, row, true)
}

func deleteContactRowWithPush(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.Contact, push bool) error {
	if push {
		if err := noteCardDelete(ctx, deps, q, contactCard(row)); err != nil {
			return err
		}
	}
	if err := q.DeleteContact(ctx, sqlcgen.DeleteContactParams{WorkspaceID: row.WorkspaceID, ID: row.ID}); err != nil {
		return err
	}
	return recordContact(ctx, deps, q, row, wsync.OpDelete)
}

// Both authored edits and portable-data ingestion go through these writers.
// An empty davName gives the card its default DAV member name, <id>.vcf. A
// card added to a synced Address Book takes that book's vCard version and is
// queued for upload.
func insertContactCard(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, bookID, contactID, uid, davName, card string) (sqlcgen.Contact, error) {
	return insertContactCardWithPush(ctx, deps, q, workspace, bookID, contactID, uid, davName, card, true)
}

func insertContactCardWithPush(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, bookID, contactID, uid, davName, card string, push bool) (sqlcgen.Contact, error) {
	if err := refuseGooglePhoto(ctx, q, workspace, bookID, "", card); err != nil {
		return sqlcgen.Contact{}, err
	}
	if push {
		var err error
		card, err = nativeContactCard(ctx, q, workspace, bookID, card)
		if err != nil {
			return sqlcgen.Contact{}, err
		}
	}
	fields, _ := contacts.Project(card)
	row, err := q.CreateContact(ctx, sqlcgen.CreateContactParams{
		ID: contactID, WorkspaceID: workspace, AddressBookID: bookID, Uid: uid,
		DavName:   sql.NullString{String: davName, Valid: davName != ""},
		FirstName: fields.FirstName, LastName: fields.LastName, Organization: fields.Organization, Card: card,
	})
	if err != nil {
		return row, err
	}
	if push {
		if err := noteCardPut(ctx, deps, q, contactCard(row)); err != nil {
			return row, err
		}
	}
	return row, recordContact(ctx, deps, q, row, wsync.OpUpsert)
}

func replaceContactCard(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.Contact, card string) (sqlcgen.Contact, error) {
	return replaceContactCardWithPush(ctx, deps, q, current, card, true)
}

func replaceContactCardWithPush(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.Contact, card string, push bool) (sqlcgen.Contact, error) {
	if card == current.Card {
		return current, nil
	}
	if err := refuseGooglePhoto(ctx, q, current.WorkspaceID, current.AddressBookID, current.Card, card); err != nil {
		return current, err
	}
	fields, _ := contacts.Project(card)
	row, err := q.UpdateContact(ctx, sqlcgen.UpdateContactParams{
		WorkspaceID: current.WorkspaceID, ID: current.ID, FirstName: fields.FirstName,
		LastName: fields.LastName, Organization: fields.Organization, Card: card,
	})
	if err != nil {
		return row, err
	}
	if push {
		if err := noteCardPut(ctx, deps, q, contactCard(row)); err != nil {
			return row, err
		}
	}
	return row, recordContact(ctx, deps, q, row, wsync.OpUpsert)
}

func recordContact(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.Contact, op wsync.Op) error {
	in := wsync.AppendInput{WorkspaceID: row.WorkspaceID, ResourceType: "contact", ResourceID: row.ID, ParentID: row.AddressBookID, Op: op}
	if op == wsync.OpUpsert {
		if err := db.IndexContacts(ctx, q, row.WorkspaceID, row.ID); err != nil {
			return err
		}
		in.ETag = contactETag(row)
	}
	return appendContactChange(ctx, deps, q, in)
}

func appendContactChange(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, in wsync.AppendInput) error {
	in.Pillar = "contacts"
	change, err := wsync.AppendChangeTx(ctx, q, deps.Clock, in)
	if err == nil && deps.Sync != nil {
		if service := deps.Sync(); service != nil {
			db.AfterCommit(ctx, func() { service.NotifyChange(change) })
		}
	}
	return err
}

func contactsCursor(raw, scope string, prefix id.Prefix) (pagination.Cursor, error) {
	if raw == "" {
		return pagination.Cursor{}, nil
	}
	cursor, err := pagination.DecodeCursor(raw)
	if err != nil || !id.IsValid(prefix, cursor.ID) || !strings.HasPrefix(cursor.Timestamp, scope) {
		return pagination.Cursor{}, NewProblem(400, "invalid_cursor", "Invalid pagination cursor")
	}
	return cursor, nil
}

func contactPage[T any](items []T, limit int, next func(T) (pagination.Cursor, error)) (pagination.Page[T], error) {
	result := pagination.Page[T]{Items: items, HasMore: len(items) > limit}
	if result.HasMore {
		result.Items = items[:limit]
		cursor, err := next(result.Items[limit-1])
		if err != nil {
			return result, err
		}
		token, err := pagination.EncodeCursor(cursor)
		if err != nil {
			return result, err
		}
		result.NextCursor = &token
	}
	return result, nil
}

func listContacts(ctx context.Context, deps Dependencies, in *listContactsInput) (*contactPageOutput, error) {
	p, store, err := contactsStore(ctx, deps)
	if err != nil {
		return nil, err
	}
	// "keys" marks cursors that hold sort keys, so a cursor from before the
	// keys skipped leading punctuation is refused instead of misplaced.
	scope := in.ID + ":" + in.Sort + ":keys:"
	if in.GroupID != "" {
		scope = in.GroupID + ":" + scope
	}
	cursor, err := contactsCursor(in.Cursor, scope, id.PrefixContact)
	if err != nil {
		return nil, err
	}
	var names [2]string
	if in.Cursor != "" {
		if err := json.Unmarshal([]byte(strings.TrimPrefix(cursor.Timestamp, scope)), &names); err != nil {
			return nil, NewProblem(400, "invalid_cursor", "Invalid pagination cursor")
		}
	}
	items := make([]ContactSummary, 0, in.Limit+1)
	err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := checkAddressBook(ctx, q, p.WorkspaceID, in.ID); err != nil {
			return err
		}
		if in.GroupID != "" {
			_, err := q.CheckContactGroupInBook(ctx, sqlcgen.CheckContactGroupInBookParams{
				WorkspaceID: p.WorkspaceID, AddressBookID: in.ID, ID: in.GroupID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return NewProblem(404, "not_found", "Contact Group not found")
			}
			if err != nil {
				return err
			}
		}
		if in.Sort == "last" {
			rows, err := q.ListContactsLastName(ctx, sqlcgen.ListContactsLastNameParams{
				WorkspaceID: p.WorkspaceID, AddressBookID: in.ID, GroupID: in.GroupID, FirstCursor: names[0], LastCursor: names[1], IDCursor: cursor.ID, PageLimit: int64(in.Limit + 1),
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				item, err := contactListSummary(ctx, q, p.WorkspaceID, r.ID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, [2]string{r.FirstKey, r.LastKey})
				if err != nil {
					return err
				}
				items = append(items, item)
			}
		} else {
			rows, err := q.ListContactsFirstName(ctx, sqlcgen.ListContactsFirstNameParams{
				WorkspaceID: p.WorkspaceID, AddressBookID: in.ID, GroupID: in.GroupID, FirstCursor: names[0], LastCursor: names[1], IDCursor: cursor.ID, PageLimit: int64(in.Limit + 1),
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				item, err := contactListSummary(ctx, q, p.WorkspaceID, r.ID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, [2]string{r.FirstKey, r.LastKey})
				if err != nil {
					return err
				}
				items = append(items, item)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	page, err := contactPage(items, in.Limit, func(r ContactSummary) (pagination.Cursor, error) {
		raw, err := json.Marshal(r.sortKeys)
		return pagination.Cursor{Timestamp: scope + string(raw), ID: r.ID}, err
	})
	return &contactPageOutput{Body: page}, err
}

func contactListSummary(ctx context.Context, q *sqlcgen.Queries, workspace, contactID string, version int64, firstName, lastName, organization, cardHeader string, photoVersion int64, sortKeys [2]string) (ContactSummary, error) {
	line := contacts.ReadListLine(cardHeader)
	// A portable vCard can put an embedded PHOTO before FN. Only load the
	// rest of a card when its header was truncated before what the list
	// shows: the name, and an email or phone for the second line.
	if (line.Name == "" || line.Email == "" && line.Phone == "") && len(cardHeader) == 20480 {
		row, err := getContact(ctx, q, workspace, contactID)
		if err != nil {
			return ContactSummary{}, err
		}
		line = contacts.ReadListLine(row.Card)
	}
	return ContactSummary{ID: contactID, ETag: contactVersionETag(contactID, version), PhotoURL: contactPhotoURL(contactID, photoVersion), Fields: contacts.Fields{
		FirstName: firstName, LastName: lastName, Organization: organization,
		DisplayName: line.Name,
	}, Email: line.Email, Phone: line.Phone, sortKeys: sortKeys}, nil
}
