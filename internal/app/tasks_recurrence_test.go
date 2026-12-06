package app_test

import (
	"context"
	"net/http"
	"path/filepath"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestTasksRecurrenceLifecycleAndReturnCycle(t *testing.T) {
	t.Parallel()
	// Sunday 2026-12-06 15:00 UTC.
	start := time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)
	f := newIsolationFixture(t, testutil.WithStartTime(start))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	todoID, doneID := cols[1].ID, cols[3].ID

	// 1. Validation: recurring tasks require due_date.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title":      "Invalid undated repeat",
		"recurrence": map[string]any{"frequency": "daily", "interval": 1},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Create weekly task in To Do with floating clock time 17:00, due Sun 2026-12-06.
	existingTop := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Existing top To Do card",
		"column_id": todoID,
	})
	rec := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Weekly review",
		"column_id": todoID,
		"due_date":  "2026-12-06",
		"due_time":  "17:00",
		"recurrence": map[string]any{
			"frequency": "weekly",
			"interval":  1,
		},
	})
	if !rec.HasRecurrence || rec.Recurrence == nil || rec.Recurrence.Frequency != "weekly" || rec.Recurrence.Interval != 1 {
		t.Fatalf("created recurring task = %+v, want weekly interval=1", rec)
	}

	// Clearing due_date via PATCH or bulk while repeating is rejected with 422.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = rec.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+rec.ID, map[string]any{
		"due_date": "",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"task_ids": []string{rec.ID},
		"action":   "due_date",
		"due_date": "",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Add 2 Subtasks: sub1 already completed beforehand, sub2 open (will cascade).
	sub1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Already finished checklist item",
		"parent_id": rec.ID,
	})
	sub2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Open checklist item",
		"parent_id": rec.ID,
		"due_date":  "2026-12-13",
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+sub1.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Snooze the current occurrence to 2026-12-08 09:30 -> scheduled_due_date stays 2026-12-06 17:00.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+rec.ID+"/snooze", map[string]any{
		"due_date": "2026-12-08",
		"due_time": "09:30",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	snoozed := decodeIsolation[tasks.TaskResource](t, body)

	// 2. Complete the recurring task -> records completion history, advances from scheduled_due_date
	// (2026-12-06 -> 2026-12-13 at 17:00), rests in Done with return_date=2026-12-13 (Sunday week start).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+snoozed.ID+"/complete?timezone=UTC", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	doneRes := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if doneRes.ColumnID != doneID || doneRes.PreviousColumnID == nil || *doneRes.PreviousColumnID != todoID {
		t.Fatalf("completed recurring columns = col=%s prev=%v, want done=%s prev=%s", doneRes.ColumnID, doneRes.PreviousColumnID, doneID, todoID)
	}
	if doneRes.DueDate == nil || *doneRes.DueDate != "2026-12-13" || doneRes.DueTime == nil || *doneRes.DueTime != "17:00" {
		t.Fatalf("advanced due = %v %v, want 2026-12-13 17:00 (from scheduled_due_date)", doneRes.DueDate, doneRes.DueTime)
	}
	if doneRes.ReturnDate == nil || *doneRes.ReturnDate != "2026-12-13" {
		t.Fatalf("return_date = %v, want 2026-12-13", doneRes.ReturnDate)
	}
	if doneRes.CompletionCount != 1 || doneRes.LastCompletedAt == nil {
		t.Fatalf("completion history = count=%d last=%v, want count=1 non-nil", doneRes.CompletionCount, doneRes.LastCompletedAt)
	}
	if len(doneRes.CascadedSubtaskIDs) != 1 || doneRes.CascadedSubtaskIDs[0] != sub2.ID {
		t.Fatalf("cascaded subtasks = %v, want [%s]", doneRes.CascadedSubtaskIDs, sub2.ID)
	}

	// Waiting recurring task shows in Upcoming under return_date.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=upcoming&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	upPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(upPage.Items) != 1 || upPage.Items[0].ID != rec.ID {
		t.Fatalf("upcoming after complete = %+v, want [%s]", upPage.Items, rec.ID)
	}

	// 3. Undo via POST /uncomplete -> deletes history row, restores snoozed due_date & scheduled_due_date,
	// clears return_date, returns to To Do, and reopens only sub2 while leaving sub1 done.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+rec.ID+"/uncomplete?timezone=UTC", map[string]any{
		"restore_subtask_ids": doneRes.CascadedSubtaskIDs,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	undone := decodeIsolation[tasks.TaskResource](t, body)
	if undone.ColumnID != todoID || undone.CompletedAt != nil || undone.ReturnDate != nil {
		t.Fatalf("after undo = %+v, want open in To Do with nil return_date", undone)
	}
	if undone.DueDate == nil || *undone.DueDate != "2026-12-08" || undone.DueTime == nil || *undone.DueTime != "09:30" {
		t.Fatalf("after undo due = %v %v, want restored snoozed 2026-12-08 09:30", undone.DueDate, undone.DueTime)
	}
	if undone.ScheduledDueDate == nil || *undone.ScheduledDueDate != "2026-12-06" || undone.ScheduledDueTime == nil || *undone.ScheduledDueTime != "17:00" {
		t.Fatalf("after undo scheduled_due = %v %v, want restored 2026-12-06 17:00", undone.ScheduledDueDate, undone.ScheduledDueTime)
	}
	if undone.CompletionCount != 0 || undone.LastCompletedAt != nil {
		t.Fatalf("after undo history = count=%d last=%v, want 0/nil", undone.CompletionCount, undone.LastCompletedAt)
	}
	gotSub1 := getTaskHTTP(t, f, f.aliceCookie, sub1.ID)
	gotSub2 := getTaskHTTP(t, f, f.aliceCookie, sub2.ID)
	if gotSub1.CompletedAt == nil || gotSub2.CompletedAt != nil {
		t.Fatalf("after undo subtasks: sub1.completed=%v (want non-nil) sub2.completed=%v (want nil)", gotSub1.CompletedAt, gotSub2.CompletedAt)
	}

	// 4. Complete again by moving into Done (drag-to-Done path).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+rec.ID+"/move?timezone=UTC", map[string]any{
		"column_id": doneID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	movedDone := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if movedDone.CompletionCount != 1 || movedDone.ReturnDate == nil || *movedDone.ReturnDate != "2026-12-13" {
		t.Fatalf("move into Done recurring = %+v, want count=1 return_date=2026-12-13", movedDone)
	}

	// 5. Advance clock 7 days to 2026-12-13 (return_date) with NO background job!
	f.ti.Clock.Advance(7 * 24 * time.Hour)

	// Board read-time projection: rec appears UNCHECKED at TOP of To Do (above existingTop),
	// NOT in Done, with BOTH subtasks reset to open!
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+todoID+"&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	todoBoard := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(todoBoard.Items) != 2 || todoBoard.Items[0].ID != rec.ID || todoBoard.Items[1].ID != existingTop.ID {
		t.Fatalf("To Do board on return_date = %+v, want [%s, %s]", todoBoard.Items, rec.ID, existingTop.ID)
	}
	returnedCard := todoBoard.Items[0]
	if returnedCard.CompletedAt != nil || returnedCard.ReturnDate != nil || returnedCard.ColumnID != todoID {
		t.Fatalf("returned board card = %+v, want open in To Do with nil return_date", returnedCard)
	}
	if len(returnedCard.Subtasks) != 2 || returnedCard.Subtasks[0].CompletedAt != nil || returnedCard.Subtasks[1].CompletedAt != nil {
		t.Fatalf("returned card subtasks = %+v, want both reset to open", returnedCard.Subtasks)
	}

	// Done column is empty and column task_count reflects the return!
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+doneID+"&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	doneBoard := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(doneBoard.Items) != 0 {
		t.Fatalf("Done board on return_date = %+v, want empty", doneBoard.Items)
	}
	colsAfterReturn := listTaskColumnsHTTP(t, f, f.aliceCookie)
	if colsAfterReturn[1].TaskCount != 2 || colsAfterReturn[3].TaskCount != 0 {
		t.Fatalf("column counts on return_date = todo:%d done:%d, want todo:2 done:0", colsAfterReturn[1].TaskCount, colsAfterReturn[3].TaskCount)
	}

	// Counts include both rec (due 2026-12-13) and sub2 (due 2026-12-13, reset on parent return)!
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	counts := decodeIsolation[tasks.CountsResource](t, body)
	if counts.TodayCount != 2 || counts.UpcomingCount != 0 {
		t.Fatalf("counts on return_date = %+v, want today=2 upcoming=0", counts)
	}

	// GET /tasks/{id} projects returned state + open subtasks + completion history.
	gotReturned := getTaskHTTP(t, f, f.aliceCookie, rec.ID)
	if gotReturned.CompletedAt != nil || gotReturned.ReturnDate != nil || gotReturned.ColumnID != todoID || gotReturned.CompletionCount != 1 {
		t.Fatalf("GET returned task = %+v, want open in To Do with count=1", gotReturned)
	}
	if len(gotReturned.Subtasks) != 2 || gotReturned.Subtasks[0].CompletedAt != nil || gotReturned.Subtasks[1].CompletedAt != nil {
		t.Fatalf("GET returned task subtasks = %+v, want both open", gotReturned.Subtasks)
	}

	// Dropping existingTop ABOVE the freshly returned rec materializes rec's return cleanly!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+existingTop.ID+"/move?timezone=UTC", map[string]any{
		"column_id": todoID,
		"before_id": rec.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+todoID+"&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	todoAfterDrop := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(todoAfterDrop.Items) != 2 || todoAfterDrop.Items[0].ID != existingTop.ID || todoAfterDrop.Items[1].ID != rec.ID {
		t.Fatalf("To Do after dropping existingTop above returned rec = %+v, want [%s, %s]", todoAfterDrop.Items, existingTop.ID, rec.ID)
	}

	// 6. Complete the second occurrence -> completion_count becomes 2, due advances to 2026-12-20.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+rec.ID+"/complete?timezone=UTC", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	done2 := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if done2.CompletionCount != 2 || done2.DueDate == nil || *done2.DueDate != "2026-12-20" {
		t.Fatalf("second completion = %+v, want count=2 due=2026-12-20", done2)
	}
	if len(done2.CascadedSubtaskIDs) != 2 {
		t.Fatalf("second completion cascaded subtasks = %v, want both subtasks cascaded", done2.CascadedSubtaskIDs)
	}

	// 7. POST /show-now while resting in Done brings it back early, resets subtasks, and keeps history count=2!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+rec.ID+"/show-now", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	shownEarly := decodeIsolation[tasks.TaskResource](t, body)
	if shownEarly.ColumnID != todoID || shownEarly.CompletedAt != nil || shownEarly.ReturnDate != nil || shownEarly.CompletionCount != 2 {
		t.Fatalf("show-now recurring = %+v, want open in To Do with count=2", shownEarly)
	}
	if shownEarly.DueDate == nil || *shownEarly.DueDate != "2026-12-20" {
		t.Fatalf("show-now due_date = %v, want kept 2026-12-20", shownEarly.DueDate)
	}
	gotSub1AfterShow := getTaskHTTP(t, f, f.aliceCookie, sub1.ID)
	gotSub2AfterShow := getTaskHTTP(t, f, f.aliceCookie, sub2.ID)
	if gotSub1AfterShow.CompletedAt != nil || gotSub2AfterShow.CompletedAt != nil {
		t.Fatalf("show-now did not reset subtasks: sub1=%v sub2=%v", gotSub1AfterShow.CompletedAt, gotSub2AfterShow.CompletedAt)
	}
}

