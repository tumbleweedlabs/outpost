package calendar

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const (
	LinkedEmailStatusLive    = "live"
	LinkedEmailStatusInTrash = "in_trash"
	LinkedEmailStatusDeleted = "deleted"
)

// LinkedEmailResource is the resolved private Outpost-only email linked to a
// Calendar event. Strictly local to Outpost's DB and HTTP API; never
// serialized into iCalendar VEVENTs, CalDAV, Google sync, or invitee emails.
type LinkedEmailResource struct {
	MessageID       string  `json:"message_id" doc:"Current resolved Mail message ID (msg_...), or the last stored message ID when deleted."`
	Status          string  `json:"status" enum:"live,in_trash,deleted" doc:"Live resolution status of the linked email (live, in_trash, or deleted)."`
	Subject         string  `json:"subject" doc:"Current email subject, or the last-known subject snapshot when in Trash or deleted."`
	Sender          *string `json:"sender,omitempty" doc:"Email sender display name or address snapshot."`
	SentAt          *string `json:"sent_at,omitempty" doc:"Email sent/received RFC3339 timestamp snapshot."`
	MessageIDHeader *string `json:"message_id_header,omitempty" doc:"Normalized RFC Message-ID header without angle brackets, when present."`
	ThreadID        *string `json:"thread_id,omitempty" doc:"Resolved Mail conversation/thread ID for navigation (live or in_trash emails)."`
	AccountID       *string `json:"account_id,omitempty" doc:"Resolved or stored Mail Account ID."`
	FolderID        *string `json:"folder_id,omitempty" doc:"Resolved Mail Folder ID (live or in_trash emails)."`
}

// LinkedEmailPatch distinguishes an omitted linked_email_id (Set == false,
// keep existing link) from an explicit clear (Set == true, MessageID == "") or
// an explicit attach/replace (Set == true, MessageID != "").
type LinkedEmailPatch struct {
	Set       bool
	MessageID string
}

func normalizeEmailMessageID(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "<")
	s = strings.TrimSuffix(s, ">")
	return strings.TrimSpace(s)
}

func emailSenderDisplay(fromName, fromAddress string) string {
	if name := strings.TrimSpace(fromName); name != "" {
		return name
	}
	return strings.TrimSpace(fromAddress)
}

