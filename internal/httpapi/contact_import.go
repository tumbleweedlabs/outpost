package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const contactImportPath = "/api/v1/contacts/import"
const contactImportKind = "contacts.import"

type ContactImportSource struct {
	AddressBookID      string `json:"address_book_id,omitempty"`
	NewAddressBookName string `json:"new_address_book_name,omitempty" maxLength:"128"`
	VCard              string `json:"vcard" minLength:"1" doc:"UTF-8 vCard 3.0 or 4.0 file content up to 25 MiB."`
}

type previewContactImportInput struct {
	Body ContactImportSource
}

type startContactImportInput struct {
	Key  string `header:"Idempotency-Key"`
	Body struct {
		ContactImportSource
		DuplicatePolicy string `json:"duplicate_policy,omitempty" enum:"skip,update,duplicate" default:"skip"`
	}
}

type contactImportEntryPreview struct {
	Entry     int      `json:"entry"`
	Kind      string   `json:"kind" enum:"contact,group,malformed"`
	Name      string   `json:"name,omitempty"`
	UID       string   `json:"uid,omitempty"`
	Collision bool     `json:"collision"`
	Warnings  []string `json:"warnings"`
}

type contactImportPreview struct {
	Contacts   int                         `json:"contacts"`
	Groups     int                         `json:"groups"`
	Malformed  int                         `json:"malformed"`
	Collisions int                         `json:"collisions"`
	Entries    []contactImportEntryPreview `json:"entries"`
}

type contactImportPreviewOutput struct {
	Body contactImportPreview
}

type contactImportAccepted struct {
	Location string `header:"Location"`
	Body     struct {
		JobID         string `json:"job_id"`
		AddressBookID string `json:"address_book_id"`
	}
}

type contactImportPayload struct {
	AddressBookID      string `json:"address_book_id"`
	NewAddressBookName string `json:"new_address_book_name,omitempty"`
	VCard              string `json:"vcard"`
	DuplicatePolicy    string `json:"duplicate_policy"`
}

type contactImportProgress struct {
	Phase         string `json:"phase"`
	Total         int    `json:"total"`
	Processed     int    `json:"processed"`
	Created       int    `json:"created"`
	Updated       int    `json:"updated"`
	Skipped       int    `json:"skipped"`
	Malformed     int    `json:"malformed"`
	TypeConflicts int    `json:"type_conflicts"`
}

func registerContactImport(api huma.API, deps Dependencies) {
	preview := contactsOperation("previewContactImport", "POST", contactImportPath+"/preview", "Preview a vCard import")
	// Allow for JSON escaping of vCard line breaks, quotes and backslashes.
	preview.MaxBodyBytes = 2*contacts.MaxImportBytes + 4096
	preview.Errors = append(preview.Errors, 413, 422)
	huma.Register(api, preview, func(ctx context.Context, in *previewContactImportInput) (*contactImportPreviewOutput, error) {
		p, store, err := contactsStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		entries, err := validateContactImport(in.Body)
		if err != nil {
			return nil, err
		}
		var report contactImportPreview
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if in.Body.AddressBookID != "" {
				if err := importWritable(ctx, q, p.WorkspaceID, in.Body.AddressBookID, entries); err != nil {
					return err
				}
			}
			report, err = previewContactImport(ctx, q, p.WorkspaceID, in.Body.AddressBookID, entries)
			return err
		})
		return &contactImportPreviewOutput{Body: report}, err
	})
	start := contactsOperation("startContactImport", "POST", contactImportPath, "Queue a vCard import")
	start.DefaultStatus = 202
	start.MaxBodyBytes = preview.MaxBodyBytes
	start.Errors = append(start.Errors, 409, 413, 422)
	start.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, false, false, creationOptions{protectRequestHash: true})}
	huma.Register(api, start, func(ctx context.Context, in *startContactImportInput) (*contactImportAccepted, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		var mgr *jobs.Manager
		if deps.Jobs != nil {
			mgr = deps.Jobs()
		}
		if mgr == nil {
			return nil, NewProblem(503, "service_unavailable", "Jobs unavailable")
		}
		entries, err := validateContactImport(in.Body.ContactImportSource)
		if err != nil {
			return nil, err
		}
		if !hasImportCards(entries) {
			return nil, NewProblem(422, "invalid_vcard_import", "The file contains no valid vCards")
		}
		q := creationQueries(ctx)
		bookID := in.Body.AddressBookID
		if bookID == "" {
			bookID = id.MustNew(id.PrefixAddressBook)
		} else if err := importWritable(ctx, q, p.WorkspaceID, bookID, entries); err != nil {
			return nil, err
		}
		raw, err := json.Marshal(contactImportPayload{
			AddressBookID: bookID, NewAddressBookName: strings.TrimSpace(in.Body.NewAddressBookName),
			VCard: in.Body.VCard, DuplicatePolicy: in.Body.DuplicatePolicy,
		})
		if err != nil {
			return nil, err
		}
		job, err := mgr.EnqueueTx(ctx, q, jobs.EnqueueInput{WorkspaceID: p.WorkspaceID, Kind: contactImportKind, Payload: raw})
		if err != nil {
			return nil, err
		}
		out := &contactImportAccepted{Location: "/api/v1/jobs/" + job.ID}
		out.Body.JobID, out.Body.AddressBookID = job.ID, bookID
		return out, nil
	})
}

