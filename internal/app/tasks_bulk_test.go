package app_test

import (
	"context"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestTasksBulkMovePriorityDueDateAndIdempotency(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	inboxID, todoID, doneID := cols[0].ID, cols[1].ID, cols[3].ID

	t1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alpha task", "column_id": inboxID})
	t2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Beta task", "column_id": inboxID})
	t3 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Existing To Do", "column_id": todoID})
	sub1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Subtask of Alpha", "parent_id": t1.ID})

	// Open SSE stream before bulk actions so every change event is observed without polling.
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	// 1. Bulk move [t1, t2] into To Do with Idempotency-Key: preserves order above existing To Do item,
	// syncs Subtask column, and deduplicates repeated IDs (t1.ID + t1.Ref).
	const moveIdemKey = "88888888-1111-4111-8111-111111111111"
	moveHeaders := sameOriginHeaders(f.ti)
	moveHeaders["Idempotency-Key"] = moveIdemKey
	movePayload := map[string]any{
		"action":    "move",
		"task_ids":  []string{t1.ID, t2.Ref, t1.Ref},
		"column_id": todoID,
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", movePayload, f.aliceCookie, moveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	moveRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if moveRes.Action != "move" || moveRes.UpdatedCount != 2 || len(moveRes.Tasks) != 2 {
		t.Fatalf("bulk move result = %+v, want action=move updated=2 len=2", moveRes)
	}
	if moveRes.Tasks[0].ID != t1.ID || moveRes.Tasks[1].ID != t2.ID {
		t.Fatalf("bulk move order = [%s, %s], want [%s, %s]", moveRes.Tasks[0].ID, moveRes.Tasks[1].ID, t1.ID, t2.ID)
	}
	if moveRes.Tasks[0].ColumnID != todoID || moveRes.Tasks[1].ColumnID != todoID {
		t.Fatalf("bulk move columns = [%s, %s], want %s", moveRes.Tasks[0].ColumnID, moveRes.Tasks[1].ColumnID, todoID)
	}

	// Verify Board order in To Do preserves [t1, t2] above existing t3.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+todoID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	todoPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(todoPage.Items) != 3 ||
		todoPage.Items[0].ID != t1.ID ||
		todoPage.Items[1].ID != t2.ID ||
		todoPage.Items[2].ID != t3.ID {
		t.Fatalf("To Do order after bulk move = %+v, want [t1, t2, t3]", todoPage.Items)
	}

	// Subtask of t1 synced to To Do.
	gotSub := getTaskHTTP(t, f, f.aliceCookie, sub1.ID)
	if gotSub.ColumnID != todoID {
		t.Fatalf("subtask column_id = %q, want %q", gotSub.ColumnID, todoID)
	}

	// Verify thin item.changed SSE events arrived for t1, sub1, and t2.
	seenMove := make([]string, 0, 3)
	for range 3 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" || ev.ResourceType != "task" || ev.Op != "upsert" {
			t.Fatalf("unexpected bulk move SSE event: %+v", ev)
		}
		seenMove = append(seenMove, ev.ResourceID)
	}
	for _, wantID := range []string{t1.ID, t2.ID, sub1.ID} {
		if !slices.Contains(seenMove, wantID) {
			t.Fatalf("SSE events %v missing %s", seenMove, wantID)
		}
	}

	// Idempotency replay returns identical response without bumping versions again.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", movePayload, f.aliceCookie, moveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	replayRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if replayRes.UpdatedCount != 2 || replayRes.Tasks[0].Version != moveRes.Tasks[0].Version {
		t.Fatalf("idempotent replay = %+v, want version %d", replayRes, moveRes.Tasks[0].Version)
	}

	// Reusing Idempotency-Key with a different payload fails with 422 idempotency_key_reused.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "priority",
		"task_ids": []string{t1.ID},
		"priority": "high",
	}, f.aliceCookie, moveHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// 2. Bulk move into Done checks off parents, cascades open subtasks, remembers previous_column_id,
	// and moving back out of Done unchecks and clears previous_column_id.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":    "move",
		"task_ids":  []string{t1.ID, t2.ID},
		"column_id": doneID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	doneRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if doneRes.UpdatedCount != 2 || !slices.Contains(doneRes.CascadedSubtaskIDs, sub1.ID) {
		t.Fatalf("bulk move to Done = %+v, want updated=2 and cascaded=[%s]", doneRes, sub1.ID)
	}
	for _, item := range doneRes.Tasks {
		if item.ColumnID != doneID || item.CompletedAt == nil || item.PreviousColumnID == nil || *item.PreviousColumnID != todoID {
			t.Fatalf("bulk-done task = %+v, want Done + completed + previous=%s", item, todoID)
		}
	}
	gotSub = getTaskHTTP(t, f, f.aliceCookie, sub1.ID)
	if gotSub.CompletedAt == nil || gotSub.ColumnID != doneID {
		t.Fatalf("subtask after parent bulk-done = %+v, want completed in Done", gotSub)
	}
	// Drain SSE events from bulk-done (t1, sub1, t2).
	for range 3 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" {
			t.Fatalf("unexpected SSE event: %+v", ev)
		}
	}

	// Move out of Done back to Inbox unchecks both tasks.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":    "move",
		"task_ids":  []string{t1.ID, t2.ID},
		"column_id": inboxID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	reopenRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	for _, item := range reopenRes.Tasks {
		if item.ColumnID != inboxID || item.CompletedAt != nil || item.PreviousColumnID != nil {
			t.Fatalf("reopened task = %+v, want Inbox + open", item)
		}
	}
	// Drain SSE events (t1, sub1 column sync, t2).
	for range 3 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" {
			t.Fatalf("unexpected SSE event: %+v", ev)
		}
	}

	// 3. Bulk priority sets priority for all targets and is idempotent when already set.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "priority",
		"task_ids": []string{t1.ID, t2.ID},
		"priority": "high",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	prioRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if prioRes.UpdatedCount != 2 || prioRes.Tasks[0].Priority != "high" || prioRes.Tasks[1].Priority != "high" {
		t.Fatalf("bulk priority = %+v, want high for both", prioRes)
	}
	for range 2 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" || ev.ResourceType != "task" {
			t.Fatalf("unexpected priority SSE event: %+v", ev)
		}
	}

	// 4. Bulk due_date sets date + time, then clears date (which also clears time).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "due_date",
		"task_ids": []string{t1.ID, t2.ID},
		"due_date": "2026-12-10",
		"due_time": "14:30",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	dueRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if dueRes.UpdatedCount != 2 {
		t.Fatalf("bulk due_date updated = %d, want 2", dueRes.UpdatedCount)
	}
	for _, item := range dueRes.Tasks {
		if item.DueDate == nil || *item.DueDate != "2026-12-10" || item.DueTime == nil || *item.DueTime != "14:30" {
			t.Fatalf("bulk due_date task = %+v, want 2026-12-10 14:30", item)
		}
	}
	for range 2 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" {
			t.Fatalf("unexpected due_date SSE event: %+v", ev)
		}
	}

	// Clear due_date -> clears both due_date and due_time.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "due_date",
		"task_ids": []string{t1.ID, t2.ID},
		"due_date": "",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	clearRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	for _, item := range clearRes.Tasks {
		if item.DueDate != nil || item.DueTime != nil {
			t.Fatalf("cleared due_date task = %+v, want nil date and time", item)
		}
	}
}

