package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// The invitation routes live in httpapi, not internal/mail, because answering
// writes Calendar events through the Calendar write path here, and mail cannot
// import httpapi.
const mailInvitationPath = "/api/v1/mail/messages/{id}/invitation"

const maxInvitationClashes = 5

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
	// cancelled is set when a cancellation applied from email deleted the
	// event after this invitation was sent.
	cancelled bool
	// organizes is set when the event's organizer address is one the
	// receiving Mail Account sends as, so a reply to it may be applied.
	organizes bool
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
func invitationMessage(ctx context.Context, deps Dependencies, workspaceID, messageID string) (mail.MessageInvitation, calendar.Invitation, bool, error) {
	if deps.Mail == nil || deps.Mail() == nil {
		return mail.MessageInvitation{}, calendar.Invitation{}, false, NewProblem(503, "service_unavailable", "Mail is unavailable.")
	}
	msg, err := deps.Mail().MessageInvitation(ctx, workspaceID, messageID)
	if errors.Is(err, mail.ErrNoInvitation) {
		return msg, calendar.Invitation{}, false, nil
	}
	if err != nil {
		return msg, calendar.Invitation{}, false, mailInvitationError(ctx, deps, err)
	}
	inv, err := calendar.ParseInvitation(msg.Calendar)
	if err != nil {
		return msg, calendar.Invitation{}, false, nil
	}
	return msg, inv, true, nil
}

func mailInvitationError(ctx context.Context, deps Dependencies, err error) error {
	switch {
	case errors.Is(err, mail.ErrMessageNotFound), errors.Is(err, mail.ErrBlobNotFound), errors.Is(err, mail.ErrAccountNotFound):
		return NewProblem(404, "not_found", "Mail message not found.")
	case errors.Is(err, mail.ErrMessageBodyUnavailable):
		return NewProblem(503, "mail_body_unavailable", err.Error())
	case errors.Is(err, mail.ErrSMTPNotConfigured):
		return NewProblem(422, "smtp_not_configured", "This account can't send mail, so it can't answer invitations.")
	case errors.Is(err, mail.ErrInvalidCompose):
		return NewProblem(422, "validation_failed", err.Error())
	}
	return calendarError(ctx, deps, err)
}

func readMailInvitation(ctx context.Context, deps Dependencies, messageID string) (*mailInvitationOutput, error) {
	store, p, err := calendarStore(ctx, deps)
	if err != nil {
		return nil, err
	}
	out := &mailInvitationOutput{CacheControl: "private, no-store"}
	msg, inv, ok, err := invitationMessage(ctx, deps, p.WorkspaceID, messageID)
	if err != nil || !ok {
		return out, err
	}
	err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		view, err := invitationView(ctx, q, p.WorkspaceID, msg, inv)
		out.Body.Invitation = &view
		return err
	})
	if err != nil {
		return nil, calendarError(ctx, deps, err)
	}
	return out, nil
}

// invitationCopy is one saved event with the invitation's UID.
type invitationCopy struct {
	row      sqlcgen.CalendarEvent
	calendar sqlcgen.Calendar
	// address is the attendee address that answers for this copy: the synced
	// account's address, or the address a local copy was invited as.
	address string
	synced  bool
	// invited is set when a local copy was saved from an email invitation.
	invited *sqlcgen.GetCalendarEventInvitationRow
}

