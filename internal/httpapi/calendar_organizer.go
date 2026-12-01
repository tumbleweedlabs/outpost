package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// CalendarInvitationQuery asks a create, edit or delete to email the
// event's attendees.
type CalendarInvitationQuery struct {
	SendInvitationsFrom string `query:"send_invitations_from" maxLength:"64" doc:"Email the attendees from this Sending Identity (sid_...): an invitation to new attendees, an update to the others when the title, time, place, repeat or guest list changes, and a cancellation to removed attendees, or to everyone when the event is deleted. Omit to save without emailing anyone. Only for events you organize on a local Calendar; a synced Calendar's provider emails its own attendees."`
}

type organizingKey struct{}

// organizing is an organizer's save in progress: every event it creates,
// replaces or deletes is versioned for its attendees and, when the User
// chose an identity, they are emailed through the Outbox in the same
// transaction.
type organizing struct {
	deps                Dependencies
	workspaceID, userID string
	identityID          string
	sender              *mail.CalendarSender
	identityEmails      map[string]bool
	identitiesLoaded    bool
}

// withOrganizing marks ctx as a User's own save through the Calendar API.
// Other writers (CalDAV, sync, invitations received by email) never version
// or email attendees.
func withOrganizing(ctx context.Context, deps Dependencies, workspaceID, userID, identityID string) context.Context {
	return context.WithValue(ctx, organizingKey{}, &organizing{deps: deps, workspaceID: workspaceID, userID: userID, identityID: identityID})
}

// organizerMessages is what one write emails, queued once the row exists.
type organizerMessages struct {
	o      *organizing
	update calendar.OrganizerUpdate
}

// organizeWriteTx versions an event the User organizes before it is
// stored. eventID and before are empty for a new event. The payload comes
// back with SEQUENCE, DTSTAMP and ORGANIZER moved on when that applies.
func organizeWriteTx(ctx context.Context, q *sqlcgen.Queries, calendarID, eventID, before string, payload calendar.Payload) (organizerMessages, calendar.Payload, error) {
	o, ok := ctx.Value(organizingKey{}).(*organizing)
	if !ok {
		return organizerMessages{}, payload, nil
	}
	party, organizes, err := o.organizerTx(ctx, q, calendarID, eventID, before, payload.Raw)
	if err != nil || !organizes {
		return organizerMessages{}, payload, err
	}
	update, err := calendar.Organize(before, payload.Raw, party, o.deps.Clock.Now())
	if err != nil {
		return organizerMessages{}, payload, calendarFieldsError(err)
	}
	if update.Raw != payload.Raw {
		if payload, err = calendar.Create(update.Raw, "", calendar.Fields{}, o.deps.Clock.Now()); err != nil {
			return organizerMessages{}, payload, calendarFieldsError(err)
		}
	}
	return organizerMessages{o: o, update: update}, payload, nil
}

// organizeDeleteTx emails a cancellation to everyone invited to an event the
// User organizes, before it is deleted.
func organizeDeleteTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) error {
	o, ok := ctx.Value(organizingKey{}).(*organizing)
	if !ok {
		return nil
	}
	party, organizes, err := o.organizerTx(ctx, q, row.CalendarID, row.ID, row.Ical, "")
	if err != nil || !organizes {
		return err
	}
	update, err := calendar.Organize(row.Ical, "", party, o.deps.Clock.Now())
	if err != nil {
		return calendarFieldsError(err)
	}
	return organizerMessages{o: o, update: update}.queueTx(ctx, q, row.ID, "deleted", row.Summary)
}

// organizerTx reports whether the User organizes the event: it is on a
// local Calendar, it is not a copy of someone else's invitation, and its
// ORGANIZER is none or one of the Workspace's own addresses. party is the
// identity to email from, or nil when nobody is emailed.
func (o *organizing) organizerTx(ctx context.Context, q *sqlcgen.Queries, calendarID, eventID, before, after string) (*calendar.Party, bool, error) {
	cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: o.workspaceID, ID: calendarID})
	if err != nil {
		return nil, false, err
	}
	if cal.SyncConnectionID.Valid || cal.ReadOnly {
		return nil, false, o.refuse("This Calendar's provider emails its attendees, so Outpost doesn't.")
	}
	if eventID != "" {
		_, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{WorkspaceID: o.workspaceID, EventID: eventID})
		if err == nil {
			return nil, false, o.refuse("You were invited to this event, so only its organizer can email the attendees.")
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, false, err
		}
	}
	raw := before
	if raw == "" {
		raw = after
	}
	if organizer := calendar.OrganizerAddress(raw); organizer != "" {
		own, err := o.ownAddressTx(ctx, q, organizer)
		if err != nil {
			return nil, false, err
		}
		if !own {
			return nil, false, o.refuse("Someone else organizes this event, so only they can email the attendees.")
		}
	}
	if o.identityID == "" {
		return nil, true, nil
	}
	if o.sender == nil {
		sender, err := mail.CalendarSenderTx(ctx, q, o.workspaceID, o.userID, o.identityID)
		if err != nil {
			return nil, false, organizerSenderError(err)
		}
		o.sender = &sender
	}
	return &calendar.Party{Name: o.sender.From.Name, Address: o.sender.From.Address}, true, nil
}

