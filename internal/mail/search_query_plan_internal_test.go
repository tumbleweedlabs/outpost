package mail

import (
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

var invertedMailSearchFTSPlanRE = regexp.MustCompile(`VIRTUAL TABLE INDEX \d+:=`)

func assertMailSearchFTSQueryPlan(t *testing.T, store *db.Store, name string, minFTSScans int, requireFTSOuterLoop bool, query string, args ...any) {
	t.Helper()
	rows, err := store.Reader().QueryContext(t.Context(), "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		t.Fatalf("%s EXPLAIN QUERY PLAN: %v", name, err)
	}
	defer func() { _ = rows.Close() }()

	var details []string
	for rows.Next() {
		var rowID, parent, notUsed int
		var detail string
		if err := rows.Scan(&rowID, &parent, &notUsed, &detail); err != nil {
			t.Fatalf("%s scan plan: %v", name, err)
		}
		details = append(details, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("%s rows err: %v", name, err)
	}

	plan := strings.Join(details, "\n")
	if got := strings.Count(plan, "mail_fts VIRTUAL TABLE INDEX"); got < minFTSScans {
		t.Errorf("%s plan scanned mail_fts %d times, want at least %d:\n%s", name, got, minFTSScans, plan)
	}
	if invertedMailSearchFTSPlanRE.MatchString(plan) {
		t.Errorf("%s plan inverted into per-row FTS5 rowid probe:\n%s", name, plan)
	}
	if requireFTSOuterLoop && (len(details) == 0 || !strings.HasPrefix(details[0], "SCAN mail_fts VIRTUAL TABLE INDEX")) {
		t.Errorf("%s plan did not drive from mail_fts as outer loop:\n%s", name, plan)
	}
}

func TestMailSearchFTSQueryPlans(t *testing.T) {
	t.Parallel()

	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(t.Context()); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}

	wsID := id.MustNew(id.PrefixUser)
	ref := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	cursor := &searchCursor{
		ref:  ref,
		rank: -2.5,
		id:   id.MustNew(id.PrefixMessage),
	}

	cases := []struct {
		name  string
		raw   string
		after *searchCursor
	}{
		{name: "plain_text", raw: "quarterly invoice"},
		{name: "plain_text_with_cursor", raw: "quarterly invoice", after: cursor},
		{name: "text_with_folder_and_account", raw: "invoice in:inbox account:work@example.test"},
		{name: "text_with_in_account_and_has_attachments", raw: "invoice in:work has:attachments"},
		{name: "text_in_drafts", raw: "proposal in:drafts"},
		{name: "text_with_flags_and_dates", raw: "budget is:unread has:attachment after:2026-01-01 before:2026-12-31"},
		{name: "text_with_sender_and_recipient", raw: "from:alice to:bob roadmap"},
		{name: "text_with_address_filter", raw: "contract with:alice@example.test in:anywhere"},
		{name: "excluded_text_only", raw: "-newsletter in:anywhere"},
	}

	for _, tc := range cases {
		parsed := parseMailSearch(tc.raw, time.UTC)
		if !parsed.hasText() {
			t.Fatalf("%s expected hasText() == true", tc.name)
		}
		built := buildMailSearchSQL(wsID, parsed, ref, tc.after, 25)
		assertMailSearchFTSQueryPlan(t, store, tc.name+"_messages_count", 1, true, "SELECT count(*)"+built.msgFrom, built.msgWhereArgs...)
		assertMailSearchFTSQueryPlan(t, store, tc.name+"_drafts_count", 1, true, "SELECT count(*)"+built.draftFrom, built.draftWhereArgs...)
		assertMailSearchFTSQueryPlan(t, store, tc.name+"_combined_count", 2, false, built.countSQL, built.countArgs...)
		assertMailSearchFTSQueryPlan(t, store, tc.name+"_page", 2, false, built.pageSQL, built.pageArgs...)
	}
}
