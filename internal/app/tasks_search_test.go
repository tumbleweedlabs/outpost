package app_test

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const tasksSearchPath = "/api/v1/tasks/search"

func searchTasksHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, params url.Values) tasks.TaskSearchResults {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksSearchPath+"?"+params.Encode(), nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("tasks search Cache-Control = %q, want private, no-store", got)
	}
	return decodeIsolation[tasks.TaskSearchResults](t, body)
}

func taskHitRefs(res tasks.TaskSearchResults) []string {
	out := make([]string, 0, len(res.Items))
	for _, item := range res.Items {
		out = append(out, item.Ref)
	}
	return out
}

func TestTasksSearchIndexingHighlightsRankingAndSubtasks(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	// Task 1: diacritic + emoji title, Markdown description with HTML & wiki-link.
	t1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":       "🌲 Café boiler repair",
		"description": "# Checklist\n\nInspect **copper** manifold and [[Boiler Manual|Manual]] <img src=x>.",
		"priority":    "high",
	})
	// Task 2: matches "boiler" only in description (should rank below Task 1's title match).
	t2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":       "Monthly maintenance",
		"description": "Routine check of the boiler room valve and boiler gauge.",
	})
	// Task 3: Upcoming (future start_date) — must still appear in default search (Story 77).
	t3 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Future boiler inspection",
		"start_date": "2026-12-20",
	})
	// Task 4: Subtask of Task 1 — must include parent_id, parent_ref, parent_title.
	sub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Order gasket kit",
		"parent_id": t1.ID,
	})

	// Diacritic-insensitive + prefix match with Unicode code point highlight spans.
	res := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"cafe"}})
	if res.TotalCount != 1 || len(res.Items) != 1 || res.Items[0].ID != t1.ID {
		t.Fatalf("search cafe = %+v, want only %s", res, t1.ID)
	}
	if got := highlighted(res.Items[0].TitleHighlight); !slices.Equal(got, []string{"Café"}) {
		t.Fatalf("title highlight = %+v (%q), want [Café]", res.Items[0].TitleHighlight, got)
	}
	if want := (fts.HighlightSpan{Start: 2, End: 6}); res.Items[0].TitleHighlight.Spans[0] != want {
		t.Fatalf("emoji offset span = %+v, want %+v", res.Items[0].TitleHighlight.Spans[0], want)
	}

	// Title match outranks description-only match, and Upcoming task is included.
	res = searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"boiler"}})
	if res.TotalCount != 3 || len(res.Items) != 3 {
		t.Fatalf("search boiler = %+v, want 3 hits", res)
	}
	if res.Items[2].ID != t2.ID {
		t.Fatalf("expected description-only hit %s last, got order %v", t2.Ref, taskHitRefs(res))
	}
	if !slices.Contains(taskHitRefs(res), t3.Ref) {
		t.Fatalf("expected Upcoming task %s in default search hits %v", t3.Ref, taskHitRefs(res))
	}

	// Description plain-text excerpt strips Markdown & raw HTML cleanly.
	res = searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"copper"}})
	if len(res.Items) != 1 || res.Items[0].ID != t1.ID {
		t.Fatalf("search copper = %+v, want %s", res, t1.ID)
	}
	if res.Items[0].Excerpt == nil || !slices.Equal(highlighted(*res.Items[0].Excerpt), []string{"copper"}) {
		t.Fatalf("description excerpt = %+v, want highlighted copper", res.Items[0].Excerpt)
	}

	// Subtask hit reports parent_id, parent_ref, and parent_title.
	res = searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"gasket"}})
	if len(res.Items) != 1 || res.Items[0].ID != sub.ID {
		t.Fatalf("search gasket = %+v, want subtask %s", res, sub.ID)
	}
	hit := res.Items[0]
	if hit.ParentID == nil || *hit.ParentID != t1.ID || hit.ParentRef == nil || *hit.ParentRef != t1.Ref || hit.ParentTitle == nil || *hit.ParentTitle != t1.Title {
		t.Fatalf("subtask hit missing parent metadata: %+v", hit)
	}

	// Synchronous update reindexes immediately: old term disappears, new term matches.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = t2.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+t2.ID, map[string]any{
		"title":       "Quarterly thermostat calibration",
		"description": "Calibrate hallway sensor",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	res = searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"thermostat"}})
	if len(res.Items) != 1 || res.Items[0].ID != t2.ID {
		t.Fatalf("search updated title = %+v, want %s", res, t2.ID)
	}
	res = searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"valve"}})
	if len(res.Items) != 0 {
		t.Fatalf("stale description term still matched after update: %+v", res)
	}
}

