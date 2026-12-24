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
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	maxIdentityName         = 128
	maxIdentitiesPerAccount = 50
)

var (
	ErrIdentityNotFound = errors.New("Sending address not found.")
	ErrIdentityExists   = errors.New("This account already sends from that address.")
	ErrIdentityPrimary  = errors.New("The account's own address can't be removed.")
	ErrInvalidIdentity  = errors.New("This address can't be saved as it is")
	// ErrIdentityRemoved refuses to send a message whose From address was
	// removed after it was picked, rather than send it from another address.
	ErrIdentityRemoved = fmt.Errorf("%w: the From address it was written from was removed. Choose another From", ErrInvalidCompose)
)

// MailIdentityResource is a Sending Identity: one From address a Mail Account
// sends as, with the name, Reply-To and default signatures that go with it.
type MailIdentityResource struct {
	ID                 string `json:"id" doc:"Identity identifier (sid_...)."`
	AccountID          string `json:"account_id" doc:"The Mail Account that sends as this address (mac_...)."`
	Email              string `json:"email" doc:"The From address."`
	DisplayName        string `json:"display_name" doc:"The From name. Empty sends with the User's own display name."`
	ReplyTo            string `json:"reply_to" doc:"The Reply-To address, or empty for none."`
	NewSignatureID     string `json:"new_signature_id" doc:"Default signature for new messages (sig_...), or empty for none."`
	ReplySignatureID   string `json:"reply_signature_id" doc:"Default signature for replies and forwards (sig_...), or empty for none."`
	NewSignatureHTML   string `json:"new_signature_html" doc:"Resolved HTML of the default signature for new messages, or empty."`
	NewSignatureText   string `json:"new_signature_text" doc:"Resolved plain text of the default signature for new messages, or empty."`
	ReplySignatureHTML string `json:"reply_signature_html" doc:"Resolved HTML of the default signature for replies and forwards, or empty."`
	ReplySignatureText string `json:"reply_signature_text" doc:"Resolved plain text of the default signature for replies and forwards, or empty."`
	IsPrimary          bool   `json:"is_primary" doc:"The account's own address. It can't be removed and its email can't change."`
	ETag               string `json:"etag"`
	CreatedAt          string `json:"created_at"`
	UpdatedAt          string `json:"updated_at"`
}

// IdentityParams are the fields of a new identity.
type IdentityParams struct {
	AccountID        string
	Email            string
	DisplayName      string
	ReplyTo          string
	NewSignatureID   string
	ReplySignatureID string
}

// IdentityPatch changes the fields that are set.
type IdentityPatch struct {
	Email            *string
	DisplayName      *string
	ReplyTo          *string
	NewSignatureID   *string
	ReplySignatureID *string
}

func mailIdentityETag(identityID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, identityID, version)
}

func identityFromRow(r sqlcgen.MailIdentity, newSig, replySig sqlcgen.MailSignature) MailIdentityResource {
	return MailIdentityResource{
		ID:                 r.ID,
		AccountID:          r.MailAccountID,
		Email:              r.Email,
		DisplayName:        r.DisplayName,
		ReplyTo:            r.ReplyTo,
		NewSignatureID:     r.NewSignatureID,
		ReplySignatureID:   r.ReplySignatureID,
		NewSignatureHTML:   newSig.BodyHtml,
		NewSignatureText:   newSig.BodyText,
		ReplySignatureHTML: replySig.BodyHtml,
		ReplySignatureText: replySig.BodyText,
		IsPrimary:          r.IsPrimary,
		ETag:               mailIdentityETag(r.ID, r.Version),
		CreatedAt:          r.CreatedAt,
		UpdatedAt:          r.UpdatedAt,
	}
}

func identityFromJoinedRow(r sqlcgen.ListMailIdentitiesWithSignaturesRow) MailIdentityResource {
	return MailIdentityResource{
		ID:                 r.ID,
		AccountID:          r.MailAccountID,
		Email:              r.Email,
		DisplayName:        r.DisplayName,
		ReplyTo:            r.ReplyTo,
		NewSignatureID:     r.NewSignatureID,
		ReplySignatureID:   r.ReplySignatureID,
		NewSignatureHTML:   r.NewSignatureHtml,
		NewSignatureText:   r.NewSignatureText,
		ReplySignatureHTML: r.ReplySignatureHtml,
		ReplySignatureText: r.ReplySignatureText,
		IsPrimary:          r.IsPrimary,
		ETag:               mailIdentityETag(r.ID, r.Version),
		CreatedAt:          r.CreatedAt,
		UpdatedAt:          r.UpdatedAt,
	}
}

