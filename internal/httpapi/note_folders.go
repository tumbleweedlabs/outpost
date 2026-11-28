package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

type setNotePinnedInput struct {
	ID   string `path:"id" doc:"Shared Drive/Notes item ID."`
	Body struct {
		Pinned bool `json:"pinned"`
	}
}

func registerNoteFolderMutations(api huma.API, deps Dependencies) {
	pin := noteMetadataOperation("setNotePinned", http.MethodPut, notesBasePath+"/{id}/pin", "Set the pin state of a note in the Workspace Notes tree")
	huma.Register(api, pin, func(ctx context.Context, input *setNotePinnedInput) (*struct{}, error) {
		return nil, changeNoteMetadata(ctx, deps, func(s *drive.Service, workspaceID string, authorize noteMetadataAuthorization) error {
			return s.SetNotePinned(ctx, workspaceID, input.ID, input.Body.Pinned, authorize)
		})
	})
}

func noteMetadataOperation(id, method, path, summary string, statuses ...int) huma.Operation {
	op := accountOperation(id, method, path, summary, "Notes")
	op.Errors = append(op.Errors, http.StatusForbidden, http.StatusNotFound, http.StatusServiceUnavailable)
	op.Errors = append(op.Errors, statuses...)
	return op
}

type noteMetadataAuthorization func(context.Context, *sqlcgen.Queries) error

func changeNoteMetadata(ctx context.Context, deps Dependencies, change func(*drive.Service, string, noteMetadataAuthorization) error) error {
	svc, principal, err := driveRequest(ctx, deps)
	if err != nil {
		return err
	}
	accounts, err := availableAuth(deps)
	if err != nil {
		return err
	}
	if err := change(svc, principal.WorkspaceID, func(ctx context.Context, q *sqlcgen.Queries) error {
		return accounts.AuthorizeMutation(ctx, q, principal, false, false)
	}); err != nil {
		return mapNoteError(ctx, deps, err)
	}
	return nil
}
