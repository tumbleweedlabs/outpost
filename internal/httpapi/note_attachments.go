package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

type noteAttachmentInput struct {
	ID     string `path:"id" doc:"Shared Drive/Notes item ID of the referring Markdown file."`
	ItemID string `query:"item_id" doc:"Drive file to link. Supply either item_id or target."`
	Target string `query:"target" maxLength:"4096" doc:"Decoded relative Markdown or wiki path, without label, fragment or image width."`
	Syntax string `query:"syntax" enum:"relative,wiki" default:"relative"`
}

type noteAttachmentOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.NoteAttachment
}

func registerNoteAttachments(api huma.API, deps Dependencies) {
	op := accountOperation("resolveNoteAttachment", http.MethodGet, notesBasePath+"/{id}/attachment", "Resolve a Workspace file linked from a Markdown document", "Notes")
	op.Errors = append(op.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, op, func(ctx context.Context, input *noteAttachmentInput) (*noteAttachmentOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		if (input.ItemID == "") == (input.Target == "") {
			p := NewProblem(http.StatusUnprocessableEntity, "invalid_attachment_target", "Supply either a Drive item ID or a link target.")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		attachment, err := svc.ResolveNoteAttachment(ctx, principal.WorkspaceID, input.ID, input.ItemID, input.Target, input.Syntax)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteAttachmentOutput{CacheControl: "private, no-store", Body: attachment}, nil
	})
}