// invitationCopies finds the saved copies of an invitation's event. synced is
// the copy on a writable synced Calendar whose account is invited, and local
// the copy on a writable local Calendar. Either may be nil.
//
// The account that received the message answers. A synced copy answers for it
// when its account has the same address, or when the receiving address isn't
// on the guest list (the invitation came to an alias). When the receiving
// address is a different guest, a synced copy belongs to someone else and is
// not used. A local copy always answers as the receiving address.
func invitationCopies(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv calendar.Invitation, accountEmail string) (synced, local *invitationCopy, err error) {
	rows, err := q.ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{WorkspaceID: workspaceID, Uid: inv.UID})
	if err != nil {
		return nil, nil, err
	}
	_, receiverInvited := inv.Attendee(accountEmail)
	var other *invitationCopy
	for _, row := range rows {
		cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: row.CalendarID})
		if err != nil {
			return nil, nil, err
		}
		if cal.ReadOnly {
			continue
		}
		address, err := calendarAccountAddress(ctx, q, workspaceID, row.CalendarID)
		if err != nil {
			return nil, nil, err
		}
		if address != "" {
			if calendar.Participation(row.Ical, address) == "" {
				continue
			}
			c := &invitationCopy{row: row, calendar: cal, address: address, synced: true}
			if sameAddress(address, accountEmail) {
				if synced == nil {
					synced = c
				}
			} else if other == nil {
				other = c
			}
			continue
		}
		if cal.SyncConnectionID.Valid {
			continue
		}
		c := &invitationCopy{row: row, calendar: cal, address: accountEmail}
		invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{WorkspaceID: workspaceID, EventID: row.ID})
		if err == nil {
			c.invited = &invited
		} else if !errors.Is(err, sql.ErrNoRows) {
			return nil, nil, err
		}
		// Prefer the copy saved from an email invitation.
		if local == nil || (local.invited == nil && c.invited != nil) {
			local = c
		}
	}
	if synced == nil && !receiverInvited {
		synced = other
	}
	return synced, local, nil
}

// cancelledInvitation reports whether a cancellation applied from email
// deleted the event after this invitation was sent.
func cancelledInvitation(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv calendar.Invitation) (bool, error) {
	row, err := q.GetCalendarInvitationCancellation(ctx, sqlcgen.GetCalendarInvitationCancellationParams{WorkspaceID: workspaceID, Uid: inv.UID})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !sameAddress(row.OrganizerAddress, inv.Organizer.Address) {
		return false, nil
	}
	stamp, _ := time.Parse(time.RFC3339, row.Stamp)
	newer := int64(inv.Sequence) > row.Sequence || (int64(inv.Sequence) == row.Sequence && inv.Stamp.After(stamp))
	return !newer, nil
}

// rememberCancellation records a cancellation that deleted the event.
func rememberCancellation(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspaceID string, inv calendar.Invitation) error {
	return q.UpsertCalendarInvitationCancellation(ctx, sqlcgen.UpsertCalendarInvitationCancellationParams{
		WorkspaceID: workspaceID, Uid: inv.UID, OrganizerAddress: inv.Organizer.Address,
		Sequence: int64(inv.Sequence), Stamp: inv.Stamp.UTC().Format(time.RFC3339), Now: db.FormatTime(deps.Clock.Now()),
	})
}

func sameAddress(a, b string) bool {
	return a != "" && b != "" && calendar.AttendeeKey(strings.TrimSpace(a)) == calendar.AttendeeKey(strings.TrimSpace(b))
}

