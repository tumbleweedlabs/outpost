package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

// The invitation routes live in httpapi, not internal/mail or internal/calendar,
// because they join Mail messages with Calendar state without creating a direct
// dependency between internal/mail and internal/calendar.
const mailInvitationPath = "/api/v1/mail/messages/{id}/invitation"

// MailInvitationParty is an organizer or attendee shown on the invite card.
type MailInvitationParty struct {
	Name    string `json:"name,omitempty"`
	Address string `json:"address"`
	Status  string `json:"status,omitempty" enum:"accepted,tentative,declined,needs_action" doc:"An attendee's answer. Set on the attendee who sent a reply."`
}

// MailInvitationClash is one busy event that overlaps the invitation.
type MailInvitationClash struct {
	Summary string `json:"summary"`
	Start   string `json:"start"`
	End     string `json:"end"`
	AllDay  bool   `json:"all_day"`
}

// MailInvitationSaved is the copy of the event already in the User's Calendars.
type MailInvitationSaved struct {
	EventID    string `json:"event_id"`
	CalendarID string `json:"calendar_id"`
	Synced     bool   `json:"synced" doc:"The copy is on a synced Calendar, so the provider sends answers and applies updates."`
}

// MailInvitation is what the invite card above a message shows.
type MailInvitation struct {
	Method            string                 `json:"method" enum:"request,cancel,reply"`
	UID               string                 `json:"uid"`
	Summary           string                 `json:"summary"`
	Start             string                 `json:"start" doc:"UTC RFC 3339 instant, or a date for an all-day event."`
	End               string                 `json:"end"`
	AllDay            bool                   `json:"all_day"`
	Location          string                 `json:"location,omitempty"`
	Description       string                 `json:"description,omitempty"`
	URL               string                 `json:"url,omitempty"`
	ConferenceURL     string                 `json:"conference_url,omitempty" doc:"HTTP or HTTPS meeting URL from CONFERENCE or X-GOOGLE-CONFERENCE."`
	RecurrenceSummary string                 `json:"recurrence_summary,omitempty"`
	Occurrence        bool                   `json:"occurrence" doc:"The message is about one occurrence of a recurring event."`
	Organizer         MailInvitationParty    `json:"organizer"`
	Replier           *MailInvitationParty   `json:"replier,omitempty" doc:"For a reply: the attendee who answered."`
	Trusted           bool                   `json:"trusted" doc:"The message comes from the organizer (or, for a reply, from the attendee who answered)."`
	Status            string                 `json:"status" enum:"accepted,tentative,declined,needs_action," doc:"The receiving account's answer, from the saved copy when there is one. Empty when the account is not invited."`
	State             string                 `json:"state" enum:"new,newer,current,outdated" doc:"How this message compares with the saved copy. new: nothing saved yet."`
	Saved             *MailInvitationSaved   `json:"saved,omitempty"`
	Changes           []calendar.FieldChange `json:"changes" doc:"For an update: what differs from the saved copy (remote is this message, local the saved copy)."`
	Clashes           []MailInvitationClash  `json:"clashes"`
	CanReply          bool                   `json:"can_reply"`
	ReplyBlocked      string                 `json:"reply_blocked_reason,omitempty"`
	CanApply          bool                   `json:"can_apply" doc:"The update, cancellation or reply can be applied to the saved copy."`
}

type mailInvitationOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Invitation *MailInvitation `json:"invitation,omitempty" doc:"Absent when the message has no invitation Outpost can read."`
	}
}

func registerMailInvitations(api huma.API, deps Dependencies) {
	get := accountOperation("getMailInvitation", http.MethodGet, mailInvitationPath, "Read the calendar invitation in a message", "Mail")
	get.Errors = []int{400, 401, 403, 404, 500, 503}
	huma.Register(api, get, func(ctx context.Context, in *CalendarPath) (*mailInvitationOutput, error) {
		return readMailInvitation(ctx, deps, in.ID)
	})

	respond := accountOperation("respondToMailInvitation", http.MethodPost, mailInvitationPath+"/response", "Answer the invitation in a message", "Mail")
	respond.Description = "Records the answer on the event. When a synced Calendar has the event and its account is invited, the provider tells the organizer. " +
		"Otherwise the event is saved in calendar_id (or updated where it is already saved) and the reply is emailed to the organizer from the account that received the invitation."
	respond.Errors = []int{400, 401, 403, 404, 409, 422, 500, 503}
	huma.Register(api, respond, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			Status     string `json:"status" enum:"accepted,tentative,declined"`
			CalendarID string `json:"calendar_id,omitempty" maxLength:"64" doc:"The local Calendar to save a new invitation in. Remembered for next time."`
		}
	}) (*mailInvitationOutput, error) {
		return respondToMailInvitation(ctx, deps, in.ID, in.Body.Status, in.Body.CalendarID)
	})

	apply := accountOperation("applyMailInvitation", http.MethodPost, mailInvitationPath+"/apply", "Apply an invitation update, cancellation or reply to the saved event", "Mail")
	apply.Errors = []int{400, 401, 403, 404, 409, 500, 503}
	huma.Register(api, apply, func(ctx context.Context, in *CalendarPath) (*mailInvitationOutput, error) {
		return applyMailInvitation(ctx, deps, in.ID)
	})
}