func TestTasksBulkValidationAndAtomicity(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)
	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	inboxID, todoID := cols[0].ID, cols[1].ID

	parent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Parent", "column_id": inboxID})
	sub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Subtask", "parent_id": parent.ID})

	// Bulk move including a Subtask fails with 422 and leaves parent unmoved (atomic).
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":    "move",
		"task_ids":  []string{parent.ID, sub.ID},
		"column_id": todoID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	if got := getTaskHTTP(t, f, f.aliceCookie, parent.ID); got.ColumnID != inboxID {
		t.Fatalf("atomic rollback failed: parent moved to %s", got.ColumnID)
	}

	// Missing required fields for each action return 422.
	for _, payload := range []map[string]any{
		{"action": "move", "task_ids": []string{parent.ID}},
		{"action": "priority", "task_ids": []string{parent.ID}},
		{"action": "due_date", "task_ids": []string{parent.ID}},
		{"action": "due_date", "task_ids": []string{parent.ID}, "due_date": "", "due_time": "09:00"},
		{"action": "due_date", "task_ids": []string{parent.ID}, "due_date": "not-a-date"},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", payload, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	}

	// Missing task in batch returns 404 and leaves valid sibling untouched.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "priority",
		"task_ids": []string{parent.ID, "T-9999"},
		"priority": "high",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getTaskHTTP(t, f, f.aliceCookie, parent.ID); got.Priority != "none" {
		t.Fatalf("atomic rollback failed: parent priority = %q, want none", got.Priority)
	}

	// Archived task in batch returns 404 and rolls back atomically without breaking sibling ordering.
	archived := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Archived task", "column_id": inboxID})
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE tasks SET archived_at = '2026-12-06T12:00:00Z' WHERE id = ?`, archived.ID); err != nil {
		t.Fatalf("archive task directly: %v", err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":    "move",
		"task_ids":  []string{archived.ID, parent.ID},
		"column_id": todoID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getTaskHTTP(t, f, f.aliceCookie, parent.ID); got.ColumnID != inboxID {
		t.Fatalf("atomic rollback on archived task failed: parent moved to %q", got.ColumnID)
	}
}