func invitationView(ctx context.Context, q *sqlcgen.Queries, workspaceID string, msg mail.MessageInvitation, inv calendar.Invitation) (MailInvitation, error) {
	view := MailInvitation{
		Method: inv.Method, UID: inv.UID, Summary: inv.Event.Summary, Start: inv.Event.Start, End: inv.Event.End,
		AllDay: len(inv.Event.Start) == len(time.DateOnly), Location: inv.Event.Location,
		Description: inv.Event.Description, URL: inv.Event.URL, ConferenceURL: inv.Event.ConferenceURL,
		RecurrenceSummary: inv.Event.RecurrenceSummary, Occurrence: inv.RecurrenceID != "",
		Organizer: MailInvitationParty{Name: inv.Organizer.Name, Address: inv.Organizer.Address},
		State:     "new", Changes: []calendar.FieldChange{}, Clashes: []MailInvitationClash{},
	}
	view.Trusted = sameAddress(msg.From, inv.Organizer.Address)
	if inv.Method == calendar.MethodReply && len(inv.Attendees) == 1 {
		replier := inv.Attendees[0]
		view.Replier = &MailInvitationParty{Name: replier.Name, Address: replier.Address, Status: replier.Status}
		view.Trusted = sameAddress(msg.From, replier.Address)
	}
	synced, local, err := invitationCopies(ctx, q, workspaceID, inv, msg.AccountEmail)
	if err != nil {
		return view, err
	}
	if synced == nil && local == nil && inv.Method == calendar.MethodRequest {
		if view.cancelled, err = cancelledInvitation(ctx, q, workspaceID, inv); err != nil {
			return view, err
		}
		if view.cancelled {
			view.State = "outdated"
		}
	}
	saved := local
	if synced != nil {
		saved = synced
	}
	if attendee, ok := inv.Attendee(msg.AccountEmail); ok {
		view.Status = attendee.Status
	}
	if saved != nil {
		view.Saved = &MailInvitationSaved{EventID: saved.row.ID, CalendarID: saved.row.CalendarID, Synced: saved.synced}
		if status := calendar.Participation(saved.row.Ical, saved.address); status != "" {
			view.Status = status
		}
		switch calendar.CompareInvitation(saved.row.Ical, inv) {
		case calendar.InvitationNewer:
			view.State = "newer"
		case calendar.InvitationSame:
			view.State = "current"
		default:
			view.State = "outdated"
		}
		if inv.Method == calendar.MethodRequest && view.State == "newer" && inv.Stored != "" {
			view.Changes = calendar.ChangedFields(inv.Stored, saved.row.Ical)
		}
	}
	if inv.Method == calendar.MethodRequest && inv.Event.Availability != "free" {
		view.Clashes, err = invitationClashes(ctx, q, workspaceID, inv)
		if err != nil {
			return view, err
		}
	}
	if inv.Method == calendar.MethodReply && local != nil {
		if view.organizes, err = accountSendsAs(ctx, q, workspaceID, msg, inv.Organizer.Address); err != nil {
			return view, err
		}
	}
	view.CanReply, view.ReplyBlocked = canReply(view, inv, msg, synced, local)
	view.CanApply = canApply(view, inv, msg, local)
	return view, nil
}

func canReply(view MailInvitation, inv calendar.Invitation, msg mail.MessageInvitation, synced, local *invitationCopy) (bool, string) {
	switch {
	case inv.Method != calendar.MethodRequest:
		return false, ""
	case inv.RecurrenceID != "":
		// Respond and BuildReply answer the whole series.
		return false, "This message is about one occurrence of a repeating event. Answering a single occurrence isn't supported yet."
	case synced != nil:
		return true, ""
	case view.cancelled:
		return false, "The organizer cancelled this event."
	case view.State == "outdated":
		return false, "A newer version of this invitation is in your Calendar. Answer it there."
	case local == nil && inv.Stored == "":
		return false, "This message changes one occurrence of an event that isn't in your Calendar."
	}
	if local != nil {
		saved, err := calendar.SavedInvitation(local.row.Ical)
		if err != nil || !sameAddress(saved.Organizer.Address, inv.Organizer.Address) {
			return false, "This invitation's organizer doesn't match the event in your Calendar."
		}
	}
	if _, ok := inv.Attendee(msg.AccountEmail); !ok {
		return false, "You can't answer from here: " + msg.AccountEmail + " isn't on this invitation's guest list."
	}
	if !msg.AccountCanSend {
		return false, "Set up sending for " + msg.AccountEmail + " in Mail settings to answer invitations."
	}
	return true, ""
}

// canApply reports whether an update, cancellation or reply may change the
// saved local copy: it must come from the organizer (or the replying
// attendee) and be newer than the copy. A synced copy is updated by its
// provider.
func canApply(view MailInvitation, inv calendar.Invitation, msg mail.MessageInvitation, local *invitationCopy) bool {
	if local == nil || view.Saved == nil || view.Saved.Synced || !view.Trusted {
		return false
	}
	saved, err := calendar.SavedInvitation(local.row.Ical)
	if err != nil || !sameAddress(saved.Organizer.Address, inv.Organizer.Address) {
		return false
	}
	switch inv.Method {
	case calendar.MethodReply:
		if view.Replier == nil || inv.RecurrenceID != "" || !view.organizes {
			return false
		}
		// A newer reply with the answer already shown is still taken, so an
		// older answer that arrives after it can't win.
		_, ok := saved.Attendee(view.Replier.Address)
		return ok && calendar.ReplyIsNewer(local.row.Ical, inv)
	default:
		return view.State == "newer"
	}
}

