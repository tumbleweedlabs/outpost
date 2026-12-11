package httpapi

import (
	"context"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

const driveTrashPath = "/api/v1/drive/trash"

type listDriveTrashInput struct {
	Under  string `query:"under" maxLength:"4096" doc:"Only items that were inside this Workspace-relative folder, such as Notes."`
	Cursor string `query:"cursor" maxLength:"4096" doc:"Opaque cursor returned by this listing, with the same under."`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
}

type listDriveTrashOutput struct {
	CacheControl string `header:"Cache-Control"`
	LatestSeq    string `header:"X-Outpost-Latest-Seq" doc:"Latest workspace_changes sequence number visible in this Trash listing snapshot."`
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

func registerDriveTrash(api huma.API, deps Dependencies) {
	list := accountOperation("listDriveTrash", http.MethodGet, driveTrashPath, "List recoverable items in the authenticated Workspace", "Drive")
	list.Errors = append(list.Errors, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, list, func(ctx context.Context, input *listDriveTrashInput) (*listDriveTrashOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		listing, err := svc.ListTrash(ctx, principal.WorkspaceID, input.Under, input.Cursor, input.Limit)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &listDriveTrashOutput{
			CacheControl: "private, no-store",
			LatestSeq:    strconv.FormatInt(listing.LatestSeq, 10),
			Body:         listing,
		}, nil
	})

	trash := driveWriteOperation("trashDriveItems", http.MethodPost, driveTrashPath, "Move a Drive selection to Trash")
	trash.Description = "Selected descendants move with their selected ancestor folders. S3 operations return a durable job."
	trash.DefaultStatus = http.StatusNoContent
	trash.Responses = driveMutationResponses[struct{}](api, http.StatusNoContent, "")
	huma.Register(api, trash, func(ctx context.Context, input *trashDriveItemsInput) (*driveMutationOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		outcome, err := svc.Trash(ctx, principal.WorkspaceID, input.Body.ItemIDs)
		return driveMutationResult(ctx, deps, outcome, err, http.StatusNoContent)
	})

	restore := driveWriteOperation("restoreDriveItem", http.MethodPost, driveTrashPath+"/{id}/restore", "Restore a whole item from Drive Trash")
	restore.Responses = driveMutationResponses[drive.RestoreResult](api, http.StatusOK, "RestoreResult")
	huma.Register(api, restore, func(ctx context.Context, input *driveTrashItemInput) (*driveMutationOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		outcome, err := svc.Restore(ctx, principal.WorkspaceID, input.ID)
		return driveMutationResult(ctx, deps, outcome, err, http.StatusOK)
	})

	remove := driveWriteOperation("deleteDriveTrashItem", http.MethodDelete, driveTrashPath+"/{id}", "Permanently delete an item in Drive Trash")
	remove.DefaultStatus = http.StatusNoContent
	remove.Responses = driveMutationResponses[struct{}](api, http.StatusNoContent, "")
	huma.Register(api, remove, func(ctx context.Context, input *driveTrashItemInput) (*driveMutationOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		outcome, err := svc.DeleteTrash(ctx, principal.WorkspaceID, input.ID)
		return driveMutationResult(ctx, deps, outcome, err, http.StatusNoContent)
	})

	empty := driveWriteOperation("emptyDriveTrash", http.MethodDelete, driveTrashPath, "Permanently delete all items in the authenticated Workspace's Drive Trash")
	empty.DefaultStatus = http.StatusNoContent
	empty.Responses = driveMutationResponses[struct{}](api, http.StatusNoContent, "")
	huma.Register(api, empty, func(ctx context.Context, _ *struct{}) (*driveMutationOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		outcome, err := svc.EmptyTrash(ctx, principal.WorkspaceID)
		return driveMutationResult(ctx, deps, outcome, err, http.StatusNoContent)
	})
}
