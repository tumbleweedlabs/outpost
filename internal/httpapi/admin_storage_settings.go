package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
)

const storageSettingsPath = "/api/v1/admin/settings/storage"

type storageSettingsInput struct {
	Body auth.StorageSettingsPatch
}

type storageSettingsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         auth.StorageSettingsView
}

func registerAdminStorageSettings(adminAPI, stepUpAPI huma.API, deps Dependencies) {
	get := accountOperation("getStorageSettings", http.MethodGet, storageSettingsPath, "Get Instance default storage settings", adminTag)
	huma.Register(adminAPI, get, func(_ context.Context, _ *struct{}) (*storageSettingsOutput, error) {
		return &storageSettingsOutput{CacheControl: "no-store", Body: auth.StorageSettings(deps.Config())}, nil
	})

	patch := accountOperation("patchStorageSettings", http.MethodPatch, storageSettingsPath, "Update Instance default storage settings", adminTag)
	patch.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity, http.StatusBadGateway}
	huma.Register(stepUpAPI, patch, func(ctx context.Context, in *storageSettingsInput) (*storageSettingsOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		view, err := svc.UpdateStorageSettings(ctx, p, in.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapWorkspaceStorageError(ctx, deps, err)
		}
		return &storageSettingsOutput{CacheControl: "no-store", Body: view}, nil
	})
}