// accountSendsAs reports whether address is the receiving Mail Account's own
// address or one of its Sending Identities: an invitation sent from an
// identity gets its replies at that identity's address.
func accountSendsAs(ctx context.Context, q *sqlcgen.Queries, workspaceID string, msg mail.MessageInvitation, address string) (bool, error) {
	if sameAddress(msg.AccountEmail, address) {
		return true, nil
	}
	identities, err := q.ListMailIdentitiesForAccount(ctx, sqlcgen.ListMailIdentitiesForAccountParams{
		WorkspaceID: workspaceID, MailAccountID: msg.AccountID,
	})
	if err != nil {
		return false, err
	}
	for _, identity := range identities {
		if sameAddress(identity.Email, address) {
			return true, nil
		}
	}
	return false, nil
}

// invitationClashes lists busy timed events that overlap the invitation's
// first occurrence. All-day invitations are not checked.
func invitationClashes(ctx context.Context, q *sqlcgen.Queries, workspaceID string, inv calendar.Invitation) ([]MailInvitationClash, error) {
	clashes := []MailInvitationClash{}
	start, err1 := time.Parse(time.RFC3339, inv.Event.Start)
	end, err2 := time.Parse(time.RFC3339, inv.Event.End)
	if err1 != nil || err2 != nil || !end.After(start) {
		return clashes, nil
	}
	window, err := calendar.NewOccurrenceWindow(start.AddDate(0, 0, -1).Format(time.DateOnly), end.AddDate(0, 0, 2).Format(time.DateOnly), "UTC")
	if err != nil {
		return clashes, nil
	}
	after := ""
	for page := 0; page < 20; page++ {
		rows, err := q.ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
			WorkspaceID: workspaceID, AfterID: after,
			LatestStart: window.End.AddDate(0, 0, 2).Format(time.DateOnly),
			EarliestEnd: window.Start.AddDate(0, 0, -2).Format(time.DateOnly),
			PageSize:    200,
		})
		if err != nil {
			return clashes, err
		}
		for _, row := range rows {
			after = row.ID
			if row.Uid == inv.UID {
				continue
			}
			expansion, err := calendar.ExpandOccurrences(ctx, row.Ical, window)
			if err != nil {
				if ctx.Err() != nil {
					return clashes, ctx.Err()
				}
				continue
			}
			for _, o := range expansion.Occurrences {
				if o.Availability == "free" {
					continue
				}
				oStart, err1 := time.Parse(time.RFC3339, o.Start)
				oEnd, err2 := time.Parse(time.RFC3339, o.End)
				if err1 != nil || err2 != nil || !oStart.Before(end) || !oEnd.After(start) {
					continue
				}
				clashes = append(clashes, MailInvitationClash{Summary: o.Summary, Start: o.Start, End: o.End})
				if len(clashes) == maxInvitationClashes {
					return clashes, nil
				}
			}
		}
		if len(rows) < 200 {
			break
		}
	}
	return clashes, nil
}

