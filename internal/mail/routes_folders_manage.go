package mail

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
)

// OptionalParentFolderID distinguishes an omitted parent_folder_id field on
// PATCH (keep the folder's current parent) from an explicit null or empty
// string (move to top-level under the account's personal namespace / Inbox) or
// an explicit destination folder ID (mfl_...).
type OptionalParentFolderID struct {
	Set   bool
	Value string
}

func (o *OptionalParentFolderID) UnmarshalJSON(data []byte) error {
	o.Set = true
	if string(data) == "null" {
		o.Value = ""
		return nil
	}
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return err
	}
	o.Value = strings.TrimSpace(s)
	return nil
}

func (OptionalParentFolderID) Schema(_ huma.Registry) *huma.Schema {
	maxLen := 128
	return &huma.Schema{
		Type:        huma.TypeString,
		Nullable:    true,
		MaxLength:   &maxLen,
		Description: "Destination parent folder (mfl_...) in the same Mail Account, or null / empty string to move to top-level under Inbox. Omit to keep the folder's current parent.",
	}
}

type createMailFolderInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key kept for 24 hours. A retry answers with the folder the first request created."`
	Body           struct {
		AccountID      string `json:"account_id" minLength:"1" maxLength:"128" doc:"Mail Account (mac_...) to create the folder in."`
		Name           string `json:"name" minLength:"1" maxLength:"800" doc:"Folder name. It can't contain the server's folder separator, % or *."`
		ParentFolderID string `json:"parent_folder_id,omitempty" maxLength:"128" doc:"Folder (mfl_...) to create it inside. Omit for the top of the account."`
	}
}

type renameMailFolderInput struct {
	ID   string `path:"id" doc:"Mail folder identifier (mfl_...)."`
	Body struct {
		Name           *string                `json:"name,omitempty" maxLength:"800" doc:"New folder name. Omit to keep the folder's current name when moving it."`
		ParentFolderID OptionalParentFolderID `json:"parent_folder_id,omitempty"`
	}
}

type deleteMailFolderInput struct {
	ID string `path:"id" doc:"Mail folder identifier (mfl_...)."`
}

type emptyMailFolderInput struct {
	ID string `path:"id" doc:"Mail folder identifier (mfl_...). Must hold the drafts, trash or spam role."`
}

type mailFolderCreateOutput struct {
	Location     string `header:"Location"`
	CacheControl string `header:"Cache-Control"`
	Body         MailFolderResource
}

type mailFolderOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailFolderResource
}

type emptyMailFolderOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         EmptyMailFolderResult
}

