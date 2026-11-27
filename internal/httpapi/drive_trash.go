package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

const driveTrashPath = "/api/v1/drive/trash"

type listDriveTrashInput struct {
	Cursor string `query:"cursor" maxLength:"4096" doc:"Opaque cursor returned by this listing."`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
}

type listDriveTrashOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.TrashListing
}

type trashDriveItemsInput struct {
	Body struct {
		ItemIDs []string `json:"item_ids" minItems:"1" maxItems:"100" doc:"Drive item IDs in the current Workspace."`
	}
}

type driveTrashItemInput struct {
	ID string `path:"id" doc:"Type-prefixed Drive item ID."`
}

type restoreDriveItemOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.RestoreResult
}

func registerDriveTrash(api huma.API, deps Dependencies) {
	list := accountOperation("listDriveTrash", http.MethodGet, driveTrashPath, "List recoverable items in the authenticated Workspace", "Drive")
	list.Errors = append(list.Errors, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, list, func(ctx context.Context, input *listDriveTrashInput) (*listDriveTrashOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		listing, err := svc.ListTrash(ctx, principal.WorkspaceID, input.Cursor, input.Limit)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &listDriveTrashOutput{CacheControl: "private, no-store", Body: listing}, nil
	})

	trash := driveWriteOperation("trashDriveItems", http.MethodPost, driveTrashPath, "Move a Drive selection to Trash")
	trash.Description = "Validates the entire selection before moving items. Selected descendants move with their selected ancestor folders. If storage interrupts a batch, reload the source and Trash before retrying."
	huma.Register(api, trash, func(ctx context.Context, input *trashDriveItemsInput) (*struct{}, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err == nil {
			err = svc.Trash(ctx, principal.WorkspaceID, input.Body.ItemIDs)
			if err != nil {
				err = mapDriveError(ctx, deps, err)
			}
		}
		return nil, err
	})

	restore := driveWriteOperation("restoreDriveItem", http.MethodPost, driveTrashPath+"/{id}/restore", "Restore a whole item from Drive Trash")
	huma.Register(api, restore, func(ctx context.Context, input *driveTrashItemInput) (*restoreDriveItemOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		result, err := svc.Restore(ctx, principal.WorkspaceID, input.ID)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &restoreDriveItemOutput{CacheControl: "private, no-store", Body: result}, nil
	})

	remove := driveWriteOperation("deleteDriveTrashItem", http.MethodDelete, driveTrashPath+"/{id}", "Permanently delete an item in Drive Trash")
	huma.Register(api, remove, func(ctx context.Context, input *driveTrashItemInput) (*struct{}, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err == nil {
			err = svc.DeleteTrash(ctx, principal.WorkspaceID, input.ID)
			if err != nil {
				err = mapDriveError(ctx, deps, err)
			}
		}
		return nil, err
	})

	empty := driveWriteOperation("emptyDriveTrash", http.MethodDelete, driveTrashPath, "Permanently delete all items in the authenticated Workspace's Drive Trash")
	huma.Register(api, empty, func(ctx context.Context, _ *struct{}) (*struct{}, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err == nil {
			err = svc.EmptyTrash(ctx, principal.WorkspaceID)
			if err != nil {
				err = mapDriveError(ctx, deps, err)
			}
		}
		return nil, err
	})
}