func TestTasksSearchRefPinningAndBareNumberMatch(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	// T-01: plain title with no "1" or "T-01".
	t1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Call plumber"})
	// T-02: mentions T-01 repeatedly in title to force a strong BM25 score.
	t2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Follow up on T-01 after T-01"})
	// T-03: contains bare "1" in title.
	t3 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Buy 1 filter cartridge"})

	// Exact T- ref in any case / leading zeros pins T-01 first without duplicating it.
	for _, q := range []string{"T-01", "t-1", "T-0001"} {
		res := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {q}})
		if res.TotalCount != 2 || len(res.Items) != 2 {
			t.Fatalf("search %q = %+v, want 2 hits (T-01 pinned + T-02 mention)", q, res)
		}
		if res.Items[0].ID != t1.ID || !res.Items[0].Pinned {
			t.Fatalf("search %q: first hit = %+v, want pinned %s", q, res.Items[0], t1.Ref)
		}
		if res.Items[1].ID != t2.ID || res.Items[1].Pinned {
			t.Fatalf("search %q: second hit = %+v, want unpinned %s", q, res.Items[1], t2.Ref)
		}
	}

	// Bare number in /tasks/search pins T-01 first and keeps text matches ("1") below it.
	for _, q := range []string{"1", "01"} {
		res := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {q}})
		if len(res.Items) < 1 || res.Items[0].ID != t1.ID || !res.Items[0].Pinned {
			t.Fatalf("bare search %q: first hit = %+v, want pinned %s", q, res.Items, t1.Ref)
		}
	}
	bareOne := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"1"}})
	if !slices.Contains(taskHitRefs(bareOne), t3.Ref) {
		t.Fatalf("bare search '1' should also find title containing 1 (%s), got %v", t3.Ref, taskHitRefs(bareOne))
	}

	// Negated -T-01 excludes T-01.
	neg := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"plumber -T-01"}})
	if len(neg.Items) != 0 {
		t.Fatalf("negated -T-01 returned %+v, want 0", neg)
	}
}