// identityFields is an identity's checked, stored form.
type identityFields struct {
	email, displayName, replyTo string
}

// checkIdentityFields checks what the User typed before it can reach a
// header: the addresses must be single bare addresses and the name loses any
// control character.
func checkIdentityFields(email, displayName, replyTo string) (identityFields, error) {
	var out identityFields
	if !utf8.ValidString(email) || !utf8.ValidString(displayName) || !utf8.ValidString(replyTo) {
		return out, fmt.Errorf("%w: the text is not valid UTF-8", ErrInvalidIdentity)
	}
	a, err := checkAddress(MailAddress{Address: email})
	if err != nil {
		return out, fmt.Errorf("%w: %q is not an email address", ErrInvalidIdentity, strings.TrimSpace(email))
	}
	out.email = a.Address
	if replyTo = strings.TrimSpace(replyTo); replyTo != "" {
		r, err := checkAddress(MailAddress{Address: replyTo})
		if err != nil {
			return out, fmt.Errorf("%w: the Reply-To %q is not an email address", ErrInvalidIdentity, replyTo)
		}
		out.replyTo = r.Address
	}
	out.displayName = cleanHeaderText(displayName)
	if utf8.RuneCountInString(out.displayName) > maxIdentityName {
		return out, fmt.Errorf("%w: the name is longer than %d characters", ErrInvalidIdentity, maxIdentityName)
	}
	return out, nil
}

// cleanSignature cleans a signature against the composer's allowlist and
// derives its plain-text form. A signature with no text is empty.
func cleanSignature(raw string) (htmlOut, text string) {
	if strings.TrimSpace(raw) == "" {
		return "", ""
	}
	frag := cleanedFragment(raw)
	text = strings.TrimSpace(composeText(frag))
	if text == "" {
		return "", ""
	}
	return renderChildren(frag).String(), text
}

func resolveOptionalSignatureTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, signatureID string) (sqlcgen.MailSignature, error) {
	signatureID = strings.TrimSpace(signatureID)
	if signatureID == "" {
		return sqlcgen.MailSignature{}, nil
	}
	return requireSignatureTx(ctx, q, workspaceID, signatureID)
}

func lookupOptionalSignatureTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, signatureID string) (sqlcgen.MailSignature, error) {
	signatureID = strings.TrimSpace(signatureID)
	if signatureID == "" {
		return sqlcgen.MailSignature{}, nil
	}
	row, err := q.GetMailSignature(ctx, sqlcgen.GetMailSignatureParams{WorkspaceID: workspaceID, ID: signatureID})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.MailSignature{}, nil
	}
	return row, err
}

// ListIdentities returns every identity of every Mail Account in the
// Workspace, grouped by account with its primary identity first.
func (s *Service) ListIdentities(ctx context.Context, workspaceID string) ([]MailIdentityResource, error) {
	rows, err := s.store.Queries().ListMailIdentitiesWithSignatures(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]MailIdentityResource, len(rows))
	for i, r := range rows {
		out[i] = identityFromJoinedRow(r)
	}
	return out, nil
}

// sameAddressTx reports whether the account already sends as email, under
// another identity than exceptID.
func sameAddressTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, email, exceptID string) (bool, error) {
	rows, err := q.ListMailIdentitiesForAccount(ctx, sqlcgen.ListMailIdentitiesForAccountParams{WorkspaceID: workspaceID, MailAccountID: accountID})
	if err != nil {
		return false, err
	}
	for _, r := range rows {
		if r.ID != exceptID && strings.EqualFold(r.Email, email) {
			return true, nil
		}
	}
	return false, nil
}

