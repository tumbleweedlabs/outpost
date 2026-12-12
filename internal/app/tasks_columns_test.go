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

func TestTasksColumnsCRUDReorderProtectedAndDeleteTransfer(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	if len(cols) != 4 {
		t.Fatalf("default columns len = %d, want 4", len(cols))
	}
	inbox, todo, doing, done := cols[0], cols[1], cols[2], cols[3]

	// Open SSE stream before column mutations so we verify column change events.
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	// 1. POST /api/v1/tasks/columns creates a Column at the end of the Board with Idempotency-Key.
	const idemKey = "aaaaaaaa-1111-4111-8111-111111111111"
	createHeaders := sameOriginHeaders(f.ti)
	createHeaders["Idempotency-Key"] = idemKey
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/columns", map[string]any{
		"name": "Review",
	}, f.aliceCookie, createHeaders)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	review := decodeIsolation[tasks.ColumnResource](t, body)
	if !id.IsValid(id.PrefixTaskColumn, review.ID) || review.Name != "Review" || review.Role != "" || review.TaskCount != 0 {
		t.Fatalf("created column = %+v", review)
	}
	if resp.Header.Get("ETag") != review.ETag || resp.Header.Get("Location") != tasksAPIPath+"/columns/"+review.ID {
		t.Fatalf("unexpected headers: ETag=%q Location=%q", resp.Header.Get("ETag"), resp.Header.Get("Location"))
	}

	ev := readWorkspaceEvent(t, stream)
	if ev.Pillar != "tasks" || ev.ResourceType != "column" || ev.ResourceID != review.ID || ev.Op != "upsert" {
		t.Fatalf("create column SSE = %+v", ev)
	}

	// Idempotent replay returns identical Column without duplicating.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/columns", map[string]any{
		"name": "Review",
	}, f.aliceCookie, createHeaders)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	replay := decodeIsolation[tasks.ColumnResource](t, body)
	if replay.ID != review.ID {
		t.Fatalf("idempotent replay minted %s, want %s", replay.ID, review.ID)
	}

	// Empty/whitespace column name fails with 422.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/columns", map[string]any{
		"name": "   ",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Default placement appends at the end of the Board.
	cols = listTaskColumnsHTTP(t, f, f.aliceCookie)
	if len(cols) != 5 || cols[4].ID != review.ID {
		t.Fatalf("columns after append = %+v, want Review last", cols)
	}

	// 2. PATCH requires If-Match (428 missing, 412 stale with current_etag, 200 valid).
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/columns/"+review.ID, map[string]any{
		"name": "QA Review",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusPreconditionRequired, "precondition_required")

	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = `"stale-col-etag"`
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/columns/"+review.ID, map[string]any{
		"name": "QA Review",
	}, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	conflict := decodeIsolation[struct {
		CurrentETag string `json:"current_etag"`
	}](t, body)
	if conflict.CurrentETag != review.ETag {
		t.Fatalf("412 current_etag = %q, want %q", conflict.CurrentETag, review.ETag)
	}

	// Rename AND reorder Review before Done.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = review.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/columns/"+review.ID, map[string]any{
		"name":      "QA Review",
		"before_id": done.ID,
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	review = decodeIsolation[tasks.ColumnResource](t, body)
	if review.Name != "QA Review" || review.ETag == patchHeaders["If-Match"] {
		t.Fatalf("updated column = %+v", review)
	}
	cols = listTaskColumnsHTTP(t, f, f.aliceCookie)
	if len(cols) != 5 || cols[3].ID != review.ID || cols[4].ID != done.ID {
		t.Fatalf("columns after reorder before Done = %+v", cols)
	}

	// 3. Protected Inbox and Done are renameable, but DELETE returns 409 column_protected.
	inboxPatch := sameOriginHeaders(f.ti)
	inboxPatch["If-Match"] = inbox.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/columns/"+inbox.ID, map[string]any{
		"name": "Triage",
	}, f.aliceCookie, inboxPatch)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	inbox = decodeIsolation[tasks.ColumnResource](t, body)
	if inbox.Name != "Triage" || inbox.Role != "inbox" {
		t.Fatalf("renamed Inbox = %+v", inbox)
	}

	donePatch := sameOriginHeaders(f.ti)
	donePatch["If-Match"] = done.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/columns/"+done.ID, map[string]any{
		"name": "Finished",
	}, f.aliceCookie, donePatch)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	done = decodeIsolation[tasks.ColumnResource](t, body)
	if done.Name != "Finished" || done.Role != "done" {
		t.Fatalf("renamed Done = %+v", done)
	}

	for _, protected := range []tasks.ColumnResource{inbox, done} {
		resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/columns/"+protected.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusConflict, "column_protected")
	}

	// Cannot transfer deleted column to itself (422).
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/columns/"+review.ID+"?transfer_to_column_id="+review.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 4. Delete Column with default transfer (Inbox): moves cards + subtasks + trashed cards to Inbox.
	taskInReview := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Inspect PR",
		"column_id": review.ID,
	})
	subInReview := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Check tests",
		"parent_id": taskInReview.ID,
	})
	trashedInReview := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Old trashed card",
		"column_id": review.ID,
	})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+trashedInReview.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/columns/"+review.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	movedParent := getTaskHTTP(t, f, f.aliceCookie, taskInReview.ID)
	movedSub := getTaskHTTP(t, f, f.aliceCookie, subInReview.ID)
	if movedParent.ColumnID != inbox.ID || movedSub.ColumnID != inbox.ID {
		t.Fatalf("after default delete transfer: parent.col=%s sub.col=%s, want inbox=%s", movedParent.ColumnID, movedSub.ColumnID, inbox.ID)
	}

	// 5. Delete Column with explicit transfer_to_column_id = To Do preserves task order.
	firstDoing := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "First doing",
		"column_id": doing.ID,
		"position":  "bottom",
	})
	secondDoing := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Second doing",
		"column_id": doing.ID,
		"position":  "bottom",
	})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/columns/"+doing.ID+"?transfer_to_column_id="+todo.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+todo.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	todoPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(todoPage.Items) != 2 || todoPage.Items[0].ID != firstDoing.ID || todoPage.Items[1].ID != secondDoing.ID {
		t.Fatalf("To Do items after transfer = %+v, want [%s, %s]", todoPage.Items, firstDoing.ID, secondDoing.ID)
	}

	// 6. Delete Column transferring directly into Done marks transferred tasks and open subtasks completed.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/columns", map[string]any{
		"name": "Temp",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	tempCol := decodeIsolation[tasks.ColumnResource](t, body)

	tempParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Finish release",
		"column_id": tempCol.ID,
	})
	tempSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Tag version",
		"parent_id": tempParent.ID,
	})
	// Open trashed card in Temp should route to Inbox (not unfinished in Done),
	// and a Done card whose previous_column_id == tempCol.ID must bump version/ETag.
	tempTrashed := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Trashed in Temp",
		"column_id": tempCol.ID,
	})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+tempTrashed.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	prevDone := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Previously in Temp",
		"column_id": tempCol.ID,
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+prevDone.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	prevDoneBefore := decodeIsolation[tasks.CompleteTaskResource](t, body)

	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/columns/"+tempCol.ID+"?transfer_to_column_id="+done.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	doneParent := getTaskHTTP(t, f, f.aliceCookie, tempParent.ID)
	doneSub := getTaskHTTP(t, f, f.aliceCookie, tempSub.ID)
	if doneParent.ColumnID != done.ID || doneParent.CompletedAt == nil {
		t.Fatalf("transferred parent to Done = %+v, want completed in Done", doneParent)
	}
	if doneSub.ColumnID != done.ID || doneSub.CompletedAt == nil {
		t.Fatalf("transferred subtask to Done = %+v, want completed in Done", doneSub)
	}
	trashedAfter := getTaskHTTP(t, f, f.aliceCookie, tempTrashed.ID)
	if trashedAfter.ColumnID != inbox.ID || trashedAfter.CompletedAt != nil {
		t.Fatalf("open trashed card after delete-into-Done = %+v, want open in Inbox (%s)", trashedAfter, inbox.ID)
	}
	prevDoneAfter := getTaskHTTP(t, f, f.aliceCookie, prevDone.ID)
	if prevDoneAfter.PreviousColumnID != nil || prevDoneAfter.Version <= prevDoneBefore.Version {
		t.Fatalf("prevDone after deleting previous column = %+v, want nil previous_column_id and bumped version (> %d)", prevDoneAfter, prevDoneBefore.Version)
	}
}

