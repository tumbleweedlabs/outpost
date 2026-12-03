package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Drafts and the Outbox. A draft is what the composer is writing; sending it
// turns it into an Outbox entry in one transaction (build the message, store
// the exact bytes, delete the draft, queue the send job), so a message is
// never both a draft and queued, and a crash never loses it.

var (
	// ErrDraftNotFound indicates no draft with the given ID exists in the Workspace.
	ErrDraftNotFound = errors.New("Draft not found.")
	// ErrInvalidDraft indicates draft fields that cannot be saved.
	ErrInvalidDraft = errors.New("This draft can't be saved")
	// ErrOutboxNotFound indicates no Outbox entry with the given ID exists in the Workspace.
	ErrOutboxNotFound = errors.New("Outbox message not found.")
	// ErrIfMatchRequired indicates a draft overwrite sent without If-Match.
	ErrIfMatchRequired = errors.New("Send the draft's ETag in If-Match so a newer save is never overwritten.")
)

const (
	// KindSendMessage hands one Outbox entry to SMTP and saves the Sent copy.
	KindSendMessage = "mail.send"

	maxDraftBodyBytes      = 2 << 20
	maxDraftAddresses      = maxComposeRecipients
	maxDraftAddressName    = 256
	sendJobMaxAttempts     = 8
	defaultDraftsPageLimit = 50
)

// Outbox status values.
const (
	OutboxQueued  = "queued"
	OutboxSending = "sending"
	OutboxSent    = "sent"
	OutboxFailed  = "failed"
)

// What a failed Outbox entry says when its User was not active at send time.
// The entry stays failed after the User is reactivated: Outpost never sends
// it by itself, because mail that goes out late without the User knowing can
// do more harm than mail that was not sent.
const (
	outboxOwnerSuspendedNotSent = "Your account was suspended when this email was due, so it was not sent. "
	OutboxOwnerSuspendedError   = outboxOwnerSuspendedNotSent +
		"Use Retry to send it now, or Edit as draft to change or reschedule it."
	// Calendar wrote the message, so it cannot go back to a draft.
	outboxOwnerSuspendedCalendarError = outboxOwnerSuspendedNotSent + "Use Retry to send it now."
	// The mail server had already taken the message; only the work after
	// the send (such as the copy in Sent) was left. Retry finishes that
	// work without sending again.
	OutboxOwnerSuspendedAfterSendError = "The mail server accepted this email, so it was sent. " +
		"Your account was suspended before Outpost finished saving it, so it may be missing from Sent. " +
		"Use Retry to finish saving it, or Discard to remove this entry."
)

// ownerSuspendedError picks what a failed entry says when its User was not
// active at send time.
func ownerSuspendedError(row sqlcgen.MailOutbox) string {
	switch {
	case row.SmtpAcceptedAt != "":
		return OutboxOwnerSuspendedAfterSendError
	case IsCalendarOutboxKey(row.IdempotencyKey):
		return outboxOwnerSuspendedCalendarError
	default:
		return OutboxOwnerSuspendedError
	}
}

// Sent copy states.
const (
	SentCopyPending  = "pending"
	SentCopyAppended = "appended"
	SentCopySkipped  = "skipped"
	SentCopyFailed   = "failed"
)

// MailDraftResource is the public JSON representation of a draft.
type MailDraftResource struct {
	ID        string `json:"id" doc:"Draft identifier (drf_...)."`
	AccountID string `json:"account_id" doc:"Mail Account the draft sends from (mac_...)."`
	// IdentityID is empty when the draft sends as its account's own address.
	IdentityID string        `json:"identity_id" doc:"The Sending Identity the draft sends as (sid_...). Empty, or one removed since, sends as the account's own address."`
	To         []MailAddress `json:"to"`
	Cc         []MailAddress `json:"cc"`
	Bcc        []MailAddress `json:"bcc"`
	Subject    string        `json:"subject"`
	BodyHTML   string        `json:"body_html" doc:"The composer's HTML. It is cleaned when the message is sent."`
	QuoteHTML  string        `json:"quote_html" doc:"The quoted original of a reply or forward, sent below body_html. Empty when there is none."`
	// The message a reply or forward answers. Both are empty for a new message.
	SourceMessageID string `json:"source_message_id" doc:"The message this draft replies to or forwards (msg_...), or empty."`
	SourceKind      string `json:"source_kind" enum:",reply,reply_all,forward" doc:"reply, reply_all or forward, or empty for a new message."`
	// The files the draft sends, inline images its body shows included.
	Attachments []MailDraftAttachment `json:"attachments" nullable:"false" doc:"Files sent with the message, and the inline images body_html shows, in order."`
	PlainText   bool                  `json:"plain_text" doc:"The message is plain text: body_text is sent as text/plain only, and body_html is not used."`
	BodyText    string                `json:"body_text,omitempty" doc:"The plain-text body. Set only when plain_text is true."`
	ETag        string                `json:"etag"`
	CreatedAt   string                `json:"created_at"`
	UpdatedAt   string                `json:"updated_at"`
}

