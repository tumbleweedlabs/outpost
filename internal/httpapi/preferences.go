package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
)

type preferencesOutput struct {
	ETag string `header:"ETag"`
	Body auth.Preferences
}

type patchPreferencesInput struct {
	IfMatch string `header:"If-Match" required:"false"`
	Body    auth.PreferencePatch
}

type replaceShortcutsInput struct {
	IfMatch string `header:"If-Match" required:"false"`
	Body    struct {
		Shortcuts map[string]string `json:"shortcuts"`
	}
}

type capabilityOutput struct {
	Body struct {
		Limits struct {
			MaxSimpleUploadBytes int `json:"max_simple_upload_bytes"`
			TUSChunkBytes        int `json:"tus_chunk_bytes"`
		} `json:"limits"`
		Features struct {
			AppPasswords bool `json:"app_passwords"`
			Drive        bool `json:"drive"`
			DAV          bool `json:"dav"`
			Uploads      bool `json:"uploads"`
			Previews     bool `json:"previews"`
			ShareLinks   bool `json:"share_links"`
			SoftQuota    bool `json:"soft_quota"`
		} `json:"features"`
	}
}

func registerPreferences(api huma.API, deps Dependencies) {
	const path = "/api/v1/me/preferences"
	huma.Register(api, accountOperation("getMyPreferences", http.MethodGet, path, "Get User preferences", "Preferences"), func(ctx context.Context, _ *struct{}) (*preferencesOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		prefs, err := svc.Preferences(ctx, p.WorkspaceID)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &preferencesOutput{ETag: prefs.ETag, Body: prefs}, nil
	})
	patchOp := accountOperation("patchMyPreferences", http.MethodPatch, path, "Patch User appearance preferences", "Preferences")
	patchOp.Errors = []int{http.StatusPreconditionFailed}
	huma.Register(api, patchOp, func(ctx context.Context, input *patchPreferencesInput) (*preferencesOutput, error) {
		return updatePreferences(ctx, deps, input.IfMatch, input.Body, nil)
	})
	shortcutsOp := accountOperation("replaceMyShortcuts", http.MethodPut, path+"/shortcuts", "Replace User shortcut overrides", "Preferences")
	shortcutsOp.Errors = []int{http.StatusPreconditionFailed, http.StatusPreconditionRequired}
	huma.Register(api, shortcutsOp, func(ctx context.Context, input *replaceShortcutsInput) (*preferencesOutput, error) {
		return updatePreferences(ctx, deps, input.IfMatch, auth.PreferencePatch{}, &input.Body.Shortcuts)
	})
	huma.Register(api, accountOperation("getMyCapabilities", http.MethodGet, "/api/v1/me/capabilities", "Get Workspace limits and feature flags", "Discovery"), func(context.Context, *struct{}) (*capabilityOutput, error) {
		out := &capabilityOutput{}
		out.Body.Limits.MaxSimpleUploadBytes = int(maxSimpleUploadBytes(deps))
		out.Body.Limits.TUSChunkBytes = int(tusChunkBytes(deps))
		out.Body.Features.AppPasswords = true
		out.Body.Features.Drive = deps.Drive != nil && deps.Drive() != nil
		out.Body.Features.Uploads = out.Body.Features.Drive
		sharesEnabled := true
		if deps.Config != nil {
			if cfg := deps.Config(); cfg != nil {
				sharesEnabled = cfg.SharesEnabled
			}
		}
		out.Body.Features.ShareLinks = out.Body.Features.Drive && deps.Shares != nil && deps.Shares() != nil && sharesEnabled
		return out, nil
	})
}

func updatePreferences(ctx context.Context, deps Dependencies, ifMatch string, patch auth.PreferencePatch, shortcuts *map[string]string) (*preferencesOutput, error) {
	svc, p, err := accountService(ctx, deps)
	if err != nil {
		return nil, err
	}
	prefs, err := svc.UpdatePreferences(ctx, p, ifMatch, patch, shortcuts)
	if err != nil {
		return nil, mapAuthError(ctx, deps.Logger, err)
	}
	return &preferencesOutput{ETag: prefs.ETag, Body: prefs}, nil
}
