package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

type setDriveStarsInput struct {
	Body struct {
		ItemIDs    []string `json:"item_ids" minItems:"1" maxItems:"100"`
		Starred    bool     `json:"starred"`
		ShowHidden bool     `json:"show_hidden,omitempty"`
	}
}

type setDriveFolderLayoutInput struct {
	ID         string `path:"id" doc:"Type-prefixed Drive folder ID."`
	ShowHidden bool   `query:"show_hidden" doc:"Allow a folder shown only when hidden files are included."`
	Body       struct {
		Layout string `json:"layout" enum:"default,list,grid" doc:"Use default to remove the folder override."`
	}
}

func registerDriveViewMutations(api huma.API, deps Dependencies) {
	stars := driveWriteOperation("setDriveStars", http.MethodPut, driveItemsPath+"/stars", "Set the star state of a Drive selection")
	huma.Register(api, stars, func(ctx context.Context, input *setDriveStarsInput) (*struct{}, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		err = svc.SetStars(ctx, principal.WorkspaceID, input.Body.ItemIDs, input.Body.Starred, input.Body.ShowHidden,
			func(ctx context.Context, q *sqlcgen.Queries) error {
				return accounts.AuthorizeMutation(ctx, q, principal, false, false)
			})
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return nil, nil
	})

	layout := driveWriteOperation("setDriveFolderLayout", http.MethodPut, driveItemsPath+"/{id}/layout", "Set or reset a Drive folder layout")
	huma.Register(api, layout, func(ctx context.Context, input *setDriveFolderLayoutInput) (*struct{}, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		err = svc.SetFolderLayout(ctx, principal.WorkspaceID, input.ID, input.Body.Layout, input.ShowHidden,
			func(ctx context.Context, q *sqlcgen.Queries) error {
				return accounts.AuthorizeMutation(ctx, q, principal, false, false)
			})
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return nil, nil
	})
}