func TestTasksRecurrenceWeekStartShowDaysAndLateSkip(t *testing.T) {
	t.Parallel()
	// Sunday 2026-12-06 15:00 UTC.
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)))

	// Switch Alice's calendar_week_start to "monday".
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	prefHeaders := sameOriginHeaders(f.ti)
	prefHeaders["If-Match"] = resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"calendar_week_start": "monday",
		"calendar_timezone":   "UTC",
	}, f.aliceCookie, prefHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Weekly Sunday task due 2026-12-06: next due is Sun 2026-12-13.
	// With Monday week start, start of week containing Sun Dec 13 is Mon Dec 7 (>= next-day floor Dec 7).
	weekly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Sunday planning",
		"due_date": "2026-12-06",
		"recurrence": map[string]any{
			"frequency": "weekly",
			"interval":  1,
		},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+weekly.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	weeklyDone := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if weeklyDone.ReturnDate == nil || *weeklyDone.ReturnDate != "2026-12-07" {
		t.Fatalf("Monday weekStart return_date = %v, want 2026-12-07", weeklyDone.ReturnDate)
	}

	// Monthly task with "Show 5 days before due" due 2026-12-15 -> next due 2027-01-15, return 2027-01-10.
	monthly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Pay rent",
		"due_date": "2026-12-15",
		"recurrence": map[string]any{
			"frequency":            "monthly",
			"interval":             1,
			"show_days_before_due": 5,
		},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+monthly.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	monthlyDone := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if monthlyDone.DueDate == nil || *monthlyDone.DueDate != "2027-01-15" || monthlyDone.ReturnDate == nil || *monthlyDone.ReturnDate != "2027-01-10" {
		t.Fatalf("monthly show 5d = due:%v return:%v, want 2027-01-15 / 2027-01-10", monthlyDone.DueDate, monthlyDone.ReturnDate)
	}

	// Late completion: overdue weekly task from 2026-11-15 completed on 2026-12-06 skips directly to 2026-12-13!
	overdue := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Water plants",
		"due_date": "2026-11-15",
		"recurrence": map[string]any{
			"frequency": "weekly",
			"interval":  1,
		},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+overdue.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	overdueDone := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if overdueDone.DueDate == nil || *overdueDone.DueDate != "2026-12-13" || overdueDone.CompletionCount != 1 {
		t.Fatalf("late completion = due:%v count:%d, want 2026-12-13 count=1", overdueDone.DueDate, overdueDone.CompletionCount)
	}
}