func respondToMailInvitation(ctx context.Context, deps Dependencies, messageID, status, calendarID string) (*mailInvitationOutput, error) {
	_, p, err := calendarStore(ctx, deps)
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
	remember := false
	_, err = calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (struct{}, error) {
		synced, local, err := invitationCopies(ctx, q, workspace, inv, msg.AccountEmail)
		if err != nil {
			return struct{}{}, err
		}
		if inv.RecurrenceID != "" {
			allowed, reason := canReply(MailInvitation{}, inv, msg, synced, local)
			if !allowed {
				return struct{}{}, NewProblem(409, "cannot_reply", reason)
			}
		}
		if synced != nil {
			// The provider tells the organizer.
			if calendar.Participation(synced.row.Ical, synced.address) == status {
				return struct{}{}, nil
			}
			payload, err := calendar.Respond(synced.row.Ical, synced.address, status)
			if err != nil {
				return struct{}{}, calendarFieldsError(err)
			}
			_, err = replaceCalendarEventTx(ctx, deps, q, synced.row, synced.row.CalendarID, payload)
			return struct{}{}, err
		}
		view := MailInvitation{State: "new"}
		if local != nil {
			view.State = map[calendar.InvitationOrder]string{
				calendar.InvitationNewer: "newer", calendar.InvitationSame: "current", calendar.InvitationOlder: "outdated",
			}[calendar.CompareInvitation(local.row.Ical, inv)]
		} else if view.cancelled, err = cancelledInvitation(ctx, q, workspace, inv); err != nil {
			return struct{}{}, err
		}
		if allowed, reason := canReply(view, inv, msg, nil, local); !allowed {
			return struct{}{}, NewProblem(409, "cannot_reply", reason)
		}
		var row sqlcgen.CalendarEvent
		var address string
		if local != nil {
			row, address = local.row, local.address
			if view.State == "newer" && sameAddress(msg.From, inv.Organizer.Address) {
				// Answering a newer invitation from the organizer saves it first.
				applied, deleted, err := calendar.ApplyInvitation(row.Ical, inv)
				if err != nil {
					return struct{}{}, calendarFieldsError(err)
				}
				if !deleted {
					if row, err = replaceCalendarEventTx(ctx, deps, q, row, row.CalendarID, applied); err != nil {
						return struct{}{}, err
					}
				}
			}
		} else {
			cal, err := invitationCalendar(ctx, q, workspace, calendarID)
			if err != nil {
				return struct{}{}, err
			}
			payload, err := calendar.Inspect(inv.Stored)
			if err != nil {
				return struct{}{}, calendarFieldsError(err)
			}
			eventID, err := id.New(id.PrefixEvent)
			if err != nil {
				return struct{}{}, err
			}
			if row, err = createCalendarEventTx(ctx, deps, q, workspace, cal.ID, eventID, "", payload); err != nil {
				return struct{}{}, err
			}
			address = msg.AccountEmail
			if calendarID != "" {
				prefs, err := invitationCalendarPreferences(ctx, q, workspace)
				if err != nil {
					return struct{}{}, err
				}
				// Don't overwrite the "last picked" fallback when answering into the Default Calendar.
				remember = calendarID != prefs.CalendarDefaultID
			}
		}
		if err := rememberInvitation(ctx, deps, q, row, msg, address); err != nil {
			return struct{}{}, err
		}
		if calendar.Participation(row.Ical, address) == status {
			return struct{}{}, nil
		}
		_, err = answerLocalInvitationTx(ctx, deps, q, p.UserID, row, msg.AccountID, address, status, msg.MessageIDHeader, msg.References)
		return struct{}{}, err
	})
	if err != nil {
		return nil, mailInvitationError(ctx, deps, err)
	}
	if remember && calendarID != "" && deps.Auth != nil && deps.Auth() != nil {
		// Best effort: the answer is saved even when the choice is not.
		_, _ = deps.Auth().UpdatePreferences(ctx, p, "", auth.PreferencePatch{MailInviteCalendarID: &calendarID}, nil)
	}
	return readMailInvitation(ctx, deps, messageID)
}

type invitationCalendarPrefs struct {
	CalendarDefaultID    string `json:"calendar_default_id"`
	MailInviteCalendarID string `json:"mail_invite_calendar_id"`
}

