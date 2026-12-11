package contacts

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// ImportJobKind is the durable job kind for asynchronous vCard imports.
const ImportJobKind = "contacts.import"

// ImportSource identifies the target Address Book (existing or new) and raw
// vCard file content for an import preview or commit.
type ImportSource struct {
	AddressBookID      string
	NewAddressBookName string
	VCard              string
}

// StartImportRequest configures an asynchronous vCard import job.
type StartImportRequest struct {
	ImportSource
	DuplicatePolicy string
}

// ImportEntryPreview describes one parsed vCard or warning row in a preview.
type ImportEntryPreview struct {
	Entry     int
	Kind      string
	Name      string
	UID       string
	Collision bool
	Warnings  []string
}

// ImportPreview summarizes a parsed vCard file and any UID collisions.
type ImportPreview struct {
	Contacts   int
	Groups     int
	Malformed  int
	Collisions int
	Entries    []ImportEntryPreview
}

// ImportAccepted reports the enqueued import job ID and target Address Book ID.
type ImportAccepted struct {
	JobID         string
	AddressBookID string
}

type importJobPayload struct {
	AddressBookID      string `json:"address_book_id"`
	NewAddressBookName string `json:"new_address_book_name,omitempty"`
	VCard              string `json:"vcard"`
	DuplicatePolicy    string `json:"duplicate_policy"`
}

type importProgress struct {
	Phase         string `json:"phase"`
	Total         int    `json:"total"`
	Processed     int    `json:"processed"`
	Created       int    `json:"created"`
	Updated       int    `json:"updated"`
	Skipped       int    `json:"skipped"`
	Malformed     int    `json:"malformed"`
	TypeConflicts int    `json:"type_conflicts"`
}

var (
	errImportWorkspace = errors.New("the Workspace is unavailable")
	errImportBook      = errors.New("the Address Book is unavailable")
)

type importAction struct {
	ImportEntry
	UIDToWrite string
}

// RegisterJobs registers Contacts' asynchronous background jobs on its
// configured JobQueue.
func (s *Service) RegisterJobs() error {
	return s.jobs.RegisterImportJob(ImportJobKind, s.runImport)
}

// PreviewImport parses a vCard file and reports entries, warnings, and UID
// collisions against an optional existing destination Address Book.
func (s *Service) PreviewImport(ctx context.Context, workspaceID string, src ImportSource) (ImportPreview, error) {
	entries, err := validateImportSource(src)
	if err != nil {
		return ImportPreview{}, err
	}
	var report ImportPreview
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if src.AddressBookID != "" {
			if err := WritableAddressBookTx(ctx, q, workspaceID, src.AddressBookID); err != nil {
				return err
			}
		}
		report, err = previewImportTx(ctx, q, workspaceID, src.AddressBookID, entries)
		return err
	})
	return report, err
}

// StartImportTx validates a vCard import request and enqueues a durable import
// job inside the caller's write transaction (such as the transactional
// creation middleware).
func (s *Service) StartImportTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID string, req StartImportRequest) (ImportAccepted, error) {
	if err := origin.Validate(); err != nil {
		return ImportAccepted{}, err
	}
	entries, err := validateImportSource(req.ImportSource)
	if err != nil {
		return ImportAccepted{}, err
	}
	if !hasImportCards(entries) {
		return ImportAccepted{}, httpx.NewProblem(422, "invalid_vcard_import", "The file contains no valid vCards")
	}
	bookID := req.AddressBookID
	if bookID == "" {
		bookID, err = id.New(id.PrefixAddressBook)
		if err != nil {
			return ImportAccepted{}, err
		}
	} else if !origin.AllowsReadOnlyAddressBook() {
		if err := WritableAddressBookTx(ctx, q, workspaceID, bookID); err != nil {
			return ImportAccepted{}, err
		}
	}
	raw, err := json.Marshal(importJobPayload{
		AddressBookID:      bookID,
		NewAddressBookName: strings.TrimSpace(req.NewAddressBookName),
		VCard:              req.VCard,
		DuplicatePolicy:    req.DuplicatePolicy,
	})
	if err != nil {
		return ImportAccepted{}, err
	}
	jobID, err := s.jobs.EnqueueImportTx(ctx, q, workspaceID, ImportJobKind, raw)
	if err != nil {
		return ImportAccepted{}, err
	}
	return ImportAccepted{JobID: jobID, AddressBookID: bookID}, nil
}

func validateImportSource(source ImportSource) ([]ImportEntry, error) {
	if (source.AddressBookID == "") == (strings.TrimSpace(source.NewAddressBookName) == "") {
		return nil, httpx.NewProblem(422, "invalid_import_target", "Choose an Address Book or enter a name for a new one")
	}
	if len(source.VCard) > MaxImportBytes {
		return nil, httpx.NewProblem(413, "vcard_import_too_large", "The vCard file exceeds 25 MiB")
	}
	entries, err := ParseImport(source.VCard)
	if err != nil {
		return nil, httpx.NewProblem(422, "invalid_vcard_import", err.Error())
	}
	return entries, nil
}

func hasImportCards(entries []ImportEntry) bool {
	for _, entry := range entries {
		if entry.Card != "" {
			return true
		}
	}
	return false
}

func previewImportTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string, entries []ImportEntry) (ImportPreview, error) {
	report := ImportPreview{Entries: make([]ImportEntryPreview, 0, len(entries))}
	seen := map[string]bool{}
	for i, entry := range entries {
		row := ImportEntryPreview{Entry: i + 1, Name: entry.Name, UID: entry.UID, Warnings: []string{}}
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
					WorkspaceID:   workspaceID,
					AddressBookID: bookID,
					Uid:           entry.UID,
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

func (s *Service) runImport(ctx context.Context, run ImportJobRun) error {
	progress := importProgress{Phase: "reading"}
	if err := updateImportProgress(ctx, run, progress); err != nil {
		return err
	}
	var input importJobPayload
	if err := json.Unmarshal(run.Payload(), &input); err != nil || input.AddressBookID == "" {
		return PermanentJobError{Err: errors.New("could not load the Contact import")}
	}
	entries, err := ParseImport(input.VCard)
	if err != nil || !hasImportCards(entries) {
		return PermanentJobError{Err: errors.New("the import contains no valid vCards")}
	}
	progress.Phase, progress.Total = "applying", len(entries)
	if err := updateImportProgress(ctx, run, progress); err != nil {
		return err
	}
	workspace := run.WorkspaceID()
	origin := OriginImport()
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		active, err := q.ActiveContactImportWorkspace(ctx, workspace)
		if err != nil {
			return err
		}
		if !active {
			return errImportWorkspace
		}
		if input.NewAddressBookName != "" {
			if _, err := s.CreateAddressBookTx(ctx, q, origin, workspace, input.AddressBookID, input.NewAddressBookName); err != nil {
				return err
			}
		} else if err := WritableAddressBookTx(ctx, q, workspace, input.AddressBookID); err != nil {
			var p *httpx.Problem
			if errors.As(err, &p) {
				return errImportBook
			}
			return err
		}
		if err := s.applyImportTx(ctx, q, origin, workspace, input, entries, &progress); err != nil {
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
		if errors.Is(err, ErrJobLeaseLost) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return err
		}
		if errors.Is(err, errImportWorkspace) || errors.Is(err, errImportBook) {
			return PermanentJobError{Err: err}
		}
		// Job errors are exposed through REST and SSE. Do not expose vCard values
		// in an error from parsing or persistence.
		return errors.New("could not save the Contact import")
	}
	return nil
}

func updateImportProgress(ctx context.Context, run ImportJobRun, progress importProgress) error {
	raw, err := json.Marshal(progress)
	if err != nil {
		return err
	}
	return run.UpdateProgress(ctx, raw)
}

func (s *Service) applyImportTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspace string, input importJobPayload, entries []ImportEntry, progress *importProgress) error {
	bookID := input.AddressBookID
	occupied := map[string]bool{} // normalized UID → is a group
	members := map[string]string{}
	actions := make([]importAction, 0, len(entries))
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
				WorkspaceID:   workspace,
				AddressBookID: bookID,
				Uid:           entry.UID,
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
		action := importAction{ImportEntry: entry}
		if entry.UID == "" || (collision && input.DuplicatePolicy == "duplicate") {
			newID, err := id.New(id.PrefixContact)
			if err != nil {
				return err
			}
			_, uuidPart, _ := strings.Cut(newID, "_")
			action.UIDToWrite = uuidPart
			action.UID = uuidPart
		}
		occupied[action.UID] = entry.Group
		// Multiple source cards with one UID have ambiguous membership. Point
		// the imported groups at the first imported Contact with that UID.
		if _, seen := members[entry.UID]; !entry.Group && entry.UID != "" && !seen {
			if action.UIDToWrite != "" {
				members[entry.UID] = "urn:uuid:" + action.UIDToWrite
			} else {
				members[entry.UID] = ""
			}
		}
		actions = append(actions, action)
	}
	for _, action := range actions {
		if err := s.saveImportedCardTx(ctx, q, origin, workspace, bookID, action, members, progress); err != nil {
			return err
		}
	}
	progress.Processed = progress.Total
	return nil
}

func (s *Service) saveImportedCardTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspace, bookID string, action importAction, members map[string]string, progress *importProgress) error {
	person, group, err := AddressObjectByUIDTx(ctx, q, workspace, bookID, action.UID)
	if err != nil {
		return err
	}
	if action.Group {
		card := RewriteImportCard(action.Card, action.UIDToWrite, members)
		projected, err := ParseGroupCard(card)
		if err != nil {
			return err
		}
		switch {
		case group.ID == "":
			groupID, err := id.New(id.PrefixContactGroup)
			if err != nil {
				return err
			}
			_, err = s.InsertContactGroupTx(ctx, q, origin, workspace, bookID, groupID, "", card, projected)
			if err != nil {
				return err
			}
			progress.Created++
		case group.Card == card:
			progress.Skipped++
		default:
			before, err := ParseGroupCard(group.Card)
			if err != nil {
				return err
			}
			_, err = s.UpdateContactGroupTx(ctx, q, origin, group, projected.Name, card,
				MemberDifference(projected.MemberUIDs, before.MemberUIDs), MemberDifference(before.MemberUIDs, projected.MemberUIDs))
			if err != nil {
				return err
			}
			progress.Updated++
		}
		return nil
	}
	card := RewriteImportCard(action.Card, action.UIDToWrite, nil)
	if person.ID != "" {
		// An update in a synced Address Book keeps the book's vCard version.
		if card, err = NativeContactCardTx(ctx, q, workspace, bookID, card); err != nil {
			return err
		}
	}
	switch {
	case person.ID == "":
		contactID, err := id.New(id.PrefixContact)
		if err != nil {
			return err
		}
		_, err = s.InsertContactTx(ctx, q, origin, workspace, bookID, contactID, action.UID, "", card)
		if err != nil {
			return err
		}
		progress.Created++
	case person.Card == card:
		progress.Skipped++
	default:
		_, err = s.ReplaceContactTx(ctx, q, origin, person, card)
		if err != nil {
			return err
		}
		progress.Updated++
	}
	return nil
}