// refuse turns down a save that asked to email attendees Outpost can't
// email. Without that ask the save goes ahead untouched.
func (o *organizing) refuse(detail string) error {
	if o.identityID == "" {
		return nil
	}
	return NewProblem(409, "cannot_send_invitations", detail)
}

func (o *organizing) ownAddressTx(ctx context.Context, q *sqlcgen.Queries, address string) (bool, error) {
	if !o.identitiesLoaded {
		identities, err := q.ListMailIdentities(ctx, o.workspaceID)
		if err != nil {
			return false, err
		}
		o.identityEmails = map[string]bool{}
		for _, identity := range identities {
			o.identityEmails[calendar.AttendeeKey(identity.Email)] = true
		}
		o.identitiesLoaded = true
	}
	return o.identityEmails[calendar.AttendeeKey(address)], nil
}

func organizerSenderError(err error) error {
	switch {
	case errors.Is(err, mail.ErrIdentityNotFound):
		return NewProblem(422, "invalid_sender", "That sending address isn't one of this Workspace's. Choose another.")
	case errors.Is(err, mail.ErrSMTPNotConfigured):
		return NewProblem(422, "smtp_not_configured", "That address's Mail Account can't send mail. Choose another, or save without emailing.")
	}
	return err
}

// queueTx puts the write's invitation, update and cancellation in the
// Outbox. version tells this write's messages apart from any other write's,
// so a message is never queued twice.
func (m organizerMessages) queueTx(ctx context.Context, q *sqlcgen.Queries, eventID, version, summary string) error {
	if m.o == nil || m.o.sender == nil {
		return nil
	}
	if m.o.deps.Mail == nil || m.o.deps.Mail() == nil {
		return NewProblem(503, "service_unavailable", "Mail is unavailable.")
	}
	title := strings.TrimSpace(summary)
	if title == "" {
		title = "(No title)"
	}
	name := m.o.sender.From.Name
	if name == "" {
		name = m.o.sender.From.Address
	}
	type message struct {
		kind, method, subject, intro string
		to                           []string
	}
	messages := []message{
		{"invite", "REQUEST", "Invitation: " + title, name + " invited you to " + title + ".", m.update.Invite},
		{"update", "REQUEST", "Updated invitation: " + title, name + " changed " + title + ".", m.update.Update},
		{"cancel", "CANCEL", "Canceled: " + title, name + " canceled " + title + ".", m.update.Cancel},
	}
	for _, msg := range messages {
		if len(msg.to) == 0 {
			continue
		}
		var data []byte
		var err error
		if msg.method == "CANCEL" {
			data, err = calendar.BuildCancel(m.update.Raw, msg.to)
		} else {
			data, err = calendar.BuildRequest(m.update.Raw)
		}
		if err != nil {
			return calendarFieldsError(err)
		}
		to := make([]mail.MailAddress, len(msg.to))
		for i, address := range msg.to {
			to[i] = mail.MailAddress{Address: address}
		}
		if _, err := m.o.deps.Mail().QueueCalendarMessageTx(ctx, q, mail.CalendarMessage{
			WorkspaceID: m.o.workspaceID, Sender: *m.o.sender, To: to,
			Subject: msg.subject, Intro: msg.intro, Calendar: data, Method: msg.method,
			IdempotencyKey: mail.CalendarOutboxKeyPrefix + "org:" + eventID + ":" + version + ":" + msg.kind,
		}); err != nil {
			if errors.Is(err, mail.ErrInvalidCompose) {
				return NewProblem(422, "invalid_calendar_event", "An attendee's address can't be emailed: "+err.Error())
			}
			return err
		}
	}
	return nil
}

func eventVersionKey(row sqlcgen.CalendarEvent) string {
	return strconv.FormatInt(row.Version, 10)
}
