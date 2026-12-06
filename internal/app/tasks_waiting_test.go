package app_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func patchTaskWaitingHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, taskID, etag string, waiting []map[string]string) tasks.TaskResource {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = etag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+taskID, map[string]any{
		"waiting_on": waiting,
	}, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[tasks.TaskResource](t, body)
}

// TestTasksWaitingAllKindsCyclesAndAutoClear verifies:
//   - All 4 Waiting On blocker kinds (task via tsk_ & T- ref, contact, tag, text)
//   - Self-wait and transitive dependency cycles return 409 task_dependency_cycle
//   - Checking off a blocking Task (and bulk move to Done, and parent completion cascading
//     to a blocking Subtask) auto-clears dependent blockers, bumps version, updates tasks_fts,
//     and appends workspace_changes
//   - Checking off any one occurrence of a recurring blocking Task auto-clears the blocker
func TestTasksWaitingAllKindsCyclesAndAutoClear(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	doneColID := cols[len(cols)-1].ID

	// Create Contacts and Tasks to wait on.
	book := createAddressBookFor(t, f, f.aliceCookie, "Work")
	danaID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Dana", "Rivera", "dana@example.test", http.StatusCreated, "")

	taskA := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Sign vendor contract"})
	taskB := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Review legal redlines"})
	taskC := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Launch billing portal",
		"waiting_on": []map[string]string{
			{"kind": "task", "target_id": taskA.Ref}, // accepted by T- ref
			{"kind": "contact", "target_id": danaID},
			{"kind": "tag", "target_id": "#Finance/Q4"},
			{"kind": "text", "label": "Wire transfer confirmation"},
		},
	})

	if !taskC.IsBlocked || len(taskC.WaitingOn) != 4 {
		t.Fatalf("taskC waiting_on = %+v (is_blocked=%v), want 4 blockers", taskC.WaitingOn, taskC.IsBlocked)
	}
	if taskC.WaitingOn[0].Kind != tasks.WaitingKindTask || taskC.WaitingOn[0].TargetID != taskA.ID || taskC.WaitingOn[0].TaskRef == nil || *taskC.WaitingOn[0].TaskRef != taskA.Ref || taskC.WaitingOn[0].Status != tasks.WaitingStatusLive {
		t.Fatalf("waiting[0] = %+v, want live task %s (%s)", taskC.WaitingOn[0], taskA.ID, taskA.Ref)
	}
	if taskC.WaitingOn[1].Kind != tasks.WaitingKindContact || taskC.WaitingOn[1].TargetID != danaID || taskC.WaitingOn[1].Label != "Dana Rivera" || taskC.WaitingOn[1].Status != tasks.WaitingStatusLive {
		t.Fatalf("waiting[1] = %+v, want live contact Dana Rivera", taskC.WaitingOn[1])
	}
	if taskC.WaitingOn[2].Kind != tasks.WaitingKindTag || taskC.WaitingOn[2].TargetID != "finance/q4" || taskC.WaitingOn[2].Label != "finance/q4" {
		t.Fatalf("waiting[2] = %+v, want normalized tag finance/q4", taskC.WaitingOn[2])
	}
	if taskC.WaitingOn[3].Kind != tasks.WaitingKindText || taskC.WaitingOn[3].Label != "Wire transfer confirmation" {
		t.Fatalf("waiting[3] = %+v, want text blocker", taskC.WaitingOn[3])
	}

	// Self-wait rejected with 409 task_dependency_cycle.
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = taskA.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+taskA.ID, map[string]any{
		"waiting_on": []map[string]string{{"kind": "task", "target_id": taskA.ID}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "task_dependency_cycle")

	// Direct 2-hop cycle: taskC -> taskA already exists; taskA -> taskC must fail with 409.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+taskA.ID, map[string]any{
		"waiting_on": []map[string]string{{"kind": "task", "target_id": taskC.ID}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "task_dependency_cycle")

	// 3-hop transitive cycle: taskB -> taskC -> taskA is valid, then taskA -> taskB must fail with 409!
	taskB = patchTaskWaitingHTTP(t, f, f.aliceCookie, taskB.ID, taskB.ETag, []map[string]string{
		{"kind": "task", "target_id": taskC.ID},
	})
	if !taskB.IsBlocked || len(taskB.WaitingOn) != 1 {
		t.Fatalf("taskB waiting_on = %+v", taskB.WaitingOn)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+taskA.ID, map[string]any{
		"waiting_on": []map[string]string{{"kind": "task", "target_id": taskB.ID}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "task_dependency_cycle")

	// Completing taskA auto-clears taskC's task blocker while leaving Contact/Tag/Text blockers intact,
	// bumps taskC's version, and appends a workspace_changes entry for taskC.
	beforeCVersion := taskC.Version
	var changesBefore int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM workspace_changes WHERE resource_type = 'task' AND resource_id = ?`, taskC.ID,
	).Scan(&changesBefore); err != nil {
		t.Fatalf("count changes before complete: %v", err)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+taskA.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	afterC := getTaskHTTP(t, f, f.aliceCookie, taskC.ID)
	if afterC.Version <= beforeCVersion {
		t.Fatalf("taskC version did not bump on blocker completion: before=%d after=%d", beforeCVersion, afterC.Version)
	}
	if len(afterC.WaitingOn) != 3 || !afterC.IsBlocked {
		t.Fatalf("taskC waiting_on after completing taskA = %+v, want 3 remaining blockers", afterC.WaitingOn)
	}
	for _, w := range afterC.WaitingOn {
		if w.Kind == tasks.WaitingKindTask {
			t.Fatalf("completed task blocker was not auto-cleared: %+v", afterC.WaitingOn)
		}
	}
	var changesAfter int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM workspace_changes WHERE resource_type = 'task' AND resource_id = ?`, taskC.ID,
	).Scan(&changesAfter); err != nil {
		t.Fatalf("count changes after complete: %v", err)
	}
	if changesAfter <= changesBefore {
		t.Fatalf("workspace_changes did not emit for unblocked taskC: before=%d after=%d", changesBefore, changesAfter)
	}

	// Recurring blocking Task: checking off its first occurrence auto-clears the blocker (Story 52).
	recBlocker := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Weekly compliance check",
		"due_date":   "2026-12-06",
		"recurrence": map[string]any{"frequency": "weekly", "interval": 1},
	})
	waitOnRec := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Publish audit summary",
		"waiting_on": []map[string]string{{"kind": "task", "target_id": recBlocker.ID}},
	})
	if !waitOnRec.IsBlocked {
		t.Fatalf("waitOnRec should start blocked: %+v", waitOnRec)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+recBlocker.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterRec := getTaskHTTP(t, f, f.aliceCookie, waitOnRec.ID)
	if afterRec.IsBlocked || len(afterRec.WaitingOn) != 0 {
		t.Fatalf("recurring blocker did not auto-clear on occurrence completion: %+v", afterRec)
	}

	// Bulk move to Done auto-clears blockers (including blockers pointing at cascaded Subtasks!).
	bulkParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Bulk parent blocker"})
	bulkSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Bulk child blocker", "parent_id": bulkParent.ID})
	waitOnBulkParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Waits on bulk parent",
		"waiting_on": []map[string]string{{"kind": "task", "target_id": bulkParent.ID}},
	})
	waitOnBulkSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Waits on bulk subtask",
		"waiting_on": []map[string]string{{"kind": "task", "target_id": bulkSub.ID}},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"task_ids":  []string{bulkParent.ID},
		"action":    "move",
		"column_id": doneColID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	for _, id := range []string{waitOnBulkParent.ID, waitOnBulkSub.ID} {
		got := getTaskHTTP(t, f, f.aliceCookie, id)
		if got.IsBlocked || len(got.WaitingOn) != 0 {
			t.Fatalf("task %s was not unblocked after bulk move to Done: %+v", id, got)
		}
	}
}