func firstNonEmptyString(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func stringPtrOrNil(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

// pickBestCalendarMailCopy orders candidate mail_messages sharing a Workspace +
// Message-ID using the same deterministic priority as Tasks:
//  1. Non-Trash folder copies ahead of Trash-role folder copies
//  2. Preferred mail_account_id as a tie-breaker only
//  3. Non-Spam folder copies ahead of Spam-role folder copies
//  4. Newest received_at, then newest id
func pickBestCalendarMailCopy(rows []sqlcgen.FindCalendarLinkMailMessagesByMessageIDRow, preferredAccountID string) sqlcgen.FindCalendarLinkMailMessagesByMessageIDRow {
	best := rows[0]
	for _, cand := range rows[1:] {
		if compareCalendarMailCopy(cand, best, preferredAccountID) < 0 {
			best = cand
		}
	}
	return best
}

func compareCalendarMailCopy(a, b sqlcgen.FindCalendarLinkMailMessagesByMessageIDRow, preferredAccountID string) int {
	aTrash := 0
	if a.FolderRole == "trash" {
		aTrash = 1
	}
	bTrash := 0
	if b.FolderRole == "trash" {
		bTrash = 1
	}
	if c := cmp.Compare(aTrash, bTrash); c != 0 {
		return c
	}
	if preferredAccountID != "" {
		aPref := 1
		if a.MailAccountID == preferredAccountID {
			aPref = 0
		}
		bPref := 1
		if b.MailAccountID == preferredAccountID {
			bPref = 0
		}
		if c := cmp.Compare(aPref, bPref); c != 0 {
			return c
		}
	}
	aSpam := 0
	if a.FolderRole == "spam" {
		aSpam = 1
	}
	bSpam := 0
	if b.FolderRole == "spam" {
		bSpam = 1
	}
	if c := cmp.Compare(aSpam, bSpam); c != 0 {
		return c
	}
	if c := cmp.Compare(b.ReceivedAt, a.ReceivedAt); c != 0 {
		return c
	}
	return cmp.Compare(b.ID, a.ID)
}

func applyEventEmailLinkTx(ctx context.Context, q *sqlcgen.Queries, now time.Time, workspaceID, eventID string, patch LinkedEmailPatch) error {
	if !patch.Set {
		return nil
	}
	targetID := strings.TrimSpace(patch.MessageID)
	if targetID == "" {
		return q.DeleteCalendarEventEmailLink(ctx, sqlcgen.DeleteCalendarEventEmailLinkParams{
			WorkspaceID: workspaceID,
			EventID:     eventID,
		})
	}
	nowStr := now.UTC().Format(time.RFC3339)

	msg, err := q.GetCalendarLinkMailMessageByID(ctx, sqlcgen.GetCalendarLinkMailMessageByIDParams{
		WorkspaceID: workspaceID,
		ID:          targetID,
	})
	if err == nil {
		return q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
			EventID:         eventID,
			WorkspaceID:     workspaceID,
			MessageID:       msg.ID,
			MailAccountID:   msg.MailAccountID,
			MessageIDHeader: normalizeEmailMessageID(msg.MessageIDHeader),
			Subject:         strings.TrimSpace(msg.Subject),
			Sender:          emailSenderDisplay(msg.FromName, msg.FromAddress),
			SentAt:          firstNonEmptyString(msg.SentAt, msg.ReceivedAt),
			CreatedAt:       nowStr,
			UpdatedAt:       nowStr,
		})
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	// If the caller re-submitted the already-linked message ID for this event
	// and that copy has since moved or been deleted, heal via Message-ID or keep
	// the existing snapshot rather than failing with 404.
	existing, eErr := q.GetCalendarEventEmailLink(ctx, sqlcgen.GetCalendarEventEmailLinkParams{
		WorkspaceID: workspaceID,
		EventID:     eventID,
	})
	if eErr == nil && existing.MessageID == targetID {
		if msgID := normalizeEmailMessageID(existing.MessageIDHeader); msgID != "" {
			candidates, fErr := q.FindCalendarLinkMailMessagesByMessageID(ctx, sqlcgen.FindCalendarLinkMailMessagesByMessageIDParams{
				WorkspaceID:     workspaceID,
				MessageIDHeader: msgID,
			})
			if fErr != nil {
				return fErr
			}
			if len(candidates) > 0 {
				best := pickBestCalendarMailCopy(candidates, existing.MailAccountID)
				return q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
					EventID:         eventID,
					WorkspaceID:     workspaceID,
					MessageID:       best.ID,
					MailAccountID:   best.MailAccountID,
					MessageIDHeader: firstNonEmptyString(normalizeEmailMessageID(best.MessageIDHeader), msgID),
					Subject:         firstNonEmptyString(best.Subject, existing.Subject),
					Sender:          firstNonEmptyString(emailSenderDisplay(best.FromName, best.FromAddress), existing.Sender),
					SentAt:          firstNonEmptyString(best.SentAt, best.ReceivedAt, existing.SentAt),
					CreatedAt:       existing.CreatedAt,
					UpdatedAt:       nowStr,
				})
			}
		}
		return nil
	}
	if eErr != nil && !errors.Is(eErr, sql.ErrNoRows) {
		return eErr
	}

	return httpx.NewProblem(404, "not_found", "Linked email not found.")
}

func copyEventEmailLinkTx(ctx context.Context, q *sqlcgen.Queries, now time.Time, workspaceID, sourceEventID, targetEventID string) error {
	existing, err := q.GetCalendarEventEmailLink(ctx, sqlcgen.GetCalendarEventEmailLinkParams{
		WorkspaceID: workspaceID,
		EventID:     sourceEventID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	nowStr := now.UTC().Format(time.RFC3339)
	return q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
		EventID:         targetEventID,
		WorkspaceID:     workspaceID,
		MessageID:       existing.MessageID,
		MailAccountID:   existing.MailAccountID,
		MessageIDHeader: existing.MessageIDHeader,
		Subject:         existing.Subject,
		Sender:          existing.Sender,
		SentAt:          existing.SentAt,
		CreatedAt:       nowStr,
		UpdatedAt:       nowStr,
	})
}

func resolveEventEmailLinkTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, eventID string) (*LinkedEmailResource, error) {
	row, err := q.GetCalendarEventEmailLink(ctx, sqlcgen.GetCalendarEventEmailLinkParams{
		WorkspaceID: workspaceID,
		EventID:     eventID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}

	msg, err := q.GetCalendarLinkMailMessageByID(ctx, sqlcgen.GetCalendarLinkMailMessageByIDParams{
		WorkspaceID: workspaceID,
		ID:          row.MessageID,
	})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}

	if err == nil && msg.FolderRole != "trash" {
		res := calendarLinkedEmailFromMessage(
			msg.ID, msg.MailAccountID, msg.FolderID, msg.ThreadID,
			msg.MessageIDHeader, msg.Subject, msg.FromName, msg.FromAddress,
			msg.SentAt, msg.ReceivedAt, LinkedEmailStatusLive, row,
		)
		return &res, nil
	}

	// Stored msg_ ID is either gone (e.g. moved/archived under a new UID) or
	// currently in a Trash-role folder. Look across the Workspace by Message-ID
	// (mail_account_id is tie-breaker only).
	storedFoundInTrash := err == nil
	msgID := normalizeEmailMessageID(row.MessageIDHeader)
	if storedFoundInTrash && msgID == "" {
		msgID = normalizeEmailMessageID(msg.MessageIDHeader)
	}
	if msgID != "" {
		candidates, fErr := q.FindCalendarLinkMailMessagesByMessageID(ctx, sqlcgen.FindCalendarLinkMailMessagesByMessageIDParams{
			WorkspaceID:     workspaceID,
			MessageIDHeader: msgID,
		})
		if fErr != nil {
			return nil, fErr
		}
		if len(candidates) > 0 {
			best := pickBestCalendarMailCopy(candidates, row.MailAccountID)
			status := LinkedEmailStatusLive
			if best.FolderRole == "trash" {
				// Non-Trash sorts strictly ahead of Trash, so every remaining copy sits in Trash.
				status = LinkedEmailStatusInTrash
				if storedFoundInTrash {
					res := calendarLinkedEmailFromMessage(
						msg.ID, msg.MailAccountID, msg.FolderID, msg.ThreadID,
						msg.MessageIDHeader, msg.Subject, msg.FromName, msg.FromAddress,
						msg.SentAt, msg.ReceivedAt, LinkedEmailStatusInTrash, row,
					)
					return &res, nil
				}
			}
			res := calendarLinkedEmailFromMessage(
				best.ID, best.MailAccountID, best.FolderID, best.ThreadID,
				best.MessageIDHeader, best.Subject, best.FromName, best.FromAddress,
				best.SentAt, best.ReceivedAt, status, row,
			)
			return &res, nil
		}
	}

	if storedFoundInTrash {
		res := calendarLinkedEmailFromMessage(
			msg.ID, msg.MailAccountID, msg.FolderID, msg.ThreadID,
			msg.MessageIDHeader, msg.Subject, msg.FromName, msg.FromAddress,
			msg.SentAt, msg.ReceivedAt, LinkedEmailStatusInTrash, row,
		)
		return &res, nil
	}

	return &LinkedEmailResource{
		MessageID:       row.MessageID,
		Status:          LinkedEmailStatusDeleted,
		Subject:         row.Subject,
		Sender:          stringPtrOrNil(row.Sender),
		SentAt:          stringPtrOrNil(row.SentAt),
		MessageIDHeader: stringPtrOrNil(row.MessageIDHeader),
		AccountID:       stringPtrOrNil(row.MailAccountID),
	}, nil
}

func calendarLinkedEmailFromMessage(
	id, accountID, folderID, threadID, msgIDHeader, subject, fromName, fromAddr, sentAt, receivedAt, status string,
	stored sqlcgen.CalendarEventEmailLink,
) LinkedEmailResource {
	subj := firstNonEmptyString(subject, stored.Subject)
	sender := firstNonEmptyString(emailSenderDisplay(fromName, fromAddr), stored.Sender)
	date := firstNonEmptyString(sentAt, receivedAt, stored.SentAt)
	normMsgID := firstNonEmptyString(normalizeEmailMessageID(msgIDHeader), normalizeEmailMessageID(stored.MessageIDHeader))
	return LinkedEmailResource{
		MessageID:       id,
		Status:          status,
		Subject:         subj,
		Sender:          stringPtrOrNil(sender),
		SentAt:          stringPtrOrNil(date),
		MessageIDHeader: stringPtrOrNil(normMsgID),
		ThreadID:        stringPtrOrNil(threadID),
		AccountID:       stringPtrOrNil(accountID),
		FolderID:        stringPtrOrNil(folderID),
	}
}