func validateContactImport(source ContactImportSource) ([]contacts.ImportEntry, error) {
	if (source.AddressBookID == "") == (strings.TrimSpace(source.NewAddressBookName) == "") {
		return nil, NewProblem(422, "invalid_import_target", "Choose an Address Book or enter a name for a new one")
	}
	if len(source.VCard) > contacts.MaxImportBytes {
		return nil, NewProblem(413, "vcard_import_too_large", "The vCard file exceeds 25 MiB")
	}
	entries, err := contacts.ParseImport(source.VCard)
	if err != nil {
		return nil, NewProblem(422, "invalid_vcard_import", err.Error())
	}
	return entries, nil
}

func hasImportCards(entries []contacts.ImportEntry) bool {
	for _, entry := range entries {
		if entry.Card != "" {
			return true
		}
	}
	return false
}

func previewContactImport(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string, entries []contacts.ImportEntry) (contactImportPreview, error) {
	report := contactImportPreview{Entries: make([]contactImportEntryPreview, 0, len(entries))}
	seen := map[string]bool{}
	for i, entry := range entries {
		row := contactImportEntryPreview{Entry: i + 1, Name: entry.Name, UID: entry.UID, Warnings: []string{}}
		if entry.Warning != "" {
			row.Warnings = append(row.Warnings, entry.Warning)
		}
		switch {
		case entry.Card == "":
			row.Kind = "malformed"
			report.Malformed++
		case entry.Group:
			row.Kind = "group"
			report.Groups++
		default:
			row.Kind = "contact"
			report.Contacts++
		}
		if entry.UID != "" {
			kind, inFile := seen[entry.UID]
			if inFile {
				row.Collision = true
				row.Warnings = append(row.Warnings, "Another card in this file has this UID. Update existing uses the last card of the same type.")
			} else {
				seen[entry.UID] = entry.Group
			}
			crossKind := inFile && kind != entry.Group
			if bookID != "" {
				kind, err := q.AddressObjectKindByUID(ctx, sqlcgen.AddressObjectKindByUIDParams{
					WorkspaceID: workspace, AddressBookID: bookID, Uid: entry.UID,
				})
				if err != nil {
					return report, err
				}
				if kind != "" {
					row.Collision = true
					row.Warnings = append(row.Warnings, "An entry in the selected Address Book has this UID.")
					crossKind = crossKind || entry.Group != (kind == "group")
				}
			}
			if crossKind {
				row.Warnings = append(row.Warnings, "Update existing cannot replace a Contact with a Group or a Group with a Contact.")
			}
		}
		if row.Collision {
			report.Collisions++
		}
		report.Entries = append(report.Entries, row)
	}
	return report, nil
}

