package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	mailFoldersPath  = "/api/v1/mail/folders"
	mailMessagesPath = "/api/v1/mail/messages"
)

type syncMailAccountInput struct {
	ID string `path:"id" doc:"Mail Account identifier (mac_...)."`
}

type syncMailAccountOutput struct {
	Location     string `header:"Location"`
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		JobID string `json:"job_id" doc:"Durable sync job identifier (job_...)."`
	}
}

type listMailFoldersInput struct {
	AccountID string `query:"account_id" maxLength:"64" required:"false" doc:"Optional Mail Account identifier (mac_...) to filter folders."`
}

type listMailFoldersOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MailFolderResource `json:"items"`
	}
}

type listMailMessagesInput struct {
	AccountID string `query:"account_id" maxLength:"64" required:"false" doc:"Optional Mail Account identifier (mac_...)."`
	FolderID  string `query:"folder_id" maxLength:"64" required:"false" doc:"Optional Mail Folder identifier (mfl_...)."`
	View      string `query:"view" enum:"all_inboxes,flagged,drafts,sent,all_mail,snoozed" required:"false" doc:"Unified view filter when folder_id is omitted (default all_inboxes)."`
	Sort      string `query:"sort" enum:"default,newest" required:"false" doc:"Ordering for the list. default puts pinned mail first in Inbox and All Inboxes; newest sorts strictly by date, ignoring pins."`
	Cursor    string `query:"cursor" maxLength:"256" required:"false" doc:"Opaque keyset pagination cursor from the previous page."`
	Limit     int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum messages per page (default 50, max 200)."`
}

type listMailMessagesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[MailMessageSummary]
}

type getMailMessageInput struct {
	ID string `path:"id" doc:"Mail Message identifier (msg_...)."`
}

type mailMessageDetailOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailMessageDetail
}

type updateMailMessageInput struct {
	ID      string `path:"id" doc:"Mail Message identifier (msg_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional optimistic concurrency ETag."`
	Body    struct {
		IsRead *bool `json:"is_read,omitempty" doc:"Set to true to mark read (\\Seen) or false to mark unread."`
	}
}

type mailMessageSourceOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailMessageSourceResource
}

type getMailCalendarSuggestionInput struct {
	ID       string `path:"id" doc:"Mail Message identifier (msg_...)."`
	Timezone string `query:"timezone" maxLength:"128" required:"false" doc:"Optional viewer IANA timezone (e.g. America/New_York). Falls back to user CalendarTimezone preference, then UTC."`
}

type mailCalendarSuggestionOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailCalendarSuggestionResource
}

func registerMessageRoutes(deps RouteDeps) {
	syncOp := mailOperation(
		"syncMailAccount",
		http.MethodPost,
		mailAccountsPath+"/{id}/sync",
		"Trigger an immediate sync of every folder in a connected Mail Account",
	)
	syncOp.DefaultStatus = http.StatusAccepted
	huma.Register(deps.AuthedAPI, syncOp, func(ctx context.Context, in *syncMailAccountInput) (*syncMailAccountOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		job, err := svc.EnqueueAccountSync(ctx, principal.WorkspaceID, principal.UserID, in.ID)
		if err != nil {
			return nil, mapMessageError(ctx, deps, err)
		}
		out := &syncMailAccountOutput{
			Location:     "/api/v1/jobs/" + job.ID,
			CacheControl: privateNoStore,
		}
		out.Body.JobID = job.ID
		return out, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailFolders",
		http.MethodGet,
		mailFoldersPath,
		"List synced mail folders in the authenticated Workspace",
	), func(ctx context.Context, in *listMailFoldersInput) (*listMailFoldersOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListFolders(ctx, principal.WorkspaceID, in.AccountID)
		if err != nil {
			return nil, mapMessageError(ctx, deps, err)
		}
		out := &listMailFoldersOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailMessages",
		http.MethodGet,
		mailMessagesPath,
		"List keyset-paginated synced mail messages in the authenticated Workspace",
	), func(ctx context.Context, in *listMailMessagesInput) (*listMailMessagesOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListMessages(ctx, principal.WorkspaceID, ListMessagesParams{
			AccountID: in.AccountID,
			FolderID:  in.FolderID,
			View:      in.View,
			Sort:      in.Sort,
			Cursor:    in.Cursor,
			Limit:     in.Limit,
		})
		if err != nil {
			return nil, mapMessageError(ctx, deps, err)
		}
		return &listMailMessagesOutput{
			CacheControl: privateNoStore,
			Body:         page,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailMessage",
		http.MethodGet,
		mailMessagesPath+"/{id}",
		"Get a single synced mail message with plain-text body and metadata",
	), func(ctx context.Context, in *getMailMessageInput) (*mailMessageDetailOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		msg, err := svc.GetMessage(ctx, principal.WorkspaceID, in.ID)
		if err != nil {
			return nil, mapMessageError(ctx, deps, err)
		}
		return &mailMessageDetailOutput{
			ETag:         msg.ETag,
			CacheControl: privateNoStore,
			Body:         msg,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"updateMailMessage",
		http.MethodPatch,
		mailMessagesPath+"/{id}",
		"Update a mail message's read state and write it back to the IMAP server",
	), func(ctx context.Context, in *updateMailMessageInput) (*mailMessageDetailOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		msg, err := svc.UpdateMessage(ctx, principal.WorkspaceID, principal.UserID, in.ID, UpdateMessageParams{
			IsRead:  in.Body.IsRead,
			IfMatch: in.IfMatch,
		})
		if err != nil {
			return nil, mapMessageError(ctx, deps, err)
		}
		return &mailMessageDetailOutput{
			ETag:         msg.ETag,
			CacheControl: privateNoStore,
			Body:         msg,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailMessageSource",
		http.MethodGet,
		mailMessagesPath+"/{id}/source",
		"Get the original RFC 5322 message source and headers",
	), func(ctx context.Context, in *getMailMessageInput) (*mailMessageSourceOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		src, err := svc.GetMessageSource(ctx, principal.WorkspaceID, in.ID)
		if err != nil {
			return nil, mapMessageError(ctx, deps, err)
		}
		return &mailMessageSourceOutput{
			CacheControl: privateNoStore,
			Body:         src,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailCalendarSuggestion",
		http.MethodGet,
		mailMessagesPath+"/{id}/calendar-suggestion",
		"Infer suggested calendar date/time, meeting/body URL, and labeled location from a mail message",
	), func(ctx context.Context, in *getMailCalendarSuggestionInput) (*mailCalendarSuggestionOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		suggestion, err := svc.GetCalendarSuggestion(ctx, principal.WorkspaceID, in.ID, in.Timezone)
		if err != nil {
			return nil, mapMessageError(ctx, deps, err)
		}
		return &mailCalendarSuggestionOutput{
			CacheControl: privateNoStore,
			Body:         suggestion,
		}, nil
	})
}

func mapMessageError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrFolderNotFound), errors.Is(err, ErrMessageNotFound), errors.Is(err, ErrBlobNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrInvalidMessage):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}