func TestTasksSubtasksNestingCascadeUndoAndBadgeCounts(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	inbox, todo, done := cols[0], cols[1], cols[3]

	// 1. Create parent in To Do with NO due date, and 3 subtasks (two with due dates counting toward Today/Overdue).
	parent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Plan trip",
		"column_id": todo.ID,
	})
	sub1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":       "Check passport",
		"description": "Confirm expiry date",
		"priority":    "high",
		"parent_id":   parent.ID,
	})
	sub2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Book flights",
		"parent_id": parent.ID,
		"due_date":  "2026-12-06",
	})
	sub3 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Renew travel insurance",
		"parent_id": parent.ID,
		"due_date":  "2026-12-05",
	})

	if sub1.Ref != "T-02" || sub1.ParentID == nil || *sub1.ParentID != parent.ID || sub1.ColumnID != todo.ID {
		t.Fatalf("sub1 = %+v, want T-02 under %s in To Do", sub1, parent.ID)
	}

	// 2. Nesting deeper than 1 level is refused with 422 task_nesting_too_deep (via tsk_ ID and T- ref).
	for _, parentRef := range []string{sub1.ID, sub1.Ref} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
			"title":     "Too deep",
			"parent_id": parentRef,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "task_nesting_too_deep")
	}

	// Moving another task under a Subtask is also refused with 422 task_nesting_too_deep.
	other := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Pack bags", "column_id": inbox.ID})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+other.ID+"/move", map[string]any{
		"parent_id": sub1.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "task_nesting_too_deep")

	// 3. Subtask due dates count toward /counts and view=today independently of parent (Story 19).
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	counts := decodeIsolation[tasks.CountsResource](t, body)
	if counts.OverdueCount != 1 || counts.DueTodayCount != 1 || counts.TodayCount != 2 {
		t.Fatalf("counts = %+v, want overdue=1 due_today=1 today=2", counts)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=today&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	todayPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(todayPage.Items) != 2 {
		t.Fatalf("today items len = %d, want 2: %+v", len(todayPage.Items), todayPage.Items)
	}
	for _, item := range todayPage.Items {
		if item.ParentTitle == nil || *item.ParentTitle != "Plan trip" {
			t.Fatalf("today subtask parent_title = %+v, want Plan trip", item.ParentTitle)
		}
	}

	// 4. Checking off all subtasks individually NEVER auto-completes the parent (Story 18).
	for _, sub := range []tasks.TaskResource{sub1, sub2, sub3} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+sub.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
	parentAfterAllSubs := getTaskHTTP(t, f, f.aliceCookie, parent.ID)
	if parentAfterAllSubs.CompletedAt != nil || parentAfterAllSubs.ColumnID != todo.ID {
		t.Fatalf("parent auto-completed after last subtask checked off: %+v", parentAfterAllSubs)
	}

	// Uncheck sub2 and sub3 so sub1 stays done while sub2 & sub3 are open.
	for _, sub := range []tasks.TaskResource{sub2, sub3} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+sub.ID+"/uncomplete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}

	// 5. Checking off parent cascades to open subtasks (sub2, sub3) only, drops Rail badge to 0,
	// and Undo via uncomplete with restore_subtask_ids restores sub2 & sub3 while keeping sub1 done!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	completedParent := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if completedParent.ColumnID != done.ID || completedParent.CompletedAt == nil {
		t.Fatalf("completed parent = %+v", completedParent)
	}
	if len(completedParent.CascadedSubtaskIDs) != 2 {
		t.Fatalf("cascaded_subtask_ids = %v, want 2 open subtasks (sub2, sub3)", completedParent.CascadedSubtaskIDs)
	}
	for _, sub := range []tasks.TaskResource{sub1, sub2, sub3} {
		got := getTaskHTTP(t, f, f.aliceCookie, sub.ID)
		if got.CompletedAt == nil || got.ColumnID != done.ID {
			t.Fatalf("subtask %s after parent complete = %+v, want completed in Done", sub.Ref, got)
		}
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	countsAfterComplete := decodeIsolation[tasks.CountsResource](t, body)
	if countsAfterComplete.TodayCount != 0 {
		t.Fatalf("counts after parent cascade complete = %+v, want today=0", countsAfterComplete)
	}

	// Undo restores parent to To Do and reopens sub2 & sub3 while keeping sub1 completed.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent.ID+"/uncomplete", map[string]any{
		"restore_subtask_ids": completedParent.CascadedSubtaskIDs,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	restoredParent := decodeIsolation[tasks.TaskResource](t, body)
	if restoredParent.ColumnID != todo.ID || restoredParent.CompletedAt != nil {
		t.Fatalf("restored parent = %+v, want open in To Do", restoredParent)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, sub1.ID); got.CompletedAt == nil || got.ColumnID != todo.ID {
		t.Fatalf("sub1 after undo = %+v, want still done in To Do", got)
	}
	for _, sub := range []tasks.TaskResource{sub2, sub3} {
		if got := getTaskHTTP(t, f, f.aliceCookie, sub.ID); got.CompletedAt != nil || got.ColumnID != todo.ID {
			t.Fatalf("subtask %s after undo = %+v, want open in To Do", sub.Ref, got)
		}
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	countsAfterUndo := decodeIsolation[tasks.CountsResource](t, body)
	if countsAfterUndo.TodayCount != 2 {
		t.Fatalf("counts after undo = %+v, want today=2", countsAfterUndo)
	}

	// 6. Board view embeds subtasks on parent TaskResource in order without inflating top-level count.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+todo.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	boardPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(boardPage.Items) != 1 || boardPage.Items[0].ID != parent.ID {
		t.Fatalf("board page items = %+v, want 1 parent task", boardPage.Items)
	}
	if len(boardPage.Items[0].Subtasks) != 3 ||
		boardPage.Items[0].Subtasks[0].ID != sub1.ID ||
		boardPage.Items[0].Subtasks[1].ID != sub2.ID ||
		boardPage.Items[0].Subtasks[2].ID != sub3.ID {
		t.Fatalf("embedded subtasks = %+v, want [sub1, sub2, sub3]", boardPage.Items[0].Subtasks)
	}

	// 7. Moving a top-level task with both an active and a trashed subtask under another top-level
	// task flattens EVERY child (including trashed) to depth 1, and promoting a subtask with
	// parent_id="" into its parent's Column places it immediately below its parent.
	otherSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Grab charger", "parent_id": other.ID})
	otherTrashedSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Old adapter", "parent_id": other.ID})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+otherTrashedSub.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+other.ID+"/move", map[string]any{
		"parent_id": parent.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	demoted := decodeIsolation[tasks.TaskResource](t, body)
	if demoted.ParentID == nil || *demoted.ParentID != parent.ID || demoted.ColumnID != todo.ID {
		t.Fatalf("demoted task = %+v, want subtask of %s in To Do", demoted, parent.ID)
	}
	hoisted := getTaskHTTP(t, f, f.aliceCookie, otherSub.ID)
	if hoisted.ParentID == nil || *hoisted.ParentID != parent.ID || hoisted.ColumnID != todo.ID {
		t.Fatalf("hoisted subtask = %+v, want subtask of %s in To Do", hoisted, parent.ID)
	}
	hoistedTrashed := getTaskHTTP(t, f, f.aliceCookie, otherTrashedSub.ID)
	if hoistedTrashed.ParentID == nil || *hoistedTrashed.ParentID != parent.ID {
		t.Fatalf("trashed child was left nested at depth 2: %+v, want parent_id=%s", hoistedTrashed, parent.ID)
	}

	// Promote hoisted inside parent's Column (To Do) -> placed right below parent (not above an earlier card).
	topCardInTodo := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Top of To Do",
		"column_id": todo.ID,
		"position":  "top",
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+hoisted.ID+"/move", map[string]any{
		"parent_id": "",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	promoted := decodeIsolation[tasks.TaskResource](t, body)
	if promoted.ParentID != nil || promoted.ColumnID != todo.ID {
		t.Fatalf("promoted task = %+v, want top-level in To Do", promoted)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+todo.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	todoBoard := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(todoBoard.Items) != 3 ||
		todoBoard.Items[0].ID != topCardInTodo.ID ||
		todoBoard.Items[1].ID != parent.ID ||
		todoBoard.Items[2].ID != promoted.ID {
		t.Fatalf("To Do order after promote = %+v, want [topCard, parent, promoted]", todoBoard.Items)
	}

	// 8. Moving a top-level task into Done via POST /move (even with parent_id: "") cascades
	// open subtasks and returns cascaded_subtask_ids, and Undo skips a promoted subtask instead of failing.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent.ID+"/move", map[string]any{
		"parent_id": "",
		"column_id": done.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	movedDone := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if movedDone.ColumnID != done.ID || movedDone.CompletedAt == nil || len(movedDone.CascadedSubtaskIDs) == 0 {
		t.Fatalf("move parent into Done = %+v, want completed with cascaded_subtask_ids", movedDone)
	}
	// Promote sub2 out while parent is in Done, then Undo with original cascaded_subtask_ids.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+sub2.ID+"/move", map[string]any{
		"parent_id": "",
		"column_id": inbox.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent.ID+"/uncomplete", map[string]any{
		"restore_subtask_ids": movedDone.CascadedSubtaskIDs,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	undoneAfterMove := decodeIsolation[tasks.TaskResource](t, body)
	if undoneAfterMove.CompletedAt != nil || undoneAfterMove.ColumnID != todo.ID {
		t.Fatalf("undo after one subtask promoted = %+v, want open in To Do", undoneAfterMove)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, sub3.ID); got.CompletedAt != nil {
		t.Fatalf("sub3 after undo = %+v, want reopened", got)
	}
}
