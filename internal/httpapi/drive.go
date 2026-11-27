package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const driveItemsPath = "/api/v1/drive/items"

type driveListInput struct {
	ParentID    string `query:"parent_id" doc:"Parent folder ID. Omit to list the Workspace root."`
	FoldersOnly bool   `query:"folders_only" doc:"Return folders only for folder tree navigation."`
	Cursor      string `query:"cursor" maxLength:"4096" doc:"Opaque cursor returned by this listing."`
	Limit       int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
}

type driveListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.Listing
}

type driveItemInput struct {
	ID string `path:"id" doc:"Type-prefixed Drive item ID."`
}

type driveItemOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.Item
}

func registerDrive(api huma.API, deps Dependencies) {
	list := accountOperation("listDriveItems", http.MethodGet, driveItemsPath, "List a folder in the authenticated Workspace", "Drive")
	list.Errors = append(list.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, list, func(ctx context.Context, input *driveListInput) (*driveListOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		listing, err := svc.List(ctx, principal.WorkspaceID, input.ParentID, input.FoldersOnly, input.Cursor, input.Limit)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &driveListOutput{CacheControl: "private, no-store", Body: listing}, nil
	})

	get := accountOperation("getDriveItem", http.MethodGet, driveItemsPath+"/{id}", "Get an item in the authenticated Workspace", "Drive")
	get.Errors = append(get.Errors, http.StatusNotFound, http.StatusServiceUnavailable)
	huma.Register(api, get, func(ctx context.Context, input *driveItemInput) (*driveItemOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		item, err := svc.Get(ctx, principal.WorkspaceID, input.ID)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &driveItemOutput{CacheControl: "private, no-store", Body: item}, nil
	})
}

func driveRequest(ctx context.Context, deps Dependencies) (*drive.Service, *authctx.Principal, error) {
	principal, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	if deps.Drive != nil {
		if svc := deps.Drive(); svc != nil {
			return svc, principal, nil
		}
	}
	return nil, nil, mapDriveError(ctx, deps, drive.ErrUnavailable)
}

func mapDriveError(ctx context.Context, deps Dependencies, err error) error {
	var problem *Problem
	switch {
	case errors.Is(err, drive.ErrNotFound):
		problem = NewProblem(http.StatusNotFound, "not_found", "Drive item not found")
	case errors.Is(err, drive.ErrIndexing):
		problem = NewProblem(http.StatusServiceUnavailable, "drive_indexing", "Drive is indexing this Workspace").
			WithHeader("Retry-After", "1")
	case errors.Is(err, drive.ErrUnavailable):
		problem = NewProblem(http.StatusServiceUnavailable, "storage_unavailable", "Drive storage is unavailable")
	case errors.Is(err, pagination.ErrInvalidCursor):
		return mapAuthError(ctx, deps.Logger, err)
	default:
		if deps.Logger != nil {
			logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "Drive browse failed", "error", err)
		}
		problem = NewProblem(http.StatusInternalServerError, "internal_error", "could not browse Drive")
	}
	problem.RequestID = logging.RequestIDFromContext(ctx)
	return problem
}
