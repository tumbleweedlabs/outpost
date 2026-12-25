package mail

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// mailExplainPlanDB wraps *sql.DB as a sqlcgen.DBTX and records SQLite's
// EXPLAIN QUERY PLAN for every real sqlc-generated query executed through it.
type mailExplainPlanDB struct {
	db    *sql.DB
	plans []string
}

func (e *mailExplainPlanDB) recordPlan(ctx context.Context, query string, args ...any) error {
	rows, err := e.db.QueryContext(ctx, "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()

	var lines []string
	for rows.Next() {
		var rowID, parent, notUsed int
		var detail string
		if err := rows.Scan(&rowID, &parent, &notUsed, &detail); err != nil {
			return err
		}
		lines = append(lines, detail)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	e.plans = append(e.plans, strings.Join(lines, "\n"))
	return nil
}

func (e *mailExplainPlanDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return e.db.ExecContext(ctx, query, args...)
}

func (e *mailExplainPlanDB) PrepareContext(ctx context.Context, query string) (*sql.Stmt, error) {
	return e.db.PrepareContext(ctx, query)
}

func (e *mailExplainPlanDB) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := e.recordPlan(ctx, query, args...); err != nil {
		return nil, err
	}
	return e.db.QueryContext(ctx, query, args...)
}

func (e *mailExplainPlanDB) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	_ = e.recordPlan(ctx, query, args...)
	return e.db.QueryRowContext(ctx, query, args...)
}

func (e *mailExplainPlanDB) lastPlan() string {
	if len(e.plans) == 0 {
		return ""
	}
	return e.plans[len(e.plans)-1]
}

type seededMailViewPlanWorkspace struct {
	wsID             string
	acctID           string
	inboxID          string
	archiveID        string
	billingFolderID  string
	ruleMoveID       string
	ruleArchiveID    string
	ruleSparseID     string
	denseVIPEmail    string
	sparseVIPEmail   string
	sampleMessageIDs []string
	sampleThreadID   string
}

