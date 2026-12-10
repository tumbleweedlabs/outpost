package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const (
	mailIdentitiesPath      = "/api/v1/mail/identities"
	maxIdentityRequestBytes = 16 << 10
)

type createMailIdentityBody struct {
	AccountID        string `json:"account_id" minLength:"1" maxLength:"64" doc:"The Mail Account that sends as this address (mac_...)."`
	Email            string `json:"email" minLength:"1" maxLength:"320" doc:"The From address. The account's mail server must let it send as this address."`
	DisplayName      string `json:"display_name,omitempty" maxLength:"512" doc:"The From name. Empty sends with the User's own display name."`
	ReplyTo          string `json:"reply_to,omitempty" maxLength:"320" doc:"The Reply-To address, or empty for none."`
	NewSignatureID   string `json:"new_signature_id,omitempty" maxLength:"64" doc:"Default signature for new messages (sig_...), or empty for none."`
	ReplySignatureID string `json:"reply_signature_id,omitempty" maxLength:"64" doc:"Default signature for replies and forwards (sig_...), or empty for none."`
}

type createMailIdentityInput struct {
	Body createMailIdentityBody
}

type updateMailIdentityBody struct {
	Email            *string `json:"email,omitempty" maxLength:"320" doc:"The From address. The primary identity's address can't change."`
	DisplayName      *string `json:"display_name,omitempty" maxLength:"512"`
	ReplyTo          *string `json:"reply_to,omitempty" maxLength:"320" doc:"An empty value removes the Reply-To."`
	NewSignatureID   *string `json:"new_signature_id,omitempty" maxLength:"64" doc:"Default signature for new messages (sig_...). An empty value clears it."`
	ReplySignatureID *string `json:"reply_signature_id,omitempty" maxLength:"64" doc:"Default signature for replies and forwards (sig_...). An empty value clears it."`
}

type updateMailIdentityInput struct {
	ID      string `path:"id" doc:"Identity identifier (sid_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"The identity's current ETag. Required: a change without it is refused with 428."`
	Body    updateMailIdentityBody
}

type deleteMailIdentityInput struct {
	ID      string `path:"id" doc:"Identity identifier (sid_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional ETag; when set, the identity is only removed if it still matches."`
}

type mailIdentityOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailIdentityResource
}

type mailIdentityCreateOutput struct {
	Location     string `header:"Location"`
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailIdentityResource
}

type mailIdentityListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MailIdentityResource `json:"items"`
	}
}

func registerIdentityRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailIdentities", http.MethodGet, mailIdentitiesPath,
		"List every Sending Identity of the Workspace's Mail Accounts, each account's own address first",
	), func(ctx context.Context, _ *struct{}) (*mailIdentityListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListIdentities(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapIdentityError(ctx, deps, err)
		}
		out := &mailIdentityListOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	createOp := mailOperation("createMailIdentity", http.MethodPost, mailIdentitiesPath, "Add an address a Mail Account sends as")
	createOp.DefaultStatus = http.StatusCreated
	createOp.MaxBodyBytes = maxIdentityRequestBytes
	createOp.Errors = append(createOp.Errors, http.StatusConflict)
	huma.Register(deps.AuthedAPI, createOp, func(ctx context.Context, in *createMailIdentityInput) (*mailIdentityCreateOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		b := in.Body
		identity, err := svc.CreateIdentity(ctx, principal.WorkspaceID, principal.UserID, IdentityParams{
			AccountID: b.AccountID, Email: b.Email, DisplayName: b.DisplayName, ReplyTo: b.ReplyTo,
			NewSignatureID: b.NewSignatureID, ReplySignatureID: b.ReplySignatureID,
		})
		if err != nil {
			return nil, mapIdentityError(ctx, deps, err)
		}
		return &mailIdentityCreateOutput{
			Location: mailIdentitiesPath + "/" + identity.ID, ETag: identity.ETag, CacheControl: privateNoStore, Body: identity,
		}, nil
	})

	updateOp := mailOperation("updateMailIdentity", http.MethodPatch, mailIdentitiesPath+"/{id}",
		"Change a Sending Identity. If-Match is required")
	updateOp.MaxBodyBytes = maxIdentityRequestBytes
	updateOp.Errors = append(updateOp.Errors, http.StatusConflict, http.StatusPreconditionRequired)
	huma.Register(deps.AuthedAPI, updateOp, func(ctx context.Context, in *updateMailIdentityInput) (*mailIdentityOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		b := in.Body
		identity, err := svc.UpdateIdentity(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch, IdentityPatch{
			Email: b.Email, DisplayName: b.DisplayName, ReplyTo: b.ReplyTo, NewSignatureID: b.NewSignatureID, ReplySignatureID: b.ReplySignatureID,
		})
		if err != nil {
			return nil, mapIdentityError(ctx, deps, err)
		}
		return &mailIdentityOutput{ETag: identity.ETag, CacheControl: privateNoStore, Body: identity}, nil
	})

	deleteOp := mailOperation("deleteMailIdentity", http.MethodDelete, mailIdentitiesPath+"/{id}",
		"Remove a Sending Identity. The account's own address can't be removed")
	deleteOp.DefaultStatus = http.StatusNoContent
	deleteOp.Errors = append(deleteOp.Errors, http.StatusConflict)
	huma.Register(deps.AuthedAPI, deleteOp, func(ctx context.Context, in *deleteMailIdentityInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteIdentity(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch); err != nil {
			return nil, mapIdentityError(ctx, deps, err)
		}
		return nil, nil
	})
}

func mapIdentityError(ctx context.Context, deps RouteDeps, err error) error {
	var conflict *VersionConflictError
	switch {
	case errors.As(err, &conflict):
		return newProblem(ctx, http.StatusPreconditionFailed, "version_conflict", "This address was changed by another save. Reload it and try again.").
			WithExtension("current_etag", conflict.CurrentETag)
	case errors.Is(err, ErrIdentityNotFound), errors.Is(err, ErrSignatureNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrIdentityExists):
		return newProblem(ctx, http.StatusConflict, "identity_exists", err.Error())
	case errors.Is(err, ErrIdentityPrimary):
		return newProblem(ctx, http.StatusConflict, "identity_primary", err.Error())
	case errors.Is(err, ErrInvalidIdentity):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, ErrIfMatchRequired):
		return newProblem(ctx, http.StatusPreconditionRequired, "if_match_required", err.Error())
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}