// invitationMessage reads and parses the invitation in a message. ok is false
// when the message has none Outpost can read.
func invitationMessage(ctx context.Context, deps Dependencies, workspaceID, messageID string) (calendar.EmailInvitationMessage, calendar.Invitation, bool, error) {
	if deps.Mail == nil || deps.Mail() == nil {
		return calendar.EmailInvitationMessage{}, calendar.Invitation{}, false, NewProblem(503, "service_unavailable", "Mail is unavailable.")
	}
	msg, err := deps.Mail().MessageInvitation(ctx, workspaceID, messageID)
	if errors.Is(err, mail.ErrNoInvitation) {
		return calendar.EmailInvitationMessage{}, calendar.Invitation{}, false, nil
	}
	if err != nil {
		return calendar.EmailInvitationMessage{}, calendar.Invitation{}, false, mailInvitationError(ctx, deps, err)
	}
	inv, err := calendar.ParseInvitation(msg.Calendar)
	if err != nil {
		return calendar.EmailInvitationMessage{}, calendar.Invitation{}, false, nil
	}
	return calendar.EmailInvitationMessage{
		AccountID:       msg.AccountID,
		AccountEmail:    msg.AccountEmail,
		AccountCanSend:  msg.AccountCanSend,
		From:            msg.From,
		MessageIDHeader: msg.MessageIDHeader,
		References:      msg.References,
	}, inv, true, nil
}

func mailInvitationError(ctx context.Context, deps Dependencies, err error) error {
	var invErr calendar.InvalidRecipientError
	switch {
	case errors.Is(err, mail.ErrMessageNotFound), errors.Is(err, mail.ErrBlobNotFound), errors.Is(err, mail.ErrAccountNotFound), errors.Is(err, calendar.ErrAccountNotFound):
		return NewProblem(404, "not_found", "Mail message not found.")
	case errors.Is(err, mail.ErrMessageBodyUnavailable):
		return NewProblem(503, "mail_body_unavailable", err.Error())
	case errors.Is(err, mail.ErrSMTPNotConfigured), errors.Is(err, calendar.ErrSMTPNotConfigured):
		return NewProblem(422, "smtp_not_configured", "This account can't send mail, so it can't answer invitations.")
	case errors.Is(err, mail.ErrInvalidCompose):
		return NewProblem(422, "validation_failed", err.Error())
	case errors.As(err, &invErr):
		return NewProblem(422, "validation_failed", invErr.Detail)
	}
	return calendarError(ctx, deps, err)
}

func mailInvitationFromView(v calendar.EmailInvitationView) MailInvitation {
	out := MailInvitation{
		Method:            v.Method,
		UID:               v.UID,
		Summary:           v.Summary,
		Start:             v.Start,
		End:               v.End,
		AllDay:            v.AllDay,
		Location:          v.Location,
		Description:       v.Description,
		URL:               v.URL,
		ConferenceURL:     v.ConferenceURL,
		RecurrenceSummary: v.RecurrenceSummary,
		Occurrence:        v.Occurrence,
		Organizer: MailInvitationParty{
			Name:    v.Organizer.Name,
			Address: v.Organizer.Address,
			Status:  v.Organizer.Status,
		},
		Trusted:      v.Trusted,
		Status:       v.Status,
		State:        v.State,
		Changes:      v.Changes,
		Clashes:      make([]MailInvitationClash, 0, len(v.Clashes)),
		CanReply:     v.CanReply,
		ReplyBlocked: v.ReplyBlocked,
		CanApply:     v.CanApply,
	}
	if v.Replier != nil {
		out.Replier = &MailInvitationParty{
			Name:    v.Replier.Name,
			Address: v.Replier.Address,
			Status:  v.Replier.Status,
		}
	}
	if v.Saved != nil {
		out.Saved = &MailInvitationSaved{
			EventID:    v.Saved.EventID,
			CalendarID: v.Saved.CalendarID,
			Synced:     v.Saved.Synced,
		}
	}
	for _, c := range v.Clashes {
		out.Clashes = append(out.Clashes, MailInvitationClash{
			Summary: c.Summary,
			Start:   c.Start,
			End:     c.End,
			AllDay:  c.AllDay,
		})
	}
	return out
}

func readMailInvitation(ctx context.Context, deps Dependencies, messageID string) (*mailInvitationOutput, error) {
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return nil, err
	}
	out := &mailInvitationOutput{CacheControl: "private, no-store"}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil || !ok {
		return out, err
	}
	view, err := calSvc.ReadEmailInvitation(ctx, p.WorkspaceID, msg, inv)
	if err != nil {
		return nil, calendarError(ctx, deps, err)
	}
	mapped := mailInvitationFromView(view)
	out.Body.Invitation = &mapped
	return out, nil
}

func respondToMailInvitation(ctx context.Context, deps Dependencies, messageID, status, calendarID string) (*mailInvitationOutput, error) {
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return nil, err
	}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil {
		return nil, err
	}
	if !ok || inv.Method != calendar.MethodRequest {
		return nil, NewProblem(409, "not_an_invitation", "This message has no invitation to answer.")
	}
	remember, err := calSvc.RespondToEmailInvitation(ctx, p, msg, inv, status, calendarID)
	if err != nil {
		return nil, mailInvitationError(ctx, deps, err)
	}
	if remember && calendarID != "" && deps.Settings != nil && deps.Settings() != nil {
		// Best effort: the answer is saved even when the choice is not.
		_, _ = deps.Settings().UpdatePreferences(ctx, p, "", settings.PreferencePatch{MailInviteCalendarID: &calendarID}, nil)
	}
	return readMailInvitation(ctx, deps, messageID)
}

func applyMailInvitation(ctx context.Context, deps Dependencies, messageID string) (*mailInvitationOutput, error) {
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return nil, err
	}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, NewProblem(409, "not_an_invitation", "This message has no invitation to apply.")
	}
	if err := calSvc.ApplyEmailInvitation(ctx, p, msg, inv); err != nil {
		return nil, mailInvitationError(ctx, deps, err)
	}
	return readMailInvitation(ctx, deps, messageID)
}
