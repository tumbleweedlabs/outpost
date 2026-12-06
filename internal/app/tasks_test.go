package app_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestTasksCoreCRUDRefsDoneSyncAndIdempotency(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	// 1. New Workspace starts with the four default Columns in Board order.
	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	if len(cols) != 4 {
		t.Fatalf("default columns len = %d, want 4: %+v", len(cols), cols)
	}
	wantNames := []string{"Inbox", "To Do", "In Progress", "Done"}
	wantRoles := []string{"inbox", "", "", "done"}
	for i := range wantNames {
		if cols[i].Name != wantNames[i] || cols[i].Role != wantRoles[i] {
			t.Fatalf("column[%d] = (%q, %q), want (%q, %q)", i, cols[i].Name, cols[i].Role, wantNames[i], wantRoles[i])
		}
		if !id.IsValid(id.PrefixTaskColumn, cols[i].ID) {
			t.Fatalf("column[%d] ID %q is not a valid col_ UUIDv7", i, cols[i].ID)
		}
	}
	inboxID, todoID, doingID, doneID := cols[0].ID, cols[1].ID, cols[2].ID, cols[3].ID

	// 2. Create task with Idempotency-Key; replay returns identical task without burning T-02.
	const idemKey = "99999999-1111-4111-8111-111111111111"
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = idemKey
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title":       "Call plumber",
		"description": "Check boiler pressure",
		"priority":    "high",
		"due_date":    "2026-12-06",
		"due_time":    "17:00",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	first := decodeIsolation[tasks.TaskResource](t, body)
	if first.Ref != "T-01" || first.TaskNumber != 1 || first.ColumnID != inboxID {
		t.Fatalf("first task = %+v, want T-01 in Inbox", first)
	}
	if resp.Header.Get("ETag") != first.ETag || resp.Header.Get("Location") != tasksAPIPath+"/"+first.ID {
		t.Fatalf("unexpected headers: ETag=%q Location=%q", resp.Header.Get("ETag"), resp.Header.Get("Location"))
	}

	// Idempotent replay returns exact same ID and ref.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title":       "Call plumber",
		"description": "Check boiler pressure",
		"priority":    "high",
		"due_date":    "2026-12-06",
		"due_time":    "17:00",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	replay := decodeIsolation[tasks.TaskResource](t, body)
	if replay.ID != first.ID || replay.TaskNumber != 1 {
		t.Fatalf("idempotent replay minted a new task: %+v vs %+v", replay, first)
	}

	// Reusing Idempotency-Key with a different payload fails with 422.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title": "Different task",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// 3. Lookup works via tsk_ ID and any T- ref form (T-1, T-01, t-01, T-001).
	for _, lookup := range []string{first.ID, "T-1", "T-01", "t-01", "T-001"} {
		got := getTaskHTTP(t, f, f.aliceCookie, lookup)
		if got.ID != first.ID || got.Ref != "T-01" {
			t.Fatalf("lookup %q returned %+v", lookup, got)
		}
	}

	// 4. PATCH requires If-Match (428 missing, 412 stale with current_etag, 200 valid).
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+first.ID, map[string]any{
		"title": "Call plumber ASAP",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusPreconditionRequired, "precondition_required")

	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = `"stale-etag"`
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+first.ID, map[string]any{
		"title": "Call plumber ASAP",
	}, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	conflict := decodeIsolation[struct {
		CurrentETag string `json:"current_etag"`
	}](t, body)
	if conflict.CurrentETag != first.ETag {
		t.Fatalf("412 current_etag = %q, want %q", conflict.CurrentETag, first.ETag)
	}

	matchHeaders := sameOriginHeaders(f.ti)
	matchHeaders["If-Match"] = first.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+first.Ref, map[string]any{
		"title":     "Call plumber ASAP",
		"column_id": todoID,
	}, f.aliceCookie, matchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	updated := decodeIsolation[tasks.TaskResource](t, body)
	if updated.Title != "Call plumber ASAP" || updated.ColumnID != todoID || updated.Version != 2 {
		t.Fatalf("updated task = %+v", updated)
	}

	// 5. Complete moves task to Done and remembers To Do; uncomplete restores To Do.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+updated.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	completed := decodeIsolation[tasks.TaskResource](t, body)
	if completed.ColumnID != doneID || completed.CompletedAt == nil || completed.PreviousColumnID == nil || *completed.PreviousColumnID != todoID {
		t.Fatalf("completed task = %+v, want in Done with previous_column_id=%s", completed, todoID)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+completed.ID+"/uncomplete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	restored := decodeIsolation[tasks.TaskResource](t, body)
	if restored.ColumnID != todoID || restored.CompletedAt != nil || restored.PreviousColumnID != nil {
		t.Fatalf("uncompleted task = %+v, want restored to To Do", restored)
	}

	// 6. Move into Done checks off; move out of Done unchecks; deleted previous column falls back to Inbox.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+restored.ID+"/move", map[string]any{
		"column_id": doingID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	inDoing := decodeIsolation[tasks.TaskResource](t, body)
	if inDoing.ColumnID != doingID || inDoing.CompletedAt != nil {
		t.Fatalf("moved to In Progress = %+v", inDoing)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+inDoing.ID+"/move", map[string]any{
		"column_id": doneID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	draggedDone := decodeIsolation[tasks.TaskResource](t, body)
	if draggedDone.ColumnID != doneID || draggedDone.CompletedAt == nil || draggedDone.PreviousColumnID == nil || *draggedDone.PreviousColumnID != doingID {
		t.Fatalf("moved into Done = %+v, want completed with previous_column_id=%s", draggedDone, doingID)
	}

	// Delete the remembered previous column directly (simulating column deletion) and uncomplete -> Inbox fallback.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM task_columns WHERE id = ?`, doingID); err != nil {
		t.Fatalf("delete doing column: %v", err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+draggedDone.ID+"/uncomplete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	fallback := decodeIsolation[tasks.TaskResource](t, body)
	if fallback.ColumnID != inboxID || fallback.CompletedAt != nil {
		t.Fatalf("uncomplete after previous column deleted = %+v, want Inbox (%s)", fallback, inboxID)
	}

	// 7. Monotonic T- numbers are never reused after deletion, and ordering works with before_id / after_id.
	second := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Second task", "column_id": inboxID})
	third := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Third task", "column_id": inboxID})
	if second.Ref != "T-02" || third.Ref != "T-03" {
		t.Fatalf("refs = %q, %q, want T-02, T-03", second.Ref, third.Ref)
	}

	// Move first between third (top) and second.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+fallback.ID+"/move", map[string]any{
		"column_id": inboxID,
		"after_id":  third.ID,
		"before_id": second.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+inboxID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	boardPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(boardPage.Items) != 3 ||
		boardPage.Items[0].ID != third.ID ||
		boardPage.Items[1].ID != fallback.ID ||
		boardPage.Items[2].ID != second.ID {
		t.Fatalf("unexpected board order: %+v", boardPage.Items)
	}

	// Soft-delete third and create a fourth -> must allocate T-04, never reuse T-03.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+third.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	fourth := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Fourth task"})
	if fourth.Ref != "T-04" || fourth.TaskNumber != 4 {
		t.Fatalf("fourth ref = %q (%d), want T-04", fourth.Ref, fourth.TaskNumber)
	}

	// 8. Subtasks stay aligned with their parent's Column when the parent moves,
	// and can be reordered within the parent's new Column.
	subA := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Sub A", "parent_id": fourth.ID})
	subB := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Sub B", "parent_id": fourth.ID})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+fourth.ID+"/move", map[string]any{
		"column_id": todoID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/"+subA.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	movedSubA := decodeIsolation[tasks.TaskResource](t, body)
	if movedSubA.ColumnID != todoID {
		t.Fatalf("subtask column_id after parent move = %q, want %q", movedSubA.ColumnID, todoID)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+subA.ID+"/move", map[string]any{
		"column_id": todoID,
		"after_id":  subB.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 9. Foreign key on tasks.column_id is ON DELETE RESTRICT so deleting a non-empty Column never silently deletes tasks.
	if _, err := f.ti.Instance.DB().Writer().ExecContext(t.Context(), `DELETE FROM task_columns WHERE id = ?`, todoID); err == nil {
		t.Fatal("deleting a task_columns row with existing tasks succeeded; want FOREIGN KEY RESTRICT error")
	}
}

func TestTasksCountsAndSSEEvents(t *testing.T) {
	t.Parallel()
	// 2026-12-07 02:00 UTC is 2026-12-06 18:00 in America/Los_Angeles.
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 7, 2, 0, 0, 0, time.UTC)))

	// Open SSE stream for Alice before mutations.
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	// Create overdue, due-today (in LA = 2026-12-06), future (2026-12-07 in LA), and subtask due today.
	overdue := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Overdue", "due_date": "2026-12-05"})
	dueToday := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Due today", "due_date": "2026-12-06"})
	tomorrowLA := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Tomorrow in LA", "due_date": "2026-12-07"})
	subtaskDue := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Urgent subtask",
		"parent_id": tomorrowLA.ID,
		"due_date":  "2026-12-06",
	})

	// Verify 4 item.changed SSE events arrived with pillar="tasks" and resource_type="task".
	wantIDs := []string{overdue.ID, dueToday.ID, tomorrowLA.ID, subtaskDue.ID}
	for _, wantID := range wantIDs {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" || ev.ResourceType != "task" || ev.ResourceID != wantID || ev.Op != "upsert" {
			t.Fatalf("unexpected SSE event: %+v, want task %s", ev, wantID)
		}
	}

	// Counts in America/Los_Angeles (today = 2026-12-06): overdue=1, due_today=2 (dueToday + subtaskDue), total=3.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=America/Los_Angeles", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	laCounts := decodeIsolation[tasks.CountsResource](t, body)
	if laCounts.OverdueCount != 1 || laCounts.DueTodayCount != 2 || laCounts.TodayCount != 3 {
		t.Fatalf("LA counts = %+v, want overdue=1 due_today=2 today=3", laCounts)
	}

	// Counts in UTC (today = 2026-12-07): overdue=3, due_today=1 (tomorrowLA), total=4.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	utcCounts := decodeIsolation[tasks.CountsResource](t, body)
	if utcCounts.OverdueCount != 3 || utcCounts.DueTodayCount != 1 || utcCounts.TodayCount != 4 {
		t.Fatalf("UTC counts = %+v, want overdue=3 due_today=1 today=4", utcCounts)
	}

	// Completing dueToday drops LA today_count from 3 to 2 and emits an SSE event.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+dueToday.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	ev := readWorkspaceEvent(t, stream)
	if ev.Pillar != "tasks" || ev.ResourceID != dueToday.ID || ev.Op != "upsert" {
		t.Fatalf("complete SSE event = %+v", ev)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=America/Los_Angeles", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	laCounts = decodeIsolation[tasks.CountsResource](t, body)
	if laCounts.TodayCount != 2 {
		t.Fatalf("LA counts after complete = %+v, want today=2", laCounts)
	}
}

func TestTasksCoreUpgradeMigrationBackfillsDefaultColumns(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()

	// Start an Instance on the schema right before tasks_core and create two Workspaces.
	older := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "tasks_core")),
	)
	_, adminCookie := setupAdminHTTP(t, older, "admin@example.test", "admin", isolationPassword)
	stepUpAccount(t, older, adminCookie, isolationPassword)
	resp, body := doJSONReq(t, older, http.MethodPost, adminUserPath, map[string]string{
		"email": "alice@example.test", "username": "alice", "password": isolationPassword,
	}, adminCookie, sameOriginHeaders(older))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	if err := older.Instance.Close(); err != nil {
		t.Fatalf("close pre-upgrade instance: %v", err)
	}

	// Upgrade to current migrations: existing Workspaces must receive the 4 default Columns.
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	aliceCookie := loginAccount(t, upgraded, "alice", isolationPassword)
	adminSession := loginAccount(t, upgraded, "admin", isolationPassword)

	f := isolationFixture{ti: upgraded}
	for label, cookie := range map[string]*http.Cookie{"admin": adminSession, "alice": aliceCookie} {
		cols := listTaskColumnsHTTP(t, f, cookie)
		if len(cols) != 4 {
			t.Fatalf("%s backfilled columns len = %d, want 4: %+v", label, len(cols), cols)
		}
		wantNames := []string{"Inbox", "To Do", "In Progress", "Done"}
		wantRoles := []string{"inbox", "", "", "done"}
		for i := range wantNames {
			if cols[i].Name != wantNames[i] || cols[i].Role != wantRoles[i] {
				t.Fatalf("%s column[%d] = (%q, %q), want (%q, %q)", label, i, cols[i].Name, cols[i].Role, wantNames[i], wantRoles[i])
			}
			if !id.IsValid(id.PrefixTaskColumn, cols[i].ID) {
				t.Fatalf("%s backfilled column[%d] ID %q is not a valid col_ UUIDv7", label, i, cols[i].ID)
			}
		}
		created := createTaskHTTP(t, f, cookie, map[string]any{"title": label + " post-upgrade task"})
		if created.Ref != "T-01" || created.ColumnID != cols[0].ID {
			t.Fatalf("%s post-upgrade task = %+v, want T-01 in Inbox", label, created)
		}
		var colChangeCount int
		if err := upgraded.Instance.DB().Reader().QueryRowContext(t.Context(), `
			SELECT COUNT(*) FROM workspace_changes
			WHERE workspace_id = (SELECT workspace_id FROM task_columns WHERE id = ?)
			  AND pillar = 'tasks' AND resource_type = 'column' AND op = 'upsert'`,
			cols[0].ID,
		).Scan(&colChangeCount); err != nil {
			t.Fatalf("%s query column workspace_changes: %v", label, err)
		}
		if colChangeCount != 4 {
			t.Fatalf("%s column workspace_changes count = %d, want 4", label, colChangeCount)
		}
	}
}