// TestTasksWaitingTrashRestoreDismissPurgeAndDeletedContact verifies Stories 53 & 76:
//   - Trashing a blocking Task keeps the row as status="deleted" ("Blocker deleted" chip)
//   - Restoring the blocking Task heals it back to status="live"
//   - Dismissing via POST /api/v1/tasks/{id}/dismiss-deleted-blocker (with If-Match & Idempotency-Key)
//     clears the deleted blocker chip and unblocks the task
//   - Permanently deleting / purging a trashed blocking Task removes the dependency
//   - Deleting a Contact keeps its Waiting On chip as status="deleted" with saved name until removed
func TestTasksWaitingTrashRestoreDismissPurgeAndDeletedContact(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	blocker1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Draft architecture doc"})
	blocker2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Security review"})
	book := createAddressBookFor(t, f, f.aliceCookie, "External")
	contactID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Priya", "Patel", "priya@example.test", http.StatusCreated, "")

	waiter := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Ship v1 release",
		"waiting_on": []map[string]string{
			{"kind": "task", "target_id": blocker1.ID},
			{"kind": "task", "target_id": blocker2.ID},
			{"kind": "contact", "target_id": contactID},
		},
	})

	// 1. Trash blocker1 -> waiter keeps it with status="deleted" ("Blocker deleted").
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+blocker1.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	got := getTaskHTTP(t, f, f.aliceCookie, waiter.ID)
	if len(got.WaitingOn) != 3 || !got.IsBlocked {
		t.Fatalf("after trashing blocker1: waiting_on = %+v", got.WaitingOn)
	}
	if got.WaitingOn[0].TargetID != blocker1.ID || got.WaitingOn[0].Status != tasks.WaitingStatusDeleted {
		t.Fatalf("trashed blocker1 = %+v, want status=deleted", got.WaitingOn[0])
	}
	if got.WaitingOn[1].TargetID != blocker2.ID || got.WaitingOn[1].Status != tasks.WaitingStatusLive {
		t.Fatalf("live blocker2 = %+v, want status=live", got.WaitingOn[1])
	}

	// Dismissing an active blocker (blocker2) must fail with 422.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+waiter.ID+"/dismiss-deleted-blocker", map[string]string{
		"target_id": blocker2.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 2. Restore blocker1 from Trash -> heals back to status="live"!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+blocker1.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	got = getTaskHTTP(t, f, f.aliceCookie, waiter.ID)
	if got.WaitingOn[0].Status != tasks.WaitingStatusLive {
		t.Fatalf("restored blocker1 did not heal to live: %+v", got.WaitingOn[0])
	}

	// 3. Trash blocker1 again and dismiss via POST /dismiss-deleted-blocker with If-Match & Idempotency-Key.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+blocker1.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	beforeDismiss := getTaskHTTP(t, f, f.aliceCookie, waiter.ID)
	// Stale If-Match returns 412.
	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = `"stale"`
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+waiter.ID+"/dismiss-deleted-blocker", map[string]string{
		"target_id": blocker1.ID,
	}, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

	dismissHeaders := sameOriginHeaders(f.ti)
	dismissHeaders["If-Match"] = beforeDismiss.ETag
	dismissHeaders["Idempotency-Key"] = "aaaa1111-2222-4333-8444-555566667777"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+waiter.ID+"/dismiss-deleted-blocker", map[string]string{
		"target_id": blocker1.ID,
	}, f.aliceCookie, dismissHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterDismiss := decodeIsolation[tasks.TaskResource](t, body)
	if len(afterDismiss.WaitingOn) != 2 {
		t.Fatalf("after dismiss blocker1: waiting_on = %+v, want 2", afterDismiss.WaitingOn)
	}
	// Idempotent replay succeeds cleanly with identical payload.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+waiter.ID+"/dismiss-deleted-blocker", map[string]string{
		"target_id": blocker1.ID,
	}, f.aliceCookie, dismissHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 4. Trash blocker2 then permanently delete it -> dependency is removed atomically (Story 53).
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+blocker2.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+blocker2.ID+"/permanent", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	afterPurge := getTaskHTTP(t, f, f.aliceCookie, waiter.ID)
	if len(afterPurge.WaitingOn) != 1 || afterPurge.WaitingOn[0].Kind != tasks.WaitingKindContact {
		t.Fatalf("after permanent purge of blocker2: waiting_on = %+v, want only Contact blocker remaining", afterPurge.WaitingOn)
	}

	// 5. Delete Contact -> chip stays as status="deleted" with saved name "Priya Patel" until removed (Story 76).
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/contacts/"+contactID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	contactDoc := decodeIsolation[struct {
		ETag string `json:"etag"`
	}](t, body)
	delContactHeaders := sameOriginHeaders(f.ti)
	delContactHeaders["If-Match"] = contactDoc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/contacts/"+contactID, nil, f.aliceCookie, delContactHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	afterContactDel := getTaskHTTP(t, f, f.aliceCookie, waiter.ID)
	if len(afterContactDel.WaitingOn) != 1 || !afterContactDel.IsBlocked {
		t.Fatalf("deleted Contact blocker vanished: %+v", afterContactDel)
	}
	cChip := afterContactDel.WaitingOn[0]
	if cChip.Kind != tasks.WaitingKindContact || cChip.Status != tasks.WaitingStatusDeleted || cChip.Label != "Priya Patel" {
		t.Fatalf("deleted Contact chip = %+v, want deleted snapshot 'Priya Patel'", cChip)
	}

	// Removing the deleted Contact chip via PATCH [] clears waiting_on and unblocks the task.
	cleared := patchTaskWaitingHTTP(t, f, f.aliceCookie, waiter.ID, afterContactDel.ETag, []map[string]string{})
	if cleared.IsBlocked || len(cleared.WaitingOn) != 0 {
		t.Fatalf("after clearing deleted Contact chip: %+v", cleared)
	}
}