// DraftParams are the fields the composer saves.
type DraftParams struct {
	AccountID string
	// IdentityID is the Sending Identity on AccountID to send as, or empty
	// for the account's own address.
	IdentityID string
	To         []MailAddress
	Cc         []MailAddress
	Bcc        []MailAddress
	Subject    string
	BodyHTML   string
	QuoteHTML  string
	// SourceMessageID and SourceKind are read when the draft is created and
	// cannot change after.
	SourceMessageID string
	SourceKind      string
	// Attachments lists the files to send, in order. nil keeps the draft's
	// files as they are; an empty list removes them all.
	Attachments *[]DraftAttachmentRef
	// PlainText nil keeps the draft's mode, or on a new draft takes the
	// account's plain-text default.
	PlainText *bool
	// BodyText is the body in plain-text mode.
	BodyText string
}

// MailOutboxResource is the public JSON representation of an Outbox entry.
type MailOutboxResource struct {
	ID             string   `json:"id" doc:"Outbox entry identifier (obx_...)."`
	AccountID      string   `json:"account_id"`
	DraftID        string   `json:"draft_id" doc:"The draft this message was sent from. The draft itself is gone."`
	MessageID      string   `json:"message_id" doc:"The Message-ID header, without angle brackets."`
	Subject        string   `json:"subject"`
	Snippet        string   `json:"snippet,omitempty" doc:"Short plain-text preview of the message body."`
	Recipients     []string `json:"recipients" doc:"Every address the message goes to, Bcc included."`
	Status         string   `json:"status" enum:"queued,sending,sent,failed"`
	Attempts       int64    `json:"attempts"`
	LastError      string   `json:"last_error,omitempty"`
	DeliverAt      string   `json:"deliver_at"`
	Scheduled      bool     `json:"scheduled,omitempty" doc:"True while this message is waiting in Scheduled for its deliver_at time."`
	Calendar       bool     `json:"calendar,omitempty" doc:"True for a Calendar invitation, update, cancellation or reply. It has no draft, so it can't go back to one."`
	SMTPAcceptedAt string   `json:"smtp_accepted_at,omitempty" doc:"When the SMTP server accepted the message."`
	SentCopy       string   `json:"sent_copy" enum:"pending,appended,skipped,failed" doc:"Whether the copy in Sent was saved, or skipped because the provider saves it."`
	ETag           string   `json:"etag"`
	CreatedAt      string   `json:"created_at"`
	UpdatedAt      string   `json:"updated_at"`
}

type sendMessagePayload struct {
	OutboxID string `json:"outbox_id"`
}

func mailDraftETag(draftID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, draftID, version)
}

func draftFromRow(r sqlcgen.MailDraft) MailDraftResource {
	return MailDraftResource{
		ID:         r.ID,
		AccountID:  r.MailAccountID,
		IdentityID: r.IdentityID,
		To:         decodeAddressList(r.ToJson),
		Cc:         decodeAddressList(r.CcJson),
		Bcc:        decodeAddressList(r.BccJson),
		Subject:    r.Subject,
		BodyHTML:   r.BodyHtml,
		QuoteHTML:  r.QuoteHtml,

		SourceMessageID: r.SourceMessageID,
		SourceKind:      r.SourceKind,
		Attachments:     []MailDraftAttachment{},
		PlainText:       r.PlainText,
		BodyText:        plainBodyText(r),
		ETag:            mailDraftETag(r.ID, r.Version),
		CreatedAt:       r.CreatedAt,
		UpdatedAt:       r.UpdatedAt,
	}
}