func addressObjectWithUID(ctx context.Context, q *sqlcgen.Queries, workspace, bookID, uid string) (sqlcgen.Contact, sqlcgen.ContactGroup, error) {
	person, err := q.ContactByBookUID(ctx, sqlcgen.ContactByBookUIDParams{WorkspaceID: workspace, AddressBookID: bookID, Uid: uid})
	if !errors.Is(err, sql.ErrNoRows) {
		return person, sqlcgen.ContactGroup{}, err
	}
	group, err := q.ContactGroupByBookUID(ctx, sqlcgen.ContactGroupByBookUIDParams{WorkspaceID: workspace, AddressBookID: bookID, Uid: uid})
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return person, group, err
}

func RegisterContactImportJob(mgr *jobs.Manager, store *db.Store, deps Dependencies) error {
	return mgr.Register(contactImportKind, jobs.PoolIO, func(ctx context.Context, run jobs.RunContext) error {
		return runContactImport(ctx, store, deps, run)
	})
}

func runContactImport(ctx context.Context, store *db.Store, deps Dependencies, run jobs.RunContext) error {
	progress := contactImportProgress{Phase: "reading"}
	if err := updateContactImportProgress(ctx, run, progress); err != nil {
		return err
	}
	var input contactImportPayload
	if err := json.Unmarshal(run.Job.Payload, &input); err != nil || input.AddressBookID == "" {
		return jobs.Permanent(errors.New("could not load the Contact import"))
	}
	entries, err := contacts.ParseImport(input.VCard)
	if err != nil || !hasImportCards(entries) {
		return jobs.Permanent(errors.New("the import contains no valid vCards"))
	}
	progress.Phase, progress.Total = "applying", len(entries)
	if err := updateContactImportProgress(ctx, run, progress); err != nil {
		return err
	}
	workspace := run.Job.WorkspaceID
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		active, err := q.ActiveContactImportWorkspace(ctx, workspace)
		if err != nil {
			return err
		}
		if !active {
			return errContactImportWorkspace
		}
		if input.NewAddressBookName != "" {
			if _, err := createAddressBook(ctx, q, workspace, input.AddressBookID, input.NewAddressBookName); err != nil {
				return err
			}
			if err := appendContactChange(ctx, deps, q, wsync.AppendInput{
				WorkspaceID: workspace, ResourceType: "address_book", ResourceID: input.AddressBookID, Op: wsync.OpUpsert,
			}); err != nil {
				return err
			}
		} else if err := importWritable(ctx, q, workspace, input.AddressBookID, entries); err != nil {
			var p *Problem
			if errors.As(err, &p) {
				return errContactImportBook
			}
			return err
		}
		if err := applyContactImport(ctx, q, deps, workspace, input, entries, &progress); err != nil {
			return err
		}
		progress.Phase = "complete"
		raw, err := json.Marshal(progress)
		if err != nil {
			return err
		}
		return run.CompleteTx(ctx, q, raw)
	})
	if err != nil {
		if errors.Is(err, jobs.ErrLeaseLost) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return err
		}
		if errors.Is(err, errContactImportWorkspace) || errors.Is(err, errContactImportBook) {
			return jobs.Permanent(err)
		}
		// Job errors are exposed through REST and SSE. Do not expose vCard values
		// in an error from parsing or persistence.
		return errors.New("could not save the Contact import")
	}
	return nil
}

func updateContactImportProgress(ctx context.Context, run jobs.RunContext, progress contactImportProgress) error {
	raw, err := json.Marshal(progress)
	if err != nil {
		return err
	}
	return run.UpdateProgress(ctx, raw)
}

var errContactImportWorkspace = errors.New("the Workspace is unavailable")
var errContactImportBook = errors.New("the Address Book is unavailable")

type contactImportAction struct {
	contacts.ImportEntry
	UIDToWrite string
}