// TestTasksWaitingSearchFTSAndIsBlocked verifies Stories 77 & 79:
//   - tasks_fts indexes plain-text and Contact Waiting On text (not blocking Task T- refs or titles)
//   - is:blocked and -is:blocked filter accurately
//   - Clearing/completing a blocker updates tasks_fts synchronously so stale terms no longer match
func TestTasksWaitingSearchFTSAndIsBlocked(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	book := createAddressBookFor(t, f, f.aliceCookie, "Team")
	samiraID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Samira", "Nasser", "samira@example.test", http.StatusCreated, "")

	blocker := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "SecretUnindexedTitle"})
	unblocked := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Routine maintenance"})
	blockedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Finalize lease renewal",
		"waiting_on": []map[string]string{
			{"kind": "task", "target_id": blocker.ID},
			{"kind": "contact", "target_id": samiraID},
			{"kind": "tag", "target_id": "legal/signoff"},
			{"kind": "text", "label": "Notarized addendum"},
		},
	})

	searchRefs := func(q string) []string {
		t.Helper()
		res := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {q}})
		refs := make([]string, len(res.Items))
		for i, item := range res.Items {
			refs[i] = item.Ref
		}
		return refs
	}

	// is:blocked and -is:blocked
	if refs := searchRefs("is:blocked"); len(refs) != 1 || refs[0] != blockedTask.Ref {
		t.Fatalf("is:blocked = %v, want [%s]", refs, blockedTask.Ref)
	}
	negRefs := searchRefs("-is:blocked")
	if len(negRefs) != 2 {
		t.Fatalf("-is:blocked = %v, want 2 unblocked tasks (%s, %s)", negRefs, blocker.Ref, unblocked.Ref)
	}

	// Full-text matches Contact name and plain-text Waiting On text (Story 77).
	for _, query := range []string{"Samira", "Notarized", "addendum"} {
		refs := searchRefs(query)
		if len(refs) != 1 || refs[0] != blockedTask.Ref {
			t.Fatalf("search %q = %v, want [%s]", query, refs, blockedTask.Ref)
		}
	}
	// Searching a blocking Task's T- ref finds ONLY that blocking Task, not every task waiting on it.
	if refs := searchRefs(blocker.Ref); len(refs) != 1 || refs[0] != blocker.Ref {
		t.Fatalf("search %q = %v, want only [%s]", blocker.Ref, refs, blocker.Ref)
	}

	// Clearing waiting_on updates tasks_fts synchronously so stale Waiting On text no longer matches.
	_ = patchTaskWaitingHTTP(t, f, f.aliceCookie, blockedTask.ID, blockedTask.ETag, []map[string]string{})
	if refs := searchRefs("is:blocked"); len(refs) != 0 {
		t.Fatalf("is:blocked after clear = %v, want empty", refs)
	}
	if refs := searchRefs("Notarized"); len(refs) != 0 {
		t.Fatalf("search 'Notarized' after clear = %v, want empty", refs)
	}
	if refs := searchRefs("Samira"); len(refs) != 0 {
		t.Fatalf("search 'Samira' after clear = %v, want empty", refs)
	}
}

