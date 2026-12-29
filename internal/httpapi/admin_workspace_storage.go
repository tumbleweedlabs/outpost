package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

type workspaceStorageInput struct {
	ID   string `path:"id"`
	Body struct {
		Backend   string                  `json:"backend,omitempty" enum:"default,local,s3" doc:"Storage override mode. Omit to infer from local_root or s3."`
		LocalRoot string                  `json:"local_root,omitempty" maxLength:"4096" doc:"Existing absolute directory on the server. Send an empty string to use the Instance default."`
		S3        *drive.WorkspaceS3Patch `json:"s3,omitempty" doc:"Dedicated S3-compatible bucket/prefix override with credentials."`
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
		svc, _, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		storage, err := svc.WorkspaceStorage(ctx, input.ID)
		if err != nil {
			return nil, mapWorkspaceStorageError(ctx, deps, err)
		}
		return &workspaceStorageOutput{CacheControl: "no-store", Body: storage}, nil
	})

	update := accountOperation("updateAdminWorkspaceStorage", http.MethodPut, path, "Set or clear a Workspace storage override", adminTag)
	update.Description = "S3 assignments require ListBucket and GetObject at the effective prefix. Write and Delete are optional, and Delete requires Write. Capability failures leave the current assignment active. An empty override prefix selects the bucket root. Reassignment changes the location used by Drive and Notes. Existing bytes stay in the old location."
	update.Errors = []int{http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusBadGateway, http.StatusServiceUnavailable}
	huma.Register(stepUpAPI, update, func(ctx context.Context, input *workspaceStorageInput) (*workspaceStorageOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		storage, err := svc.UpdateWorkspaceStorageV2(ctx, p, input.ID, drive.WorkspaceStorageUpdate{
			Backend:   input.Body.Backend,
			LocalRoot: input.Body.LocalRoot,
			S3:        input.Body.S3,
		}, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapWorkspaceStorageError(ctx, deps, err)
		}
		return &workspaceStorageOutput{CacheControl: "no-store", Body: storage}, nil
	})
}

func mapWorkspaceStorageError(ctx context.Context, deps Dependencies, err error) error {
	return mapWorkspaceStorageProblem(ctx, deps, err)
}

func mapWorkspaceStorageProblem(ctx context.Context, deps Dependencies, err error) *Problem {
	var problem *Problem
	var permissionError drive.S3PermissionError
	switch {
	case errors.Is(err, drive.ErrNotFound):
		return problemFromError(mapSettingsError(ctx, deps.Logger, settings.ErrNotFound))
	case errors.Is(err, drive.ErrUnavailable), errors.Is(err, drive.ErrStorageBusy):
		return problemFromError(mapDriveError(ctx, deps, err))
	case errors.Is(err, drive.ErrStoragePath), errors.Is(err, drive.ErrStorageS3Config):
		problem = NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, drive.ErrStorageOverlap):
		problem = NewProblem(http.StatusConflict, "workspace_storage_overlap", err.Error())
	case errors.Is(err, drive.ErrInviteStorageCredsGone):
		problem = NewProblem(http.StatusConflict, "invite_storage_purged", "This invite's storage assignment was purged and cannot be renewed. Create a new invite instead.")
	case errors.As(err, &permissionError):
		problem = NewProblem(http.StatusBadGateway, "storage_connection_failed", permissionError.Error())
	case errors.Is(err, drive.ErrStorageS3Connect):
		problem = NewProblem(http.StatusBadGateway, "storage_connection_failed", "Could not connect to S3-compatible storage with those settings.")
	default:
		var p *Problem
		if errors.As(mapSettingsError(ctx, deps.Logger, err), &p) {
			return p
		}
		return mapAuthError(ctx, deps.Logger, err)
	}
	problem.RequestID = logging.RequestIDFromContext(ctx)
	return problem
}