func TestTasksSearchPartialRefPrefixesAtScale(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	// Create 100 tasks (T-01 .. T-100) with plain non-numeric titles so matches come purely from task_ref.
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		for i := 1; i <= 100; i++ {
			if _, err := f.ti.Instance.Tasks().CreateTaskTx(ctx, q, f.alice.WorkspaceID, tasks.CreateTaskParams{
				Title: fmt.Sprintf("Scale item %c%c", 'A'+(i-1)/26, 'a'+(i-1)%26),
			}); err != nil {
				return fmt.Errorf("create task %d: %w", i, err)
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed 100 tasks: %v", err)
	}

	// T-0 matches T-01..T-09 (none pinned, no T-10+ bleed).
	t0 := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"T-0"}, "limit": {"25"}})
	wantT0 := []string{"T-01", "T-02", "T-03", "T-04", "T-05", "T-06", "T-07", "T-08", "T-09"}
	gotT0 := taskHitRefs(t0)
	slices.Sort(gotT0)
	if t0.TotalCount != len(wantT0) || !slices.Equal(gotT0, wantT0) {
		t.Fatalf("search T-0 = %v (total=%d), want %v", gotT0, t0.TotalCount, wantT0)
	}
	for _, item := range t0.Items {
		if item.Pinned {
			t.Fatalf("search T-0 should not pin %s", item.Ref)
		}
	}

	// T-00 matches zero task refs (no ref starts with 00).
	t00 := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"T-00"}})
	if t00.TotalCount != 0 || len(t00.Items) != 0 {
		t.Fatalf("search T-00 = %+v, want 0 hits", t00)
	}

	// T-1 pins T-01 first AND returns T-10..T-19 plus T-100 via raw prefix ("T" + "1"*).
	t1 := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"T-1"}, "limit": {"25"}})
	wantT1 := []string{"T-01", "T-10", "T-100", "T-11", "T-12", "T-13", "T-14", "T-15", "T-16", "T-17", "T-18", "T-19"}
	if t1.TotalCount != len(wantT1) || len(t1.Items) != len(wantT1) {
		t.Fatalf("search T-1 returned %d hits (total=%d): %v, want %d", len(t1.Items), t1.TotalCount, taskHitRefs(t1), len(wantT1))
	}
	if t1.Items[0].Ref != "T-01" || !t1.Items[0].Pinned {
		t.Fatalf("search T-1 first hit = %+v, want pinned T-01", t1.Items[0])
	}
	gotT1 := taskHitRefs(t1)
	slices.Sort(gotT1)
	if !slices.Equal(gotT1, wantT1) {
		t.Fatalf("search T-1 refs = %v, want %v", gotT1, wantT1)
	}

	// T-04 pins T-04 only (does not match T-40..T-49).
	t04 := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"T-04"}, "limit": {"25"}})
	if t04.TotalCount != 1 || len(t04.Items) != 1 || t04.Items[0].Ref != "T-04" || !t04.Items[0].Pinned {
		t.Fatalf("search T-04 = %+v, want only pinned T-04", t04)
	}

	// T-0007 still pins T-07 cleanly without matching T-70..T-79.
	t0007 := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"T-0007"}, "limit": {"25"}})
	if t0007.TotalCount != 1 || len(t0007.Items) != 1 || t0007.Items[0].Ref != "T-07" || !t0007.Items[0].Pinned {
		t.Fatalf("search T-0007 = %+v, want only pinned T-07", t0007)
	}
}