// plainBodyText is a plain-text draft's body. In HTML mode body_text only
// holds text derived for the snippet and drafts sync, so it is not returned.
func plainBodyText(r sqlcgen.MailDraft) string {
	if !r.PlainText {
		return ""
	}
	return r.BodyText
}

// draftBodyText returns what a save stores as the draft's text and snippet.
func draftBodyText(plainText bool, bodyHTML, bodyText string) (text, snippet string) {
	if plainText {
		text = strings.TrimRight(strings.ReplaceAll(strings.ReplaceAll(bodyText, "\r\n", "\n"), "\r", "\n"), " \t\n")
		return text, makeSnippet(text)
	}
	return draftTextAndSnippet(bodyHTML)
}

func outboxFromRow(r sqlcgen.MailOutbox) MailOutboxResource {
	var rcpts []string
	_ = json.Unmarshal([]byte(r.RecipientsJson), &rcpts)
	if rcpts == nil {
		rcpts = []string{}
	}
	var snippet string
	if r.DraftJson != "" && r.DraftJson != "{}" {
		var saved outboxDraft
		if json.Unmarshal([]byte(r.DraftJson), &saved) == nil {
			_, snippet = draftBodyText(saved.PlainText, saved.BodyHTML, saved.BodyText)
		}
	}
	return MailOutboxResource{
		ID:             r.ID,
		AccountID:      r.MailAccountID,
		DraftID:        r.DraftID,
		MessageID:      r.MessageIDHeader,
		Subject:        r.Subject,
		Snippet:        snippet,
		Recipients:     rcpts,
		Status:         r.Status,
		Attempts:       r.Attempts,
		LastError:      r.LastError,
		DeliverAt:      r.DeliverAt,
		Scheduled:      r.Scheduled,
		Calendar:       IsCalendarOutboxKey(r.IdempotencyKey),
		SMTPAcceptedAt: r.SmtpAcceptedAt,
		SentCopy:       r.SentCopyState,
		ETag:           fmt.Sprintf(`"%s-%d"`, r.ID, r.Version),
		CreatedAt:      r.CreatedAt,
		UpdatedAt:      r.UpdatedAt,
	}
}

func decodeAddressList(raw string) []MailAddress {
	var out []MailAddress
	_ = json.Unmarshal([]byte(raw), &out)
	if out == nil {
		out = []MailAddress{}
	}
	return out
}

// normalizeDraft checks sizes only. A draft may hold an address the User is
// still typing; addresses are checked strictly when the draft is sent.
func normalizeDraft(in DraftParams) (DraftParams, error) {
	if !id.IsValid(id.PrefixMailAccount, in.AccountID) {
		return in, fmt.Errorf("%w: choose a Mail Account to send from", ErrInvalidDraft)
	}
	for _, list := range []*[]MailAddress{&in.To, &in.Cc, &in.Bcc} {
		if len(*list) > maxDraftAddresses {
			return in, fmt.Errorf("%w: at most %d addresses per field", ErrInvalidDraft, maxDraftAddresses)
		}
		clean := make([]MailAddress, 0, len(*list))
		for _, a := range *list {
			a.Name = cleanHeaderText(a.Name)
			a.Address = cleanHeaderText(a.Address)
			if a.Address == "" {
				continue
			}
			if len(a.Address) > maxAddressLength || len(a.Name) > maxDraftAddressName {
				return in, fmt.Errorf("%w: an address is too long", ErrInvalidDraft)
			}
			clean = append(clean, a)
		}
		*list = clean
	}
	if len(in.Subject) > maxComposeSubject {
		return in, fmt.Errorf("%w: the subject is too long", ErrInvalidDraft)
	}
	if len(in.BodyHTML)+len(in.QuoteHTML) > maxDraftBodyBytes || len(in.BodyText) > maxDraftBodyBytes {
		return in, fmt.Errorf("%w: the message is too long", ErrInvalidDraft)
	}
	if !utf8.ValidString(in.Subject) || !utf8.ValidString(in.BodyHTML) || !utf8.ValidString(in.QuoteHTML) || !utf8.ValidString(in.BodyText) {
		return in, fmt.Errorf("%w: the text is not valid UTF-8", ErrInvalidDraft)
	}
	if in.SourceMessageID != "" || in.SourceKind != "" {
		if !validReplyKind(in.SourceKind) || !id.IsValid(id.PrefixMessage, in.SourceMessageID) {
			return in, fmt.Errorf("%w: the message this answers is not in this Workspace", ErrInvalidDraft)
		}
	}
	if in.Attachments != nil {
		if len(*in.Attachments) > maxDraftAttachments {
			return in, fmt.Errorf("%w: a message can hold at most %d files", ErrInvalidDraft, maxDraftAttachments)
		}
		for _, ref := range *in.Attachments {
			if (ref.ID == "") == (ref.SourcePartID == "") || (ref.ID != "" && !id.IsValid(id.PrefixMailAttachment, ref.ID)) {
				return in, fmt.Errorf("%w: an attachment is not on this draft", ErrInvalidDraft)
			}
		}
	}
	// The quote is shown in the composer, so it is cleaned when saved, not
	// only when sent.
	in.QuoteHTML = cleanQuoteHTML(in.QuoteHTML)
	return in, nil
}

