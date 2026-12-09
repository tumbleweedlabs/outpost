package contacts

import (
	"regexp"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

var invertedContactsFTSPlanRE = regexp.MustCompile(`VIRTUAL TABLE INDEX \d+:=`)

func assertContactsFTSQueryPlan(t *testing.T, store *db.Store, name, query string, args ...any) {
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
	if !strings.Contains(plan, "contacts_fts VIRTUAL TABLE INDEX") {
		t.Errorf("%s plan did not scan contacts_fts via FTS5 virtual table index:\n%s", name, plan)
	}
	if invertedContactsFTSPlanRE.MatchString(plan) {
		t.Errorf("%s plan inverted into per-row FTS5 rowid probe:\n%s", name, plan)
	}
}

func TestContactsSearchFTSQueryPlans(t *testing.T) {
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
	bookID := id.MustNew(id.PrefixAddressBook)
	groupID := id.MustNew(id.PrefixContactGroup)
	cursorID := id.MustNew(id.PrefixContact)
	wsToken := fts.WorkspaceToken(wsID)

	textMatch := fts.Match(
		wsToken,
		"{display_name aliases emails phones org_title groups categories notes}",
		[]fts.Term{{Tokens: []string{"alice"}}},
		nil,
	)
	filterOnlyMatch := fts.Match(
		wsToken,
		"{display_name aliases emails phones org_title groups categories notes}",
		nil,
		nil,
	)

	cases := []struct {
		name      string
		match     string
		bookID    string
		hasEmail  bool
		groupID   string
		hasTerms  bool
		hasCursor bool
	}{
		{name: "plain", match: textMatch, hasTerms: true},
		{name: "plain_with_cursor", match: textMatch, hasTerms: true, hasCursor: true},
		{name: "has_email", match: textMatch, hasEmail: true, hasTerms: true},
		{name: "address_book_text", match: textMatch, bookID: bookID, hasTerms: true},
		{name: "address_book_filter_only", match: filterOnlyMatch, bookID: bookID, hasTerms: false},
		{name: "contact_group_text", match: textMatch, bookID: bookID, groupID: groupID, hasTerms: true},
		{name: "contact_group_filter_only", match: filterOnlyMatch, bookID: bookID, groupID: groupID, hasTerms: false},
		{name: "all_filters_with_cursor", match: textMatch, bookID: bookID, hasEmail: true, groupID: groupID, hasTerms: true, hasCursor: true},
	}

	for _, tc := range cases {
		fromWhere, baseArgs := buildSearchFromWhere(tc.match, wsID, tc.bookID, tc.hasEmail, tc.groupID, false)
		assertContactsFTSQueryPlan(t, store, tc.name+"_count", "SELECT count(*) "+fromWhere, baseArgs...)

		pageQuery, pageArgs := buildSearchPageQuery(fromWhere, baseArgs, tc.hasTerms, false, tc.hasCursor, -1.5, cursorID, 21)
		assertContactsFTSQueryPlan(t, store, tc.name+"_page", pageQuery, pageArgs...)
	}
}