func TestTasksSearchOperatorsScopeAndPagination(t *testing.T) {
	t.Parallel()
	// Clock: 2026-12-06 14:00 UTC.
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))
	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	inboxID, todoID, inProgressID := cols[0].ID, cols[1].ID, cols[2].ID

	overdue := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Overdue audit",
		"column_id": inboxID,
		"priority":  "high",
		"due_date":  "2026-12-05",
	})
	dueToday := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Today invoice",
		"column_id": todoID,
		"priority":  "medium",
		"due_date":  "2026-12-06",
	})
	dueTomorrow := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Tomorrow standup",
		"column_id": inProgressID,
		"priority":  "low",
		"due_date":  "2026-12-07",
	})
	dueLater := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Later milestone",
		"column_id": todoID,
		"priority":  "none",
		"due_date":  "2026-12-20",
	})
	noDue := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Someday idea",
		"column_id": inboxID,
		"priority":  "none",
	})
	doneTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Finished overdue task",
		"column_id": todoID,
		"priority":  "high",
		"due_date":  "2026-12-04",
	})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+doneTask.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	trashedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Trashed invoice draft",
	})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+trashedTask.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Seed an archived task and a recurring task directly via SQL columns already in schema 00086
	// (archive & recurrence HTTP routes land in separate tickets, while search operators cover them here).
	archivedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Archived invoice receipt",
	})
	recurringTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Weekly recurring review",
		"due_date": "2026-12-10",
	})
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE tasks SET archived_at = '2026-12-01T10:00:00.000000Z' WHERE id = ?`, archivedTask.ID,
	); err != nil {
		t.Fatalf("mark archived: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE tasks SET recurrence_freq = 'weekly', completed_at = '2026-12-05T10:00:00.000000Z', return_date = '2026-12-06' WHERE id = ?`, recurringTask.ID,
	); err != nil {
		t.Fatalf("mark recurring: %v", err)
	}

	assertRefs := func(q string, want ...string) {
		t.Helper()
		res := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {q}})
		got := taskHitRefs(res)
		slices.Sort(got)
		wantCopy := append([]string(nil), want...)
		slices.Sort(wantCopy)
		if !slices.Equal(got, wantCopy) {
			t.Fatalf("query %q = %v (total=%d), want %v", q, got, res.TotalCount, wantCopy)
		}
	}

	// Default scope excludes Archive and Trash.
	assertRefs("invoice", dueToday.Ref)
	assertRefs("invoice in:archive", archivedTask.Ref)
	assertRefs("invoice in:trash", trashedTask.Ref)
	assertRefs("invoice in:archive in:trash", archivedTask.Ref, trashedTask.Ref)

	// Column operator (quoted name, role, ID, OR, negation).
	assertRefs(`column:"In Progress"`, dueTomorrow.Ref)
	assertRefs("column:Done", doneTask.Ref)
	assertRefs("column:"+todoID, dueToday.Ref, dueLater.Ref)
	assertRefs("column:Inbox -priority:none", overdue.Ref)

	// Priority operator.
	assertRefs("priority:high", overdue.Ref, doneTask.Ref)
	assertRefs("priority:high is:open", overdue.Ref)
	assertRefs("priority:high is:done", doneTask.Ref)

	// Due operators.
	assertRefs("due:today", dueToday.Ref)
	assertRefs("due:tomorrow", dueTomorrow.Ref)
	assertRefs("due:overdue", overdue.Ref) // doneTask is excluded because it's done!
	assertRefs("due:week", dueToday.Ref, dueTomorrow.Ref, recurringTask.Ref)
	assertRefs("due:none", noDue.Ref)
	assertRefs("due:2026-12-20", dueLater.Ref)

	// before: and after: on due_date.
	assertRefs("after:2026-12-06 before:2026-12-10", dueToday.Ref, dueTomorrow.Ref)

	// is:recurring and read-time return_date makes recurringTask open on 2026-12-06.
	assertRefs("is:recurring", recurringTask.Ref)
	assertRefs("is:recurring is:open", recurringTask.Ref)
	assertRefs("is:recurring is:done")

	// Renaming a Column is reflected immediately in column: search without reindexing.
	renameHeaders := sameOriginHeaders(f.ti)
	renameHeaders["If-Match"] = cols[2].ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/columns/"+inProgressID, map[string]any{
		"name": "Active Work",
	}, f.aliceCookie, renameHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	assertRefs(`column:"Active Work"`, dueTomorrow.Ref)

	// Invalid timezone returns 422.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksSearchPath+"?q=due:today&timezone=Mars/Olympus", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Cursor pagination over operator-only query (limit=2).
	page1 := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"is:open"}, "limit": {"2"}})
	if !page1.HasMore || page1.NextCursor == nil || *page1.NextCursor == "" || len(page1.Items) != 2 || page1.TotalCount < 5 {
		t.Fatalf("page1 = %+v, want 2 items with next_cursor and total >= 5", page1)
	}
	seen := map[string]bool{}
	for _, it := range page1.Items {
		seen[it.ID] = true
	}
	cursor := *page1.NextCursor
	for cursor != "" {
		pg := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"is:open"}, "limit": {"2"}, "cursor": {cursor}})
		for _, it := range pg.Items {
			if seen[it.ID] {
				t.Fatalf("duplicate task %s across pages", it.ID)
			}
			seen[it.ID] = true
		}
		if pg.HasMore && pg.NextCursor != nil {
			cursor = *pg.NextCursor
		} else {
			cursor = ""
		}
	}
	if len(seen) != page1.TotalCount {
		t.Fatalf("paginated total = %d, want %d", len(seen), page1.TotalCount)
	}

	// Cursor from one query is rejected on another query (422 invalid_cursor).
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksSearchPath+"?"+url.Values{
		"q":      {"is:done"},
		"cursor": {*page1.NextCursor},
	}.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_cursor")
}

