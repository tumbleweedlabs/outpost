package mail

import (
	"regexp"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

var invertedFTSPlanRE = regexp.MustCompile(`VIRTUAL TABLE INDEX \d+:=`)

func assertFTSQueryPlanNoRowidProbe(t *testing.T, store *db.Store, name, ftsTable, query string, args ...any) {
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
	if !strings.Contains(plan, ftsTable+" VIRTUAL TABLE INDEX") {
		t.Errorf("%s plan did not scan %s via FTS5 virtual table index:\n%s", name, ftsTable, plan)
	}
	if invertedFTSPlanRE.MatchString(plan) {
		t.Errorf("%s plan inverted into per-row FTS5 rowid probe:\n%s", name, plan)
	}
}

func TestMailContactsFTSQueryPlans(t *testing.T) {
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
	wsToken := fts.WorkspaceToken(wsID)

	contactMatch := fts.Match(wsToken, "{display_name aliases emails org_title}", suggestionTerms("dan"), nil)
	assertFTSQueryPlanNoRowidProbe(t, store,
		"recipient_suggestions_contacts",
		"contacts_fts",
		contactsMatchingQuery,
		contactMatch, wsID, 64, 0,
	)

	owningMatch := contactEmailMatchExpr(wsToken, []string{"alice@example.test", "bob@example.test"})
	if owningMatch == "" {
		t.Fatal("contactEmailMatchExpr returned empty match")
	}
	assertFTSQueryPlanNoRowidProbe(t, store,
		"recipient_suggestions_contacts_owning",
		"contacts_fts",
		contactsMatchingQuery,
		owningMatch, wsID, 12, 0,
	)

	correspondentMatch := fts.Match(wsToken, "{address name}", suggestionTerms("dan"), nil)
	assertFTSQueryPlanNoRowidProbe(t, store,
		"recipient_suggestions_correspondents",
		"mail_correspondents_fts",
		correspondentsMatchingQuery,
		correspondentMatch, wsID, wsID, 24,
	)

	assertFTSQueryPlanNoRowidProbe(t, store,
		"sender_photos_contacts_chunk",
		"contacts_fts",
		contactPhotosChunkQuery,
		owningMatch, wsID,
	)
}
