package seed_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/seed"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// perfExplainPlanDB wraps *sql.DB as a sqlcgen.DBTX and captures SQLite's real
// EXPLAIN QUERY PLAN for every sqlc-generated query executed through it.
type perfExplainPlanDB struct {
	db      *sql.DB
	plans   []string
	lastErr error
}

func (e *perfExplainPlanDB) recordPlan(ctx context.Context, query string, args ...any) error {
	e.lastErr = nil
	rows, err := e.db.QueryContext(ctx, "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		e.lastErr = err
		e.plans = append(e.plans, "")
		return err
	}
	defer func() { _ = rows.Close() }()

	var lines []string
	for rows.Next() {
		var rowID, parent, notUsed int
		var detail string
		if err := rows.Scan(&rowID, &parent, &notUsed, &detail); err != nil {
			e.lastErr = err
			e.plans = append(e.plans, "")
			return err
		}
		lines = append(lines, detail)
	}
	if err := rows.Err(); err != nil {
		e.lastErr = err
		e.plans = append(e.plans, "")
		return err
	}
	e.plans = append(e.plans, strings.Join(lines, "\n"))
	return nil
}

func (e *perfExplainPlanDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return e.db.ExecContext(ctx, query, args...)
}

func (e *perfExplainPlanDB) PrepareContext(ctx context.Context, query string) (*sql.Stmt, error) {
	return e.db.PrepareContext(ctx, query)
}

func (e *perfExplainPlanDB) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := e.recordPlan(ctx, query, args...); err != nil {
		return nil, err
	}
	return e.db.QueryContext(ctx, query, args...)
}

func (e *perfExplainPlanDB) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	_ = e.recordPlan(ctx, query, args...)
	return e.db.QueryRowContext(ctx, query, args...)
}

func (e *perfExplainPlanDB) takeLastPlan(t *testing.T, name string) string {
	t.Helper()
	if e.lastErr != nil {
		t.Fatalf("%s: EXPLAIN QUERY PLAN failed: %v", name, e.lastErr)
	}
	if len(e.plans) == 0 {
		t.Fatalf("%s: no EXPLAIN QUERY PLAN recorded", name)
	}
	plan := e.plans[len(e.plans)-1]
	e.plans = e.plans[:0]
	return plan
}

