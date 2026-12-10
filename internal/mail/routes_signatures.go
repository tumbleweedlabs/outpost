package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const (
	mailSignaturesPath       = "/api/v1/mail/signatures"
	maxSignatureRequestBytes = maxSignatureHTML + maxSignatureHTML/4 + 16<<10
)

type createMailSignatureBody struct {
	Name     string `json:"name" minLength:"1" maxLength:"256" doc:"User-chosen name for the signature (up to 100 characters after trimming)."`
	BodyHTML string `json:"body_html,omitempty" doc:"The signature as HTML. It is cleaned like a composed body."`
}

type createMailSignatureInput struct {
	Body createMailSignatureBody
}

type updateMailSignatureBody struct {
	Name     *string `json:"name,omitempty" maxLength:"256" doc:"Updated signature name (up to 100 characters after trimming)."`
	BodyHTML *string `json:"body_html,omitempty" doc:"Updated signature HTML. An empty value clears the body."`
}

type updateMailSignatureInput struct {
	ID      string `path:"id" doc:"Signature identifier (sig_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"The signature's current ETag. Required: a change without it is refused with 428."`
	Body    updateMailSignatureBody
}

type deleteMailSignatureInput struct {
	ID      string `path:"id" doc:"Signature identifier (sig_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional ETag; when set, the signature is only removed if it still matches."`
}

type mailSignatureOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailSignatureResource
}

type mailSignatureCreateOutput struct {
	Location     string `header:"Location"`
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailSignatureResource
}

type mailSignatureListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MailSignatureResource `json:"items"`
	}
}

func registerSignatureRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailSignatures", http.MethodGet, mailSignaturesPath,
		"List every named email signature in the Workspace",
	), func(ctx context.Context, _ *struct{}) (*mailSignatureListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListSignatures(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapSignatureError(ctx, deps, err)
		}
		out := &mailSignatureListOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	createOp := mailOperation(
		"createMailSignature", http.MethodPost, mailSignaturesPath,
		"Create a named email signature in the Workspace",
	)
	createOp.DefaultStatus = http.StatusCreated
	createOp.MaxBodyBytes = maxSignatureRequestBytes
	huma.Register(deps.AuthedAPI, createOp, func(ctx context.Context, in *createMailSignatureInput) (*mailSignatureCreateOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		sig, err := svc.CreateSignature(ctx, principal.WorkspaceID, principal.UserID, SignatureParams{
			Name:     in.Body.Name,
			BodyHTML: in.Body.BodyHTML,
		})
		if err != nil {
			return nil, mapSignatureError(ctx, deps, err)
		}
		return &mailSignatureCreateOutput{
			Location:     mailSignaturesPath + "/" + sig.ID,
			ETag:         sig.ETag,
			CacheControl: privateNoStore,
			Body:         sig,
		}, nil
	})

	updateOp := mailOperation(
		"updateMailSignature", http.MethodPatch, mailSignaturesPath+"/{id}",
		"Change a named email signature. If-Match is required",
	)
	updateOp.MaxBodyBytes = maxSignatureRequestBytes
	updateOp.Errors = append(updateOp.Errors, http.StatusPreconditionRequired)
	huma.Register(deps.AuthedAPI, updateOp, func(ctx context.Context, in *updateMailSignatureInput) (*mailSignatureOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		sig, err := svc.UpdateSignature(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch, SignaturePatch{
			Name:     in.Body.Name,
			BodyHTML: in.Body.BodyHTML,
		})
		if err != nil {
			return nil, mapSignatureError(ctx, deps, err)
		}
		return &mailSignatureOutput{
			ETag:         sig.ETag,
			CacheControl: privateNoStore,
			Body:         sig,
		}, nil
	})

	deleteOp := mailOperation(
		"deleteMailSignature", http.MethodDelete, mailSignaturesPath+"/{id}",
		"Remove a named email signature and clear any Sending Identity references to it",
	)
	deleteOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, deleteOp, func(ctx context.Context, in *deleteMailSignatureInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteSignature(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch); err != nil {
			return nil, mapSignatureError(ctx, deps, err)
		}
		return nil, nil
	})
}

func mapSignatureError(ctx context.Context, deps RouteDeps, err error) error {
	var conflict *VersionConflictError
	switch {
	case errors.As(err, &conflict):
		return newProblem(ctx, http.StatusPreconditionFailed, "version_conflict", "This signature was changed by another save. Reload it and try again.").
			WithExtension("current_etag", conflict.CurrentETag)
	case errors.Is(err, ErrSignatureNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrInvalidSignature):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, ErrIfMatchRequired):
		return newProblem(ctx, http.StatusPreconditionRequired, "if_match_required", "Send the signature's ETag in If-Match so a newer save is never overwritten.")
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}