func encodeAddressList(list []MailAddress) string {
	if list == nil {
		list = []MailAddress{}
	}
	b, _ := json.Marshal(list)
	return string(b)
}

func requireAccountTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) (sqlcgen.MailAccount, error) {
	row, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, ErrAccountNotFound
	}
	return row, err
}

func (s *Service) notifyChanges(changes []wsync.Change) {
	if s.syncSvc == nil {
		return
	}
	for _, ch := range changes {
		s.syncSvc.NotifyChange(ch)
	}
}

func (s *Service) appendDraftChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, draftID, etag string, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID: workspaceID, Pillar: "mail", ResourceType: "mail_draft", ResourceID: draftID, Op: op, ETag: etag,
	})
}

func (s *Service) appendOutboxChangeTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.MailOutbox) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID: row.WorkspaceID, Pillar: "mail", ResourceType: "mail_outbox", ResourceID: row.ID,
		Op: wsync.OpUpsert, ETag: outboxFromRow(row).ETag,
	})
}

// CreateDraft saves a new draft.
func (s *Service) CreateDraft(ctx context.Context, workspaceID, userID string, in DraftParams) (MailDraftResource, error) {
	in, err := normalizeDraft(in)
	if err != nil {
		return MailDraftResource{}, err
	}
	forwarded, err := s.forwardedPartsFor(ctx, workspaceID, "", in.AccountID, in.SourceMessageID, in.SourceKind, in.Attachments)
	if err != nil {
		return MailDraftResource{}, err
	}
	var (
		out    MailDraftResource
		change wsync.Change
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, in.AccountID)
		if err != nil {
			return err
		}
		plainText := acct.PlainTextDefault
		if in.PlainText != nil {
			plainText = *in.PlainText
		}
		identityID, err := draftIdentityTx(ctx, q, workspaceID, acct.ID, in.IdentityID)
		if err != nil {
			return err
		}
		inReplyTo, references := "", []string{}
		if in.SourceMessageID != "" {
			if inReplyTo, references, err = replySourceTx(ctx, q, workspaceID, in.SourceMessageID, in.SourceKind); err != nil {
				return err
			}
		}
		refsJSON, err := json.Marshal(references)
		if err != nil {
			return err
		}
		draftID, err := id.New(id.PrefixMailDraft)
		if err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		bodyText, snippet := draftBodyText(plainText, in.BodyHTML, in.BodyText)
		row, err := q.CreateMailDraft(ctx, sqlcgen.CreateMailDraftParams{
			ID:             draftID,
			WorkspaceID:    workspaceID,
			MailAccountID:  in.AccountID,
			ToJson:         encodeAddressList(in.To),
			CcJson:         encodeAddressList(in.Cc),
			BccJson:        encodeAddressList(in.Bcc),
			Subject:        in.Subject,
			BodyHtml:       in.BodyHTML,
			BodyText:       bodyText,
			Snippet:        snippet,
			InReplyTo:      inReplyTo,
			ReferencesJson: string(refsJSON),

			SourceMessageID: in.SourceMessageID,
			SourceKind:      in.SourceKind,
			QuoteHtml:       in.QuoteHTML,
			PlainText:       plainText,
			IdentityID:      identityID,
			CreatedAt:       nowStr,
			UpdatedAt:       nowStr,
		})
		if err != nil {
			return err
		}
		if err := s.placeAttachmentsTx(ctx, q, workspaceID, row, acct, in.Attachments, forwarded); err != nil {
			return err
		}
		if err := s.enqueueDraftSyncTx(ctx, q, workspaceID, row.ID); err != nil {
			return err
		}
		if out, err = withAttachmentsTx(ctx, q, workspaceID, draftFromRow(row)); err != nil {
			return err
		}
		change, err = s.appendDraftChangeTx(ctx, q, workspaceID, row.ID, out.ETag, wsync.OpUpsert)
		return err
	})
	if err != nil {
		return MailDraftResource{}, err
	}
	s.notifyChanges([]wsync.Change{change})
	return out, nil
}