// TestReferenceWorkspacePerformanceGate is the unified deterministic Go per-PR
// performance gate (ADR-0040). It seeds one deterministic Reference Workspace
// through seed.Run and asserts zero wall-clock-flaky structural guarantees:
//
//  1. Indexed EXPLAIN QUERY PLAN after PRAGMA optimize: zero full-table scans
//     and zero temp B-trees on hot Mail View, Mail VIP, Calendar, Birthdays,
//     and Notes batch/pinned-count queries; partial covering index
//     drive_items_notes (zero drive_items scans of non-note files) on dynamic-
//     sort Notes listing and parent-folder counting (whose dynamic ORDER BY /
//     GROUP BY parent_id sorts only the Notes covering-index subset per #1382).
//  2. HTTP page-count ceilings (Calendar 1-month <= 2, ±6-month <= 4,
//     Calendar Reminders == 1, Birthdays 1-month <= 1).
//  3. Gzip compression on hot JSON responses.
//  4. Cache-Control: private, no-store + weak ETag / 304 Not Modified
//     short-circuiting and post-mutation invalidation.
func TestReferenceWorkspacePerformanceGate(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	dataDir := t.TempDir()
	dbtest.SeedMigratedDB(t, dataDir)
	fastArgon := app.TestArgon2Params()
	anchor := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)

	opts := seed.DefaultOptions()
	opts.DataDir = dataDir
	// Full Reference Workspace Calendar (1,000 events) and Contacts (1,000
	// contacts / ~200 birthdays) for exact HTTP page-count ceilings, paired
	// with realistic multi-hundred-row Email, Drive, Notes, and Tasks volumes
	// so SQLite planner statistics stay representative while go test -race
	// finishes in seconds.
	opts.Emails = 300
	opts.Files = 500
	opts.Notes = 200
	opts.Events = 1000
	opts.Contacts = 1000
	opts.Tasks = 120
	opts.Seed = 1
	opts.Now = anchor
	opts.MailLocalCopyWindow = "all"
	opts.Argon2Params = &fastArgon

	seeded, err := seed.Run(ctx, opts)
	if err != nil {
		t.Fatalf("seed.Run: %v", err)
	}
	if seeded.SQLiteBusyLogs != 0 {
		t.Fatalf("SQLiteBusyLogs = %d, want 0", seeded.SQLiteBusyLogs)
	}
	if seeded.Counts.CalendarEvents != 1000 || seeded.Counts.Contacts != 1000 ||
		seeded.Counts.CalendarAlarms == 0 || seeded.Counts.MailRules != 4 ||
		seeded.Counts.MailVIPs != 30 || seeded.Counts.Tasks != 120 {
		t.Fatalf("unexpected seeded counts: %+v", seeded.Counts)
	}

	// Boot an HTTP-serving Instance on the seeded data directory with a fake
	// clock pinned to anchor so time-windowed queries and background schedules
	// are completely deterministic.
	srv := httptest.NewUnstartedServer(nil)
	fakeClock := clock.NewFake(anchor)
	inst, err := app.New(app.Options{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":   dataDir,
			"OUTPOST_PUBLIC_URL": "http://" + srv.Listener.Addr().String(),
		},
		Clock:            fakeClock,
		LogSink:          io.Discard,
		SkipEnvBootstrap: true,
		Argon2Params:     &fastArgon,
		SSEBufferSize:    256,
	})
	if err != nil {
		srv.Close()
		t.Fatalf("app.New: %v", err)
	}
	if err := inst.Start(context.Background()); err != nil {
		_ = inst.Close()
		srv.Close()
		t.Fatalf("inst.Start: %v", err)
	}
	t.Cleanup(func() {
		srv.Close()
		_ = inst.Close()
	})
	srv.Config.Handler = inst.Handler()
	srv.Start()

	waitDriveReadyForTest(t, inst, seeded.WorkspaceID)
	if err := inst.DB().Optimize(ctx); err != nil {
		t.Fatalf("DB.Optimize: %v", err)
	}

	// Build a raw HTTP client (DisableCompression=true so we inspect real wire
	// Content-Encoding and compressed byte sizes directly).
	tr := srv.Client().Transport.(*http.Transport).Clone()
	tr.DisableCompression = true
	t.Cleanup(tr.CloseIdleConnections)
	rawClient := &http.Client{Transport: tr}

	// Sign in via HTTP to get a real session cookie.
	sessionCookie := perfGateLogin(t, rawClient, srv.URL, opts.Email, opts.Password)

	// Discover seeded Rule-backed Mail Views, Notes IDs/folders, and Mail IDs.
	ruleViews := discoverSeededRuleViews(t, inst.DB().Reader(), seeded.WorkspaceID)
	if ruleViews.inboxRuleID == "" || ruleViews.archiveRuleID == "" || ruleViews.moveRuleID == "" {
		t.Fatalf("missing expected seeded rule-backed Mail Views: %+v", ruleViews)
	}
	noteInfo := discoverSeededNotes(t, inst.DB().Reader(), seeded.WorkspaceID)
	if len(noteInfo.batchIDs) < 25 || noteInfo.notesFolderID == "" || noteInfo.subFolderID == "" {
		t.Fatalf("missing expected seeded Notes fixture metadata: folder=%q sub=%q batch=%d",
			noteInfo.notesFolderID, noteInfo.subFolderID, len(noteInfo.batchIDs))
	}
	sampleMailIDs := discoverSeededMailIDs(t, inst.DB().Reader(), seeded.WorkspaceID)
	if len(sampleMailIDs) < 25 {
		t.Fatalf("expected >= 25 seeded mail messages, got %d", len(sampleMailIDs))
	}

	t.Run("ExplainQueryPlans", func(t *testing.T) {
		runExplainQueryPlansGate(t, inst.DB().Reader(), seeded.WorkspaceID, ruleViews, noteInfo, sampleMailIDs)
	})

	t.Run("HTTPPageCountCeilings", func(t *testing.T) {
		runHTTPPageCountCeilingsGate(t, rawClient, srv.URL, sessionCookie, anchor)
	})

	t.Run("HTTPGzipCompression", func(t *testing.T) {
		runHTTPGzipGate(t, rawClient, srv.URL, sessionCookie, ruleViews.moveRuleID, noteInfo.batchIDs)
	})

	// Run CacheControlAndConditionalETag304 last because its final assertion
	// executes one real write mutation to verify weak ETag invalidation.
	t.Run("CacheControlAndConditionalETag304", func(t *testing.T) {
		runConditionalETagGate(t, rawClient, srv.URL, sessionCookie, ruleViews.moveRuleID)
	})
}

type seededRuleViewIDs struct {
	inboxRuleID   string
	archiveRuleID string
	moveRuleID    string
}