func TestTasksSearchDeleteUserPurgesFTSRows(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice permanent lighthouse"})
	bobParent := createTaskHTTP(t, f, f.bobCookie, map[string]any{
		"title":       "Bob secret lighthouse",
		"description": "Confidential bob notes",
	})
	createTaskHTTP(t, f, f.bobCookie, map[string]any{
		"title":     "Bob secret subtask",
		"parent_id": bobParent.ID,
	})

	// Sanity check: Bob's tasks are in tasks_fts before deletion.
	bobWsToken := fts.WorkspaceToken(f.bob.WorkspaceID)
	var beforeCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM tasks_fts WHERE ws_token = ?`, bobWsToken,
	).Scan(&beforeCount); err != nil {
		t.Fatalf("count bob tasks_fts before delete: %v", err)
	}
	if beforeCount != 2 {
		t.Fatalf("bob tasks_fts count before delete = %d, want 2", beforeCount)
	}

	// Admin step-up and delete Bob.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.bob.ID, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	var afterFTS, afterEntries int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM tasks_fts WHERE ws_token = ?`, bobWsToken,
	).Scan(&afterFTS); err != nil {
		t.Fatalf("count bob tasks_fts after delete: %v", err)
	}
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM tasks_fts_entries WHERE task_id = ?`, bobParent.ID,
	).Scan(&afterEntries); err != nil {
		t.Fatalf("count bob tasks_fts_entries after delete: %v", err)
	}
	if afterFTS != 0 || afterEntries != 0 {
		t.Fatalf("DeleteUser leaked tasks search rows: tasks_fts=%d entries=%d", afterFTS, afterEntries)
	}

	// Alice's tasks remain intact and searchable.
	res := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"lighthouse"}})
	if len(res.Items) != 1 || res.Items[0].ID != aliceTask.ID {
		t.Fatalf("Alice search after Bob delete = %+v, want %s", res, aliceTask.ID)
	}
}

func TestTasksSearchUpgradeMigrationBackfillsExistingTasks(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()

	// Start on schema immediately before tasks_search (tasks_core is present).
	older := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "tasks_search")),
	)
	_, adminCookie := setupAdminHTTP(t, older, "tasks-upgrade@example.test", "tasks-upgrade", isolationPassword)
	pre := isolationFixture{ti: older}
	created := createTaskHTTP(t, pre, adminCookie, map[string]any{
		"title":       "Pre-upgrade lantern task",
		"description": "# Setup\n\nCheck **copper** wick and [[HiddenTarget|VisibleManual]] <img src=x>.",
	})
	if err := older.Instance.Close(); err != nil {
		t.Fatalf("close pre-upgrade instance: %v", err)
	}

	// Upgrade to current schema: migration backfills tasks_fts & tasks_fts_entries with plain text.
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	cookie := loginAccount(t, upgraded, "tasks-upgrade", isolationPassword)
	post := isolationFixture{ti: upgraded}

	res := searchTasksHTTP(t, post, cookie, url.Values{"q": {"lantern"}})
	if res.TotalCount != 1 || len(res.Items) != 1 || res.Items[0].ID != created.ID {
		t.Fatalf("post-upgrade search lantern = %+v, want %s", res, created.ID)
	}
	res = searchTasksHTTP(t, post, cookie, url.Values{"q": {"VisibleManual"}})
	if len(res.Items) != 1 || res.Items[0].ID != created.ID || res.Items[0].Excerpt == nil {
		t.Fatalf("post-upgrade search VisibleManual = %+v, want %s with excerpt", res, created.ID)
	}
	for _, unwanted := range []string{"**", "[[", "<img"} {
		if strings.Contains(res.Items[0].Excerpt.Text, unwanted) {
			t.Fatalf("unexpected raw markup %q in backfilled excerpt: %q", unwanted, res.Items[0].Excerpt.Text)
		}
	}
	if res := searchTasksHTTP(t, post, cookie, url.Values{"q": {"HiddenTarget"}}); len(res.Items) != 0 {
		t.Fatalf("hidden wiki-link target should not be searchable after plain-text backfill: %+v", res)
	}
	res = searchTasksHTTP(t, post, cookie, url.Values{"q": {created.Ref}})
	if len(res.Items) != 1 || res.Items[0].ID != created.ID || !res.Items[0].Pinned {
		t.Fatalf("post-upgrade ref search = %+v, want pinned %s", res, created.ID)
	}
}
