package mail

import (
	"context"
	"sort"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail/threading"
)

// maxRethreadMessages caps how many stored messages one sync batch threads
// again. A conversation bigger than this (a huge mailing-list thread, or many
// messages that all name the same parent) is only added to, never regrouped,
// so a hostile sender cannot make every new batch reread it.
const maxRethreadMessages = 2000

// sqlInChunk keeps IN (...) lists well under SQLite's variable limit.
const sqlInChunk = 500

// threadRow is what threading needs from a stored message.
type threadRow struct {
	ID         string
	ThreadID   string
	MessageID  string
	InReplyTo  string
	References string
	ReceivedAt string
}

// threadMessagesTx puts messages just stored in one Mail Account into
// conversations, inside the caller's write transaction. It records each
// message's header IDs, finds the conversations those IDs reach, threads them
// again together with the new messages, and gives every resulting conversation
// a thr_ ID, keeping existing IDs wherever it can.
func (s *Service) threadMessagesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, messageIDs []string) error {
	if len(messageIDs) == 0 {
		return nil
	}
	batch, err := loadThreadRowsByIDs(ctx, q, workspaceID, accountID, messageIDs)
	if err != nil {
		return err
	}
	keys, err := recordThreadRefs(ctx, q, workspaceID, accountID, batch)
	if err != nil {
		return err
	}

	// Messages that share a header ID with the batch, and the conversations
	// they are in.
	related := map[string]struct{}{}
	for _, chunk := range chunks(keys) {
		ids, err := q.ListMailMessageIDsByRefs(ctx, sqlcgen.ListMailMessageIDsByRefsParams{
			WorkspaceID: workspaceID, MailAccountID: accountID, Refs: chunk,
		})
		if err != nil {
			return err
		}
		for _, id := range ids {
			related[id] = struct{}{}
		}
	}
	relatedRows, err := loadThreadRowsByIDs(ctx, q, workspaceID, accountID, setKeys(related))
	if err != nil {
		return err
	}
	threads := map[string]struct{}{}
	for _, r := range append(relatedRows, batch...) {
		if r.ThreadID != "" {
			threads[r.ThreadID] = struct{}{}
		}
	}
	threadIDs := setKeys(threads)

	var size int64
	for _, chunk := range chunks(threadIDs) {
		n, err := q.CountMailThreadMessages(ctx, sqlcgen.CountMailThreadMessagesParams{
			WorkspaceID: workspaceID, MailAccountID: accountID, ThreadIds: chunk,
		})
		if err != nil {
			return err
		}
		size += n
	}

	isNew := make(map[string]bool, len(batch))
	for _, r := range batch {
		isNew[r.ID] = r.ThreadID == ""
	}
	rows := mergeRows(batch, relatedRows)
	onlyNew := false
	if size > maxRethreadMessages {
		// Too big to regroup: thread the new messages against the messages
		// they name, and move only messages that have no conversation yet.
		onlyNew = true
	} else {
		for _, chunk := range chunks(threadIDs) {
			more, err := q.ListMailThreadingRowsByThreads(ctx, sqlcgen.ListMailThreadingRowsByThreadsParams{
				WorkspaceID: workspaceID, MailAccountID: accountID, ThreadIds: chunk,
			})
			if err != nil {
				return err
			}
			for _, r := range more {
				rows = mergeRows(rows, []threadRow{{
					ID: r.ID, ThreadID: r.ThreadID, MessageID: r.MessageIDHeader,
					InReplyTo: r.InReplyTo, References: r.ReferencesJson, ReceivedAt: r.ReceivedAt,
				}})
			}
		}
	}
	return s.assignThreads(ctx, q, workspaceID, rows, func(r threadRow) bool { return !onlyNew || isNew[r.ID] })
}

// rethreadAccount threads every stored message of a Mail Account from
// scratch, once, for mail synced before conversations existed.
func (s *Service) rethreadAccount(ctx context.Context, workspaceID, accountID string) error {
	pending, err := s.store.Queries().MailThreadBackfillPending(ctx, sqlcgen.MailThreadBackfillPendingParams{
		WorkspaceID: workspaceID, MailAccountID: accountID,
	})
	if err != nil || !pending {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		all, err := q.ListMailThreadingRowsForAccount(ctx, sqlcgen.ListMailThreadingRowsForAccountParams{
			WorkspaceID: workspaceID, MailAccountID: accountID,
		})
		if err != nil {
			return err
		}
		rows := make([]threadRow, len(all))
		for i, r := range all {
			rows[i] = threadRow{
				ID: r.ID, ThreadID: r.ThreadID, MessageID: r.MessageIDHeader,
				InReplyTo: r.InReplyTo, References: r.ReferencesJson, ReceivedAt: r.ReceivedAt,
			}
		}
		if _, err := recordThreadRefs(ctx, q, workspaceID, accountID, rows); err != nil {
			return err
		}
		if err := s.assignThreads(ctx, q, workspaceID, rows, func(threadRow) bool { return true }); err != nil {
			return err
		}
		return q.DeleteMailThreadBackfill(ctx, sqlcgen.DeleteMailThreadBackfillParams{
			WorkspaceID: workspaceID, MailAccountID: accountID,
		})
	})
}