// GetDraft returns one draft.
func (s *Service) GetDraft(ctx context.Context, workspaceID, draftID string) (MailDraftResource, error) {
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return MailDraftResource{}, ErrDraftNotFound
	}
	row, err := s.store.Queries().GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
	if errors.Is(err, sql.ErrNoRows) {
		return MailDraftResource{}, ErrDraftNotFound
	}
	if err != nil {
		return MailDraftResource{}, err
	}
	return withAttachmentsTx(ctx, s.store.Queries(), workspaceID, draftFromRow(row))
}

// ListDrafts returns the Workspace's drafts, most recently saved first.
func (s *Service) ListDrafts(ctx context.Context, workspaceID string, limit int) ([]MailDraftResource, error) {
	if limit <= 0 || limit > 200 {
		limit = defaultDraftsPageLimit
	}
	rows, err := s.store.Queries().ListMailDrafts(ctx, sqlcgen.ListMailDraftsParams{WorkspaceID: workspaceID, PageSize: int64(limit)})
	if err != nil {
		return nil, err
	}
	out := make([]MailDraftResource, len(rows))
	for i, r := range rows {
		if out[i], err = withAttachmentsTx(ctx, s.store.Queries(), workspaceID, draftFromRow(r)); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// UpdateDraft overwrites a draft. ifMatch must carry the draft's current
// ETag, so a stale tab or a slow request can never overwrite a newer save.
func (s *Service) UpdateDraft(ctx context.Context, workspaceID, userID, draftID, ifMatch string, in DraftParams) (MailDraftResource, error) {
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return MailDraftResource{}, ErrDraftNotFound
	}
	if strings.TrimSpace(ifMatch) == "" {
		return MailDraftResource{}, ErrIfMatchRequired
	}
	in, err := normalizeDraft(in)
	if err != nil {
		return MailDraftResource{}, err
	}
	forwarded, err := s.forwardedPartsFor(ctx, workspaceID, draftID, in.AccountID, "", "", in.Attachments)
	if err != nil {
		return MailDraftResource{}, err
	}
	var (
		out    MailDraftResource
		change wsync.Change
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrDraftNotFound
		}
		if err != nil {
			return err
		}
		currentETag := mailDraftETag(current.ID, current.Version)
		if !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, in.AccountID)
		if err != nil {
			return err
		}
		plainText := current.PlainText
		if in.PlainText != nil {
			plainText = *in.PlainText
		}
		identityID, err := draftIdentityTx(ctx, q, workspaceID, acct.ID, in.IdentityID)
		if err != nil {
			return err
		}
		if in.AccountID != current.MailAccountID {
			// A copy may have been uploaded to the old account's Drafts without
			// being recorded. The sync job now works on the new account and
			// would never look for it there, so queue its removal here.
			if stale := current.PendingSyncMessageID; stale != "" && stale != current.RemoteMessageID {
				if df, ok, err := findDraftsFolderForAccount(ctx, q, workspaceID, current.MailAccountID); err != nil {
					return err
				} else if ok {
					if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, current.MailAccountID, df.ImapName, 0, 0, stale); err != nil {
						return err
					}
					if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, current.MailAccountID); err != nil {
						return err
					}
				}
			}
		}
		bodyText, snippet := draftBodyText(plainText, in.BodyHTML, in.BodyText)
		row, err := q.UpdateMailDraft(ctx, sqlcgen.UpdateMailDraftParams{
			MailAccountID: in.AccountID,
			ToJson:        encodeAddressList(in.To),
			CcJson:        encodeAddressList(in.Cc),
			BccJson:       encodeAddressList(in.Bcc),
			Subject:       in.Subject,
			BodyHtml:      in.BodyHTML,
			BodyText:      bodyText,
			Snippet:       snippet,
			QuoteHtml:     in.QuoteHTML,
			PlainText:     plainText,
			IdentityID:    identityID,
			UpdatedAt:     db.FormatTime(s.clock.Now().UTC()),
			WorkspaceID:   workspaceID,
			ID:            draftID,
			Version:       current.Version,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		if err != nil {
			return err
		}
		if err := s.placeAttachmentsTx(ctx, q, workspaceID, row, acct, in.Attachments, forwarded); err != nil {
			return err
		}
		if err := s.enqueueDraftSyncTx(ctx, q, workspaceID, row.ID); err != nil {
			return err
		}
		if out, err = withAttachmentsTx(ctx, q, workspaceID, draftFromRow(row)); err != nil {
			return err
		}
		change, err = s.appendDraftChangeTx(ctx, q, workspaceID, row.ID, out.ETag, wsync.OpUpsert)
		return err
	})
	if err != nil {
		return MailDraftResource{}, err
	}
	s.notifyChanges([]wsync.Change{change})
	return out, nil
}

