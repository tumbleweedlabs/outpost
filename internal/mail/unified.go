package mail

import (
	"context"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// Unified views list mail from every Mail Account of a Workspace. They are
// what GET /api/v1/mail/messages and /conversations list when no folder is
// given.
const (
	ViewAllInboxes = "all_inboxes"
	ViewFlagged    = "flagged"
	ViewDrafts     = "drafts"
	ViewSent       = "sent"
	ViewAllMail    = "all_mail"
	// ViewSnoozed lists the mail in each account's Snoozed folder.
	ViewSnoozed = "snoozed"
)

// viewFolderRole is the folder role a role-based view reads in each account.
var viewFolderRole = map[string]string{
	ViewAllInboxes: RoleInbox,
	ViewDrafts:     RoleDrafts,
	ViewSent:       RoleSent,
	ViewSnoozed:    RoleSnoozed,
}

func validMailView(view string) bool {
	switch view {
	case ViewAllInboxes, ViewFlagged, ViewDrafts, ViewSent, ViewAllMail, ViewSnoozed:
		return true
	}
	return false
}

// The bound the first page of a view starts below: later than any stored
// received_at (db.TimestampFormat), and an ID above any typed ID.
const (
	firstPageReceivedAt = "9999-12-31T23:59:59.999999Z"
	firstPageID         = "~"
)

func (f messageFilter) before() (receivedAt, id string) {
	if f.cursorReceivedAt == "" {
		return firstPageReceivedAt, firstPageID
	}
	return f.cursorReceivedAt, f.cursorID
}

// listMessageRows returns up to pageSize messages of a folder or view, newest
// first, after the filter's cursor.
func (s *Service) listMessageRows(ctx context.Context, workspaceID string, f messageFilter, pageSize int64) ([]sqlcgen.MailMessage, error) {
	q := s.store.Queries()
	if f.folderID != "" {
		return q.ListMailMessages(ctx, sqlcgen.ListMailMessagesParams{
			WorkspaceID:      workspaceID,
			AccountID:        f.accountID,
			FolderID:         f.folderID,
			ViewFilter:       f.view,
			CursorReceivedAt: f.cursorReceivedAt,
			CursorID:         f.cursorID,
			PageSize:         pageSize,
		})
	}
	beforeAt, beforeID := f.before()
	switch f.view {
	case ViewAllMail:
		return q.ListMailAllMailMessagesBefore(ctx, sqlcgen.ListMailAllMailMessagesBeforeParams{
			WorkspaceID: workspaceID, AccountID: f.accountID,
			BeforeReceivedAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	case ViewFlagged:
		return q.ListMailFlaggedMessagesBefore(ctx, sqlcgen.ListMailFlaggedMessagesBeforeParams{
			WorkspaceID: workspaceID, AccountID: f.accountID,
			BeforeReceivedAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	}
	return s.mergeViewFolders(ctx, workspaceID, f, pageSize, false, func(folderID string) ([]sqlcgen.MailMessage, error) {
		return q.ListMailFolderMessagesBefore(ctx, sqlcgen.ListMailFolderMessagesBeforeParams{
			WorkspaceID: workspaceID, FolderID: folderID,
			BeforeReceivedAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	})
}

// listConversationHeadRows returns up to pageSize conversation heads (each
// conversation's newest message in the folder or view), newest first, after
// the filter's cursor.
func (s *Service) listConversationHeadRows(ctx context.Context, workspaceID string, f messageFilter, pageSize int64) ([]sqlcgen.MailMessage, error) {
	q := s.store.Queries()
	if f.folderID != "" {
		return q.ListMailConversationHeads(ctx, sqlcgen.ListMailConversationHeadsParams{
			WorkspaceID:      workspaceID,
			AccountID:        f.accountID,
			FolderID:         f.folderID,
			ViewFilter:       f.view,
			CursorReceivedAt: f.cursorReceivedAt,
			CursorID:         f.cursorID,
			PageSize:         pageSize,
		})
	}
	beforeAt, beforeID := f.before()
	switch f.view {
	case ViewAllMail:
		return q.ListMailAllMailConversationHeadsBefore(ctx, sqlcgen.ListMailAllMailConversationHeadsBeforeParams{
			WorkspaceID: workspaceID, AccountID: f.accountID,
			BeforeReceivedAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	case ViewFlagged:
		return q.ListMailFlaggedConversationHeadsBefore(ctx, sqlcgen.ListMailFlaggedConversationHeadsBeforeParams{
			WorkspaceID: workspaceID, AccountID: f.accountID,
			BeforeReceivedAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	}
	return s.mergeViewFolders(ctx, workspaceID, f, pageSize, true, func(folderID string) ([]sqlcgen.MailMessage, error) {
		return q.ListMailFolderConversationHeadsBefore(ctx, sqlcgen.ListMailFolderConversationHeadsBeforeParams{
			WorkspaceID: workspaceID, FolderID: folderID,
			BeforeReceivedAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	})
}

// mergeViewFolders reads a role-based view (All Inboxes, Drafts, Sent): it
// lists the newest pageSize rows of the role's folder in each account and
// keeps the newest pageSize of them all. Each folder read is one index range,
// so a page costs pageSize rows per account however large the folders are.
// With oneRowPerThread set, a conversation shows once, at its newest row.
func (s *Service) mergeViewFolders(
	ctx context.Context, workspaceID string, f messageFilter, pageSize int64, oneRowPerThread bool,
	list func(folderID string) ([]sqlcgen.MailMessage, error),
) ([]sqlcgen.MailMessage, error) {
	role, ok := viewFolderRole[f.view]
	if !ok {
		return nil, fmt.Errorf("%w: unsupported mail view %q", ErrInvalidMessage, f.view)
	}
	// Leaving an account out of All Inboxes applies to the unified list; a
	// request for one account's inbox still lists it.
	allInboxesOnly := int64(0)
	if f.view == ViewAllInboxes && f.accountID == "" {
		allInboxesOnly = 1
	}
	folderIDs, err := s.store.Queries().ListMailUnifiedFolders(ctx, sqlcgen.ListMailUnifiedFoldersParams{
		WorkspaceID:    workspaceID,
		Role:           role,
		AccountID:      f.accountID,
		AllInboxesOnly: allInboxesOnly,
	})
	if err != nil {
		return nil, err
	}
	var merged []sqlcgen.MailMessage
	for _, folderID := range folderIDs {
		rows, err := list(folderID)
		if err != nil {
			return nil, err
		}
		merged = mergeNewestFirst(merged, rows, int(pageSize), oneRowPerThread)
	}
	return merged, nil
}

// mergeNewestFirst merges two lists already ordered newest first by
// (received_at, id) and keeps the first limit rows. With oneRowPerThread set,
// a later row of a conversation already kept is dropped.
func mergeNewestFirst(a, b []sqlcgen.MailMessage, limit int, oneRowPerThread bool) []sqlcgen.MailMessage {
	out := make([]sqlcgen.MailMessage, 0, min(limit, len(a)+len(b)))
	seen := map[string]bool{}
	i, j := 0, 0
	for len(out) < limit && (i < len(a) || j < len(b)) {
		var next sqlcgen.MailMessage
		if j >= len(b) || (i < len(a) && newerRow(a[i], b[j])) {
			next = a[i]
			i++
		} else {
			next = b[j]
			j++
		}
		if oneRowPerThread && next.ThreadID != "" {
			if seen[next.ThreadID] {
				continue
			}
			seen[next.ThreadID] = true
		}
		out = append(out, next)
	}
	return out
}

func newerRow(a, b sqlcgen.MailMessage) bool {
	if a.ReceivedAt != b.ReceivedAt {
		return a.ReceivedAt > b.ReceivedAt
	}
	return a.ID > b.ID
}