// assignThreads groups rows with JWZ and writes a thread ID onto every row
// that may move. Each group keeps the thread ID most of its rows already
// carry (ties go to the ID of its oldest such row); bigger groups choose
// first, and a group whose candidates are all taken gets a new thr_ ID.
func (s *Service) assignThreads(ctx context.Context, q *sqlcgen.Queries, workspaceID string, rows []threadRow, mayMove func(threadRow) bool) error {
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].ReceivedAt != rows[j].ReceivedAt {
			return rows[i].ReceivedAt < rows[j].ReceivedAt
		}
		return rows[i].ID < rows[j].ID
	})
	byID := make(map[string]threadRow, len(rows))
	msgs := make([]threading.Message, len(rows))
	for i, r := range rows {
		byID[r.ID] = r
		msgs[i] = threading.Message{
			ID: r.ID, MessageID: r.MessageID, InReplyTo: r.InReplyTo, References: decodeStringSlice(r.References),
		}
	}
	groups := threading.Group(msgs)
	order := make([]int, len(groups))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool {
		return len(groups[order[a]].MessageIDs) > len(groups[order[b]].MessageIDs)
	})

	used := map[string]bool{}
	now := db.FormatTime(s.clock.Now().UTC())
	for _, gi := range order {
		members := groups[gi].MessageIDs // oldest first
		votes := map[string]int{}
		var candidates []string
		for _, mid := range members {
			t := byID[mid].ThreadID
			if t == "" {
				continue
			}
			if votes[t] == 0 {
				candidates = append(candidates, t)
			}
			votes[t]++
		}
		sort.SliceStable(candidates, func(a, b int) bool { return votes[candidates[a]] > votes[candidates[b]] })
		threadID := ""
		for _, c := range candidates {
			if !used[c] {
				threadID = c
				break
			}
		}
		if threadID == "" {
			var err error
			if threadID, err = id.New(id.PrefixThread); err != nil {
				return err
			}
		}
		used[threadID] = true
		for _, mid := range members {
			r := byID[mid]
			if r.ThreadID == threadID || (r.ThreadID != "" && !mayMove(r)) {
				continue
			}
			if err := q.SetMailMessageThreadID(ctx, sqlcgen.SetMailMessageThreadIDParams{
				ThreadID: threadID, UpdatedAt: now, WorkspaceID: workspaceID, ID: mid,
			}); err != nil {
				return err
			}
		}
	}
	return nil
}

// recordThreadRefs stores each row's header IDs and returns them all.
func recordThreadRefs(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, rows []threadRow) ([]string, error) {
	all := map[string]struct{}{}
	for _, r := range rows {
		own, refs := threading.Keys(threading.Message{
			MessageID: r.MessageID, InReplyTo: r.InReplyTo, References: decodeStringSlice(r.References),
		})
		if own != "" {
			refs = append(refs, own)
		}
		for _, ref := range refs {
			all[ref] = struct{}{}
			if err := q.InsertMailMessageRef(ctx, sqlcgen.InsertMailMessageRefParams{
				MessageID: r.ID, WorkspaceID: workspaceID, MailAccountID: accountID, Ref: ref,
			}); err != nil {
				return nil, err
			}
		}
	}
	return setKeys(all), nil
}

func loadThreadRowsByIDs(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, ids []string) ([]threadRow, error) {
	var out []threadRow
	for _, chunk := range chunks(ids) {
		rows, err := q.ListMailThreadingRowsByIDs(ctx, sqlcgen.ListMailThreadingRowsByIDsParams{
			WorkspaceID: workspaceID, MailAccountID: accountID, Ids: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			out = append(out, threadRow{
				ID: r.ID, ThreadID: r.ThreadID, MessageID: r.MessageIDHeader,
				InReplyTo: r.InReplyTo, References: r.ReferencesJson, ReceivedAt: r.ReceivedAt,
			})
		}
	}
	return out, nil
}

func mergeRows(a, b []threadRow) []threadRow {
	seen := make(map[string]struct{}, len(a)+len(b))
	out := make([]threadRow, 0, len(a)+len(b))
	for _, list := range [][]threadRow{a, b} {
		for _, r := range list {
			if _, ok := seen[r.ID]; ok {
				continue
			}
			seen[r.ID] = struct{}{}
			out = append(out, r)
		}
	}
	return out
}

func setKeys(m map[string]struct{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func chunks(items []string) [][]string {
	var out [][]string
	for len(items) > sqlInChunk {
		out = append(out, items[:sqlInChunk])
		items = items[sqlInChunk:]
	}
	if len(items) > 0 {
		out = append(out, items)
	}
	return out
}