func invitationCalendarPreferences(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (invitationCalendarPrefs, error) {
	row, err := q.GetPreferences(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return invitationCalendarPrefs{}, nil
	}
	if err != nil {
		return invitationCalendarPrefs{}, err
	}
	var prefs invitationCalendarPrefs
	_ = json.Unmarshal([]byte(row.Document), &prefs)
	return prefs, nil
}

// invitationCalendar is the local, writable Calendar a new invitation is saved
// in: the one asked for, or (when omitted) the Default Calendar when it is
// writable and local, falling back to the one chosen last time.
func invitationCalendar(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string) (sqlcgen.Calendar, error) {
	if calendarID != "" {
		if _, err := id.Parse(id.PrefixCalendar, calendarID); err != nil {
			return sqlcgen.Calendar{}, NewProblem(422, "calendar_required", "Choose a Calendar to save this invitation in.")
		}
		cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: calendarID})
		if errors.Is(err, sql.ErrNoRows) {
			return cal, NewProblem(422, "calendar_required", "Choose a Calendar to save this invitation in.")
		}
		if err != nil {
			return cal, err
		}
		if cal.ReadOnly || cal.SyncConnectionID.Valid {
			return cal, NewProblem(422, "local_calendar_required", "Save email invitations in a Calendar that isn't synced or read-only.")
		}
		return cal, nil
	}
	prefs, err := invitationCalendarPreferences(ctx, q, workspaceID)
	if err != nil {
		return sqlcgen.Calendar{}, err
	}
	for _, candidate := range []string{prefs.CalendarDefaultID, prefs.MailInviteCalendarID} {
		cal, ok, err := tryInvitationCalendar(ctx, q, workspaceID, candidate)
		if err != nil {
			return sqlcgen.Calendar{}, err
		}
		if ok {
			return cal, nil
		}
	}
	return sqlcgen.Calendar{}, NewProblem(422, "calendar_required", "Choose a Calendar to save this invitation in.")
}

func tryInvitationCalendar(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string) (sqlcgen.Calendar, bool, error) {
	if calendarID == "" {
		return sqlcgen.Calendar{}, false, nil
	}
	if _, err := id.Parse(id.PrefixCalendar, calendarID); err != nil {
		return sqlcgen.Calendar{}, false, nil
	}
	cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: calendarID})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.Calendar{}, false, nil
	}
	if err != nil {
		return sqlcgen.Calendar{}, false, err
	}
	if cal.ReadOnly || cal.SyncConnectionID.Valid {
		return sqlcgen.Calendar{}, false, nil
	}
	return cal, true, nil
}

// rememberInvitation records which Mail Account and address a local copy was
// invited as, so answering it in Calendar emails the organizer.
func rememberInvitation(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.CalendarEvent, msg mail.MessageInvitation, address string) error {
	refs := append([]string{}, msg.References...)
	if msg.MessageIDHeader != "" {
		refs = append(refs, msg.MessageIDHeader)
	}
	refsJSON, err := json.Marshal(refs)
	if err != nil {
		return err
	}
	return q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
		EventID: row.ID, WorkspaceID: row.WorkspaceID, MailAccountID: msg.AccountID, AttendeeAddress: address,
		MessageIDHeader: msg.MessageIDHeader, ReferencesJson: string(refsJSON), Now: db.FormatTime(deps.Clock.Now()),
	})
}

// answerLocalInvitationTx records the answer on a local copy and queues the
// iMIP REPLY to the organizer through the Outbox, sent at once.
func answerLocalInvitationTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, userID string, row sqlcgen.CalendarEvent, accountID, address, status, inReplyTo string, references []string) (sqlcgen.CalendarEvent, error) {
	if deps.Mail == nil || deps.Mail() == nil {
		return row, NewProblem(503, "service_unavailable", "Mail is unavailable.")
	}
	payload, err := calendar.Respond(row.Ical, address, status)
	if errors.Is(err, calendar.ErrNotInvited) {
		return row, NewProblem(409, "not_invited", "This address is not invited to the event.")
	}
	if err != nil {
		return row, calendarFieldsError(err)
	}
	result, err := replaceCalendarEventTx(ctx, deps, q, row, row.CalendarID, payload)
	if err != nil {
		return row, err
	}
	saved, err := calendar.SavedInvitation(result.Ical)
	if err != nil {
		return row, NewProblem(409, "not_invited", "This event has no organizer to answer.")
	}
	attendee, _ := saved.Attendee(address)
	reply, err := calendar.BuildReply(saved, attendee, status, deps.Clock.Now())
	if err != nil {
		return row, calendarFieldsError(err)
	}
	refs := references
	if inReplyTo != "" && (len(refs) == 0 || refs[len(refs)-1] != inReplyTo) {
		refs = append(append([]string{}, refs...), inReplyTo)
	}
	_, err = deps.Mail().QueueInvitationReplyTx(ctx, q, mail.InvitationReply{
		WorkspaceID: row.WorkspaceID, UserID: userID, AccountID: accountID,
		To:     mail.MailAddress{Name: saved.Organizer.Name, Address: saved.Organizer.Address},
		Status: status, Summary: result.Summary, Calendar: reply,
		InReplyTo: inReplyTo, References: refs,
		IdempotencyKey: "imip:" + result.ID + ":" + calendarETag(result.ID, result.Version),
	})
	return result, err
}

