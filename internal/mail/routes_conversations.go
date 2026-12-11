package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/tumbleweedlabs/outpost/internal/pagination"

	"github.com/danielgtaylor/huma/v2"
)

const mailConversationsPath = "/api/v1/mail/conversations"

type listMailConversationsInput struct {
	AccountID string `query:"account_id" maxLength:"64" required:"false" doc:"Optional Mail Account identifier (mac_...)."`
	FolderID  string `query:"folder_id" maxLength:"64" required:"false" doc:"Optional Mail Folder identifier (mfl_...)."`
	View      string `query:"view" enum:"all_inboxes,flagged,drafts,sent,all_mail,snoozed" required:"false" doc:"Unified view filter when folder_id is omitted (default all_inboxes)."`
	Cursor    string `query:"cursor" maxLength:"256" required:"false" doc:"Opaque keyset pagination cursor from the previous page."`
	Limit     int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum conversations per page (default 50, max 200)."`
}

type listMailConversationsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[MailConversationSummary]
}

type getMailConversationInput struct {
	ID           string `path:"id" doc:"Mail conversation identifier (thr_...)."`
	IncludeTrash bool   `query:"include_trash" required:"false" doc:"Also return messages whose only copies are in Trash or Spam."`
}

type getMailConversationOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailConversation
}

// registerConversationRoutes mounts the conversation list and reader.
func registerConversationRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailConversations",
		http.MethodGet,
		mailConversationsPath,
		"List keyset-paginated mail conversations in a folder or view of the authenticated Workspace",
	), func(ctx context.Context, in *listMailConversationsInput) (*listMailConversationsOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListConversations(ctx, principal.WorkspaceID, ListConversationsParams{
			AccountID: in.AccountID,
			FolderID:  in.FolderID,
			View:      in.View,
			Cursor:    in.Cursor,
			Limit:     in.Limit,
		})
		if err != nil {
			return nil, mapConversationError(ctx, deps, err)
		}
		return &listMailConversationsOutput{CacheControl: privateNoStore, Body: page}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailConversation",
		http.MethodGet,
		mailConversationsPath+"/{id}",
		"Get every non-draft message of a mail conversation once and its linked drafts, newest first",
	), func(ctx context.Context, in *getMailConversationInput) (*getMailConversationOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		conv, err := svc.GetConversation(ctx, principal.WorkspaceID, in.ID, in.IncludeTrash)
		if err != nil {
			return nil, mapConversationError(ctx, deps, err)
		}
		return &getMailConversationOutput{CacheControl: privateNoStore, Body: conv}, nil
	})
}

func mapConversationError(ctx context.Context, deps RouteDeps, err error) error {
	if errors.Is(err, ErrConversationNotFound) {
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	}
	return mapMessageError(ctx, deps, err)
}