// TestTasksWaitingSelfCascadeArchiveContactSyncAndMoveDone verifies edge cases:
//   - Parent waiting on its own Subtask returns fresh ETag & cleared waiting_on on complete, PATCH to Done, and move to Done
//   - Archiving an open blocker preserves the dependency as "deleted" and unarchiving heals it back
//   - Contact rename refreshes waiting tasks + tasks_fts, Contact delete snapshots the latest name & bumps version
//   - Contact merge rebinds duplicate Contact dependencies to survivor (deduplicating if already waiting on survivor)
func TestTasksWaitingSelfCascadeArchiveContactSyncAndMoveDone(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	var doneColID string
	for _, c := range cols {
		if c.Role == tasks.ColumnRoleDone {
			doneColID = c.ID
		}
	}
	if doneColID == "" {
		t.Fatal("missing Done column")
	}

	// 1. Parent waiting on its own Subtask -> POST /complete returns fresh ETag & cleared waiting_on.
	parent1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Launch checklist"})
	sub1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Sign off QA", "parent_id": parent1.ID})
	parent1 = patchTaskWaitingHTTP(t, f, f.aliceCookie, parent1.ID, parent1.ETag, []map[string]string{
		{"kind": "task", "target_id": sub1.ID},
	})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent1.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	completedParent := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if completedParent.IsBlocked || len(completedParent.WaitingOn) != 0 {
		t.Fatalf("parent complete response still has stale waiting_on: %+v", completedParent)
	}
	// Follow-up PATCH using the returned ETag must succeed (no stale-ETag 412!).
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = completedParent.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+parent1.ID, map[string]any{"title": "Launch checklist done"}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 2. PATCH column_id to Done & POST /move to Done clear dependencies (including self-subtask with fresh ETag).
	parent2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Patch to Done parent"})
	sub2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Patch to Done sub", "parent_id": parent2.ID})
	parent2 = patchTaskWaitingHTTP(t, f, f.aliceCookie, parent2.ID, parent2.ETag, []map[string]string{
		{"kind": "task", "target_id": sub2.ID},
	})
	p2Headers := sameOriginHeaders(f.ti)
	p2Headers["If-Match"] = parent2.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+parent2.ID, map[string]any{"column_id": doneColID}, f.aliceCookie, p2Headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	patchedParent2 := decodeIsolation[tasks.TaskResource](t, body)
	if patchedParent2.IsBlocked || len(patchedParent2.WaitingOn) != 0 {
		t.Fatalf("PATCH to Done response has stale waiting_on: %+v", patchedParent2)
	}
	p2Verify := sameOriginHeaders(f.ti)
	p2Verify["If-Match"] = patchedParent2.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+parent2.ID, map[string]any{"priority": "low"}, f.aliceCookie, p2Verify)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	moveBlocker := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Move to Done blocker"})
	moveWaiter := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Waiting on move blocker",
		"waiting_on": []map[string]string{{"kind": "task", "target_id": moveBlocker.ID}},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+moveBlocker.ID+"/move", map[string]any{
		"column_id": doneColID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := getTaskHTTP(t, f, f.aliceCookie, moveWaiter.ID); got.IsBlocked || len(got.WaitingOn) != 0 {
		t.Fatalf("move to Done did not clear waiter: %+v", got)
	}

	// 3. Archiving an open blocker shows "deleted" chip; unarchiving heals it back; Dismiss clears when archived.
	archBlocker := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Open archived blocker"})
	archWaiter := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Waits on open archived blocker",
		"waiting_on": []map[string]string{{"kind": "task", "target_id": archBlocker.ID}},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+archBlocker.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterArch := getTaskHTTP(t, f, f.aliceCookie, archWaiter.ID)
	if len(afterArch.WaitingOn) != 1 || afterArch.WaitingOn[0].Status != tasks.WaitingStatusDeleted {
		t.Fatalf("after archiving open blocker: waiting_on = %+v, want deleted chip", afterArch.WaitingOn)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+archBlocker.ID+"/unarchive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterUnarch := getTaskHTTP(t, f, f.aliceCookie, archWaiter.ID)
	if len(afterUnarch.WaitingOn) != 1 || afterUnarch.WaitingOn[0].Status != tasks.WaitingStatusLive {
		t.Fatalf("after unarchiving blocker: waiting_on = %+v, want live", afterUnarch.WaitingOn)
	}

	// 4. Contact rename updates waiting task version + tasks_fts; delete snapshots latest name & bumps version.
	book := createAddressBookFor(t, f, f.aliceCookie, "Clients")
	samiraID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Samira", "Nasser", "samira@example.test", http.StatusCreated, "")
	cWaiter := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Await legal review",
		"waiting_on": []map[string]string{{"kind": "contact", "target_id": samiraID}},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodGet, contactsPath+"/"+samiraID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	samiraDoc := decodeIsolation[struct {
		ETag string `json:"etag"`
	}](t, body)

	renameHeaders := sameOriginHeaders(f.ti)
	renameHeaders["If-Match"] = samiraDoc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, contactsPath+"/"+samiraID, map[string]any{
		"first_name": "Samira",
		"last_name":  "Almansoor",
	}, f.aliceCookie, renameHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	renamedContact := decodeIsolation[struct {
		ETag string `json:"etag"`
	}](t, body)

	afterRename := getTaskHTTP(t, f, f.aliceCookie, cWaiter.ID)
	if afterRename.Version <= cWaiter.Version {
		t.Fatalf("expected version bump after contact rename: before=%d after=%d", cWaiter.Version, afterRename.Version)
	}
	if len(afterRename.WaitingOn) != 1 || afterRename.WaitingOn[0].Label != "Samira Almansoor" {
		t.Fatalf("waiting_on after contact rename = %+v, want 'Samira Almansoor'", afterRename.WaitingOn)
	}
	if res := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"Almansoor"}}); len(res.Items) != 1 || res.Items[0].ID != cWaiter.ID {
		t.Fatalf("search for renamed contact 'Almansoor' = %+v, want [%s]", res.Items, cWaiter.ID)
	}
	if res := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"Nasser"}}); len(res.Items) != 0 {
		t.Fatalf("search for old contact surname 'Nasser' = %+v, want empty", res.Items)
	}

	delHeaders := sameOriginHeaders(f.ti)
	delHeaders["If-Match"] = renamedContact.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+samiraID, nil, f.aliceCookie, delHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	afterDel := getTaskHTTP(t, f, f.aliceCookie, cWaiter.ID)
	if afterDel.Version <= afterRename.Version {
		t.Fatalf("expected version bump on contact delete for SSE refresh: before=%d after=%d", afterRename.Version, afterDel.Version)
	}
	if len(afterDel.WaitingOn) != 1 || afterDel.WaitingOn[0].Status != tasks.WaitingStatusDeleted || afterDel.WaitingOn[0].Label != "Samira Almansoor" {
		t.Fatalf("deleted renamed contact chip = %+v, want deleted 'Samira Almansoor'", afterDel.WaitingOn)
	}

	// 5. Merging two Contacts rebinds duplicate dependencies to survivor (and deduplicates overlap).
	survID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Maya", "Lin", "maya@example.test", http.StatusCreated, "")
	dupID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Maya", "Duplicate", "maya2@example.test", http.StatusCreated, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, contactsPath+"/"+survID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	survDoc := decodeIsolation[struct{ ETag string `json:"etag"` }](t, body)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, contactsPath+"/"+dupID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	dupDoc := decodeIsolation[struct{ ETag string `json:"etag"` }](t, body)

	waitDupOnly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Waits on duplicate contact",
		"waiting_on": []map[string]string{{"kind": "contact", "target_id": dupID}},
	})
	waitBoth := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Waits on both contacts",
		"waiting_on": []map[string]string{
			{"kind": "contact", "target_id": survID},
			{"kind": "contact", "target_id": dupID},
		},
	})

	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+book.ID+contactMergeSuffix, map[string]any{
		"survivor_id": survID,
		"confirmed":   true,
		"contacts": []map[string]string{
			{"id": survID, "if_match": survDoc.ETag},
			{"id": dupID, "if_match": dupDoc.ETag},
		},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	gotDupOnly := getTaskHTTP(t, f, f.aliceCookie, waitDupOnly.ID)
	if len(gotDupOnly.WaitingOn) != 1 || gotDupOnly.WaitingOn[0].TargetID != survID || gotDupOnly.WaitingOn[0].Status != tasks.WaitingStatusLive || gotDupOnly.WaitingOn[0].Label != "Maya Lin" {
		t.Fatalf("after contact merge (dup only): waiting_on = %+v, want live survivor Maya Lin", gotDupOnly.WaitingOn)
	}
	gotBoth := getTaskHTTP(t, f, f.aliceCookie, waitBoth.ID)
	if len(gotBoth.WaitingOn) != 1 || gotBoth.WaitingOn[0].TargetID != survID || gotBoth.WaitingOn[0].Status != tasks.WaitingStatusLive {
		t.Fatalf("after contact merge (both): waiting_on = %+v, want deduplicated single live survivor", gotBoth.WaitingOn)
	}
}

