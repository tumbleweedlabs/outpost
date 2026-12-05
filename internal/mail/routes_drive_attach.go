package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

type attachDriveItemInput struct {
	ID   string `path:"id" doc:"Draft identifier (drf_...)."`
	Body struct {
		ItemID string `json:"item_id" minLength:"1" maxLength:"128" doc:"Drive file identifier (itm_...) in the authenticated Workspace."`
	}
}

type attachDriveItemOutput struct {
	Location     string `header:"Location"`
	CacheControl string `header:"Cache-Control"`
	Body         MailDraftAttachment
}

// registerDriveAttachRoutes mounts server-side Attach from Drive onto a draft.
func registerDriveAttachRoutes(deps RouteDeps) {
	op := mailOperation(
		"attachDriveItemToMailDraft",
		http.MethodPost,
		draftAttachFromDrivePath,
		"Copy a Drive file onto a draft as an attachment",
	)
	op.Description = "Copies a visible Drive file from the authenticated Workspace into the draft's attachment store on the server. " +
		"The stored bytes are a snapshot; later edits or deletes in Drive do not change the draft. " +
		"The file is staged until a draft save lists its id in attachments, and counts toward the draft's attachment count and size limits. " +
		"Returns 413 payload_too_large when the file exceeds the per-file attachment limit or 422 message_too_large when adding it would " +
		"exceed the account's mail server limit, with share_link_available indicating whether the caller can offer a Share Link instead."
	op.DefaultStatus = http.StatusCreated
	op.Errors = append(op.Errors, http.StatusRequestEntityTooLarge)
	huma.Register(deps.AuthedAPI, op, func(ctx context.Context, in *attachDriveItemInput) (*attachDriveItemOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		att, err := svc.AttachFromDrive(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.Body.ItemID)
		if err != nil {
			return nil, mapDriveAttachError(ctx, deps, err)
		}
		return &attachDriveItemOutput{
			Location:     att.ContentURL,
			CacheControl: privateNoStore,
			Body:         att,
		}, nil
	})
}

func mapDriveAttachError(ctx context.Context, deps RouteDeps, err error) error {
	var tooLarge *DriveAttachmentTooLargeError
	if errors.As(err, &tooLarge) {
		status := http.StatusUnprocessableEntity
		code := "message_too_large"
		if errors.Is(tooLarge.Err, ErrAttachmentTooLarge) {
			status = http.StatusRequestEntityTooLarge
			code = "payload_too_large"
		}
		return newProblem(ctx, status, code, tooLarge.Error()).
			WithExtension("file_size_bytes", tooLarge.FileSizeBytes).
			WithExtension("limit_bytes", tooLarge.LimitBytes).
			WithExtension("share_link_available", tooLarge.ShareLinkAvailable)
	}
	switch {
	case errors.Is(err, ErrDriveUnavailable), errors.Is(err, drive.ErrUnavailable):
		return newProblem(ctx, http.StatusServiceUnavailable, "storage_unavailable", "Drive storage is unavailable.")
	case errors.Is(err, drive.ErrIndexing):
		return newProblem(ctx, http.StatusServiceUnavailable, "drive_indexing", "Drive is indexing this Workspace. Try again in a moment.")
	case errors.Is(err, drive.ErrContentChanged):
		return newProblem(ctx, http.StatusConflict, "content_changed", "The file changed while it was being attached. Try again.")
	case errors.Is(err, drive.ErrNotFound), errors.Is(err, drive.ErrUnsafePath):
		return newProblem(ctx, http.StatusNotFound, "not_found", "Drive file not found.")
	case errors.Is(err, ErrDriveItemNotFile):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	}
	return mapComposeError(ctx, deps, err)
}