// localInvitationAnswer handles an answer given in Calendar for a local copy
// saved from an email invitation. ok is false when the event has none.
func localInvitationAnswer(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.CalendarEvent, status string) (sqlcgen.CalendarEvent, string, bool, error) {
	invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{WorkspaceID: row.WorkspaceID, EventID: row.ID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, "", false, nil
	}
	if err != nil {
		return row, "", false, err
	}
	if calendar.Participation(row.Ical, invited.AttendeeAddress) == status {
		return row, invited.AttendeeAddress, true, nil
	}
	if strings.TrimSpace(invited.AccountSmtpHost) == "" {
		return row, "", true, NewProblem(422, "smtp_not_configured", "Set up sending for "+invited.AccountEmail+" in Mail settings to answer invitations.")
	}
	p, err := requirePrincipal(ctx)
	if err != nil {
		return row, "", true, err
	}
	var refs []string
	_ = json.Unmarshal([]byte(invited.ReferencesJson), &refs)
	result, err := answerLocalInvitationTx(ctx, deps, q, p.UserID, row, invited.MailAccountID, invited.AttendeeAddress, status, invited.MessageIDHeader, refs)
	return result, invited.AttendeeAddress, true, err
}

func applyMailInvitation(ctx context.Context, deps Dependencies, messageID string) (*mailInvitationOutput, error) {
	_, p, err := calendarStore(ctx, deps)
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
	_, err = calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (struct{}, error) {
		view, err := invitationView(ctx, q, workspace, msg, inv)
		if err != nil {
			return struct{}{}, err
		}
		if !view.CanApply {
			if !view.Trusted {
				return struct{}{}, NewProblem(409, "untrusted_sender", "This message doesn't come from the event's organizer, so it can't change the event.")
			}
			return struct{}{}, NewProblem(409, "nothing_to_apply", "Your Calendar already has this version or a newer one.")
		}
		_, local, err := invitationCopies(ctx, q, workspace, inv, msg.AccountEmail)
		if err != nil || local == nil {
			return struct{}{}, err
		}
		if inv.Method == calendar.MethodReply {
			payload, _, err := calendar.ApplyReply(local.row.Ical, inv)
			if err != nil {
				return struct{}{}, calendarFieldsError(err)
			}
			_, err = replaceCalendarEventTx(ctx, deps, q, local.row, local.row.CalendarID, payload)
			return struct{}{}, err
		}
		payload, deleted, err := calendar.ApplyInvitation(local.row.Ical, inv)
		if err != nil {
			return struct{}{}, calendarFieldsError(err)
		}
		if deleted {
			if err := deleteCalendarEventTx(ctx, deps, q, local.row); err != nil {
				return struct{}{}, err
			}
			return struct{}{}, rememberCancellation(ctx, deps, q, workspace, inv)
		}
		_, err = replaceCalendarEventTx(ctx, deps, q, local.row, local.row.CalendarID, payload)
		return struct{}{}, err
	})
	if err != nil {
		return nil, mailInvitationError(ctx, deps, err)
	}
	return readMailInvitation(ctx, deps, messageID)
}
