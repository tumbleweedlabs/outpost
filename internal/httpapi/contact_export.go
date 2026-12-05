package httpapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
)

type exportContactSelectionInput struct {
	Body struct {
		ContactIDs []string `json:"contact_ids" minItems:"1" maxItems:"200"`
	}
}

func registerContactExport(api huma.API, deps Dependencies) {
	op := func(name, method, path, description string) huma.Operation {
		operation := contactsOperation(name, method, path, description)
		operation.Responses = map[string]*huma.Response{
			"200": {
				Description: "A vCard file containing the canonical cards",
				Content: map[string]*huma.MediaType{
					"text/vcard": {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}},
				},
			},
		}
		return operation
	}
	huma.Register(api, op("exportAddressBook", "GET", booksPath+"/{id}/export", "Export an Address Book"), func(ctx context.Context, in *ContactIDInput) (*huma.StreamResponse, error) {
		return contactExport(ctx, deps, "address-book", func(ctx context.Context, svc *contacts.Service, ws string, writeCard func(string) error) error {
			return svc.ExportAddressBook(ctx, ws, in.ID, writeCard)
		})
	})
	huma.Register(api, op("exportContactGroup", "GET", groupsPath+"/export", "Export a Contact Group with its members"), func(ctx context.Context, in *ContactIDInput) (*huma.StreamResponse, error) {
		return contactExport(ctx, deps, "contact-group", func(ctx context.Context, svc *contacts.Service, ws string, writeCard func(string) error) error {
			return svc.ExportContactGroup(ctx, ws, in.ID, writeCard)
		})
	})
	huma.Register(api, op("exportContact", "GET", cardsPath+"/export", "Export a Contact"), func(ctx context.Context, in *ContactIDInput) (*huma.StreamResponse, error) {
		return contactExport(ctx, deps, "contact", func(ctx context.Context, svc *contacts.Service, ws string, writeCard func(string) error) error {
			return svc.ExportContact(ctx, ws, in.ID, writeCard)
		})
	})
	huma.Register(api, op("exportContactSelection", "POST", "/api/v1/contacts/export", "Export selected Contacts"), func(ctx context.Context, in *exportContactSelectionInput) (*huma.StreamResponse, error) {
		return contactExport(ctx, deps, "contacts", func(ctx context.Context, svc *contacts.Service, ws string, writeCard func(string) error) error {
			return svc.ExportContactSelection(ctx, ws, in.Body.ContactIDs, writeCard)
		})
	})
}

type cardExportWriter struct {
	response       http.ResponseWriter
	filename       string
	started        bool
	needsSeparator bool
}

func (w *cardExportWriter) start() {
	if w.started {
		return
	}
	w.response.Header().Set("Cache-Control", "no-store")
	w.response.Header().Set("X-Content-Type-Options", "nosniff")
	w.response.Header().Set("Content-Type", "text/vcard; charset=utf-8")
	w.response.Header().Set("Content-Disposition", `attachment; filename="`+w.filename+`.vcf"`)
	w.response.WriteHeader(http.StatusOK)
	w.started = true
}

func (w *cardExportWriter) write(card string) error {
	w.start()
	if w.needsSeparator {
		if _, err := io.WriteString(w.response, "\r\n"); err != nil {
			return err
		}
	}
	w.needsSeparator = !strings.HasSuffix(card, "\n")
	_, err := io.WriteString(w.response, card)
	return err
}

func contactExport(ctx context.Context, deps Dependencies, name string, write func(context.Context, *contacts.Service, string, func(string) error) error) (*huma.StreamResponse, error) {
	svc, p, err := contactsService(ctx, deps)
	if err != nil {
		return nil, err
	}
	return &huma.StreamResponse{Body: func(hc huma.Context) {
		r, w := humachi.Unwrap(hc)
		out := &cardExportWriter{response: w, filename: name}
		err := write(r.Context(), svc, p.WorkspaceID, out.write)
		switch {
		case err == nil:
			out.start() // Empty Address Books still produce a downloadable file.
		case out.started:
			if r.Context().Err() == nil {
				panic(http.ErrAbortHandler) // Reject a truncated attachment.
			}
		default:
			var problem *Problem
			if !errors.As(err, &problem) {
				problem = NewProblem(500, "internal_error", "Could not export vCards")
			}
			WriteProblem(w, r, problem)
		}
	}}, nil
}
