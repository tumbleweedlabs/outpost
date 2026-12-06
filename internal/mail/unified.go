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
// received_at or sort_at (db.TimestampFormat), and an ID above any typed ID.
const (
	firstPageReceivedAt = "9999-12-31T23:59:59.999999Z"
	firstPageID         = "~"
)

func (f messageFilter) before() (sortAt, id string) {
	if !f.hasCursor {
		return firstPageReceivedAt, firstPageID
	}
	return f.cursorSortAt, f.cursorID
}

func (f messageFilter) beforePinned() (pinnedAt, sortAt, id string) {
	if !f.hasCursor {
		return firstPageReceivedAt, firstPageReceivedAt, firstPageID
	}
	return f.cursorPinnedAt, f.cursorSortAt, f.cursorID
}

// conversationHead pairs a conversation's newest row in a folder/view with
// the conversation's effective pinned_at timestamp (empty when unpinned).
type conversationHead struct {
	row      sqlcgen.MailMessage
	pinnedAt string
}

// listMessageRows returns up to pageSize messages of a folder or view, newest
// first (or pinned first in Inbox and All Inboxes), after the filter's cursor.
func (s *Service) listMessageRows(ctx context.Context, workspaceID string, f messageFilter, pageSize int64) ([]sqlcgen.MailMessage, error) {
	q := s.store.Queries()
	if f.folderID != "" {
		if f.pinnedFirst() {
			beforePin, beforeAt, beforeID := f.beforePinned()
			return q.ListMailFolderMessagesPinnedBefore(ctx, sqlcgen.ListMailFolderMessagesPinnedBeforeParams{
				WorkspaceID:    workspaceID,
				FolderID:       f.folderID,
				BeforePinnedAt: beforePin,
				BeforeSortAt:   beforeAt,
				BeforeID:       beforeID,
				PageSize:       pageSize,
			})
		}
		return q.ListMailMessages(ctx, sqlcgen.ListMailMessagesParams{
			WorkspaceID:  workspaceID,
			AccountID:    f.accountID,
			FolderID:     f.folderID,
			ViewFilter:   f.view,
			CursorSortAt: f.cursorSortAt,
			CursorID:     f.cursorID,
			PageSize:     pageSize,
		})
	}
	beforeAt, beforeID := f.before()
	switch f.view {
	case ViewAllMail:
		return q.ListMailAllMailMessagesBefore(ctx, sqlcgen.ListMailAllMailMessagesBeforeParams{
			WorkspaceID: workspaceID, AccountID: f.accountID,
			BeforeSortAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	case ViewFlagged:
		return q.ListMailFlaggedMessagesBefore(ctx, sqlcgen.ListMailFlaggedMessagesBeforeParams{
			WorkspaceID: workspaceID, AccountID: f.accountID,
			BeforeSortAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	}
	if f.pinnedFirst() {
		beforePin, beforeAt, beforeID := f.beforePinned()
		return s.mergeViewFoldersWith(ctx, q, workspaceID, f, pageSize, false, mergePinnedFirst, func(folderID string) ([]sqlcgen.MailMessage, error) {
			return q.ListMailFolderMessagesPinnedBefore(ctx, sqlcgen.ListMailFolderMessagesPinnedBeforeParams{
				WorkspaceID:    workspaceID,
				FolderID:       folderID,
				BeforePinnedAt: beforePin,
				BeforeSortAt:   beforeAt,
				BeforeID:       beforeID,
				PageSize:       pageSize,
			})
		})
	}
	return s.mergeViewFoldersWith(ctx, q, workspaceID, f, pageSize, false, mergeNewestFirst, func(folderID string) ([]sqlcgen.MailMessage, error) {
		return q.ListMailFolderMessagesBefore(ctx, sqlcgen.ListMailFolderMessagesBeforeParams{
			WorkspaceID: workspaceID, FolderID: folderID,
			BeforeSortAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	})
}

// listConversationHeadRows returns up to pageSize conversation heads (each
// conversation's newest message in the folder or view), newest first (or
// pinned first in Inbox and All Inboxes), after the filter's cursor.
func (s *Service) listConversationHeadRows(ctx context.Context, q *sqlcgen.Queries, workspaceID string, f messageFilter, pageSize int64) ([]conversationHead, error) {
	wrap := func(rows []sqlcgen.MailMessage) []conversationHead {
		out := make([]conversationHead, len(rows))
		for i, r := range rows {
			out[i] = conversationHead{row: r}
		}
		return out
	}
	if f.folderID != "" {
		if f.pinnedFirst() {
			return listFolderPinnedConversations(ctx, q, workspaceID, f.folderID, f, pageSize)
		}
		rows, err := q.ListMailConversationHeads(ctx, sqlcgen.ListMailConversationHeadsParams{
			WorkspaceID:  workspaceID,
			AccountID:    f.accountID,
			FolderID:     f.folderID,
			ViewFilter:   f.view,
			CursorSortAt: f.cursorSortAt,
			CursorID:     f.cursorID,
			PageSize:     pageSize,
		})
		if err != nil {
			return nil, err
		}
		return wrap(rows), nil
	}
	beforeAt, beforeID := f.before()
	switch f.view {
	case ViewAllMail:
		rows, err := q.ListMailAllMailConversationHeadsBefore(ctx, sqlcgen.ListMailAllMailConversationHeadsBeforeParams{
			WorkspaceID: workspaceID, AccountID: f.accountID,
			BeforeSortAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
		if err != nil {
			return nil, err
		}
		return wrap(rows), nil
	case ViewFlagged:
		rows, err := q.ListMailFlaggedConversationHeadsBefore(ctx, sqlcgen.ListMailFlaggedConversationHeadsBeforeParams{
			WorkspaceID: workspaceID, AccountID: f.accountID,
			BeforeSortAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
		if err != nil {
			return nil, err
		}
		return wrap(rows), nil
	}
	if f.pinnedFirst() {
		return s.mergePinnedConversationFolders(ctx, q, workspaceID, f, pageSize)
	}
	rows, err := s.mergeViewFoldersWith(ctx, q, workspaceID, f, pageSize, true, mergeNewestFirst, func(folderID string) ([]sqlcgen.MailMessage, error) {
		return q.ListMailFolderConversationHeadsBefore(ctx, sqlcgen.ListMailFolderConversationHeadsBeforeParams{
			WorkspaceID: workspaceID, FolderID: folderID,
			BeforeSortAt: beforeAt, BeforeID: beforeID, PageSize: pageSize,
		})
	})
	if err != nil {
		return nil, err
	}
	return wrap(rows), nil
}

// listFolderPinnedConversations returns up to pageSize conversation heads in
// folderID, pinned conversations first (by conversation pinned_at DESC) then
// unpinned conversations (by sort_at DESC, id DESC).
func listFolderPinnedConversations(ctx context.Context, q *sqlcgen.Queries, workspaceID, folderID string, f messageFilter, pageSize int64) ([]conversationHead, error) {
	beforePin, beforeAt, beforeID := f.beforePinned()
	out := make([]conversationHead, 0, pageSize)
	if beforePin != "" {
		pinnedRows, err := q.ListMailFolderPinnedConversationHeadsBefore(ctx, sqlcgen.ListMailFolderPinnedConversationHeadsBeforeParams{
			WorkspaceID:    workspaceID,
			FolderID:       folderID,
			BeforePinnedAt: beforePin,
			BeforeSortAt:   beforeAt,
			BeforeID:       beforeID,
			PageSize:       pageSize,
		})
		if err != nil {
			return nil, err
		}
		for _, r := range pinnedRows {
			out = append(out, conversationHead{row: r.MailMessage, pinnedAt: r.ConvPinnedAt})
		}
	}
	if int64(len(out)) < pageSize {
		unpinnedSortAt, unpinnedID := firstPageReceivedAt, firstPageID
		if beforePin == "" {
			unpinnedSortAt, unpinnedID = beforeAt, beforeID
		}
		unpinnedRows, err := q.ListMailFolderUnpinnedConversationHeadsBefore(ctx, sqlcgen.ListMailFolderUnpinnedConversationHeadsBeforeParams{
			WorkspaceID:  workspaceID,
			FolderID:     folderID,
			BeforeSortAt: unpinnedSortAt,
			BeforeID:     unpinnedID,
			PageSize:     pageSize - int64(len(out)),
		})
		if err != nil {
			return nil, err
		}
		for _, r := range unpinnedRows {
			out = append(out, conversationHead{row: r})
		}
	}
	return out, nil
}

func (s *Service) listUnifiedViewFolders(ctx context.Context, q *sqlcgen.Queries, workspaceID string, f messageFilter) ([]string, error) {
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
	return q.ListMailUnifiedFolders(ctx, sqlcgen.ListMailUnifiedFoldersParams{
		WorkspaceID:    workspaceID,
		Role:           role,
		AccountID:      f.accountID,
		AllInboxesOnly: allInboxesOnly,
	})
}

// mergeViewFoldersWith reads a role-based view (All Inboxes, Drafts, Sent): it
// lists the top pageSize rows of the role's folder in each account and keeps
// the top pageSize of them all using mergeFn.
func (s *Service) mergeViewFoldersWith(
	ctx context.Context, q *sqlcgen.Queries, workspaceID string, f messageFilter, pageSize int64, oneRowPerThread bool,
	mergeFn func(a, b []sqlcgen.MailMessage, limit int, oneRowPerThread bool) []sqlcgen.MailMessage,
	list func(folderID string) ([]sqlcgen.MailMessage, error),
) ([]sqlcgen.MailMessage, error) {
	folderIDs, err := s.listUnifiedViewFolders(ctx, q, workspaceID, f)
	if err != nil {
		return nil, err
	}
	var merged []sqlcgen.MailMessage
	for _, folderID := range folderIDs {
		rows, err := list(folderID)
		if err != nil {
			return nil, err
		}
		merged = mergeFn(merged, rows, int(pageSize), oneRowPerThread)
	}
	return merged, nil
}

func (s *Service) mergePinnedConversationFolders(ctx context.Context, q *sqlcgen.Queries, workspaceID string, f messageFilter, pageSize int64) ([]conversationHead, error) {
	folderIDs, err := s.listUnifiedViewFolders(ctx, q, workspaceID, f)
	if err != nil {
		return nil, err
	}
	var merged []conversationHead
	for _, folderID := range folderIDs {
		rows, err := listFolderPinnedConversations(ctx, q, workspaceID, folderID, f, pageSize)
		if err != nil {
			return nil, err
		}
		merged = mergePinnedConversationHeads(merged, rows, int(pageSize))
	}
	return merged, nil
}

// mergeNewestFirst merges two lists already ordered newest first by
// (sort_at, id) and keeps the first limit rows. With oneRowPerThread set,
// a later row of a conversation already kept is dropped.
func mergeNewestFirst(a, b []sqlcgen.MailMessage, limit int, oneRowPerThread bool) []sqlcgen.MailMessage {
	return mergeRowsBy(a, b, limit, oneRowPerThread, newerRow)
}

// mergePinnedFirst merges two lists already ordered pinned first by
// (pinned_at DESC, sort_at DESC, id DESC) and keeps the first limit rows.
func mergePinnedFirst(a, b []sqlcgen.MailMessage, limit int, oneRowPerThread bool) []sqlcgen.MailMessage {
	return mergeRowsBy(a, b, limit, oneRowPerThread, newerPinnedRow)
}

func mergeRowsBy(a, b []sqlcgen.MailMessage, limit int, oneRowPerThread bool, before func(x, y sqlcgen.MailMessage) bool) []sqlcgen.MailMessage {
	out := make([]sqlcgen.MailMessage, 0, min(limit, len(a)+len(b)))
	seen := map[string]bool{}
	i, j := 0, 0
	for len(out) < limit && (i < len(a) || j < len(b)) {
		var next sqlcgen.MailMessage
		if j >= len(b) || (i < len(a) && before(a[i], b[j])) {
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

func mergePinnedConversationHeads(a, b []conversationHead, limit int) []conversationHead {
	out := make([]conversationHead, 0, min(limit, len(a)+len(b)))
	seen := map[string]bool{}
	i, j := 0, 0
	for len(out) < limit && (i < len(a) || j < len(b)) {
		var next conversationHead
		if j >= len(b) || (i < len(a) && newerPinnedHead(a[i], b[j])) {
			next = a[i]
			i++
		} else {
			next = b[j]
			j++
		}
		if next.row.ThreadID != "" {
			if seen[next.row.ThreadID] {
				continue
			}
			seen[next.row.ThreadID] = true
		}
		out = append(out, next)
	}
	return out
}

func newerRow(a, b sqlcgen.MailMessage) bool {
	if a.SortAt != b.SortAt {
		return a.SortAt > b.SortAt
	}
	return a.ID > b.ID
}

func newerPinnedRow(a, b sqlcgen.MailMessage) bool {
	if a.PinnedAt != b.PinnedAt {
		return a.PinnedAt > b.PinnedAt
	}
	return newerRow(a, b)
}

func newerPinnedHead(a, b conversationHead) bool {
	if a.pinnedAt != b.pinnedAt {
		return a.pinnedAt > b.pinnedAt
	}
	return newerRow(a.row, b.row)
}