func applyContactImport(ctx context.Context, q *sqlcgen.Queries, deps Dependencies, workspace string, input contactImportPayload, entries []contacts.ImportEntry, progress *contactImportProgress) error {
	bookID := input.AddressBookID
	occupied := map[string]bool{} // normalized UID → is a group
	members := map[string]string{}
	actions := make([]contactImportAction, 0, len(entries))
	// Plan in source order under the writer lock. Resolve member remapping
	// before saving any group, even if its member appears later in the file.
	for _, entry := range entries {
		if entry.Card == "" {
			progress.Malformed++
			continue
		}
		group, collision := occupied[entry.UID]
		if entry.UID != "" && !collision {
			kind, err := q.AddressObjectKindByUID(ctx, sqlcgen.AddressObjectKindByUIDParams{
				WorkspaceID: workspace, AddressBookID: bookID, Uid: entry.UID,
			})
			if err != nil {
				return err
			}
			group, collision = kind == "group", kind != ""
		}
		if collision && input.DuplicatePolicy != "duplicate" {
			if input.DuplicatePolicy != "update" || group != entry.Group {
				progress.Skipped++
				if group != entry.Group && input.DuplicatePolicy == "update" {
					progress.TypeConflicts++
				}
				continue
			}
		}
		action := contactImportAction{ImportEntry: entry}
		if entry.UID == "" || (collision && input.DuplicatePolicy == "duplicate") {
			_, uuid, _ := strings.Cut(id.MustNew(id.PrefixContact), "_")
			action.UIDToWrite = "urn:uuid:" + uuid
			action.UID = uuid
		}
		occupied[action.UID] = entry.Group
		// Multiple source cards with one UID have ambiguous membership. Point
		// the imported groups at the first imported Contact with that UID.
		if _, seen := members[entry.UID]; !entry.Group && entry.UID != "" && !seen {
			members[entry.UID] = action.UIDToWrite
		}
		actions = append(actions, action)
	}
	for _, action := range actions {
		if err := saveImportedCard(ctx, q, deps, workspace, bookID, action, members, progress); err != nil {
			return err
		}
	}
	progress.Processed = progress.Total
	return nil
}

func saveImportedCard(ctx context.Context, q *sqlcgen.Queries, deps Dependencies, workspace, bookID string, action contactImportAction, members map[string]string, progress *contactImportProgress) error {
	person, group, err := addressObjectWithUID(ctx, q, workspace, bookID, action.UID)
	if err != nil {
		return err
	}
	if action.Group {
		card := contacts.RewriteImportCard(action.Card, action.UIDToWrite, members)
		projected, err := contacts.ParseGroupCard(card)
		if err != nil {
			return err
		}
		switch {
		case group.ID == "":
			_, err = insertContactGroupCard(ctx, deps, q, workspace, bookID, id.MustNew(id.PrefixContactGroup), "", card, projected)
			progress.Created++
		case group.Card == card:
			progress.Skipped++
		default:
			before, err := contacts.ParseGroupCard(group.Card)
			if err != nil {
				return err
			}
			_, err = persistContactGroupUpdate(ctx, deps, q, group, projected.Name, card,
				memberDifference(projected.MemberUIDs, before.MemberUIDs), memberDifference(before.MemberUIDs, projected.MemberUIDs))
			if err != nil {
				return err
			}
			progress.Updated++
		}
		return err
	}
	card := contacts.RewriteImportCard(action.Card, action.UIDToWrite, nil)
	if person.ID != "" {
		// An update in a synced Address Book keeps the book's vCard version.
		if card, err = nativeContactCard(ctx, q, workspace, bookID, card); err != nil {
			return err
		}
	}
	switch {
	case person.ID == "":
		_, err = insertContactCard(ctx, deps, q, workspace, bookID, id.MustNew(id.PrefixContact), action.UID, "", card)
		progress.Created++
	case person.Card == card:
		progress.Skipped++
	default:
		_, err = replaceContactCard(ctx, deps, q, person, card)
		progress.Updated++
	}
	return err
}

func memberDifference(from, excluding []string) []string {
	other := make(map[string]bool, len(excluding))
	for _, uid := range excluding {
		other[uid] = true
	}
	var remaining []string
	for _, uid := range from {
		if !other[uid] {
			remaining = append(remaining, uid)
		}
	}
	return remaining
}

// importWritable checks that an Address Book takes an import: its Contacts
// and, when the file has any, its Contact Groups.
func importWritable(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string, entries []contacts.ImportEntry) error {
	for _, entry := range entries {
		if entry.Group {
			return writableGroups(ctx, q, workspace, bookID)
		}
	}
	return writableAddressBook(ctx, q, workspace, bookID)
}
