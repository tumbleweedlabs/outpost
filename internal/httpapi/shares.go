package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/shares"
)

const (
	sharesPath          = "/api/v1/shares"
	driveTrashImpactURL = "/api/v1/drive/trash/impact"
	sharesTag           = "Shares"
)

type createShareLinkInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional retry key, retained for 24 hours."`
	Body           struct {
		ItemID    string     `json:"item_id" minLength:"1" doc:"Type-prefixed Drive file identifier (itm_...)."`
		Label     string     `json:"label,omitempty" maxLength:"128" doc:"Optional human-readable label for this Share Link."`
		Password  *string    `json:"password,omitempty" writeOnly:"true" doc:"Optional Share Link password, at least 8 characters and at most 1024 bytes."`
		ExpiresAt *time.Time `json:"expires_at,omitempty" doc:"Optional UTC expiration timestamp. The Instance maximum lifetime, when set, bounds omitted or later expirations."`
	}
}

type shareLinkOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         shares.ShareLink
}

type listShareLinksInput struct {
	ItemID         string `query:"item_id" required:"false" doc:"Optional Drive item ID to filter links for one item."`
	IncludeRevoked bool   `query:"include_revoked" required:"false" doc:"Include permanently revoked links when lifecycle is omitted."`
	Lifecycle      string `query:"lifecycle" required:"false" enum:"current,archived" doc:"Current includes all unexpired, unrevoked links. Archived includes expired and revoked links. Overrides include_revoked."`
	Cursor         string `query:"cursor" required:"false" maxLength:"4096" doc:"Opaque cursor returned by this listing."`
	Limit          int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
}

type listShareLinksOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[shares.ShareLink]
}

type shareLinkIDInput struct {
	ID string `path:"id" doc:"Type-prefixed Share Link identifier (shr_...)."`
}

type revealSharePasswordOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Password string `json:"password"`
	}
}

type updateShareLinkInput struct {
	ID   string `path:"id" doc:"Type-prefixed Share Link identifier (shr_...)."`
	Body struct {
		Label           *string    `json:"label,omitempty" maxLength:"128" doc:"Optional updated label."`
		ExpiresAt       *time.Time `json:"expires_at,omitempty" doc:"Optional updated UTC expiration timestamp."`
		ClearExpiration bool       `json:"clear_expiration,omitempty" doc:"Set true to use the Instance maximum lifetime, or remove expiration if uncapped. All edits apply the current maximum."`
		Password        *string    `json:"password,omitempty" writeOnly:"true" doc:"Set or replace the Share Link password."`
		ClearPassword   bool       `json:"clear_password,omitempty" doc:"Set true to allow access without a password."`
	}
}

type driveTrashImpactInput struct {
	Body struct {
		ItemIDs []string `json:"item_ids" minItems:"1" maxItems:"100" doc:"Drive item IDs in the current Workspace."`
	}
}

type driveTrashImpactOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         shares.TrashImpact
}

