package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"html"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// CalendarOutboxKeyPrefix starts the idempotency key of every Outbox entry
// Calendar queues: invitations, updates, cancellations and replies. Those
// entries have no draft behind them, so they can't go back to one.
const CalendarOutboxKeyPrefix = "imip:"

// IsCalendarOutboxKey reports whether an Outbox entry was queued by Calendar.
func IsCalendarOutboxKey(key string) bool {
	return strings.HasPrefix(key, CalendarOutboxKeyPrefix)
}

// CalendarSender is who an organizer's invitations come from: one of the
// Workspace's Sending Identities, on an account that sends mail.
type CalendarSender struct {
	IdentityID string
	AccountID  string
	From       MailAddress
	ReplyTo    []MailAddress
}

// CalendarSenderTx checks the identity a User picked to send invitations
// from. It must be in the User's Workspace and on an account with SMTP set
// up. An account paused for sign-in still queues: the entry fails at once
// and waits in the Outbox to be retried after Reconnect.
func CalendarSenderTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, userID, identityID string) (CalendarSender, error) {
	user, err := q.GetUserWithWorkspaceByID(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (user.Status != "active" || user.WorkspaceID != workspaceID)) {
		return CalendarSender{}, ErrUnauthenticated
	}
	if err != nil {
		return CalendarSender{}, err
	}
	identity, err := requireIdentityTx(ctx, q, workspaceID, identityID)
	if err != nil {
		return CalendarSender{}, err
	}
	acct, err := requireAccountTx(ctx, q, workspaceID, identity.MailAccountID)
	if err != nil {
		return CalendarSender{}, err
	}
	if strings.TrimSpace(acct.SmtpHost) == "" {
		return CalendarSender{}, ErrSMTPNotConfigured
	}
	from, replyTo := senderFor(identity, user.DisplayName)
	return CalendarSender{IdentityID: identity.ID, AccountID: acct.ID, From: from, ReplyTo: replyTo}, nil
}

// CalendarMessage is a Calendar iMIP message to queue in the Outbox.
type CalendarMessage struct {
	WorkspaceID string
	Sender      CalendarSender
	To          []MailAddress
	Subject     string
	// Intro is the plain-text message body shown to the recipient.
	Intro string
	// Calendar is the iCalendar object from calendar.BuildRequest,
	// calendar.BuildCancel, calendar.BuildCounter or calendar.BuildDeclineCounter,
	// sent with Method (REQUEST, CANCEL, COUNTER or DECLINECOUNTER).
	Calendar []byte
	Method   string
	// InReplyTo and References optionally thread the message under an earlier
	// invitation or counter-proposal email.
	InReplyTo  string
	References []string
	// IdempotencyKey stops a second entry for the same message. It starts
	// with CalendarOutboxKeyPrefix.
	IdempotencyKey string
}

// QueueCalendarMessageTx puts an iMIP REQUEST, CANCEL, COUNTER or
// DECLINECOUNTER in the Outbox inside the caller's transaction, to be sent at
// once from the sender's identity: it has no Undo delay. A second call with
// the same IdempotencyKey returns the first entry and queues nothing.
func (s *Service) QueueCalendarMessageTx(ctx context.Context, q *sqlcgen.Queries, in CalendarMessage) (sqlcgen.MailOutbox, error) {
	switch in.Method {
	case "REQUEST", "CANCEL", "COUNTER", "DECLINECOUNTER":
	default:
		return sqlcgen.MailOutbox{}, ErrInvalidCompose
	}
	if len(in.Calendar) == 0 || len(in.To) == 0 || !IsCalendarOutboxKey(in.IdempotencyKey) {
		return sqlcgen.MailOutbox{}, ErrInvalidCompose
	}
	if existing, found, err := outboxByKeyTx(ctx, q, in.WorkspaceID, in.IdempotencyKey); err != nil || found {
		return existing, err
	}
	now := s.clock.Now().UTC()
	bodyHTML := "<p>" + strings.ReplaceAll(html.EscapeString(in.Intro), "\n", "<br>") + "</p>"
	built, err := BuildMessage(OutgoingMessage{
		From:           in.Sender.From,
		ReplyTo:        in.Sender.ReplyTo,
		To:             in.To,
		Subject:        in.Subject,
		HTML:           bodyHTML,
		Date:           now,
		InReplyTo:      in.InReplyTo,
		References:     in.References,
		Calendar:       in.Calendar,
		CalendarMethod: in.Method,
	})
	if err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	return s.queueAtOnceTx(ctx, q, in.WorkspaceID, in.Sender.AccountID, in.Sender.From.Address, in.IdempotencyKey, in.Subject, built)
}

func outboxByKeyTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, key string) (sqlcgen.MailOutbox, bool, error) {
	if key == "" {
		return sqlcgen.MailOutbox{}, false, nil
	}
	existing, err := q.GetMailOutboxByIdempotencyKey(ctx, sqlcgen.GetMailOutboxByIdempotencyKeyParams{WorkspaceID: workspaceID, IdempotencyKey: key})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.MailOutbox{}, false, nil
	}
	return existing, err == nil, err
}

// queueAtOnceTx stores a built message in the Outbox with no draft behind
// it and enqueues its send for now. The Outbox change is published after
// the transaction commits.
func (s *Service) queueAtOnceTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, envelopeFrom, idempotencyKey, subject string, built BuiltMessage) (sqlcgen.MailOutbox, error) {
	if s.jobs == nil {
		return sqlcgen.MailOutbox{}, errors.New("mail: job manager unavailable")
	}
	outboxID, err := id.New(id.PrefixMailOutbox)
	if err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	rcptJSON, err := json.Marshal(built.Recipients)
	if err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	row, err := q.CreateMailOutbox(ctx, sqlcgen.CreateMailOutboxParams{
		ID: outboxID, WorkspaceID: workspaceID, MailAccountID: accountID,
		IdempotencyKey: idempotencyKey, MessageIDHeader: built.MessageID,
		Subject: cleanHeaderText(subject), EnvelopeFrom: envelopeFrom,
		RecipientsJson: string(rcptJSON), RawMessage: built.Raw, DraftJson: "{}",
		DeliverAt: nowStr, CalendarEventState: CalendarEventStateNone, CalendarEventIcal: "",
		CreatedAt: nowStr, UpdatedAt: nowStr,
	})
	if err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	payload, err := json.Marshal(sendMessagePayload{OutboxID: row.ID})
	if err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID, Pool: jobs.PoolIO, Kind: KindSendMessage,
		DedupeKey: KindSendMessage + ":" + row.ID, Payload: payload,
		MaxAttempts: sendJobMaxAttempts, RunAt: now,
	}); err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	change, err := s.appendOutboxChangeTx(ctx, q, row)
	if err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	db.AfterCommit(ctx, func() { s.notifyChanges([]wsync.Change{change}) })
	return row, nil
}