// DeleteDraft discards a draft. When ifMatch is set it must match.
func (s *Service) DeleteDraft(ctx context.Context, workspaceID, userID, draftID, ifMatch string) error {
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return ErrDraftNotFound
	}
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrDraftNotFound
		}
		if err != nil {
			return err
		}
		if currentETag := mailDraftETag(current.ID, current.Version); strings.TrimSpace(ifMatch) != "" && !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		if _, err := q.DeleteMailDraft(ctx, sqlcgen.DeleteMailDraftParams{WorkspaceID: workspaceID, ID: draftID}); err != nil {
			return err
		}
		if s.jobs != nil {
			if err := s.jobs.CancelQueuedTx(ctx, q, workspaceID, draftSyncDedupeKey(draftID)); err != nil {
				return err
			}
		}
		if current.RemoteAccountID != "" && (current.RemoteUid > 0 || current.RemoteMessageID != "") {
			if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, current.RemoteAccountID, current.RemoteFolderName, current.RemoteUidvalidity, current.RemoteUid, current.RemoteMessageID); err != nil {
				return err
			}
			if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, current.RemoteAccountID); err != nil {
				return err
			}
		}
		if current.PendingSyncMessageID != "" {
			if df, ok, err := findDraftsFolderForAccount(ctx, q, workspaceID, current.MailAccountID); err != nil {
				return err
			} else if ok {
				if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, current.MailAccountID, df.ImapName, 0, 0, current.PendingSyncMessageID); err != nil {
					return err
				}
				if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, current.MailAccountID); err != nil {
					return err
				}
			}
		}
		change, err = s.appendDraftChangeTx(ctx, q, workspaceID, draftID, "", wsync.OpDelete)
		return err
	})
	if err != nil {
		return err
	}
	s.notifyChanges([]wsync.Change{change})
	return nil
}

// SendDraft turns a draft into an Outbox entry and queues it for SMTP using
// the User's Undo Send delay.
func (s *Service) SendDraft(ctx context.Context, workspaceID, userID, draftID, ifMatch, rawIdempotencyKey string) (out MailOutboxResource, created bool, err error) {
	return s.SendDraftAt(ctx, workspaceID, userID, draftID, ifMatch, rawIdempotencyKey, nil)
}