func registerShares(authedAPI huma.API, deps Dependencies) {
	createOp := accountOperation("createShareLink", http.MethodPost, sharesPath, "Create a read-only Share Link for a Drive file or folder", sharesTag)
	createOp.DefaultStatus = http.StatusCreated
	createOp.Errors = append(createOp.Errors, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	createOp.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, false, false, creationOptions{protectRequestHash: true, writer: func(_ string) creationWriter {
		if deps.Shares != nil {
			if svc := deps.Shares(); svc != nil {
				return svc.WriteCreation
			}
		}
		return nil
	}})}
	huma.Register(authedAPI, createOp, func(ctx context.Context, input *createShareLinkInput) (*shareLinkOutput, error) {
		svc, principal, err := sharesRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		link, err := svc.CreateTx(ctx, q, principal, shares.CreateInput{
			ItemID:    input.Body.ItemID,
			Label:     input.Body.Label,
			Password:  input.Body.Password,
			ExpiresAt: input.Body.ExpiresAt,
		}, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSharesError(ctx, deps, err)
		}
		return &shareLinkOutput{CacheControl: "private, no-store", Body: link}, nil
	})

	listOp := accountOperation("listShareLinks", http.MethodGet, sharesPath, "List Share Links in the authenticated Workspace", sharesTag)
	listOp.Errors = append(listOp.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(authedAPI, listOp, func(ctx context.Context, input *listShareLinksInput) (*listShareLinksOutput, error) {
		svc, principal, err := sharesRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.List(ctx, principal.WorkspaceID, principal.UserID, shares.ListOptions{
			ItemID:         input.ItemID,
			IncludeRevoked: input.IncludeRevoked,
			Lifecycle:      input.Lifecycle,
			Cursor:         input.Cursor,
			Limit:          input.Limit,
		})
		if err != nil {
			return nil, mapSharesError(ctx, deps, err)
		}
		return &listShareLinksOutput{CacheControl: "private, no-store", Body: page}, nil
	})

	getOp := accountOperation("getShareLink", http.MethodGet, sharesPath+"/{id}", "Get one Share Link in the authenticated Workspace", sharesTag)
	getOp.Errors = append(getOp.Errors, http.StatusNotFound, http.StatusServiceUnavailable)
	huma.Register(authedAPI, getOp, func(ctx context.Context, input *shareLinkIDInput) (*shareLinkOutput, error) {
		svc, principal, err := sharesRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		link, err := svc.Get(ctx, principal.WorkspaceID, principal.UserID, input.ID)
		if err != nil {
			return nil, mapSharesError(ctx, deps, err)
		}
		return &shareLinkOutput{CacheControl: "private, no-store", Body: link}, nil
	})

	revealOp := accountOperation("revealShareLinkPassword", http.MethodPost, sharesPath+"/{id}/password/reveal", "Reveal the saved Share Link password after owner Step-up Re-authentication", sharesTag)
	revealOp.Errors = append(revealOp.Errors, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusServiceUnavailable)
	huma.Register(authedAPI, revealOp, func(ctx context.Context, input *shareLinkIDInput) (*revealSharePasswordOutput, error) {
		svc, principal, err := sharesRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		password, err := svc.RevealPassword(ctx, principal, input.ID)
		if err != nil {
			return nil, mapSharesError(ctx, deps, err)
		}
		output := &revealSharePasswordOutput{CacheControl: "private, no-store"}
		output.Body.Password = password
		return output, nil
	})

	updateOp := accountOperation("updateShareLink", http.MethodPatch, sharesPath+"/{id}", "Update a Share Link in place without changing its URL", sharesTag)
	updateOp.Description = "Only unexpired, unrevoked Share Links can be updated. Expired links return 409 share_expired. Create a new Share Link to share the item again."
	updateOp.Errors = append(updateOp.Errors, http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(authedAPI, updateOp, func(ctx context.Context, input *updateShareLinkInput) (*shareLinkOutput, error) {
		svc, principal, err := sharesRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		link, err := svc.Update(ctx, principal, input.ID, shares.UpdateInput{
			Label:           input.Body.Label,
			ExpiresAt:       input.Body.ExpiresAt,
			ClearExpiration: input.Body.ClearExpiration,
			Password:        input.Body.Password,
			ClearPassword:   input.Body.ClearPassword,
		}, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSharesError(ctx, deps, err)
		}
		return &shareLinkOutput{CacheControl: "private, no-store", Body: link}, nil
	})

	revokeOp := accountOperation("revokeShareLink", http.MethodDelete, sharesPath+"/{id}", "Permanently revoke a Share Link", sharesTag)
	revokeOp.DefaultStatus = http.StatusNoContent
	revokeOp.Errors = append(revokeOp.Errors, http.StatusNotFound, http.StatusServiceUnavailable)
	huma.Register(authedAPI, revokeOp, func(ctx context.Context, input *shareLinkIDInput) (*struct{}, error) {
		svc, principal, err := sharesRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.Revoke(ctx, principal, input.ID, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapSharesError(ctx, deps, err)
		}
		return nil, nil
	})

	impactOp := driveWriteOperation("getDriveTrashImpact", http.MethodPost, driveTrashImpactURL, "Check active Share Links affected before moving items to Trash")
	huma.Register(authedAPI, impactOp, func(ctx context.Context, input *driveTrashImpactInput) (*driveTrashImpactOutput, error) {
		svc, principal, err := sharesRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		impact, err := svc.TrashImpact(ctx, principal.WorkspaceID, input.Body.ItemIDs)
		if err != nil {
			return nil, mapSharesError(ctx, deps, err)
		}
		return &driveTrashImpactOutput{CacheControl: "private, no-store", Body: impact}, nil
	})
}

func sharesRequest(ctx context.Context, deps Dependencies) (*shares.Service, *authctx.Principal, error) {
	principal, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	if deps.Shares != nil {
		if svc := deps.Shares(); svc != nil {
			return svc, principal, nil
		}
	}
	p := NewProblem(http.StatusServiceUnavailable, "service_unavailable", "Share Links service unavailable")
	p.RequestID = logging.RequestIDFromContext(ctx)
	return nil, nil, p
}

func mapSharesError(ctx context.Context, deps Dependencies, err error) *Problem {
	reqID := logging.RequestIDFromContext(ctx)

	var rlErr *shares.RateLimitedError
	if errors.As(err, &rlErr) {
		sec := max(1, int(rlErr.RetryAfter.Seconds()))
		p := NewProblem(http.StatusTooManyRequests, "rate_limited", rlErr.Error()).
			WithHeader("Retry-After", strconv.Itoa(sec)).
			WithExtension("retry_after_seconds", sec)
		p.RequestID = reqID
		return p
	}

	var p *Problem
	switch {
	case errors.Is(err, authctx.ErrUnauthenticated), errors.Is(err, auth.ErrStepUpRequired):
		return mapAuthError(ctx, deps.Logger, err)
	case errors.Is(err, shares.ErrSharingPaused):
		p = NewProblem(http.StatusForbidden, "sharing_paused", "Sharing is currently paused by an Instance Admin.")
	case errors.Is(err, shares.ErrNotFound):
		p = NewProblem(http.StatusNotFound, "not_found", "Share Link or Drive item not found")
	case errors.Is(err, shares.ErrLocked):
		p = NewProblem(http.StatusUnauthorized, "share_locked", "Enter the correct password to unlock this Share Link")
	case errors.Is(err, shares.ErrUnavailable):
		p = NewProblem(http.StatusNotFound, "share_unavailable", "This link is no longer available")
	case errors.Is(err, shares.ErrPasswordCopyUnavailable):
		p = NewProblem(http.StatusConflict, "share_password_unavailable", "This Share Link has no saved password to reveal. Set a new password to enable reveal.")
	case errors.Is(err, shares.ErrShareExpired):
		p = NewProblem(http.StatusConflict, "share_expired", "Expired Share Links cannot be edited. Create a new Share Link to share this item again.")
	case errors.Is(err, shares.ErrShareRevoked):
		p = NewProblem(http.StatusConflict, "share_revoked", "Revoked Share Links cannot be edited")
	case errors.Is(err, shares.ErrUnsupportedTarget):
		p = NewProblem(http.StatusUnprocessableEntity, "unsupported_share_target", "Only Drive files and folders can be shared")
	case errors.Is(err, shares.ErrValidation):
		p = NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, drive.ErrInvalidSelection):
		p = NewProblem(http.StatusUnprocessableEntity, "invalid_selection", "Select distinct items without duplicates")
	case errors.Is(err, pagination.ErrInvalidCursor), errors.Is(err, pagination.ErrInvalidLimit):
		return mapAuthError(ctx, deps.Logger, err)
	default:
		if deps.Logger != nil {
			logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "Share Link request failed", "error", err)
		}
		p = NewProblem(http.StatusInternalServerError, "internal_error", "could not complete the Share Link request")
	}
	p.RequestID = reqID
	return p
}
