package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
)

type adminSettingsOutput struct {
	ETag string `header:"ETag"`
	Body struct {
		Settings []auth.GeneralSetting `json:"settings"`
		ETag     string                `json:"etag"`
	}
}

type patchAdminSettingsInput struct {
	Body auth.GeneralSettingsPatch
}

type masterKeyBackupOutput struct {
	ETag string `header:"ETag"`
	Body struct {
		crypto.MasterKeyBackupNotice
		ETag string `json:"etag"`
	}
}

func adminSettingsResponse(settings []auth.GeneralSetting) *adminSettingsOutput {
	tag := resourceETag(settings)
	out := &adminSettingsOutput{ETag: tag}
	out.Body.Settings = settings
	out.Body.ETag = tag
	return out
}

func masterKeyBackupResponse(notice crypto.MasterKeyBackupNotice) *masterKeyBackupOutput {
	tag := resourceETag(notice)
	out := &masterKeyBackupOutput{ETag: tag}
	out.Body.MasterKeyBackupNotice = notice
	out.Body.ETag = tag
	return out
}

func registerAdminSettings(adminAPI, stepUpAPI huma.API, deps Dependencies) {
	const path = "/api/v1/admin/settings"
	huma.Register(adminAPI, accountOperation("getAdminSettings", http.MethodGet, path, "Get General Settings and config locks", adminTag), func(_ context.Context, _ *struct{}) (*adminSettingsOutput, error) {
		return adminSettingsResponse(auth.GeneralSettings(deps.Config())), nil
	})

	patch := accountOperation("patchAdminSettings", http.MethodPatch, path, "Update General Settings", adminTag)
	patch.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity}
	huma.Register(stepUpAPI, patch, func(ctx context.Context, input *patchAdminSettingsInput) (*adminSettingsOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		rows, err := svc.UpdateGeneralSettings(ctx, p, input.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return adminSettingsResponse(rows), nil
	})

	const noticePath = "/api/v1/admin/master-key/backup-notice"
	huma.Register(adminAPI, accountOperation("getMasterKeyBackupNotice", http.MethodGet, noticePath, "Get Master Key backup notice", adminTag), func(ctx context.Context, _ *struct{}) (*masterKeyBackupOutput, error) {
		svc, _, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		notice, err := svc.MasterKeyBackupNotice(ctx)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return masterKeyBackupResponse(notice), nil
	})

	huma.Register(stepUpAPI, accountOperation("confirmMasterKeyBackup", http.MethodPost, noticePath+"/confirm", "Confirm Master Key backup and dismiss notice", adminTag), func(ctx context.Context, _ *struct{}) (*masterKeyBackupOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		notice, err := svc.ConfirmMasterKeyBackup(ctx, p, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return masterKeyBackupResponse(notice), nil
	})
}
