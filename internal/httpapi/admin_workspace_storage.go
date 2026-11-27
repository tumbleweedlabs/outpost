package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

type workspaceStorageInput struct {
	ID   string `path:"id"`
	Body struct {
		LocalRoot string `json:"local_root" maxLength:"4096" doc:"Existing absolute directory on the server. Send an empty string to use the Instance default."`
	}
}

type workspaceStorageOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.WorkspaceStorage
}

func registerAdminWorkspaceStorage(adminAPI, stepUpAPI huma.API, deps Dependencies) {
	const path = "/api/v1/admin/users/{id}/storage"

	get := accountOperation("getAdminWorkspaceStorage", http.MethodGet, path, "Get Workspace storage setup and config lock", adminTag)
	get.Errors = []int{http.StatusNotFound, http.StatusServiceUnavailable}
	huma.Register(adminAPI, get, func(ctx context.Context, input *resourceIDInput) (*workspaceStorageOutput, error) {
		svc, _, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		storage, err := svc.WorkspaceStorage(ctx, input.ID)
		if err != nil {
			return nil, mapWorkspaceStorageError(ctx, deps, err)
		}
		return &workspaceStorageOutput{CacheControl: "no-store", Body: storage}, nil
	})

	update := accountOperation("updateAdminWorkspaceStorage", http.MethodPut, path, "Set or clear a Workspace local storage override", adminTag)
	update.Errors = []int{http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(stepUpAPI, update, func(ctx context.Context, input *workspaceStorageInput) (*workspaceStorageOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		storage, err := svc.UpdateWorkspaceStorage(ctx, p, input.ID, input.Body.LocalRoot, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapWorkspaceStorageError(ctx, deps, err)
		}
		return &workspaceStorageOutput{CacheControl: "no-store", Body: storage}, nil
	})
}

func mapWorkspaceStorageError(ctx context.Context, deps Dependencies, err error) error {
	var problem *Problem
	switch {
	case errors.Is(err, drive.ErrNotFound):
		return mapAuthError(ctx, deps.Logger, auth.ErrNotFound)
	case errors.Is(err, drive.ErrUnavailable):
		return mapDriveError(ctx, deps, err)
	case errors.Is(err, drive.ErrStoragePath):
		problem = NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, drive.ErrStorageOverlap):
		problem = NewProblem(http.StatusConflict, "workspace_storage_overlap", err.Error())
	default:
		return mapAuthError(ctx, deps.Logger, err)
	}
	problem.RequestID = logging.RequestIDFromContext(ctx)
	return problem
}
