package httpapi

import (
	"context"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const contactImportPath = "/api/v1/contacts/import"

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

func registerContactImport(api huma.API, deps Dependencies) {
	preview := contactsOperation("previewContactImport", "POST", contactImportPath+"/preview", "Preview a vCard import")
	// Allow for JSON escaping of vCard line breaks, quotes and backslashes.
	preview.MaxBodyBytes = 2*contacts.MaxImportBytes + 4096
	preview.Errors = append(preview.Errors, 413, 422)
	huma.Register(api, preview, func(ctx context.Context, in *previewContactImportInput) (*contactImportPreviewOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		report, err := svc.PreviewImport(ctx, p.WorkspaceID, contacts.ImportSource{
			AddressBookID:      in.Body.AddressBookID,
			NewAddressBookName: in.Body.NewAddressBookName,
			VCard:              in.Body.VCard,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		entries := make([]contactImportEntryPreview, len(report.Entries))
		for i, entry := range report.Entries {
			entries[i] = contactImportEntryPreview{
				Entry:     entry.Entry,
				Kind:      entry.Kind,
				Name:      entry.Name,
				UID:       entry.UID,
				Collision: entry.Collision,
				Warnings:  entry.Warnings,
			}
		}
		return &contactImportPreviewOutput{Body: contactImportPreview{
			Contacts:   report.Contacts,
			Groups:     report.Groups,
			Malformed:  report.Malformed,
			Collisions: report.Collisions,
			Entries:    entries,
		}}, nil
	})
	start := contactsOperation("startContactImport", "POST", contactImportPath, "Queue a vCard import")
	start.DefaultStatus = 202
	start.MaxBodyBytes = preview.MaxBodyBytes
	start.Errors = append(start.Errors, 409, 413, 422)
	start.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, false, false, creationOptions{protectRequestHash: true})}
	huma.Register(api, start, func(ctx context.Context, in *startContactImportInput) (*contactImportAccepted, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		res, err := svc.StartImportTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, contacts.StartImportRequest{
			ImportSource: contacts.ImportSource{
				AddressBookID:      in.Body.AddressBookID,
				NewAddressBookName: in.Body.NewAddressBookName,
				VCard:              in.Body.VCard,
			},
			DuplicatePolicy: in.Body.DuplicatePolicy,
		})
		if err != nil {
			return nil, contactsError(ctx, deps, err)
		}
		out := &contactImportAccepted{Location: "/api/v1/jobs/" + res.JobID}
		out.Body.JobID, out.Body.AddressBookID = res.JobID, res.AddressBookID
		return out, nil
	})
}
