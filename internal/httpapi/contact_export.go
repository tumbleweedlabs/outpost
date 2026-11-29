package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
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
		return contactExport(ctx, deps, "address-book", func(ctx context.Context, tx *sql.Tx, ws string, w *cardExportWriter) error {
			if err := checkAddressBook(ctx, sqlcgen.New(tx), ws, in.ID); err != nil {
				return err
			}
			if err := writeCardRows(ctx, tx, w, "SELECT card FROM contacts WHERE workspace_id = ? AND address_book_id = ? ORDER BY id", ws, in.ID); err != nil {
				return err
			}
			return writeCardRows(ctx, tx, w, "SELECT card FROM contact_groups WHERE workspace_id = ? AND address_book_id = ? ORDER BY id", ws, in.ID)
		})
	})
	huma.Register(api, op("exportContactGroup", "GET", groupsPath+"/export", "Export a Contact Group with its members"), func(ctx context.Context, in *ContactIDInput) (*huma.StreamResponse, error) {
		return contactExport(ctx, deps, "contact-group", func(ctx context.Context, tx *sql.Tx, ws string, w *cardExportWriter) error {
			group, err := getContactGroup(ctx, sqlcgen.New(tx), ws, in.ID)
			if err != nil {
				return err
			}
			if err := w.write(group.Card); err != nil {
				return err
			}
			return writeCardRows(ctx, tx, w, `
				SELECT c.card FROM contact_group_members m
				JOIN contacts c ON c.workspace_id = ? AND c.address_book_id = ? AND c.uid = m.member_uid
				WHERE m.group_id = ? ORDER BY c.id`, ws, group.AddressBookID, group.ID)
		})
	})
	huma.Register(api, op("exportContact", "GET", cardsPath+"/export", "Export a Contact"), func(ctx context.Context, in *ContactIDInput) (*huma.StreamResponse, error) {
		return contactExport(ctx, deps, "contact", func(ctx context.Context, tx *sql.Tx, ws string, w *cardExportWriter) error {
			person, err := getContact(ctx, sqlcgen.New(tx), ws, in.ID)
			if err != nil {
				return err
			}
			return w.write(person.Card)
		})
	})
	huma.Register(api, op("exportContactSelection", "POST", "/api/v1/contacts/export", "Export selected Contacts"), func(ctx context.Context, in *exportContactSelectionInput) (*huma.StreamResponse, error) {
		return contactExport(ctx, deps, "contacts", func(ctx context.Context, tx *sql.Tx, ws string, w *cardExportWriter) error {
			seen := map[string]bool{}
			selected := make([]string, 0, len(in.Body.ContactIDs))
			for _, contactID := range in.Body.ContactIDs {
				if seen[contactID] {
					continue
				}
				if !id.IsValid(id.PrefixContact, contactID) {
					return NewProblem(404, "not_found", "Contact not found")
				}
				var exists int
				if err := tx.QueryRowContext(ctx, "SELECT 1 FROM contacts WHERE workspace_id = ? AND id = ?", ws, contactID).Scan(&exists); err != nil {
					if errors.Is(err, sql.ErrNoRows) {
						return NewProblem(404, "not_found", "Contact not found")
					}
					return err
				}
				selected = append(selected, contactID)
				seen[contactID] = true
			}
			q := sqlcgen.New(tx)
			for _, contactID := range selected {
				person, err := getContact(ctx, q, ws, contactID)
				if err != nil {
					return err
				}
				if err := w.write(person.Card); err != nil {
					return err
				}
			}
			return nil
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

func contactExport(ctx context.Context, deps Dependencies, name string, write func(context.Context, *sql.Tx, string, *cardExportWriter) error) (*huma.StreamResponse, error) {
	p, store, err := contactsStore(ctx, deps)
	if err != nil {
		return nil, err
	}
	return &huma.StreamResponse{Body: func(hc huma.Context) {
		r, w := humachi.Unwrap(hc)
		out := &cardExportWriter{response: w, filename: name}
		err := store.ReadTxSQL(r.Context(), func(ctx context.Context, tx *sql.Tx) error {
			return write(ctx, tx, p.WorkspaceID, out)
		})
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

func writeCardRows(ctx context.Context, tx *sql.Tx, w *cardExportWriter, query string, args ...any) error {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var card string
		if err := rows.Scan(&card); err != nil {
			return err
		}
		if err := w.write(card); err != nil {
			return err
		}
	}
	return rows.Err()
}
