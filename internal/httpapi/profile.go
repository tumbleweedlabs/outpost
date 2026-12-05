package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type updateMeInput struct {
	Body struct {
		DisplayName string `json:"display_name" minLength:"1" maxLength:"128" doc:"New display name: one line, 1 to 128 characters. Surrounding spaces are trimmed."`
	}
}

// registerProfile lets a User change their own display name and profile
// photo. Username and email stay with the Admin.
func registerProfile(api huma.API, deps Dependencies) {
	op := accountOperation("updateMe", http.MethodPatch, "/api/v1/me", "Change the authenticated User's display name", "Me")
	op.Description = "Changes the display name of the authenticated User. Username and email can only be changed by an Admin."
	op.Errors = []int{http.StatusUnprocessableEntity}
	huma.Register(api, op, func(ctx context.Context, input *updateMeInput) (*getMeOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		user, err := svc.UpdateDisplayName(ctx, p, input.Body.DisplayName)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		profile, err := userProfile(ctx, deps, svc, user, svc.StepUpExpiresAt(p))
		if err != nil {
			return nil, err
		}
		return &getMeOutput{Body: profile}, nil
	})
	registerProfilePhoto(api, deps)
}