// SendDraftAt turns a draft into an Outbox entry and queues it for SMTP. When
// scheduleAt is non-nil, it must be in the future: the entry is marked
// scheduled and queued for that exact time instead of the Undo Send delay.
//
// A retried request never sends twice: the same Idempotency-Key returns the
// entry it made (and reusing the key for another draft is refused), and a
// retry without a key finds the entry its draft became. ifMatch, when set,
// must match the draft, so what is sent is what the User last saw saved.
// created is false when an existing entry is returned.
func (s *Service) SendDraftAt(ctx context.Context, workspaceID, userID, draftID, ifMatch, rawIdempotencyKey string, scheduleAt *time.Time) (out MailOutboxResource, created bool, err error) {
	if !id.IsValid(id.PrefixMailDraft, draftID) {
		return MailOutboxResource{}, false, ErrDraftNotFound
	}
	idemKey, validKey := parseIdempotencyKey(rawIdempotencyKey)
	if !validKey {
		return MailOutboxResource{}, false, ErrInvalidIdempotencyKey
	}
	if s.jobs == nil {
		return MailOutboxResource{}, false, errors.New("mail: job manager unavailable")
	}
	var changes []wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		user, err := q.GetUserWithWorkspaceByID(ctx, userID)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (user.Status != "active" || user.WorkspaceID != workspaceID)) {
			return ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		if idemKey != "" {
			existing, err := q.GetMailOutboxByIdempotencyKey(ctx, sqlcgen.GetMailOutboxByIdempotencyKeyParams{WorkspaceID: workspaceID, IdempotencyKey: idemKey})
			if err == nil {
				if existing.DraftID != draftID {
					return ErrIdempotencyConflict
				}
				out = outboxFromRow(existing)
				return nil
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		now := s.clock.Now().UTC()
		draft, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draftID})
		if errors.Is(err, sql.ErrNoRows) {
			// The draft is gone. If it was sent, this is a retry: return that entry.
			existing, oerr := q.GetLatestMailOutboxForDraft(ctx, sqlcgen.GetLatestMailOutboxForDraftParams{WorkspaceID: workspaceID, DraftID: draftID})
			if oerr == nil && idemKey == "" {
				out = outboxFromRow(existing)
				return nil
			}
			return ErrDraftNotFound
		}
		if err != nil {
			return err
		}
		scheduled := false
		var deliverAt time.Time
		if scheduleAt != nil {
			if scheduleAt.IsZero() || !scheduleAt.After(now) {
				return ErrScheduleTimePassed
			}
			scheduled = true
			deliverAt = scheduleAt.UTC()
		}
		draftRes := draftFromRow(draft)
		if strings.TrimSpace(ifMatch) != "" && !etagMatches(ifMatch, draftRes.ETag) {
			return &VersionConflictError{CurrentETag: draftRes.ETag}
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, draft.MailAccountID)
		if err != nil {
			return err
		}
		if strings.TrimSpace(acct.SmtpHost) == "" {
			return ErrSMTPNotConfigured
		}

		if !scheduled {
			// The message waits out the User's Undo delay before the job runs.
			delay, err := undoSendDelayTx(ctx, q, workspaceID)
			if err != nil {
				return err
			}
			deliverAt = now.Add(delay)
		}
		msgDate := now
		if scheduled {
			msgDate = deliverAt
		}
		var refs []string
		_ = json.Unmarshal([]byte(draft.ReferencesJson), &refs)
		files, inline, err := outgoingPartsTx(ctx, q, workspaceID, draft.ID)
		if err != nil {
			return err
		}
		if draftRes, err = withAttachmentsTx(ctx, q, workspaceID, draftRes); err != nil {
			return err
		}
		identity, err := sendingIdentityTx(ctx, q, workspaceID, acct.ID, draft.IdentityID)
		if err != nil {
			return err
		}
		if draft.IdentityID != "" && identity.ID != draft.IdentityID {
			return ErrIdentityRemoved
		}
		from, replyTo := senderFor(identity, user.DisplayName)
		built, err := BuildMessage(OutgoingMessage{
			From:        from,
			ReplyTo:     replyTo,
			To:          draftRes.To,
			Cc:          draftRes.Cc,
			Bcc:         draftRes.Bcc,
			Subject:     draft.Subject,
			HTML:        draft.BodyHtml + draft.QuoteHtml,
			PlainText:   draft.PlainText,
			Text:        draftSendText(draft),
			Attachments: files,
			Inline:      inline,
			Date:        msgDate,
			InReplyTo:   draft.InReplyTo,
			References:  refs,
		})
		if err != nil {
			return err
		}
		if int64(len(built.Raw)) > s.messageLimit(acct.SmtpMaxMessageBytes) {
			return ErrMessageTooLarge
		}
		outboxID, err := id.New(id.PrefixMailOutbox)
		if err != nil {
			return err
		}
		rcptJSON, err := json.Marshal(built.Recipients)
		if err != nil {
			return err
		}
		draftJSON, err := json.Marshal(outboxDraft{
			MailDraftResource: draftRes,
			InReplyTo:         draft.InReplyTo,
			References:        refs,
			DraftVersion:      draft.Version,
			SyncedVersion:     draft.SyncedVersion,
		})
		if err != nil {
			return err
		}
		nowStr := db.FormatTime(now)
		row, err := q.CreateMailOutbox(ctx, sqlcgen.CreateMailOutboxParams{
			ID:                          outboxID,
			WorkspaceID:                 workspaceID,
			MailAccountID:               acct.ID,
			DraftID:                     draft.ID,
			IdempotencyKey:              idemKey,
			MessageIDHeader:             built.MessageID,
			Subject:                     cleanHeaderText(draft.Subject),
			EnvelopeFrom:                identity.Email,
			RecipientsJson:              string(rcptJSON),
			RawMessage:                  built.Raw,
			DraftJson:                   string(draftJSON),
			RemoteDraftAccountID:        draft.RemoteAccountID,
			RemoteDraftFolder:           draft.RemoteFolderName,
			RemoteDraftUidvalidity:      draft.RemoteUidvalidity,
			RemoteDraftUid:              draft.RemoteUid,
			RemoteDraftMessageID:        draft.RemoteMessageID,
			RemoteDraftPendingMessageID: draft.PendingSyncMessageID,
			DeliverAt:                   db.FormatTime(deliverAt),
			Scheduled:                   scheduled,
			CreatedAt:                   nowStr,
			UpdatedAt:                   nowStr,
		})
		if err != nil {
			return err
		}
		// Uploads no save listed are not sent and can't come back with Undo.
		if err := q.DeleteStagedMailDraftAttachments(ctx, sqlcgen.DeleteStagedMailDraftAttachmentsParams{WorkspaceID: workspaceID, DraftID: draft.ID}); err != nil {
			return err
		}
		if _, err := q.DeleteMailDraft(ctx, sqlcgen.DeleteMailDraftParams{WorkspaceID: workspaceID, ID: draft.ID}); err != nil {
			return err
		}
		if err := s.jobs.CancelQueuedTx(ctx, q, workspaceID, draftSyncDedupeKey(draft.ID)); err != nil {
			return err
		}
		payload, err := json.Marshal(sendMessagePayload{OutboxID: row.ID})
		if err != nil {
			return err
		}
		if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
			WorkspaceID: workspaceID,
			Pool:        jobs.PoolIO,
			Kind:        KindSendMessage,
			DedupeKey:   sendJobDedupeKey(row.ID),
			Payload:     payload,
			MaxAttempts: sendJobMaxAttempts,
			RunAt:       deliverAt,
		}); err != nil {
			return err
		}
		draftChange, err := s.appendDraftChangeTx(ctx, q, workspaceID, draft.ID, "", wsync.OpDelete)
		if err != nil {
			return err
		}
		outboxChange, err := s.appendOutboxChangeTx(ctx, q, row)
		if err != nil {
			return err
		}
		changes = []wsync.Change{draftChange, outboxChange}
		out = outboxFromRow(row)
		created = true
		return nil
	})
	if err != nil {
		return MailOutboxResource{}, false, err
	}
	s.notifyChanges(changes)
	return out, created, nil
}