func TestTasksRecurrenceStopRepeatingAndAutoArchiveSkip(t *testing.T) {
	t.Parallel()
	t0 := time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)
	f := newIsolationFixture(t, testutil.WithStartTime(t0))

	// Configure Alice's auto-archive to 1 week.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	prefHeaders := sameOriginHeaders(f.ti)
	prefHeaders["If-Match"] = resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"tasks_auto_archive": "1w",
	}, f.aliceCookie, prefHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 1. Ordinary completed task (will auto-archive).
	ordinary := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Ordinary done"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+ordinary.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 2. Recurring task waiting in Done (must be skipped by auto-archive).
	waitingRec := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Recurring waiting in Done",
		"due_date":   "2026-12-06",
		"recurrence": map[string]any{"frequency": "monthly", "interval": 1},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+waitingRec.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 3. Recurring task that was stopped via POST /stop-repeating while resting in Done (now ordinary -> will auto-archive!).
	stoppedRec := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Stopped recurring in Done",
		"due_date":   "2026-12-06",
		"recurrence": map[string]any{"frequency": "weekly", "interval": 1},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+stoppedRec.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	stoppedCompleted := decodeIsolation[tasks.CompleteTaskResource](t, body)

	stopHeaders := sameOriginHeaders(f.ti)
	stopHeaders["If-Match"] = stoppedCompleted.ETag
	stopHeaders["Idempotency-Key"] = "33333333-4444-4555-8666-777777777777"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+stoppedRec.ID+"/stop-repeating", nil, f.aliceCookie, stopHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	stopped := decodeIsolation[tasks.TaskResource](t, body)
	if stopped.HasRecurrence || stopped.Recurrence != nil || stopped.ReturnDate != nil || stopped.CompletedAt == nil {
		t.Fatalf("after stop-repeating in Done = %+v, want non-recurring completed ordinary task", stopped)
	}
	// Idempotent replay succeeds with same ETag.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+stoppedRec.ID+"/stop-repeating", nil, f.aliceCookie, stopHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if replay := decodeIsolation[tasks.TaskResource](t, body); replay.ETag != stopped.ETag {
		t.Fatalf("stop-repeating replay etag = %q, want %q", replay.ETag, stopped.ETag)
	}

	// 4. Active recurring task in Done with return_date=NULL (e.g. created directly in Done) must ALSO be skipped by auto-archive.
	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	doneID := cols[3].ID
	activeDoneRec := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Active recurring in Done",
		"column_id":  doneID,
		"due_date":   "2026-12-06",
		"recurrence": map[string]any{"frequency": "weekly", "interval": 1},
	})

	// Backdate completed_at to >1 week before the daily auto-archive run at t0+24h.
	runAt := t0.Add(jobs.DailyPruningInterval)
	tenDaysOld := db.FormatTime(runAt.Add(-10 * 24 * time.Hour))
	for _, id := range []string{ordinary.ID, waitingRec.ID, stoppedRec.ID, activeDoneRec.ID} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE tasks SET completed_at = ? WHERE id = ?`, tenDaysOld, id); err != nil {
			t.Fatalf("backdate %s: %v", id, err)
		}
	}

	// Watch SSE for the two tasks that SHOULD auto-archive (ordinary & stoppedRec).
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	f.ti.Clock.Advance(jobs.DailyPruningInterval)

	wantArchived := map[string]bool{ordinary.ID: true, stoppedRec.ID: true}
	seenArchived := make(map[string]bool, len(wantArchived))
	for len(seenArchived) < len(wantArchived) {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar == "tasks" && ev.ResourceType == "task" && wantArchived[ev.ResourceID] {
			seenArchived[ev.ResourceID] = true
		}
	}

	if got := getTaskHTTP(t, f, f.aliceCookie, ordinary.ID); got.ArchivedAt == nil {
		t.Fatalf("ordinary done task was not auto-archived")
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, stoppedRec.ID); got.ArchivedAt == nil {
		t.Fatalf("stopped-repeating task was not auto-archived")
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, waitingRec.ID); got.ArchivedAt != nil {
		t.Fatalf("waiting recurring task was auto-archived: %+v", got)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, activeDoneRec.ID); got.ArchivedAt != nil {
		t.Fatalf("active recurring task in Done was auto-archived: %+v", got)
	}
}

func TestTasksRecurrenceUpgradeMigration(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "upgrade.db")
	// Apply all migrations BEFORE task_completion_history, then upgrade to current schema.
	preFS := testutil.MigrationsBefore(t, "task_completion_history")
	store, err := db.Open(t.Context(), db.OpenOptions{DBPath: dbPath, MigrationsFS: preFS})
	if err != nil {
		t.Fatalf("db.Open(pre): %v", err)
	}
	if err := store.Migrate(t.Context()); err != nil {
		t.Fatalf("store.Migrate(pre): %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close pre-upgrade store: %v", err)
	}

	upgraded, err := db.Open(t.Context(), db.OpenOptions{DBPath: dbPath})
	if err != nil {
		t.Fatalf("db.Open(upgraded): %v", err)
	}
	defer func() { _ = upgraded.Close() }()
	if err := upgraded.Migrate(t.Context()); err != nil {
		t.Fatalf("upgraded.Migrate: %v", err)
	}

	var tableName string
	if err := upgraded.Reader().QueryRowContext(t.Context(),
		`SELECT name FROM sqlite_master WHERE type='table' AND name='task_completion_history'`,
	).Scan(&tableName); err != nil || tableName != "task_completion_history" {
		t.Fatalf("task_completion_history table missing after upgrade: name=%q err=%v", tableName, err)
	}
}

func TestTasksRecurrenceConsecutiveCompletionsPreserveAnchorDay(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 1, 31, 15, 0, 0, 0, time.UTC)))

	// Monthly on the 31st: 2026-01-31 -> 2026-02-28 -> 2026-03-31 -> 2026-04-30 -> 2026-05-31.
	monthly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Month-end close",
		"due_date":   "2026-01-31",
		"recurrence": map[string]any{"frequency": "monthly", "interval": 1},
	})
	for i, wantDue := range []string{"2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+monthly.ID+"/complete?timezone=UTC", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		completed := decodeIsolation[tasks.CompleteTaskResource](t, body)
		if completed.DueDate == nil || *completed.DueDate != wantDue {
			t.Fatalf("monthly completion %d due_date = %v, want %s", i+1, completed.DueDate, wantDue)
		}
		// Bring forward via show-now for the next consecutive completion.
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+monthly.ID+"/show-now", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}

	// Yearly on leap day Feb 29: 2024-02-29 -> 2025-02-28 -> 2026-02-28 -> 2027-02-28 -> 2028-02-29.
	fLeap := newIsolationFixture(t, testutil.WithStartTime(time.Date(2024, 2, 29, 15, 0, 0, 0, time.UTC)))
	yearly := createTaskHTTP(t, fLeap, fLeap.aliceCookie, map[string]any{
		"title":      "Leap day review",
		"due_date":   "2024-02-29",
		"recurrence": map[string]any{"frequency": "yearly", "interval": 1},
	})
	for i, wantDue := range []string{"2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"} {
		resp, body := doJSONReq(t, fLeap.ti, http.MethodPost, tasksAPIPath+"/"+yearly.ID+"/complete?timezone=UTC", nil, fLeap.aliceCookie, sameOriginHeaders(fLeap.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		completed := decodeIsolation[tasks.CompleteTaskResource](t, body)
		if completed.DueDate == nil || *completed.DueDate != wantDue {
			t.Fatalf("yearly completion %d due_date = %v, want %s", i+1, completed.DueDate, wantDue)
		}
		resp, body = doJSONReq(t, fLeap.ti, http.MethodPost, tasksAPIPath+"/"+yearly.ID+"/show-now", nil, fLeap.aliceCookie, sameOriginHeaders(fLeap.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
}

func TestTasksRecurrenceSubtasksStartDateAndPositionGuard(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)))
	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	todoID, doneID := cols[1].ID, cols[3].ID

	// 1. Subtasks cannot repeat on create, PATCH, or nesting a recurring task.
	parent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Parent task", "column_id": todoID})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title":      "Invalid recurring subtask",
		"parent_id":  parent.ID,
		"due_date":   "2026-12-06",
		"recurrence": map[string]any{"frequency": "daily", "interval": 1},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	sub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Normal subtask",
		"parent_id": parent.ID,
		"due_date":  "2026-12-06",
	})
	patchH := sameOriginHeaders(f.ti)
	patchH["If-Match"] = sub.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+sub.ID, map[string]any{
		"recurrence": map[string]any{"frequency": "weekly", "interval": 1},
	}, f.aliceCookie, patchH)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	recParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Recurring top-level",
		"column_id":  todoID,
		"due_date":   "2026-12-06",
		"recurrence": map[string]any{"frequency": "weekly", "interval": 1},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+recParent.ID+"/move", map[string]any{
		"parent_id": parent.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 2. Enabling recurrence clears any previously stored start_date; setting start_date while repeating is rejected.
	withStart := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Previously upcoming task",
		"column_id":  todoID,
		"start_date": "2026-12-20",
		"due_date":   "2026-12-22",
	})
	patchStart := sameOriginHeaders(f.ti)
	patchStart["If-Match"] = withStart.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+withStart.ID, map[string]any{
		"recurrence": map[string]any{"frequency": "weekly", "interval": 1},
	}, f.aliceCookie, patchStart)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	nowRepeating := decodeIsolation[tasks.TaskResource](t, body)
	if nowRepeating.StartDate != nil || !nowRepeating.HasRecurrence {
		t.Fatalf("enabling recurrence should clear start_date: got %+v", nowRepeating)
	}
	patchStart["If-Match"] = nowRepeating.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+nowRepeating.ID, map[string]any{
		"start_date": "2026-12-20",
	}, f.aliceCookie, patchStart)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 3. Placing a card next to a future-start neighbor must NOT prematurely return a waiting recurring task.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+recParent.ID+"/complete?timezone=UTC", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitingRec := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if waitingRec.ReturnDate == nil || *waitingRec.ReturnDate != "2026-12-13" {
		t.Fatalf("waitingRec return_date = %v, want 2026-12-13", waitingRec.ReturnDate)
	}
	futureNeighbour := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Future start neighbor",
		"column_id":  todoID,
		"start_date": "2026-12-20",
	})
	mover := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Card moved before future neighbor",
		"column_id": todoID,
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+mover.ID+"/move?timezone=UTC", map[string]any{
		"column_id": todoID,
		"before_id": futureNeighbour.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	stillWaiting := getTaskHTTP(t, f, f.aliceCookie, recParent.ID)
	if stillWaiting.ColumnID != doneID || stillWaiting.CompletedAt == nil || stillWaiting.ReturnDate == nil || *stillWaiting.ReturnDate != "2026-12-13" {
		t.Fatalf("waiting recurring task was prematurely returned: %+v", stillWaiting)
	}
}