// registerFolderManageRoutes mounts creating, renaming and deleting folders
// on the mail server.
func registerFolderManageRoutes(deps RouteDeps) {
	create := mailOperation("createMailFolder", http.MethodPost, mailFoldersPath,
		"Create a folder on the mail server")
	create.Description = "Creates the folder on the server, subscribes to it, and records it. " +
		"Returns 409 folder_exists when the account already has a folder by that name, " +
		"and 409 mail_account_reconnect_required when the account must be reconnected first. " +
		"With an Idempotency-Key, a retry within 24 hours answers with the folder the first request created."
	create.DefaultStatus = http.StatusCreated
	create.Middlewares = huma.Middlewares{func(hc huma.Context, next func(huma.Context)) {
		if r, _ := humachi.Unwrap(hc); r != nil && len(r.Header.Values("Idempotency-Key")) > 1 {
			p := newProblem(hc.Context(), http.StatusUnprocessableEntity, "invalid_idempotency_key", ErrInvalidIdempotencyKey.Error())
			_ = huma.WriteErr(deps.AuthedAPI, hc, p.Status, p.Detail, p)
			return
		}
		next(hc)
	}}
	huma.Register(deps.AuthedAPI, create, func(ctx context.Context, in *createMailFolderInput) (*mailFolderCreateOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		f, err := svc.CreateFolder(ctx, principal.WorkspaceID, principal.UserID, CreateFolderParams{
			AccountID:      in.Body.AccountID,
			Name:           in.Body.Name,
			ParentFolderID: in.Body.ParentFolderID,
			Method:         http.MethodPost,
			Path:           mailFoldersPath,
			IdempotencyKey: in.IdempotencyKey,
		})
		if err != nil {
			return nil, mapFolderManageError(ctx, deps, err)
		}
		return &mailFolderCreateOutput{Location: mailFoldersPath + "/" + f.ID, CacheControl: privateNoStore, Body: f}, nil
	})

	rename := mailOperation("renameMailFolder", http.MethodPatch, mailFoldersPath+"/{id}",
		"Rename or move a folder on the mail server")
	rename.Description = "Renames a custom folder in place, moves it under another custom folder or back to top-level (Inbox), or both; " +
		"folders inside it move with it, and its messages and IDs stay. " +
		"Inbox and folders holding a role (Sent, Drafts, Archive, Trash, Spam, Snoozed) cannot be moved or renamed (409 folder_protected), " +
		"and non-Inbox built-in role folders cannot be used as move destinations."
	huma.Register(deps.AuthedAPI, rename, func(ctx context.Context, in *renameMailFolderInput) (*mailFolderOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		var p UpdateFolderParams
		if in.Body.Name != nil {
			p.Name = *in.Body.Name
			p.NameSet = true
		}
		if in.Body.ParentFolderID.Set {
			p.ParentFolderID = in.Body.ParentFolderID.Value
			p.ParentFolderSet = true
		}
		f, err := svc.UpdateFolder(ctx, principal.WorkspaceID, principal.UserID, in.ID, p)
		if err != nil {
			return nil, mapFolderManageError(ctx, deps, err)
		}
		return &mailFolderOutput{CacheControl: privateNoStore, Body: f}, nil
	})

	del := mailOperation("deleteMailFolder", http.MethodDelete, mailFoldersPath+"/{id}",
		"Delete an empty folder from the mail server")
	del.Description = "Deletes only an empty folder with no folders inside it, so no mail is ever deleted with it. " +
		"A folder that still holds mail answers 409 folder_not_empty with the message count; " +
		"one with folders inside answers 409 folder_has_children. " +
		"Inbox and the folders holding a role answer 409 folder_protected."
	del.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, del, func(ctx context.Context, in *deleteMailFolderInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteFolder(ctx, principal.WorkspaceID, principal.UserID, in.ID); err != nil {
			return nil, mapFolderManageError(ctx, deps, err)
		}
		return nil, nil
	})

	empty := mailOperation("emptyMailFolder", http.MethodPost, mailFoldersPath+"/{id}/empty",
		"Permanently delete every message or draft in a Drafts, Trash or Spam folder")
	empty.Description = "Snapshots the messages currently in a Drafts, Trash or Spam folder, removes them locally, " +
		"and permanently deletes that snapshot on the mail server in the background so mail arriving later stays. " +
		"Empty Drafts discards both local Outpost drafts on that account and unowned remote synced drafts while leaving unsent Outbox copies untouched. " +
		"Empty Spam deletes permanently and never moves mail to Trash. " +
		"For POP3 accounts, follows delete_on_empty_trash for both Trash and Spam and keeps downloaded message IDs " +
		"so deleted mail never downloads again. Folders without the drafts, trash or spam role answer 422 folder_cannot_empty; " +
		"folders with messages still moving in answer 409 mail_message_moving."
	huma.Register(deps.AuthedAPI, empty, func(ctx context.Context, in *emptyMailFolderInput) (*emptyMailFolderOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.EmptyFolder(ctx, principal.WorkspaceID, principal.UserID, in.ID)
		if err != nil {
			return nil, mapFolderManageError(ctx, deps, err)
		}
		return &emptyMailFolderOutput{CacheControl: privateNoStore, Body: res}, nil
	})
}

func mapFolderManageError(ctx context.Context, deps RouteDeps, err error) error {
	var notEmpty *FolderNotEmptyError
	var refused *FolderServerError
	switch {
	case errors.Is(err, ErrInvalidFolderName), errors.Is(err, ErrInvalidFolderUpdate), errors.Is(err, ErrFolderMoveCycle):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, ErrFolderProtected):
		return newProblem(ctx, http.StatusConflict, "folder_protected", err.Error())
	case errors.Is(err, ErrFolderExists):
		return newProblem(ctx, http.StatusConflict, "folder_exists", err.Error())
	case errors.Is(err, ErrFolderHasChildren):
		return newProblem(ctx, http.StatusConflict, "folder_has_children", err.Error())
	case errors.Is(err, ErrFolderCannotEmpty):
		return newProblem(ctx, http.StatusUnprocessableEntity, "folder_cannot_empty", err.Error())
	case errors.Is(err, ErrFolderMessagesMoving), errors.Is(err, ErrMessageMoving):
		return newProblem(ctx, http.StatusConflict, "mail_message_moving", err.Error())
	case errors.As(err, &notEmpty):
		return newProblem(ctx, http.StatusConflict, "folder_not_empty", err.Error())
	case errors.Is(err, ErrMailAccountNeedsReconnect):
		return newProblem(ctx, http.StatusConflict, "mail_account_reconnect_required", err.Error())
	case errors.As(err, &refused):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_server_refused", err.Error())
	}
	return mapMessageError(ctx, deps, err)
}
