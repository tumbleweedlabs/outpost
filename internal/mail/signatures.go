package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const (
	maxSignatureName = 100
	maxSignatureHTML = 64 << 10
)

var (
	ErrSignatureNotFound = errors.New("Signature not found.")
	ErrInvalidSignature  = errors.New("This signature can't be saved as it is")
)

// MailSignatureResource is a named, Workspace-wide email signature (sig_...)
// that Sending Identities can reuse for new messages and replies/forwards.
type MailSignatureResource struct {
	ID        string `json:"id" doc:"Signature identifier (sig_...)."`
	Name      string `json:"name" doc:"User-chosen name for the signature."`
	BodyHTML  string `json:"body_html" doc:"The signature as HTML, cleaned like a composed body."`
	BodyText  string `json:"body_text" doc:"The signature as plain text, for plain-text messages."`
	ETag      string `json:"etag"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

// SignatureParams are the fields of a new Workspace signature.
type SignatureParams struct {
	Name     string
	BodyHTML string
}

// SignaturePatch changes the fields of a Workspace signature that are set.
type SignaturePatch struct {
	Name     *string
	BodyHTML *string
}

func mailSignatureETag(signatureID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, signatureID, version)
}

func signatureFromRow(r sqlcgen.MailSignature) MailSignatureResource {
	return MailSignatureResource{
		ID:        r.ID,
		Name:      r.Name,
		BodyHTML:  r.BodyHtml,
		BodyText:  r.BodyText,
		ETag:      mailSignatureETag(r.ID, r.Version),
		CreatedAt: r.CreatedAt,
		UpdatedAt: r.UpdatedAt,
	}
}

type signatureFields struct {
	name, bodyHTML, bodyText string
}

func checkSignatureFields(name, bodyHTML string) (signatureFields, error) {
	var out signatureFields
	if !utf8.ValidString(name) || !utf8.ValidString(bodyHTML) {
		return out, fmt.Errorf("%w: the text is not valid UTF-8", ErrInvalidSignature)
	}
	out.name = cleanHeaderText(name)
	if out.name == "" {
		return out, fmt.Errorf("%w: enter a name for the signature", ErrInvalidSignature)
	}
	if utf8.RuneCountInString(out.name) > maxSignatureName {
		return out, fmt.Errorf("%w: the name is longer than %d characters", ErrInvalidSignature, maxSignatureName)
	}
	if len(bodyHTML) > maxSignatureHTML {
		return out, fmt.Errorf("%w: the signature is too long", ErrInvalidSignature)
	}
	out.bodyHTML, out.bodyText = cleanSignature(bodyHTML)
	return out, nil
}

func requireSignatureTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, signatureID string) (sqlcgen.MailSignature, error) {
	if !id.IsValid(id.PrefixMailSignature, signatureID) {
		return sqlcgen.MailSignature{}, ErrSignatureNotFound
	}
	row, err := q.GetMailSignature(ctx, sqlcgen.GetMailSignatureParams{WorkspaceID: workspaceID, ID: signatureID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, ErrSignatureNotFound
	}
	return row, err
}

// ListSignatures returns every named signature in the Workspace, oldest first.
func (s *Service) ListSignatures(ctx context.Context, workspaceID string) ([]MailSignatureResource, error) {
	rows, err := s.store.Queries().ListMailSignatures(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]MailSignatureResource, len(rows))
	for i, r := range rows {
		out[i] = signatureFromRow(r)
	}
	return out, nil
}

// CreateSignature creates a named signature in the Workspace.
func (s *Service) CreateSignature(ctx context.Context, workspaceID, userID string, in SignatureParams) (MailSignatureResource, error) {
	fields, err := checkSignatureFields(in.Name, in.BodyHTML)
	if err != nil {
		return MailSignatureResource{}, err
	}
	var out MailSignatureResource
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		sigID, err := id.New(id.PrefixMailSignature)
		if err != nil {
			return err
		}
		now := db.FormatTime(s.clock.Now().UTC())
		row, err := q.CreateMailSignature(ctx, sqlcgen.CreateMailSignatureParams{
			ID:          sigID,
			WorkspaceID: workspaceID,
			Name:        fields.name,
			BodyHtml:    fields.bodyHTML,
			BodyText:    fields.bodyText,
			CreatedAt:   now,
			UpdatedAt:   now,
		})
		if err != nil {
			return err
		}
		out = signatureFromRow(row)
		return nil
	})
	return out, err
}

// UpdateSignature changes a named signature. ifMatch must carry its current ETag.
func (s *Service) UpdateSignature(ctx context.Context, workspaceID, userID, signatureID, ifMatch string, patch SignaturePatch) (MailSignatureResource, error) {
	var out MailSignatureResource
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := requireSignatureTx(ctx, q, workspaceID, signatureID)
		if err != nil {
			return err
		}
		if strings.TrimSpace(ifMatch) == "" {
			return ErrIfMatchRequired
		}
		currentETag := mailSignatureETag(current.ID, current.Version)
		if !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		name, bodyHTML := current.Name, current.BodyHtml
		if patch.Name != nil {
			name = *patch.Name
		}
		if patch.BodyHTML != nil {
			bodyHTML = *patch.BodyHTML
		}
		fields, err := checkSignatureFields(name, bodyHTML)
		if err != nil {
			return err
		}
		row, err := q.UpdateMailSignature(ctx, sqlcgen.UpdateMailSignatureParams{
			Name:        fields.name,
			BodyHtml:    fields.bodyHTML,
			BodyText:    fields.bodyText,
			UpdatedAt:   db.FormatTime(s.clock.Now().UTC()),
			WorkspaceID: workspaceID,
			ID:          current.ID,
			Version:     current.Version,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		if err != nil {
			return err
		}
		out = signatureFromRow(row)
		return nil
	})
	return out, err
}

// DeleteSignature removes a named signature and clears any Sending Identity
// references pointing to it in the same transaction. ifMatch, when set, must match.
func (s *Service) DeleteSignature(ctx context.Context, workspaceID, userID, signatureID, ifMatch string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := requireSignatureTx(ctx, q, workspaceID, signatureID)
		if err != nil {
			return err
		}
		currentETag := mailSignatureETag(current.ID, current.Version)
		if strings.TrimSpace(ifMatch) != "" && !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		n, err := q.DeleteMailSignature(ctx, sqlcgen.DeleteMailSignatureParams{
			WorkspaceID: workspaceID,
			ID:          current.ID,
			Version:     current.Version,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		now := db.FormatTime(s.clock.Now().UTC())
		return q.ClearMailIdentitySignatureRefs(ctx, sqlcgen.ClearMailIdentitySignatureRefsParams{
			WorkspaceID: workspaceID,
			SignatureID: current.ID,
			UpdatedAt:   now,
		})
	})
}
