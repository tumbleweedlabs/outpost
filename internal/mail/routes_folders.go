package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type mailFolderRolesInput struct {
	ID string `path:"id" doc:"Mail Account identifier (mac_...)."`
}

type setMailFolderRolesInput struct {
	ID   string `path:"id" doc:"Mail Account identifier (mac_...)."`
	Body struct {
		Overrides []FolderRoleChoice `json:"overrides" maxItems:"6" doc:"Roles the User sets. Roles left out go back to automatic detection."`
	}
}

type mailFolderRolesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MailFolderRoleResource `json:"items"`
	}
}

func registerFolderRoutes(deps RouteDeps) {
	path := mailAccountsPath + "/{id}/folder-roles"

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailFolderRoles",
		http.MethodGet,
		path,
		"List which folder holds each role (Sent, Drafts, Archive, Trash, Spam, Snoozed) for a Mail Account",
	), func(ctx context.Context, in *mailFolderRolesInput) (*mailFolderRolesOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListFolderRoles(ctx, principal.WorkspaceID, in.ID)
		if err != nil {
			return nil, mapFolderError(ctx, deps, err)
		}
		out := &mailFolderRolesOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"setMailFolderRoles",
		http.MethodPut,
		path,
		"Replace the User's folder-role choices for a Mail Account",
	), func(ctx context.Context, in *setMailFolderRolesInput) (*mailFolderRolesOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.SetFolderRoles(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.Body.Overrides)
		if err != nil {
			return nil, mapFolderError(ctx, deps, err)
		}
		out := &mailFolderRolesOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})
}

func mapFolderError(ctx context.Context, deps RouteDeps, err error) error {
	if errors.Is(err, ErrInvalidFolderRoles) {
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	}
	return mapMessageError(ctx, deps, err)
}