func discoverSeededRuleViews(t *testing.T, r *sql.DB, wsID string) seededRuleViewIDs {
	t.Helper()
	rows, err := r.QueryContext(t.Context(), `
		SELECT id, view_scope_folder_id, view_scope_archive
		FROM mail_rules
		WHERE workspace_id = ? AND show_as_view = 1
		ORDER BY position ASC`, wsID)
	if err != nil {
		t.Fatalf("query seeded mail_rules: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var out seededRuleViewIDs
	for rows.Next() {
		var ruleID, scopeFolder string
		var scopeArchive int64
		if err := rows.Scan(&ruleID, &scopeFolder, &scopeArchive); err != nil {
			t.Fatalf("scan mail_rules: %v", err)
		}
		switch {
		case scopeFolder != "" && out.moveRuleID == "":
			out.moveRuleID = ruleID
		case scopeArchive != 0 && out.archiveRuleID == "":
			out.archiveRuleID = ruleID
		case scopeFolder == "" && scopeArchive == 0 && out.inboxRuleID == "":
			out.inboxRuleID = ruleID
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate mail_rules: %v", err)
	}
	return out
}

type seededNotesInfo struct {
	notesFolderID string
	subFolderID   string
	subRelPrefix  string
	batchIDs      []string
}

func discoverSeededNotes(t *testing.T, r *sql.DB, wsID string) seededNotesInfo {
	t.Helper()
	var info seededNotesInfo
	if err := r.QueryRowContext(t.Context(),
		`SELECT id FROM drive_items WHERE workspace_id = ? AND rel_path = 'Notes' AND kind = 'folder' LIMIT 1`, wsID,
	).Scan(&info.notesFolderID); err != nil {
		t.Fatalf("lookup Notes folder: %v", err)
	}
	if err := r.QueryRowContext(t.Context(),
		`SELECT id, rel_path FROM drive_items WHERE workspace_id = ? AND rel_path = 'Notes/Projects' AND kind = 'folder' LIMIT 1`, wsID,
	).Scan(&info.subFolderID, &info.subRelPrefix); err != nil {
		t.Fatalf("lookup Notes/Projects folder: %v", err)
	}
	rows, err := r.QueryContext(t.Context(),
		`SELECT item_id FROM indexed_note_metadata WHERE workspace_id = ? ORDER BY item_id ASC LIMIT 50`, wsID)
	if err != nil {
		t.Fatalf("query note ids: %v", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var nid string
		if err := rows.Scan(&nid); err != nil {
			t.Fatalf("scan note id: %v", err)
		}
		info.batchIDs = append(info.batchIDs, nid)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate note ids: %v", err)
	}
	return info
}

func discoverSeededMailIDs(t *testing.T, r *sql.DB, wsID string) []string {
	t.Helper()
	rows, err := r.QueryContext(t.Context(),
		`SELECT id FROM mail_messages WHERE workspace_id = ? ORDER BY sort_at DESC, id DESC LIMIT 50`, wsID)
	if err != nil {
		t.Fatalf("query mail ids: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var ids []string
	for rows.Next() {
		var mid string
		if err := rows.Scan(&mid); err != nil {
			t.Fatalf("scan mail id: %v", err)
		}
		ids = append(ids, mid)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate mail ids: %v", err)
	}
	return ids
}

func assertPlanConstraints(t *testing.T, name, plan string, want []string, forbid []string) {
	t.Helper()
	if plan == "" {
		t.Fatalf("%s: empty EXPLAIN QUERY PLAN", name)
	}
	for _, bad := range forbid {
		if strings.Contains(plan, bad) {
			t.Errorf("%s: plan unexpectedly contained %q:\n%s", name, bad, plan)
		}
	}
	for _, ok := range want {
		if !strings.Contains(plan, ok) {
			t.Errorf("%s: plan missing %q:\n%s", name, ok, plan)
		}
	}
}

func runExplainQueryPlansGate(
	t *testing.T,
	reader *sql.DB,
	wsID string,
	ruleViews seededRuleViewIDs,
	noteInfo seededNotesInfo,
	sampleMailIDs []string,
) {
	t.Helper()
	ctx := t.Context()
	const (
		firstPageSortAt = "9999-12-31T23:59:59.999999999Z"
		firstPageID     = "\xff"
	)

	explainDB := &perfExplainPlanDB{db: reader}
	q := sqlcgen.New(explainDB)

	noScanOrTempBTree := []string{"SCAN ", "USE TEMP B-TREE"}
	mailForbid := []string{"SCAN ", "USE TEMP B-TREE", "json_each", "idx_mail_messages_ws_sort"}

	// --- 1. Mail Views ---
	// In a single-Workspace DB after PRAGMA optimize, SQLite may read the
	// tiny 6-row mail_folders table (f) directly before doing covering index
	// lookups into mail_messages (m) and mail_view_memberships (v).
	unreadViewForbid := []string{
		"SCAN mail_messages", "SCAN m", "SCAN mail_view_memberships", "SCAN v",
		"USE TEMP B-TREE", "json_each", "idx_mail_messages_ws_sort",
	}
	if _, err := q.ListUnreadMailViewMessageThreads(ctx, wsID); err != nil {
		t.Fatalf("ListUnreadMailViewMessageThreads: %v", err)
	}
	assertPlanConstraints(t, "ListUnreadMailViewMessageThreads", explainDB.takeLastPlan(t, "ListUnreadMailViewMessageThreads"),
		[]string{"idx_mail_messages_workspace_unread", "idx_mail_view_memberships_message_active"},
		unreadViewForbid,
	)

	for _, tc := range []struct {
		name   string
		viewID string
	}{
		{"notifications", mail.MailViewNotifications},
		{"newsletters", mail.MailViewNewsletters},
		{"purchases", mail.MailViewPurchases},
		{"invites", mail.MailViewInvites},
		{"rule_inbox", ruleViews.inboxRuleID},
		{"rule_archive", ruleViews.archiveRuleID},
		{"rule_move", ruleViews.moveRuleID},
	} {
		if _, err := q.ListMailViewMessagesBefore(ctx, sqlcgen.ListMailViewMessagesBeforeParams{
			ViewID:       tc.viewID,
			WorkspaceID:  wsID,
			BeforeSortAt: firstPageSortAt,
			BeforeID:     firstPageID,
			PageSize:     51,
		}); err != nil {
			t.Fatalf("ListMailViewMessagesBefore(%s): %v", tc.name, err)
		}
		assertPlanConstraints(t, "ListMailViewMessagesBefore("+tc.name+")", explainDB.takeLastPlan(t, "ListMailViewMessagesBefore("+tc.name+")"),
			[]string{"idx_mail_view_memberships_active_sort"}, mailForbid)

		if _, err := q.ListMailViewConversationHeadsBefore(ctx, sqlcgen.ListMailViewConversationHeadsBeforeParams{
			ViewID:       tc.viewID,
			WorkspaceID:  wsID,
			BeforeSortAt: firstPageSortAt,
			BeforeID:     firstPageID,
			PageSize:     51,
		}); err != nil {
			t.Fatalf("ListMailViewConversationHeadsBefore(%s): %v", tc.name, err)
		}
		assertPlanConstraints(t, "ListMailViewConversationHeadsBefore("+tc.name+")", explainDB.takeLastPlan(t, "ListMailViewConversationHeadsBefore("+tc.name+")"),
			[]string{"idx_mail_view_memberships_active_sort"}, mailForbid)
	}

	if _, err := q.ListActiveMailViewIDsForMessages(ctx, sqlcgen.ListActiveMailViewIDsForMessagesParams{
		WorkspaceID: wsID,
		MessageIds:  sampleMailIDs,
	}); err != nil {
		t.Fatalf("ListActiveMailViewIDsForMessages: %v", err)
	}
	assertPlanConstraints(t, "ListActiveMailViewIDsForMessages", explainDB.takeLastPlan(t, "ListActiveMailViewIDsForMessages"),
		[]string{"idx_mail_view_memberships_message_active"}, mailForbid)

	// --- 2. Mail VIP ---
	if _, err := q.ListResolvedMailVIPEmails(ctx, wsID); err != nil {
		t.Fatalf("ListResolvedMailVIPEmails: %v", err)
	}
	assertPlanConstraints(t, "ListResolvedMailVIPEmails", explainDB.takeLastPlan(t, "ListResolvedMailVIPEmails"),
		[]string{"mail_vip_emails"}, noScanOrTempBTree)

	if _, err := q.ListUnreadVIPMailMessageThreads(ctx, wsID); err != nil {
		t.Fatalf("ListUnreadVIPMailMessageThreads: %v", err)
	}
	assertPlanConstraints(t, "ListUnreadVIPMailMessageThreads", explainDB.takeLastPlan(t, "ListUnreadVIPMailMessageThreads"),
		[]string{"mail_vip_emails", "idx_mail_messages_workspace_from_unread"}, mailForbid)

	for _, tc := range []struct {
		name  string
		email string
	}{
		{"dense_vip", "maya.patel@northstar.example.test"},
		{"sparse_vip", "quiet.vip@horizon.example.test"},
	} {
		if _, err := q.ListVIPMailMessagesForEmailBefore(ctx, sqlcgen.ListVIPMailMessagesForEmailBeforeParams{
			WorkspaceID:  wsID,
			VipEmail:     tc.email,
			BeforeSortAt: firstPageSortAt,
			BeforeID:     firstPageID,
			PageSize:     51,
		}); err != nil {
			t.Fatalf("ListVIPMailMessagesForEmailBefore(%s): %v", tc.name, err)
		}
		assertPlanConstraints(t, "ListVIPMailMessagesForEmailBefore("+tc.name+")", explainDB.takeLastPlan(t, "ListVIPMailMessagesForEmailBefore("+tc.name+")"),
			[]string{"idx_mail_messages_workspace_from_sort"}, mailForbid)

		if _, err := q.ListVIPMailConversationHeadsForEmailBefore(ctx, sqlcgen.ListVIPMailConversationHeadsForEmailBeforeParams{
			WorkspaceID:  wsID,
			VipEmail:     tc.email,
			BeforeSortAt: firstPageSortAt,
			BeforeID:     firstPageID,
			PageSize:     51,
		}); err != nil {
			t.Fatalf("ListVIPMailConversationHeadsForEmailBefore(%s): %v", tc.name, err)
		}
		assertPlanConstraints(t, "ListVIPMailConversationHeadsForEmailBefore("+tc.name+")", explainDB.takeLastPlan(t, "ListVIPMailConversationHeadsForEmailBefore("+tc.name+")"),
			[]string{"idx_mail_messages_workspace_from_sort", "mail_vip_emails"}, mailForbid)
	}

	if _, err := q.ListVIPMailMessagesByIDs(ctx, sqlcgen.ListVIPMailMessagesByIDsParams{
		WorkspaceID: wsID,
		Ids:         sampleMailIDs,
	}); err != nil {
		t.Fatalf("ListVIPMailMessagesByIDs: %v", err)
	}
	assertPlanConstraints(t, "ListVIPMailMessagesByIDs", explainDB.takeLastPlan(t, "ListVIPMailMessagesByIDs"),
		[]string{"sqlite_autoindex_mail_messages_3"}, noScanOrTempBTree)

	// --- 3. Calendar ---
	if _, err := q.ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
		WorkspaceID:  wsID,
		AfterID:      "",
		ResumeSeries: false,
		LatestStart:  "2026-12-16",
		EarliestEnd:  "2025-12-15",
		PageSize:     256,
	}); err != nil {
		t.Fatalf("ListCalendarOccurrenceSources: %v", err)
	}
	assertPlanConstraints(t, "ListCalendarOccurrenceSources", explainDB.takeLastPlan(t, "ListCalendarOccurrenceSources"),
		[]string{"calendar_events_workspace_occurrence"}, noScanOrTempBTree)

	if _, err := q.ListCalendarReminderSources(ctx, sqlcgen.ListCalendarReminderSourcesParams{
		WorkspaceID:  wsID,
		AfterID:      "",
		ResumeSeries: false,
		LatestStart:  "2026-07-16",
		EarliestEnd:  "2026-05-15",
		PageSize:     256,
	}); err != nil {
		t.Fatalf("ListCalendarReminderSources: %v", err)
	}
	assertPlanConstraints(t, "ListCalendarReminderSources", explainDB.takeLastPlan(t, "ListCalendarReminderSources"),
		[]string{"calendar_events_workspace_occurrence"}, noScanOrTempBTree)

	if _, err := q.ListWorkspaceCalendarOccurrenceMeta(ctx, wsID); err != nil {
		t.Fatalf("ListWorkspaceCalendarOccurrenceMeta: %v", err)
	}
	// In a single-Workspace DB after PRAGMA optimize, SQLite may scan the tiny
	// 4-row calendars table (c) directly while using indexes for DAV joins.
	assertPlanConstraints(t, "ListWorkspaceCalendarOccurrenceMeta", explainDB.takeLastPlan(t, "ListWorkspaceCalendarOccurrenceMeta"),
		[]string{"sqlite_autoindex_dav_collections_2", "sqlite_autoindex_dav_connections_1"},
		[]string{"SCAN calendar_events", "SCAN dav_collections", "SCAN dav_connections", "USE TEMP B-TREE"})

	if _, err := q.ListWorkspaceCalendarEventInvitations(ctx, wsID); err != nil {
		t.Fatalf("ListWorkspaceCalendarEventInvitations: %v", err)
	}
	assertPlanConstraints(t, "ListWorkspaceCalendarEventInvitations", explainDB.takeLastPlan(t, "ListWorkspaceCalendarEventInvitations"),
		[]string{"calendar_event_invitations_workspace"}, noScanOrTempBTree)

	// --- 4. Birthdays ---
	if _, err := q.ListContactBirthdaysInRange(ctx, sqlcgen.ListContactBirthdaysInRangeParams{
		WorkspaceID:    wsID,
		MinMmdd:        601,
		MaxMmdd:        630,
		IncludeLeapDay: 0,
		AfterMmdd:      0,
		AfterID:        "",
		PageLimit:      51,
	}); err != nil {
		t.Fatalf("ListContactBirthdaysInRange: %v", err)
	}
	assertPlanConstraints(t, "ListContactBirthdaysInRange", explainDB.takeLastPlan(t, "ListContactBirthdaysInRange"),
		[]string{"contact_birthdays_workspace_mmdd_contact"}, noScanOrTempBTree)

	// --- 5. Notes ---
	// ListNotesInRegisteredFolders and CountNotesByParent use the Notes-scoped
	// partial covering index drive_items_notes (preventing full drive_items
	// table scans across non-note Drive files). Dynamic sort_by / pin_first and
	// GROUP BY parent_id intentionally sort/group only the covering-index Notes
	// subset (#1382). CountPinnedNotes and ListVisibleDriveItemsByIDs use pure
	// indexed lookups with zero temp B-trees.
	notesForbid := []string{"SCAN drive_items", "SCAN i", "visible_drive_items_by_folded_name", "CORRELATED SCALAR SUBQUERY 1"}
	if _, err := q.ListNotesInRegisteredFolders(ctx, sqlcgen.ListNotesInRegisteredFoldersParams{
		HasTagFilter: 0,
		TagPathsJson: "[]",
		WorkspaceID:  wsID,
		PinFirst:     1,
		SortBy:       "modified",
		PageSize:     51,
	}); err != nil {
		t.Fatalf("ListNotesInRegisteredFolders(default): %v", err)
	}
	assertPlanConstraints(t, "ListNotesInRegisteredFolders(default)", explainDB.takeLastPlan(t, "ListNotesInRegisteredFolders(default)"),
		[]string{"COVERING INDEX drive_items_notes"}, notesForbid)

	if _, err := q.ListNotesInRegisteredFolders(ctx, sqlcgen.ListNotesInRegisteredFoldersParams{
		HasTagFilter:      0,
		TagPathsJson:      "[]",
		WorkspaceID:       wsID,
		ParentID:          noteInfo.subFolderID,
		FilterPrefixStart: noteInfo.subRelPrefix + "/",
		FilterPrefixEnd:   noteInfo.subRelPrefix + "0",
		PinFirst:          1,
		SortBy:            "modified",
		PageSize:          51,
	}); err != nil {
		t.Fatalf("ListNotesInRegisteredFolders(subfolder): %v", err)
	}
	assertPlanConstraints(t, "ListNotesInRegisteredFolders(subfolder)", explainDB.takeLastPlan(t, "ListNotesInRegisteredFolders(subfolder)"),
		[]string{"COVERING INDEX drive_items_notes"}, notesForbid)

	if _, err := q.CountNotesByParent(ctx, wsID); err != nil {
		t.Fatalf("CountNotesByParent: %v", err)
	}
	assertPlanConstraints(t, "CountNotesByParent", explainDB.takeLastPlan(t, "CountNotesByParent"),
		[]string{"COVERING INDEX drive_items_notes"}, notesForbid)

	if _, err := q.CountPinnedNotes(ctx, wsID); err != nil {
		t.Fatalf("CountPinnedNotes: %v", err)
	}
	assertPlanConstraints(t, "CountPinnedNotes", explainDB.takeLastPlan(t, "CountPinnedNotes"),
		[]string{"SEARCH i USING INDEX sqlite_autoindex_drive_items_3 (workspace_id=? AND id=?)"},
		[]string{"SCAN drive_items", "SCAN i", "USE TEMP B-TREE"})

	rawBatchIDs, err := json.Marshal(noteInfo.batchIDs[:25])
	if err != nil {
		t.Fatal(err)
	}
	if _, err := q.ListVisibleDriveItemsByIDs(ctx, sqlcgen.ListVisibleDriveItemsByIDsParams{
		WorkspaceID: wsID,
		IdsJson:     string(rawBatchIDs),
	}); err != nil {
		t.Fatalf("ListVisibleDriveItemsByIDs: %v", err)
	}
	assertPlanConstraints(t, "ListVisibleDriveItemsByIDs", explainDB.takeLastPlan(t, "ListVisibleDriveItemsByIDs"),
		[]string{"SEARCH drive_items USING INDEX sqlite_autoindex_drive_items_3 (workspace_id=? AND id=?)"},
		[]string{"SCAN drive_items", "USE TEMP B-TREE"})
}

func runHTTPPageCountCeilingsGate(
	t *testing.T,
	client *http.Client,
	baseURL string,
	cookie *http.Cookie,
	anchor time.Time,
) {
	t.Helper()

	// 1. Calendar 1-month occurrences (default limit=200): <= 2 pages.
	fetchOccurrences := func(start, end string, limit int) (pages, total int, incomplete bool) {
		t.Helper()
		after := ""
		for {
			q := url.Values{"start": {start}, "end": {end}, "timezone": {"UTC"}}
			if limit > 0 {
				q.Set("limit", strconv.Itoa(limit))
			}
			if after != "" {
				q.Set("after", after)
			}
			resp, raw := doPerfRequest(t, client, http.MethodGet, baseURL+"/api/v1/calendar/occurrences?"+q.Encode(), cookie, nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET occurrences %s..%s status=%d body=%s", start, end, resp.StatusCode, string(raw))
			}
			var page httpapi.CalendarOccurrencePage
			if err := json.Unmarshal(raw, &page); err != nil {
				t.Fatalf("decode occurrences page: %v", err)
			}
			pages++
			total += len(page.Items)
			incomplete = incomplete || page.Incomplete
			if !page.HasMore {
				return pages, total, incomplete
			}
			if page.NextCursor == nil || *page.NextCursor == "" || pages > 20 {
				t.Fatalf("bad occurrence pagination: pages=%d page=%+v", pages, page)
			}
			after = *page.NextCursor
		}
	}

	oneMonthPages, oneMonthItems, oneMonthInc := fetchOccurrences("2026-06-01", "2026-07-02", 0)
	if oneMonthPages > 2 || oneMonthInc || oneMonthItems == 0 {
		t.Fatalf("Calendar 1-month: pages=%d (want <=2), items=%d, incomplete=%v", oneMonthPages, oneMonthItems, oneMonthInc)
	}

	// 2. Calendar ±6-month occurrences (366 days, limit=1000): <= 4 pages.
	sixMonthPages, sixMonthItems, sixMonthInc := fetchOccurrences("2025-12-15", "2026-12-16", 1000)
	if sixMonthPages > 4 || sixMonthInc || sixMonthItems < 1000 {
		t.Fatalf("Calendar ±6-month: pages=%d (want <=4), items=%d (want >=1000), incomplete=%v", sixMonthPages, sixMonthItems, sixMonthInc)
	}

	// 3. Calendar Reminders (1-hour windows): == 1 page.
	fetchReminders := func(from, through string) (pages, total int) {
		t.Helper()
		after := ""
		for {
			q := url.Values{"from": {from}, "through": {through}, "timezone": {"UTC"}}
			if after != "" {
				q.Set("after", after)
			}
			resp, raw := doPerfRequest(t, client, http.MethodGet, baseURL+"/api/v1/calendar/reminders?"+q.Encode(), cookie, nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET reminders %s..%s status=%d body=%s", from, through, resp.StatusCode, string(raw))
			}
			var page pagination.Page[httpapi.CalendarReminderResource]
			if err := json.Unmarshal(raw, &page); err != nil {
				t.Fatalf("decode reminders page: %v", err)
			}
			pages++
			total += len(page.Items)
			if !page.HasMore {
				return pages, total
			}
			if page.NextCursor == nil || pages > 10 {
				t.Fatalf("bad reminders pagination: pages=%d", pages)
			}
			after = *page.NextCursor
		}
	}
	anchorDay := anchor.UTC().Format(time.DateOnly)
	if pages, total := fetchReminders(anchorDay+"T08:00:00Z", anchorDay+"T09:00:00Z"); pages != 1 || total == 0 {
		t.Fatalf("Calendar Reminders active window: pages=%d total=%d, want (1, >=1)", pages, total)
	}
	if pages, _ := fetchReminders(anchorDay+"T02:00:00Z", anchorDay+"T03:00:00Z"); pages != 1 {
		t.Fatalf("Calendar Reminders quiet window: pages=%d, want 1", pages)
	}

	// 4. Birthdays 1-month (1,000 Contacts / ~200 birthdays, default limit=50): <= 1 page.
	bdayPages, bdayItems := 0, 0
	bdayAfter := ""
	for {
		q := url.Values{"from": {"2026-06-01"}, "to": {"2026-06-30"}}
		if bdayAfter != "" {
			q.Set("after", bdayAfter)
		}
		resp, raw := doPerfRequest(t, client, http.MethodGet, baseURL+"/api/v1/calendar/birthdays?"+q.Encode(), cookie, nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET birthdays status=%d body=%s", resp.StatusCode, string(raw))
		}
		var page pagination.Page[httpapi.BirthdayOccurrence]
		if err := json.Unmarshal(raw, &page); err != nil {
			t.Fatalf("decode birthdays page: %v", err)
		}
		bdayPages++
		bdayItems += len(page.Items)
		if !page.HasMore {
			break
		}
		if page.NextCursor == nil || bdayPages > 10 {
			t.Fatalf("bad birthdays pagination: pages=%d", bdayPages)
		}
		bdayAfter = *page.NextCursor
	}
	if bdayPages > 1 || bdayItems == 0 {
		t.Fatalf("Birthdays 1-month: pages=%d (want <=1), items=%d", bdayPages, bdayItems)
	}
}

func runHTTPGzipGate(
	t *testing.T,
	client *http.Client,
	baseURL string,
	cookie *http.Cookie,
	ruleViewID string,
	noteBatchIDs []string,
) {
	t.Helper()

	batchBody, err := json.Marshal(map[string]any{"item_ids": noteBatchIDs})
	if err != nil {
		t.Fatal(err)
	}

	type endpoint struct {
		method string
		path   string
		body   []byte
	}
	endpoints := []endpoint{
		{http.MethodGet, "/api/v1/mail/conversations?limit=50", nil},
		{http.MethodGet, "/api/v1/mail/messages?limit=50", nil},
		{http.MethodGet, "/api/v1/mail/views", nil},
		{http.MethodGet, "/api/v1/mail/views/notifications/conversations?limit=50", nil},
		{http.MethodGet, "/api/v1/mail/views/vip/conversations?limit=50", nil},
		{http.MethodGet, "/api/v1/mail/views/" + url.PathEscape(ruleViewID) + "/conversations?limit=50", nil},
		{http.MethodGet, "/api/v1/calendar/occurrences?start=2026-06-01&end=2026-07-02&timezone=UTC&limit=200", nil},
		{http.MethodGet, "/api/v1/calendar/birthdays?from=2026-06-01&to=2026-06-30&limit=200", nil},
		{http.MethodGet, "/api/v1/contacts/index", nil},
		{http.MethodGet, "/api/v1/drive/items?recursive=true&limit=500", nil},
		{http.MethodGet, "/api/v1/notes?preview=true&limit=50", nil},
		{http.MethodPost, "/api/v1/notes/batch", batchBody},
		{http.MethodGet, "/api/v1/tasks?view=board&limit=200", nil},
	}

	for _, ep := range endpoints {
		headers := map[string]string{
			"Accept-Encoding": "gzip",
			"Origin":          baseURL,
		}
		if len(ep.body) > 0 {
			headers["Content-Type"] = "application/json"
		}
		resp, raw := doPerfRequest(t, client, ep.method, baseURL+ep.path, cookie, ep.body, headers)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s %s status=%d, want 200 (body=%q)", ep.method, ep.path, resp.StatusCode, string(raw))
		}
		if got := resp.Header.Get("Content-Encoding"); got != "gzip" {
			t.Errorf("%s %s Content-Encoding = %q, want gzip", ep.method, ep.path, got)
			continue
		}
		if vary := strings.ToLower(strings.Join(resp.Header.Values("Vary"), ", ")); !strings.Contains(vary, "accept-encoding") {
			t.Errorf("%s %s Vary = %q, want Accept-Encoding", ep.method, ep.path, vary)
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "private, no-store" {
			t.Errorf("%s %s Cache-Control = %q, want private, no-store", ep.method, ep.path, cc)
		}
		decoded := mustGunzip(t, raw)
		if !json.Valid(decoded) {
			t.Errorf("%s %s gunzipped body is not valid JSON", ep.method, ep.path)
		}
		if len(raw) >= len(decoded) {
			t.Errorf("%s %s compressed %d bytes >= raw %d bytes", ep.method, ep.path, len(raw), len(decoded))
		}
	}
}

func runConditionalETagGate(
	t *testing.T,
	client *http.Client,
	baseURL string,
	cookie *http.Cookie,
	ruleViewID string,
) {
	t.Helper()

	conditionalEndpoints := []string{
		"/api/v1/mail/conversations?limit=50",
		"/api/v1/mail/messages?limit=50",
		"/api/v1/mail/views",
		"/api/v1/mail/views/notifications/conversations?limit=50",
		"/api/v1/mail/views/vip/conversations?limit=50",
		"/api/v1/mail/views/" + url.PathEscape(ruleViewID) + "/conversations?limit=50",
		"/api/v1/calendar/occurrences?start=2026-06-01&end=2026-07-02&timezone=UTC&limit=200",
		"/api/v1/calendar/birthdays?from=2026-06-01&to=2026-06-30&limit=200",
		"/api/v1/contacts/index",
		"/api/v1/drive/items?recursive=true&limit=500",
		"/api/v1/notes?preview=true&limit=50",
		"/api/v1/tasks/tags",
	}

	var firstETag, firstSeq string
	for i, ep := range conditionalEndpoints {
		resp, body := doPerfRequest(t, client, http.MethodGet, baseURL+ep, cookie, nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d, want 200", ep, resp.StatusCode)
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "private, no-store" {
			t.Errorf("GET %s Cache-Control = %q, want private, no-store", ep, cc)
		}
		etag := resp.Header.Get("ETag")
		if !strings.HasPrefix(etag, `W/"`) {
			t.Fatalf("GET %s ETag = %q, want weak ETag starting with W/\"", ep, etag)
		}
		seq := resp.Header.Get(wsync.HeaderLatestSeq)
		if seq == "" {
			t.Fatalf("GET %s missing %s header", ep, wsync.HeaderLatestSeq)
		}
		if len(body) == 0 {
			t.Fatalf("GET %s returned empty 200 body", ep)
		}
		if i == 0 {
			firstETag, firstSeq = etag, seq
		}

		// Conditional re-request must short-circuit with 304 Not Modified and
		// preserve Cache-Control: private, no-store.
		resp304, body304 := doPerfRequest(t, client, http.MethodGet, baseURL+ep, cookie, nil, map[string]string{
			"If-None-Match": etag,
		})
		if resp304.StatusCode != http.StatusNotModified {
			t.Fatalf("conditional GET %s status=%d, want 304 (etag=%s)", ep, resp304.StatusCode, etag)
		}
		if len(body304) != 0 {
			t.Errorf("conditional GET %s returned %d body bytes on 304, want 0", ep, len(body304))
		}
		if cc := resp304.Header.Get("Cache-Control"); cc != "private, no-store" {
			t.Errorf("conditional GET %s Cache-Control = %q, want private, no-store", ep, cc)
		}
		if gotETag := resp304.Header.Get("ETag"); gotETag != etag {
			t.Errorf("conditional GET %s ETag = %q, want %q", ep, gotETag, etag)
		}
		if gotSeq := resp304.Header.Get(wsync.HeaderLatestSeq); gotSeq != seq {
			t.Errorf("conditional GET %s %s = %q, want %q", ep, wsync.HeaderLatestSeq, gotSeq, seq)
		}
	}

	// Non-allowlisted time-dependent hot endpoints still preserve Cache-Control: private, no-store.
	for _, ep := range []string{
		"/api/v1/tasks?view=board&limit=200",
		"/api/v1/calendar/reminders?from=2026-06-15T08:00:00Z&through=2026-06-15T09:00:00Z&timezone=UTC",
	} {
		resp, _ := doPerfRequest(t, client, http.MethodGet, baseURL+ep, cookie, nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d, want 200", ep, resp.StatusCode)
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "private, no-store" {
			t.Errorf("GET %s Cache-Control = %q, want private, no-store", ep, cc)
		}
	}

	// Perform one real Workspace mutation and confirm the weak ETag advances so
	// the stale If-None-Match receives a fresh 200 OK instead of a stale 304.
	createBody, _ := json.Marshal(map[string]any{"title": "Perf gate ETag invalidation check"})
	createResp, createRaw := doPerfRequest(t, client, http.MethodPost, baseURL+"/api/v1/tasks", cookie, createBody, map[string]string{
		"Content-Type": "application/json",
		"Origin":       baseURL,
	})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/tasks status=%d body=%s", createResp.StatusCode, string(createRaw))
	}

	ep := conditionalEndpoints[0]
	afterResp, afterBody := doPerfRequest(t, client, http.MethodGet, baseURL+ep, cookie, nil, map[string]string{
		"If-None-Match": firstETag,
	})
	if afterResp.StatusCode != http.StatusOK || len(afterBody) == 0 {
		t.Fatalf("GET %s after mutation status=%d bodyLen=%d, want 200 non-empty", ep, afterResp.StatusCode, len(afterBody))
	}
	if newETag := afterResp.Header.Get("ETag"); newETag == "" || newETag == firstETag {
		t.Fatalf("GET %s ETag after mutation = %q, want new ETag != %q", ep, newETag, firstETag)
	}
	if newSeq := afterResp.Header.Get(wsync.HeaderLatestSeq); newSeq == firstSeq {
		t.Fatalf("GET %s %s after mutation = %q, want > %q", ep, wsync.HeaderLatestSeq, newSeq, firstSeq)
	}
}

func perfGateLogin(t *testing.T, client *http.Client, baseURL, identifier, password string) *http.Cookie {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{
		"identifier": identifier,
		"password":   password,
	})
	resp, raw := doPerfRequest(t, client, http.MethodPost, baseURL+"/api/v1/auth/login", nil, payload, map[string]string{
		"Content-Type": "application/json",
		"Origin":       baseURL,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/v1/auth/login status=%d body=%s", resp.StatusCode, string(raw))
	}
	for _, c := range resp.Cookies() {
		if c.Value != "" {
			return c
		}
	}
	t.Fatal("login response did not set a session cookie")
	return nil
}

func doPerfRequest(
	t *testing.T,
	client *http.Client,
	method, fullURL string,
	cookie *http.Cookie,
	body []byte,
	headers map[string]string,
) (*http.Response, []byte) {
	t.Helper()
	var r io.Reader
	if len(body) > 0 {
		r = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, fullURL, r)
	if err != nil {
		t.Fatalf("NewRequest(%s %s): %v", method, fullURL, err)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("Do(%s %s): %v", method, fullURL, err)
	}
	defer func() { _ = resp.Body.Close() }()
	out, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("ReadAll(%s %s): %v", method, fullURL, err)
	}
	return resp, out
}

func mustGunzip(t *testing.T, raw []byte) []byte {
	t.Helper()
	gr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer func() { _ = gr.Close() }()
	out, err := io.ReadAll(gr)
	if err != nil {
		t.Fatalf("gunzip: %v", err)
	}
	return out
}