// GetOutbox returns one Outbox entry.
func (s *Service) GetOutbox(ctx context.Context, workspaceID, outboxID string) (MailOutboxResource, error) {
	if !id.IsValid(id.PrefixMailOutbox, outboxID) {
		return MailOutboxResource{}, ErrOutboxNotFound
	}
	row, err := s.store.Queries().GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: workspaceID, ID: outboxID})
	if errors.Is(err, sql.ErrNoRows) {
		return MailOutboxResource{}, ErrOutboxNotFound
	}
	if err != nil {
		return MailOutboxResource{}, err
	}
	return outboxFromRow(row), nil
}

// ListOutbox returns the Workspace's Outbox entries, newest first.
func (s *Service) ListOutbox(ctx context.Context, workspaceID string, limit int) ([]MailOutboxResource, error) {
	if limit <= 0 || limit > 200 {
		limit = defaultDraftsPageLimit
	}
	rows, err := s.store.Queries().ListMailOutbox(ctx, sqlcgen.ListMailOutboxParams{WorkspaceID: workspaceID, PageSize: int64(limit)})
	if err != nil {
		return nil, err
	}
	out := make([]MailOutboxResource, len(rows))
	for i, r := range rows {
		out[i] = outboxFromRow(r)
	}
	return out, nil
}