// CreateIdentity adds a Sending Identity to one of the Workspace's accounts.
func (s *Service) CreateIdentity(ctx context.Context, workspaceID, userID string, in IdentityParams) (MailIdentityResource, error) {
	if !id.IsValid(id.PrefixMailAccount, in.AccountID) {
		return MailIdentityResource{}, ErrAccountNotFound
	}
	fields, err := checkIdentityFields(in.Email, in.DisplayName, in.ReplyTo)
	if err != nil {
		return MailIdentityResource{}, err
	}
	var out MailIdentityResource
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, in.AccountID)
		if err != nil {
			return err
		}
		if strings.EqualFold(acct.Email, fields.email) {
			return ErrIdentityExists
		}
		existing, err := q.ListMailIdentitiesForAccount(ctx, sqlcgen.ListMailIdentitiesForAccountParams{WorkspaceID: workspaceID, MailAccountID: acct.ID})
		if err != nil {
			return err
		}
		if len(existing) >= maxIdentitiesPerAccount {
			return fmt.Errorf("%w: an account can send from at most %d addresses", ErrInvalidIdentity, maxIdentitiesPerAccount)
		}
		for _, r := range existing {
			if strings.EqualFold(r.Email, fields.email) {
				return ErrIdentityExists
			}
		}
		newSig, err := resolveOptionalSignatureTx(ctx, q, workspaceID, in.NewSignatureID)
		if err != nil {
			return err
		}
		var replySig sqlcgen.MailSignature
		if trimmedReply := strings.TrimSpace(in.ReplySignatureID); trimmedReply != "" && trimmedReply == newSig.ID {
			replySig = newSig
		} else {
			replySig, err = resolveOptionalSignatureTx(ctx, q, workspaceID, in.ReplySignatureID)
			if err != nil {
				return err
			}
		}
		identityID, err := id.New(id.PrefixSendingIdentity)
		if err != nil {
			return err
		}
		now := db.FormatTime(s.clock.Now().UTC())
		row, err := q.CreateMailIdentity(ctx, sqlcgen.CreateMailIdentityParams{
			ID:               identityID,
			WorkspaceID:      workspaceID,
			MailAccountID:    acct.ID,
			Email:            fields.email,
			DisplayName:      fields.displayName,
			ReplyTo:          fields.replyTo,
			NewSignatureID:   newSig.ID,
			ReplySignatureID: replySig.ID,
			CreatedAt:        now,
			UpdatedAt:        now,
		})
		if err != nil {
			return err
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_identity",
			ResourceID:   row.ID,
			ParentID:     row.MailAccountID,
			Op:           wsync.OpUpsert,
			ETag:         mailIdentityETag(row.ID, row.Version),
		})
		if err != nil {
			return err
		}
		if s.syncSvc != nil {
			db.AfterCommit(ctx, func() { s.syncSvc.NotifyChange(ch) })
		}
		out = identityFromRow(row, newSig, replySig)
		return nil
	})
	return out, err
}

func requireIdentityTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, identityID string) (sqlcgen.MailIdentity, error) {
	if !id.IsValid(id.PrefixSendingIdentity, identityID) {
		return sqlcgen.MailIdentity{}, ErrIdentityNotFound
	}
	row, err := q.GetMailIdentity(ctx, sqlcgen.GetMailIdentityParams{WorkspaceID: workspaceID, ID: identityID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, ErrIdentityNotFound
	}
	return row, err
}

// UpdateIdentity changes an identity. ifMatch must carry its current ETag.
// The primary identity's email is the account's own and can't change.
func (s *Service) UpdateIdentity(ctx context.Context, workspaceID, userID, identityID, ifMatch string, patch IdentityPatch) (MailIdentityResource, error) {
	var out MailIdentityResource
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := requireIdentityTx(ctx, q, workspaceID, identityID)
		if err != nil {
			return err
		}
		if strings.TrimSpace(ifMatch) == "" {
			return ErrIfMatchRequired
		}
		currentETag := mailIdentityETag(current.ID, current.Version)
		if !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		email, name, replyTo := current.Email, current.DisplayName, current.ReplyTo
		if patch.Email != nil {
			if current.IsPrimary && !strings.EqualFold(strings.TrimSpace(*patch.Email), current.Email) {
				return fmt.Errorf("%w: the account's own address can't change", ErrInvalidIdentity)
			}
			if !current.IsPrimary {
				email = *patch.Email
			}
		}
		if patch.DisplayName != nil {
			name = *patch.DisplayName
		}
		if patch.ReplyTo != nil {
			replyTo = *patch.ReplyTo
		}
		fields, err := checkIdentityFields(email, name, replyTo)
		if err != nil {
			return err
		}
		var newSig sqlcgen.MailSignature
		if patch.NewSignatureID != nil {
			newSig, err = resolveOptionalSignatureTx(ctx, q, workspaceID, *patch.NewSignatureID)
		} else {
			newSig, err = lookupOptionalSignatureTx(ctx, q, workspaceID, current.NewSignatureID)
		}
		if err != nil {
			return err
		}
		var replySig sqlcgen.MailSignature
		if patch.ReplySignatureID != nil {
			if trimmedReply := strings.TrimSpace(*patch.ReplySignatureID); trimmedReply != "" && trimmedReply == newSig.ID {
				replySig = newSig
			} else {
				replySig, err = resolveOptionalSignatureTx(ctx, q, workspaceID, *patch.ReplySignatureID)
			}
		} else if current.ReplySignatureID != "" && current.ReplySignatureID == newSig.ID {
			replySig = newSig
		} else {
			replySig, err = lookupOptionalSignatureTx(ctx, q, workspaceID, current.ReplySignatureID)
		}
		if err != nil {
			return err
		}
		if !current.IsPrimary {
			acct, err := requireAccountTx(ctx, q, workspaceID, current.MailAccountID)
			if err != nil {
				return err
			}
			taken, err := sameAddressTx(ctx, q, workspaceID, current.MailAccountID, fields.email, current.ID)
			if err != nil {
				return err
			}
			if taken || strings.EqualFold(acct.Email, fields.email) {
				return ErrIdentityExists
			}
		}
		row, err := q.UpdateMailIdentity(ctx, sqlcgen.UpdateMailIdentityParams{
			Email:            fields.email,
			DisplayName:      fields.displayName,
			ReplyTo:          fields.replyTo,
			NewSignatureID:   newSig.ID,
			ReplySignatureID: replySig.ID,
			UpdatedAt:        db.FormatTime(s.clock.Now().UTC()),
			WorkspaceID:      workspaceID,
			ID:               current.ID,
			Version:          current.Version,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		if err != nil {
			return err
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_identity",
			ResourceID:   row.ID,
			ParentID:     row.MailAccountID,
			Op:           wsync.OpUpsert,
			ETag:         mailIdentityETag(row.ID, row.Version),
		})
		if err != nil {
			return err
		}
		if s.syncSvc != nil {
			db.AfterCommit(ctx, func() { s.syncSvc.NotifyChange(ch) })
		}
		out = identityFromRow(row, newSig, replySig)
		return nil
	})
	return out, err
}

