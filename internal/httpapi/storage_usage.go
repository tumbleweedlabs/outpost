package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/settings"
)

type storageUsageOutput[T any] struct {
	CacheControl string `header:"Cache-Control"`
	Body         T
}

func storageUsageResponse[T any](ctx context.Context, deps Dependencies, usage T, err error) (*storageUsageOutput[T], error) {
	if err != nil {
		return nil, mapSettingsError(ctx, deps.Logger, err)
	}
	return &storageUsageOutput[T]{CacheControl: "private, no-store", Body: usage}, nil
}

type defaultThresholdInput struct {
	Body struct {
		ThresholdBytes int64 `json:"threshold_bytes" minimum:"0" maximum:"9007199254740991" doc:"Zero means unlimited."`
	}
}

type userThresholdInput struct {
	ID   string `path:"id"`
	Body struct {
		ThresholdBytes int64 `json:"threshold_bytes" minimum:"-1" maximum:"9007199254740991" doc:"Use -1 to inherit the Instance default or zero for unlimited."`
	}
}

func registerMyStorageUsage(api huma.API, deps Dependencies) {
	op := accountOperation("getMyStorageUsage", http.MethodGet, "/api/v1/me/storage/usage", "Get the Workspace's indexed storage usage", "Drive")
	huma.Register(api, op, func(ctx context.Context, _ *struct{}) (*storageUsageOutput[settings.StorageUsage], error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		usage, err := svc.MyStorageUsage(ctx, p.WorkspaceID)
		return storageUsageResponse(ctx, deps, usage, err)
	})
}

func registerAdminStorageUsage(adminAPI, stepUpAPI huma.API, deps Dependencies) {
	const instancePath = "/api/v1/admin/storage/usage"
	const userPath = "/api/v1/admin/users/{id}/storage/usage"
	const defaultPath = "/api/v1/admin/settings/storage/threshold"

	huma.Register(adminAPI, accountOperation("getInstanceStorageUsage", http.MethodGet, instancePath, "Get Instance storage totals and threshold warning counts", adminTag),
		func(ctx context.Context, _ *struct{}) (*storageUsageOutput[settings.InstanceStorageUsage], error) {
			svc, _, err := settingsService(ctx, deps)
			if err != nil {
				return nil, err
			}
			usage, err := svc.InstanceStorageUsage(ctx)
			return storageUsageResponse(ctx, deps, usage, err)
		})
	getUser := accountOperation("getUserStorageUsage", http.MethodGet, userPath, "Get a User's aggregate storage usage and soft threshold", adminTag)
	getUser.Errors = []int{http.StatusNotFound}
	huma.Register(adminAPI, getUser, func(ctx context.Context, input *resourceIDInput) (*storageUsageOutput[settings.AdminStorageUsage], error) {
		svc, _, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		usage, err := svc.UserStorageUsage(ctx, input.ID)
		return storageUsageResponse(ctx, deps, usage, err)
	})
	patchUser := accountOperation("patchUserStorageThreshold", http.MethodPatch, userPath, "Set or clear a User's soft storage threshold", adminTag)
	patchUser.Errors = []int{http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity}
	huma.Register(stepUpAPI, patchUser, func(ctx context.Context, input *userThresholdInput) (*storageUsageOutput[settings.AdminStorageUsage], error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		usage, err := svc.UpdateUserStorageThreshold(ctx, p, input.ID, input.Body.ThresholdBytes, ClientInfoFromContext(ctx).IP)
		return storageUsageResponse(ctx, deps, usage, err)
	})
	huma.Register(adminAPI, accountOperation("getDefaultStorageThreshold", http.MethodGet, defaultPath, "Get the Instance default soft storage threshold and config lock", adminTag),
		func(_ context.Context, _ *struct{}) (*storageUsageOutput[settings.DefaultStorageThreshold], error) {
			return &storageUsageOutput[settings.DefaultStorageThreshold]{CacheControl: "private, no-store", Body: settings.StorageThreshold(deps.Config())}, nil
		})
	patchDefault := accountOperation("patchDefaultStorageThreshold", http.MethodPatch, defaultPath, "Set the Instance default soft storage threshold", adminTag)
	patchDefault.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity}
	huma.Register(stepUpAPI, patchDefault, func(ctx context.Context, input *defaultThresholdInput) (*storageUsageOutput[settings.DefaultStorageThreshold], error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		threshold, err := svc.UpdateDefaultStorageThreshold(ctx, p, input.Body.ThresholdBytes, ClientInfoFromContext(ctx).IP)
		return storageUsageResponse(ctx, deps, threshold, err)
	})
}