func seedMailViewsQueryPlanWorkspace(t *testing.T, h *viewsTestHarness, now time.Time) seededMailViewPlanWorkspace {
	t.Helper()
	ctx := t.Context()
	nowStr := db.FormatTime(now)

	acctID := id.MustNew(id.PrefixMailAccount)
	inboxID := id.MustNew(id.PrefixMailFolder)
	archiveID := id.MustNew(id.PrefixMailFolder)
	billingFolderID := id.MustNew(id.PrefixMailFolder)
	ruleMoveID := id.MustNew(id.PrefixMailRule)
	ruleArchiveID := id.MustNew(id.PrefixMailRule)
	ruleSparseID := id.MustNew(id.PrefixMailRule)
	denseVIPID := id.MustNew(id.PrefixMailVIP)
	sparseVIPID := id.MustNew(id.PrefixMailVIP)
	denseVIPEmail := "ceo@vip-plan.test"
	sparseVIPEmail := "ghost@vip-plan.test"

	var sampleMessageIDs []string
	var sampleThreadID string

	err := h.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, _ *sqlcgen.Queries) error {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO mail_accounts (
				id, workspace_id, provider, name, email, imap_host, imap_port,
				imap_security, imap_username, created_at, updated_at
			) VALUES (?, ?, 'pop3', 'Plan Account', 'alice@example.test', 'pop.example.test', 995, 'tls', 'alice@example.test', ?, ?)`,
			acctID, h.wsID, nowStr, nowStr); err != nil {
			return err
		}
		for _, f := range []struct {
			id, name, role string
		}{
			{inboxID, "INBOX", RoleInbox},
			{archiveID, "Archive", RoleArchive},
			{billingFolderID, "Billing", ""},
		} {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO mail_folders (
					id, workspace_id, mail_account_id, imap_name, display_name, delimiter,
					role, selectable, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, '/', ?, 1, ?, ?)`,
				f.id, h.wsID, acctID, f.name, f.name, f.role, nowStr, nowStr); err != nil {
				return err
			}
		}

		// Seed three Rule-backed views: move_to_folder (dense), archive (dense), and sparse (0 rows).
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO mail_rules (
				id, workspace_id, mail_account_id, name, enabled, position, match_mode,
				conditions_json, actions_json, stop_processing, show_as_view, view_name,
				view_scope_folder_id, view_scope_archive, created_at, updated_at
			) VALUES
				(?, ?, ?, 'Billing Move', 1, 0, 'all', '[]', ?, 0, 1, 'Billing', ?, 0, ?, ?),
				(?, ?, '', 'Archive Feed', 1, 1, 'all', '[]', '[{"type":"archive"}]', 0, 1, 'Archive Feed', '', 1, ?, ?),
				(?, ?, '', 'Sparse Rule', 1, 2, 'all', '[]', '[]', 0, 1, 'Sparse Rule', '', 0, ?, ?)`,
			ruleMoveID, h.wsID, acctID, `[{"type":"move_to_folder","folder_id":"`+billingFolderID+`"}]`, billingFolderID, nowStr, nowStr,
			ruleArchiveID, h.wsID, nowStr, nowStr,
			ruleSparseID, h.wsID, nowStr, nowStr,
		); err != nil {
			return err
		}

		// Seed materialized VIPs (one dense with messages, one sparse with 0 messages).
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO mail_vips (id, workspace_id, contact_id, email_address, created_at) VALUES
				(?, ?, NULL, ?, ?),
				(?, ?, NULL, ?, ?)`,
			denseVIPID, h.wsID, denseVIPEmail, nowStr,
			sparseVIPID, h.wsID, sparseVIPEmail, nowStr,
		); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO mail_vip_emails (workspace_id, vip_id, email_address) VALUES
				(?, ?, ?),
				(?, ?, ?)`,
			h.wsID, denseVIPID, denseVIPEmail,
			h.wsID, sparseVIPID, sparseVIPEmail,
		); err != nil {
			return err
		}

		msgStmt, err := tx.PrepareContext(ctx, `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, view_override_key, subject, from_name, from_address,
				from_json, to_json, sent_at, received_at, sort_at, is_read, is_draft,
				body_fetched, created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'Sender', ?, '[]', '[]', ?, ?, ?, ?, 0, 1, ?, ?)`)
		if err != nil {
			return err
		}
		defer func() { _ = msgStmt.Close() }()

		viewStmt, err := tx.PrepareContext(ctx, `
			INSERT INTO mail_view_memberships (
				workspace_id, view_id, message_id, source, created_at, updated_at, sort_at
			) VALUES (?, ?, ?, 'auto', ?, ?, ?)`)
		if err != nil {
			return err
		}
		defer func() { _ = viewStmt.Close() }()

		// Seed 4,000 messages across Inbox, Archive, and Billing so SQLite's
		// query planner sees realistic table cardinalities after PRAGMA optimize.
		const totalMessages = 4000
		for i := range totalMessages {
			mid := id.MustNew(id.PrefixMessage)
			tid := id.MustNew(id.PrefixThread)
			if i == 0 {
				sampleThreadID = tid
			} else if i == 1 || i == 2 {
				tid = sampleThreadID
			}
			folderID := inboxID
			fromAddr := fmt.Sprintf("user-%04d@example.test", i)
			isRead := int64(1)
			if i < 60 {
				isRead = 0
			}
			if i%5 == 0 {
				folderID = archiveID
			} else if i%7 == 0 {
				folderID = billingFolderID
			}
			if i%20 == 0 {
				fromAddr = denseVIPEmail
				folderID = inboxID
			}
			ts := db.FormatTime(now.Add(-time.Duration(i) * time.Minute))
			if _, err := msgStmt.ExecContext(ctx,
				mid, h.wsID, acctID, folderID, int64(i+1), tid,
				fmt.Sprintf("<plan-%d@test>", i), fmt.Sprintf("plan-%d@test", i),
				fmt.Sprintf("Subject %d", i), fromAddr, ts, ts, ts, isRead, nowStr, nowStr,
			); err != nil {
				return err
			}
			if len(sampleMessageIDs) < 50 {
				sampleMessageIDs = append(sampleMessageIDs, mid)
			}
			if i%10 == 0 {
				if _, err := viewStmt.ExecContext(ctx, h.wsID, MailViewNotifications, mid, nowStr, nowStr, ts); err != nil {
					return err
				}
			}
			if i%7 == 0 {
				if _, err := viewStmt.ExecContext(ctx, h.wsID, ruleMoveID, mid, nowStr, nowStr, ts); err != nil {
					return err
				}
			}
			if i%5 == 0 {
				if _, err := viewStmt.ExecContext(ctx, h.wsID, ruleArchiveID, mid, nowStr, nowStr, ts); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("seed query plan workspace: %v", err)
	}
	if err := h.store.Optimize(ctx); err != nil {
		t.Fatalf("store.Optimize: %v", err)
	}
	return seededMailViewPlanWorkspace{
		wsID:             h.wsID,
		acctID:           acctID,
		inboxID:          inboxID,
		archiveID:        archiveID,
		billingFolderID:  billingFolderID,
		ruleMoveID:       ruleMoveID,
		ruleArchiveID:    ruleArchiveID,
		ruleSparseID:     ruleSparseID,
		denseVIPEmail:    denseVIPEmail,
		sparseVIPEmail:   sparseVIPEmail,
		sampleMessageIDs: sampleMessageIDs,
		sampleThreadID:   sampleThreadID,
	}
}

func assertIndexedPlanNoTempBTree(t *testing.T, name, plan string, wantSubstrings ...string) {
	t.Helper()
	if plan == "" {
		t.Fatalf("%s: empty EXPLAIN QUERY PLAN", name)
	}
	for _, forbidden := range []string{"SCAN ", "USE TEMP B-TREE", "json_each", "idx_mail_messages_ws_sort"} {
		if strings.Contains(plan, forbidden) {
			t.Fatalf("%s: forbidden %q in plan:\n%s", name, forbidden, plan)
		}
	}
	for _, want := range wantSubstrings {
		if !strings.Contains(plan, want) {
			t.Fatalf("%s: expected %q in plan:\n%s", name, want, plan)
		}
	}
}

func TestMailViewsAndVIPQueryPlansAreIndexBackedWithNoTempBTrees(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)
	ctx := t.Context()
	seeded := seedMailViewsQueryPlanWorkspace(t, h, now)

	explainDB := &mailExplainPlanDB{db: h.store.Reader()}
	q := sqlcgen.New(explainDB)

	// 1. Unread counts across all Mail Views (no json_each, no temp B-tree, unread partial covering index).
	unreadViewRows, err := q.ListUnreadMailViewMessageThreads(ctx, seeded.wsID)
	if err != nil {
		t.Fatalf("ListUnreadMailViewMessageThreads: %v", err)
	}
	if len(unreadViewRows) == 0 {
		t.Fatal("expected non-empty unread view rows")
	}
	assertIndexedPlanNoTempBTree(t, "ListUnreadMailViewMessageThreads", explainDB.lastPlan(),
		"idx_mail_messages_workspace_unread",
		"idx_mail_view_memberships_message_active",
	)

	// 2. Mail View message lists (built-in dense, built-in sparse, rule move_to_folder, rule archive, rule sparse).
	for _, tc := range []struct {
		name   string
		viewID string
	}{
		{"ListMailViewMessagesBefore(notifications)", MailViewNotifications},
		{"ListMailViewMessagesBefore(invites-sparse)", MailViewInvites},
		{"ListMailViewMessagesBefore(rule-move)", seeded.ruleMoveID},
		{"ListMailViewMessagesBefore(rule-archive)", seeded.ruleArchiveID},
		{"ListMailViewMessagesBefore(rule-sparse)", seeded.ruleSparseID},
	} {
		if _, err := q.ListMailViewMessagesBefore(ctx, sqlcgen.ListMailViewMessagesBeforeParams{
			ViewID:       tc.viewID,
			WorkspaceID:  seeded.wsID,
			BeforeSortAt: firstPageReceivedAt,
			BeforeID:     firstPageID,
			PageSize:     51,
		}); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		assertIndexedPlanNoTempBTree(t, tc.name, explainDB.lastPlan(),
			"idx_mail_view_memberships_active_sort",
		)
	}

	// 3. Mail View conversation head lists (built-in + rule-backed + sparse).
	for _, tc := range []struct {
		name   string
		viewID string
	}{
		{"ListMailViewConversationHeadsBefore(notifications)", MailViewNotifications},
		{"ListMailViewConversationHeadsBefore(invites-sparse)", MailViewInvites},
		{"ListMailViewConversationHeadsBefore(rule-move)", seeded.ruleMoveID},
		{"ListMailViewConversationHeadsBefore(rule-archive)", seeded.ruleArchiveID},
		{"ListMailViewConversationHeadsBefore(rule-sparse)", seeded.ruleSparseID},
	} {
		if _, err := q.ListMailViewConversationHeadsBefore(ctx, sqlcgen.ListMailViewConversationHeadsBeforeParams{
			ViewID:       tc.viewID,
			WorkspaceID:  seeded.wsID,
			BeforeSortAt: firstPageReceivedAt,
			BeforeID:     firstPageID,
			PageSize:     51,
		}); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		assertIndexedPlanNoTempBTree(t, tc.name, explainDB.lastPlan(),
			"idx_mail_view_memberships_active_sort",
		)
	}

	// 4. Batched active view lookup for message/conversation summaries.
	if _, err := q.ListActiveMailViewIDsForMessages(ctx, sqlcgen.ListActiveMailViewIDsForMessagesParams{
		WorkspaceID: seeded.wsID,
		MessageIds:  seeded.sampleMessageIDs,
	}); err != nil {
		t.Fatalf("ListActiveMailViewIDsForMessages: %v", err)
	}
	assertIndexedPlanNoTempBTree(t, "ListActiveMailViewIDsForMessages", explainDB.lastPlan(),
		"idx_mail_view_memberships_message_active",
	)

	// 5. Thread view membership lookup (built-in + rule-backed).
	for _, viewID := range []string{MailViewNotifications, seeded.ruleMoveID} {
		if _, err := q.ListActiveThreadMessagesForView(ctx, sqlcgen.ListActiveThreadMessagesForViewParams{
			ViewID:      viewID,
			WorkspaceID: seeded.wsID,
			ThreadID:    seeded.sampleThreadID,
		}); err != nil {
			t.Fatalf("ListActiveThreadMessagesForView(%s): %v", viewID, err)
		}
		assertIndexedPlanNoTempBTree(t, "ListActiveThreadMessagesForView("+viewID+")", explainDB.lastPlan(),
			"idx_mail_messages_thread",
		)
	}

	// 6. Resolved materialized VIP emails (covering PK, no vCard reads, no temp B-tree).
	vipEmails, err := q.ListResolvedMailVIPEmails(ctx, seeded.wsID)
	if err != nil {
		t.Fatalf("ListResolvedMailVIPEmails: %v", err)
	}
	if len(vipEmails) != 2 {
		t.Fatalf("ListResolvedMailVIPEmails = %v, want 2 emails", vipEmails)
	}
	assertIndexedPlanNoTempBTree(t, "ListResolvedMailVIPEmails", explainDB.lastPlan(),
		"mail_vip_emails",
	)

	// 7. Unread VIP mail counts (materialized mail_vip_emails + partial covering unread from index).
	unreadVIPRows, err := q.ListUnreadVIPMailMessageThreads(ctx, seeded.wsID)
	if err != nil {
		t.Fatalf("ListUnreadVIPMailMessageThreads: %v", err)
	}
	if len(unreadVIPRows) == 0 {
		t.Fatal("expected non-empty unread VIP rows")
	}
	assertIndexedPlanNoTempBTree(t, "ListUnreadVIPMailMessageThreads", explainDB.lastPlan(),
		"mail_vip_emails",
		"idx_mail_messages_workspace_from_unread",
	)

	// 8. VIP message list per email (dense and sparse, indexed by from+sort, no temp B-tree).
	for _, tc := range []struct {
		name  string
		email string
	}{
		{"ListVIPMailMessagesForEmailBefore(dense)", seeded.denseVIPEmail},
		{"ListVIPMailMessagesForEmailBefore(sparse)", seeded.sparseVIPEmail},
	} {
		if _, err := q.ListVIPMailMessagesForEmailBefore(ctx, sqlcgen.ListVIPMailMessagesForEmailBeforeParams{
			WorkspaceID:  seeded.wsID,
			VipEmail:     tc.email,
			BeforeSortAt: firstPageReceivedAt,
			BeforeID:     firstPageID,
			PageSize:     51,
		}); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		assertIndexedPlanNoTempBTree(t, tc.name, explainDB.lastPlan(),
			"idx_mail_messages_workspace_from_sort",
		)
	}

	// 9. VIP conversation head list per email (dense and sparse, indexed by from+sort + mail_vip_emails PK).
	for _, tc := range []struct {
		name  string
		email string
	}{
		{"ListVIPMailConversationHeadsForEmailBefore(dense)", seeded.denseVIPEmail},
		{"ListVIPMailConversationHeadsForEmailBefore(sparse)", seeded.sparseVIPEmail},
	} {
		if _, err := q.ListVIPMailConversationHeadsForEmailBefore(ctx, sqlcgen.ListVIPMailConversationHeadsForEmailBeforeParams{
			WorkspaceID:  seeded.wsID,
			VipEmail:     tc.email,
			BeforeSortAt: firstPageReceivedAt,
			BeforeID:     firstPageID,
			PageSize:     51,
		}); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		assertIndexedPlanNoTempBTree(t, tc.name, explainDB.lastPlan(),
			"idx_mail_messages_workspace_from_sort",
			"mail_vip_emails",
		)
	}

	// 10. Batched hydration of winning VIP message IDs (PK/autoindex lookup, no scan, no temp B-tree).
	if _, err := q.ListVIPMailMessagesByIDs(ctx, sqlcgen.ListVIPMailMessagesByIDsParams{
		WorkspaceID: seeded.wsID,
		Ids:         seeded.sampleMessageIDs,
	}); err != nil {
		t.Fatalf("ListVIPMailMessagesByIDs: %v", err)
	}
	assertIndexedPlanNoTempBTree(t, "ListVIPMailMessagesByIDs", explainDB.lastPlan(),
		"sqlite_autoindex_mail_messages_3",
	)
}