// DeleteIdentity removes an identity. ifMatch, when set, must match. Drafts
// that named it send as their account's primary identity instead.
func (s *Service) DeleteIdentity(ctx context.Context, workspaceID, userID, identityID, ifMatch string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := requireIdentityTx(ctx, q, workspaceID, identityID)
		if err != nil {
			return err
		}
		if current.IsPrimary {
			return ErrIdentityPrimary
		}
		currentETag := mailIdentityETag(current.ID, current.Version)
		if strings.TrimSpace(ifMatch) != "" && !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		n, err := q.DeleteMailIdentity(ctx, sqlcgen.DeleteMailIdentityParams{WorkspaceID: workspaceID, ID: current.ID, Version: current.Version})
		if err != nil {
			return err
		}
		if n == 0 {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_identity",
			ResourceID:   current.ID,
			ParentID:     current.MailAccountID,
			Op:           wsync.OpDelete,
		})
		if err != nil {
			return err
		}
		if s.syncSvc != nil {
			db.AfterCommit(ctx, func() { s.syncSvc.NotifyChange(ch) })
		}
		return nil
	})
}

// sendingIdentityTx is the identity a draft sends as: the one it names when
// that still exists on the draft's account, or else the account's primary.
func sendingIdentityTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, identityID string) (sqlcgen.MailIdentity, error) {
	if identityID != "" {
		row, err := q.GetMailIdentity(ctx, sqlcgen.GetMailIdentityParams{WorkspaceID: workspaceID, ID: identityID})
		if err == nil && row.MailAccountID == accountID {
			return row, nil
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
	}
	return q.GetPrimaryMailIdentity(ctx, sqlcgen.GetPrimaryMailIdentityParams{WorkspaceID: workspaceID, MailAccountID: accountID})
}

// senderFor is the From and Reply-To a message sends with. An identity with
// no name sends with the User's own.
func senderFor(identity sqlcgen.MailIdentity, ownName string) (from MailAddress, replyTo []MailAddress) {
	name := identity.DisplayName
	if name == "" {
		name = ownName
	}
	from = MailAddress{Name: name, Address: identity.Email}
	if identity.ReplyTo != "" {
		replyTo = []MailAddress{{Address: identity.ReplyTo}}
	}
	return from, replyTo
}

// draftIdentityTx checks the identity a saved draft names. One on another of
// the Workspace's accounts is refused. One that isn't in the Workspace (most
// likely removed since it was picked) is kept, so sending refuses it rather
// than send from another address; nothing reveals whether it exists elsewhere.
func draftIdentityTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, identityID string) (string, error) {
	if identityID == "" {
		return "", nil
	}
	if !id.IsValid(id.PrefixSendingIdentity, identityID) {
		return "", nil
	}
	row, err := q.GetMailIdentity(ctx, sqlcgen.GetMailIdentityParams{WorkspaceID: workspaceID, ID: identityID})
	if errors.Is(err, sql.ErrNoRows) {
		return identityID, nil
	}
	if err != nil {
		return "", err
	}
	if row.MailAccountID != accountID {
		return "", fmt.Errorf("%w: that From address belongs to another account", ErrInvalidDraft)
	}
	return row.ID, nil
}
