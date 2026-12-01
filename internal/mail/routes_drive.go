package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

type saveToDriveBody struct {
	FolderID string `json:"folder_id,omitempty" maxLength:"128" doc:"Drive folder to save into. Omit for the top of Drive."`
}

type saveAttachmentToDriveInput struct {
	ID             string `path:"id" doc:"Mail Message identifier (msg_...)."`
	PartID         string `path:"part_id" pattern:"^[1-9][0-9]{0,4}$" doc:"The part_id from the message's attachments list."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key kept for 24 hours."`
	Body           saveToDriveBody
}

type saveAttachmentsToDriveInput struct {
	ID             string `path:"id" doc:"Mail Message identifier (msg_...)."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key kept for 24 hours."`
	Body           saveToDriveBody
}

// SaveToDriveResult lists the Drive files a save created, in attachment order.
type SaveToDriveResult struct {
	Items []drive.Item `json:"items" nullable:"false" doc:"The saved files, in the order of the message's attachments list."`
}

type saveToDriveOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         SaveToDriveResult
}

const saveToDriveDescription = "The decoded bytes are copied from the mail cache into the Workspace's Drive, " +
	"through the same staging, indexing and change feed as an upload. " +
	"A name already in the folder is kept, and the saved file gets a numbered name such as \"report (1).pdf\". " +
	"File names lose any folder and characters Drive refuses. " +
	"When the message body is not stored on the Instance it is downloaded first, without marking the message read. " +
	"Returns 404 when the folder is not a folder of this Workspace. " +
	"With an Idempotency-Key, a retry within 24 hours answers with the files the first request saved instead of saving them again."

// registerDriveSaveRoutes mounts Save to Drive and Save all to Drive for
// the reader's attachment list.
func registerDriveSaveRoutes(deps RouteDeps) {
	rejectRepeatedKey := huma.Middlewares{func(hc huma.Context, next func(huma.Context)) {
		if r, _ := humachi.Unwrap(hc); r != nil && len(r.Header.Values("Idempotency-Key")) > 1 {
			p := newProblem(hc.Context(), http.StatusUnprocessableEntity, "invalid_idempotency_key", ErrInvalidIdempotencyKey.Error())
			_ = huma.WriteErr(deps.AuthedAPI, hc, p.Status, p.Detail, p)
			return
		}
		next(hc)
	}}

	one := mailOperation("saveMailMessagePartToDrive", http.MethodPost, messagePartPath+"/save-to-drive",
		"Save one attachment of a mail message to Drive")
	one.Description = saveToDriveDescription
	one.DefaultStatus = http.StatusCreated
	one.Middlewares = rejectRepeatedKey
	huma.Register(deps.AuthedAPI, one, func(ctx context.Context, in *saveAttachmentToDriveInput) (*saveToDriveOutput, error) {
		return saveToDrive(ctx, deps, in.ID, in.PartID, in.Body.FolderID, in.IdempotencyKey,
			messagePartBasePath(in.ID, in.PartID)+"/save-to-drive")
	})

	all := mailOperation("saveMailMessageAttachmentsToDrive", http.MethodPost, mailMessagesPath+"/{id}/attachments/save-to-drive",
		"Save every attachment of a mail message to Drive")
	all.Description = saveToDriveDescription + " Names that would collide within the message are numbered the same way as Download all. " +
		"A retry after a failure part way through saves only the attachments the first request did not."
	all.DefaultStatus = http.StatusCreated
	all.Middlewares = rejectRepeatedKey
	huma.Register(deps.AuthedAPI, all, func(ctx context.Context, in *saveAttachmentsToDriveInput) (*saveToDriveOutput, error) {
		return saveToDrive(ctx, deps, in.ID, "", in.Body.FolderID, in.IdempotencyKey,
			mailMessagesPath+"/"+in.ID+"/attachments/save-to-drive")
	})
}

func messagePartBasePath(messageID, partID string) string {
	return mailMessagesPath + "/" + messageID + "/parts/" + partID
}

func saveToDrive(ctx context.Context, deps RouteDeps, messageID, partID, folderID, rawKey, path string) (*saveToDriveOutput, error) {
	svc, principal, err := requireMailService(ctx, deps)
	if err != nil {
		return nil, err
	}
	key, ok := parseIdempotencyKey(rawKey)
	if !ok {
		return nil, mapMailError(ctx, deps.Logger, ErrInvalidIdempotencyKey)
	}
	items, err := svc.SaveToDrive(ctx, SaveToDriveRequest{
		WorkspaceID: principal.WorkspaceID, UserID: principal.UserID, MessageID: messageID, PartID: partID,
		FolderID: folderID, IdempotencyKey: key, Path: path,
	})
	if err != nil {
		return nil, mapDriveSaveError(ctx, deps, err)
	}
	return &saveToDriveOutput{CacheControl: privateNoStore, Body: SaveToDriveResult{Items: items}}, nil
}

func mapDriveSaveError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrDriveUnavailable), errors.Is(err, drive.ErrUnavailable):
		return newProblem(ctx, http.StatusServiceUnavailable, "storage_unavailable", "Drive storage is unavailable.")
	case errors.Is(err, drive.ErrIndexing):
		return newProblem(ctx, http.StatusServiceUnavailable, "drive_indexing", "Drive is indexing this Workspace. Try again in a moment.")
	case errors.Is(err, drive.ErrReadOnly):
		return newProblem(ctx, http.StatusForbidden, "storage_read_only", "Drive storage for this Workspace is read-only.")
	case errors.Is(err, drive.ErrPartialMutation):
		if deps.Logger != nil {
			logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "mail: save to Drive partly committed", "error", err.Error())
		}
		return newProblem(ctx, http.StatusInternalServerError, "drive_partial_mutation",
			"Some files were saved. Check the folder before retrying.")
	case errors.Is(err, drive.ErrNotFound), errors.Is(err, drive.ErrUnsafePath):
		return newProblem(ctx, http.StatusNotFound, "not_found", "Drive folder not found.")
	case errors.Is(err, drive.ErrInvalidName):
		return newProblem(ctx, http.StatusUnprocessableEntity, "invalid_name", "Drive cannot use this attachment's file name.")
	}
	return mapAttachmentError(ctx, deps, err)
}