// TestTasksWaitingMigrationUpgrade verifies that an existing Instance created
// before the task_waiting_on migration upgrades cleanly and supports Waiting On.
func TestTasksWaitingMigrationUpgrade(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	start := time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)

	before := testutil.NewTestInstance(t,
		testutil.WithDataDir(dir),
		testutil.WithStartTime(start),
		testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "task_waiting_on")),
	)
	_, adminCookie := setupAdminHTTP(t, before, "wait-upgrade@example.test", "wait-upgrade", isolationPassword)
	preFixture := isolationFixture{ti: before}
	preTask := createTaskHTTP(t, preFixture, adminCookie, map[string]any{
		"title": "Pre-migration task",
	})
	if err := before.Instance.Close(); err != nil {
		t.Fatalf("close pre-upgrade instance: %v", err)
	}

	after := testutil.NewTestInstance(t,
		testutil.WithDataDir(dir),
		testutil.WithStartTime(start.Add(time.Minute)),
	)
	cookieAfter := loginAccount(t, after, "wait-upgrade", isolationPassword)
	headers := sameOriginHeaders(after)
	headers["If-Match"] = preTask.ETag
	resp, body := doJSONReq(t, after, http.MethodPatch, tasksAPIPath+"/"+preTask.ID, map[string]any{
		"waiting_on": []map[string]string{{"kind": "text", "label": "External sign-off"}},
	}, cookieAfter, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	upgraded := decodeIsolation[tasks.TaskResource](t, body)
	if !upgraded.IsBlocked || len(upgraded.WaitingOn) != 1 || upgraded.WaitingOn[0].Label != "External sign-off" {
		t.Fatalf("upgraded task waiting_on = %+v", upgraded)
	}
}
