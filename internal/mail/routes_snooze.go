package mail

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

const (
	mailSnoozesPath      = "/api/v1/mail/snoozes"
	mailSnoozeWakePath   = mailSnoozesPath + "/wake"
	mailSnoozeCountsPath = mailSnoozesPath + "/counts"
)

// MailSnoozeRequest names conversations to snooze and when they come back.
type MailSnoozeRequest struct {
	MessageIDs      []string  `json:"message_ids,omitempty" maxItems:"500" doc:"Messages to snooze (msg_...). Each one's whole conversation wakes together."`
	ConversationIDs []string  `json:"conversation_ids,omitempty" maxItems:"500" doc:"Conversations to snooze (thr_...). Only their messages in folder_id or view move."`
	FolderID        string    `json:"folder_id,omitempty" maxLength:"64" doc:"The folder the User is looking at (mfl_...), which scopes conversation_ids."`
	View            string    `json:"view,omitempty" enum:"all_inboxes,flagged,drafts,sent,all_mail,snoozed" doc:"The unified view the User is looking at when folder_id is empty, which scopes conversation_ids."`
	WakeAt          time.Time `json:"wake_at" doc:"When the conversations come back to the Inbox. Must be in the future. Snoozed mail takes the new time."`
}

// MailUnsnoozeRequest names snoozed mail to bring back now.
type MailUnsnoozeRequest struct {
	MessageIDs      []string `json:"message_ids,omitempty" maxItems:"500" doc:"Snoozed messages (msg_...); each one's conversation comes back."`
	ConversationIDs []string `json:"conversation_ids,omitempty" maxItems:"500" doc:"Snoozed conversations (thr_...)."`
	KeepPosition    bool     `json:"keep_position,omitempty" doc:"Bring the mail back where it was in the list instead of at the top, as when undoing a snooze."`
}

type mailSnoozeInput struct {
	Body MailSnoozeRequest
}

type mailSnoozeOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailSnoozeResult
}

type mailUnsnoozeInput struct {
	Body MailUnsnoozeRequest
}

type mailSnoozeCountsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailSnoozeCounts
}

// registerSnoozeRoutes mounts snooze, wake-now and the Snoozed view's count.
func registerSnoozeRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"snoozeMail",
		http.MethodPost,
		mailSnoozesPath,
		"Snooze mail conversations until a set time, or change when snoozed ones come back",
	), func(ctx context.Context, in *mailSnoozeInput) (*mailSnoozeOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.Snooze(ctx, principal.WorkspaceID, principal.UserID, SnoozeParams{
			MessageIDs:      in.Body.MessageIDs,
			ConversationIDs: in.Body.ConversationIDs,
			FolderID:        in.Body.FolderID,
			View:            in.Body.View,
			WakeAt:          in.Body.WakeAt,
		})
		if err != nil {
			return nil, mapSnoozeError(ctx, deps, err)
		}
		return &mailSnoozeOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"wakeSnoozedMail",
		http.MethodPost,
		mailSnoozeWakePath,
		"Bring snoozed mail conversations back to the Inbox now",
	), func(ctx context.Context, in *mailUnsnoozeInput) (*mailMessageActionOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.Unsnooze(ctx, principal.WorkspaceID, principal.UserID, UnsnoozeParams{
			MessageIDs:      in.Body.MessageIDs,
			ConversationIDs: in.Body.ConversationIDs,
			KeepPosition:    in.Body.KeepPosition,
		})
		if err != nil {
			return nil, mapSnoozeError(ctx, deps, err)
		}
		return &mailMessageActionOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailSnoozeCounts",
		http.MethodGet,
		mailSnoozeCountsPath,
		"Count the snoozed mail the Snoozed view lists",
	), func(ctx context.Context, _ *struct{}) (*mailSnoozeCountsOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		counts, err := svc.SnoozeCounts(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapSnoozeError(ctx, deps, err)
		}
		return &mailSnoozeCountsOutput{CacheControl: privateNoStore, Body: counts}, nil
	})
}

func mapSnoozeError(ctx context.Context, deps RouteDeps, err error) error {
	var createErr *SnoozedFolderCreateError
	switch {
	case errors.Is(err, ErrSnoozeTimePassed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_snooze_time_passed", err.Error())
	case errors.As(err, &createErr):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_snoozed_folder_unavailable", createErr.Error())
	case errors.Is(err, ErrSnoozeServerUnreachable):
		return newProblem(ctx, http.StatusServiceUnavailable, "mail_server_unreachable", ErrSnoozeServerUnreachable.Error())
	default:
		return mapTriageError(ctx, deps, err)
	}
}
