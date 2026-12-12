package app_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestTasksScheduleTimezoneAndFloatingClockTimes(t *testing.T) {
	t.Parallel()
	// 2026-12-07 02:00 UTC is:
	// - 2026-12-06 18:00 in America/Los_Angeles (PST, UTC-8)
	// - 2026-12-07 11:00 in Asia/Tokyo (JST, UTC+9)
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2026, 12, 7, 2, 0, 0, 0, time.UTC)))

	taskLA := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Evening call",
		"due_date": "2026-12-06",
		"due_time": "17:00",
	})
	taskUTC := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Morning standup",
		"due_date":   "2026-12-07",
		"due_time":   "09:00",
		"start_date": "2026-12-07",
	})

	// 1. With calendar_timezone unset, request timezone query parameter drives evaluation.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=America/Los_Angeles", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	laCounts := decodeIsolation[tasks.CountsResource](t, body)
	if laCounts.OverdueCount != 0 || laCounts.DueTodayCount != 1 || laCounts.TodayCount != 1 || laCounts.UpcomingCount != 1 {
		t.Fatalf("LA counts = %+v, want overdue=0 due_today=1 today=1 upcoming=1", laCounts)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=Asia/Tokyo", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tokyoCounts := decodeIsolation[tasks.CountsResource](t, body)
	if tokyoCounts.OverdueCount != 1 || tokyoCounts.DueTodayCount != 1 || tokyoCounts.TodayCount != 2 || tokyoCounts.UpcomingCount != 0 {
		t.Fatalf("Tokyo counts = %+v, want overdue=1 due_today=1 today=2 upcoming=0", tokyoCounts)
	}

	// Floating clock time "17:00" stays "17:00" regardless of reader timezone.
	gotLA := getTaskHTTP(t, f, f.aliceCookie, taskLA.ID)
	if gotLA.DueTime == nil || *gotLA.DueTime != "17:00" {
		t.Fatalf("floating due_time = %v, want 17:00", gotLA.DueTime)
	}

	// 2. Setting calendar_timezone preference overrides the request timezone query param.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	prefETag := resp.Header.Get("ETag")
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = prefETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"calendar_timezone": "America/Los_Angeles",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Even when querying with ?timezone=Asia/Tokyo, calendar_timezone (LA = 2026-12-06) wins.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=Asia/Tokyo", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	prefCounts := decodeIsolation[tasks.CountsResource](t, body)
	if prefCounts.TodayCount != 1 || prefCounts.UpcomingCount != 1 {
		t.Fatalf("counts with calendar_timezone=LA = %+v, want today=1 upcoming=1", prefCounts)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=upcoming&timezone=Asia/Tokyo", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	upPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(upPage.Items) != 1 || upPage.Items[0].ID != taskUTC.ID {
		t.Fatalf("upcoming items with calendar_timezone=LA = %+v, want [%s]", upPage.Items, taskUTC.ID)
	}

	// 3. Unknown browser timezone query parameter gracefully falls back instead of breaking Tasks reads.
	for _, path := range []string{
		tasksAPIPath + "?timezone=Mars/Olympus",
		tasksAPIPath + "/counts?timezone=Mars/Olympus",
		tasksAPIPath + "/columns?timezone=Mars/Olympus",
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
}

func TestTasksScheduleReadTimeUpcomingAndShowNow(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	todoID, doingID, doneID := cols[1].ID, cols[2].ID, cols[3].ID

	// Create task A in To Do with future start_date = 2026-12-08, then task B at top of To Do.
	taskA := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Future start card",
		"column_id":  todoID,
		"start_date": "2026-12-08",
		"due_date":   "2026-12-10",
	})
	taskB := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Existing top card",
		"column_id": todoID,
	})

	// Create a future-start Subtask under taskB: hidden from Board card's embedded subtasks until start_date arrives.
	futureSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Future subtask",
		"parent_id":  taskB.ID,
		"start_date": "2026-12-08",
	})

	// On 2026-12-06: task A is hidden from Board, visible in Upcoming, and excluded from To Do count.
	// Future subtask is also hidden from taskB's embedded Board subtasks while it lives in Upcoming.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+todoID+"&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	boardBefore := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(boardBefore.Items) != 1 || boardBefore.Items[0].ID != taskB.ID {
		t.Fatalf("board before start_date = %+v, want only %s", boardBefore.Items, taskB.ID)
	}
	if len(boardBefore.Items[0].Subtasks) != 0 {
		t.Fatalf("future-start subtask leaked onto Board card: %+v", boardBefore.Items[0].Subtasks)
	}
	colsBefore := listTaskColumnsHTTP(t, f, f.aliceCookie)
	if colsBefore[1].TaskCount != 1 {
		t.Fatalf("To Do count before start_date = %d, want 1", colsBefore[1].TaskCount)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=upcoming&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	upBefore := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(upBefore.Items) != 2 {
		t.Fatalf("upcoming before start_date = %+v, want 2 items (%s and %s)", upBefore.Items, taskA.ID, futureSub.ID)
	}

	// Advance clock to 2026-12-08 (no background job!): task A surfaces at the TOP of To Do,
	// and futureSub appears embedded on taskB's Board card.
	f.ti.Clock.Advance(48 * time.Hour)

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+todoID+"&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	boardOnStart := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(boardOnStart.Items) != 2 || boardOnStart.Items[0].ID != taskA.ID || boardOnStart.Items[1].ID != taskB.ID {
		t.Fatalf("board on start_date = %+v, want [%s, %s] (arrived at top)", boardOnStart.Items, taskA.ID, taskB.ID)
	}
	if len(boardOnStart.Items[1].Subtasks) != 1 || boardOnStart.Items[1].Subtasks[0].ID != futureSub.ID {
		t.Fatalf("futureSub did not appear on Board card on start_date: %+v", boardOnStart.Items[1].Subtasks)
	}
	colsOnStart := listTaskColumnsHTTP(t, f, f.aliceCookie)
	if colsOnStart[1].TaskCount != 2 {
		t.Fatalf("To Do count on start_date = %d, want 2", colsOnStart[1].TaskCount)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=upcoming&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	upOnStart := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(upOnStart.Items) != 0 {
		t.Fatalf("upcoming on start_date = %+v, want empty", upOnStart.Items)
	}

	// Dropping ANOTHER card (task B) ABOVE the freshly arrived card (task A) puts task B at the very top.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+taskB.ID+"/move", map[string]any{
		"column_id": todoID,
		"before_id": taskA.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+todoID+"&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	boardAfterDropAbove := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(boardAfterDropAbove.Items) != 2 || boardAfterDropAbove.Items[0].ID != taskB.ID || boardAfterDropAbove.Items[1].ID != taskA.ID {
		t.Fatalf("board after dropping taskB above arrived taskA = %+v, want [%s, %s]", boardAfterDropAbove.Items, taskB.ID, taskA.ID)
	}

	// POST /tasks/{id}/show-now brings an Upcoming start_date task to the top of its Column immediately.
	taskC := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Early show card",
		"column_id":  doingID,
		"start_date": "2026-12-20",
	})
	taskD := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Current In Progress card",
		"column_id": doingID,
	})

	showHeaders := sameOriginHeaders(f.ti)
	showHeaders["Idempotency-Key"] = "11111111-2222-4333-8444-555555555555"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+taskC.ID+"/show-now", nil, f.aliceCookie, showHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	shownC := decodeIsolation[tasks.TaskResource](t, body)
	if shownC.StartDate != nil || shownC.ColumnID != doingID {
		t.Fatalf("show-now task = %+v, want start_date cleared in In Progress", shownC)
	}
	// Idempotent replay succeeds with identical task.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+taskC.ID+"/show-now", nil, f.aliceCookie, showHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if replay := decodeIsolation[tasks.TaskResource](t, body); replay.ETag != shownC.ETag {
		t.Fatalf("show-now replay etag = %q, want %q", replay.ETag, shownC.ETag)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&column_id="+doingID+"&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	doingBoard := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(doingBoard.Items) != 2 || doingBoard.Items[0].ID != taskC.ID || doingBoard.Items[1].ID != taskD.ID {
		t.Fatalf("In Progress after show-now = %+v, want [%s, %s]", doingBoard.Items, taskC.ID, taskD.ID)
	}

	// POST /tasks/{id}/show-now on a finished recurring task waiting to return in Done restores it unchecked to previous Column.
	recurring := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Weekly review",
		"column_id": doingID,
		"due_date":  "2026-12-14",
	})
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		UPDATE tasks
		SET column_id = ?, previous_column_id = ?, completed_at = ?, return_date = '2026-12-14', recurrence_freq = 'weekly'
		WHERE id = ?`,
		doneID, doingID, "2026-12-08T10:00:00.000000Z", recurring.ID,
	); err != nil {
		t.Fatalf("seed waiting recurring task: %v", err)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=upcoming&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	upRecurring := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(upRecurring.Items) != 1 || upRecurring.Items[0].ID != recurring.ID {
		t.Fatalf("upcoming recurring = %+v, want [%s]", upRecurring.Items, recurring.ID)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+recurring.ID+"/show-now", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	returned := decodeIsolation[tasks.TaskResource](t, body)
	if returned.CompletedAt != nil || returned.ReturnDate != nil || returned.ColumnID != doingID {
		t.Fatalf("show-now recurring = %+v, want unchecked in In Progress with return_date cleared", returned)
	}
}

func TestTasksScheduleSnoozePreservesScheduleAndColumn(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)))
	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	todoID := cols[1].ID

	// 1. Dated timed task with Start date: Snooze moves due_date only, keeping scheduled_due_date, due_time, Column, and Start date.
	dated := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Pay invoice",
		"column_id":  todoID,
		"due_date":   "2026-12-06",
		"due_time":   "17:00",
		"start_date": "2026-12-05",
	})

	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = "22222222-3333-4444-8555-666666666666"
	headers["If-Match"] = dated.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+dated.ID+"/snooze", map[string]any{
		"due_date": "2026-12-09",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	snoozed1 := decodeIsolation[tasks.TaskResource](t, body)
	if snoozed1.DueDate == nil || *snoozed1.DueDate != "2026-12-09" {
		t.Fatalf("snoozed1 due_date = %v, want 2026-12-09", snoozed1.DueDate)
	}
	if snoozed1.DueTime == nil || *snoozed1.DueTime != "17:00" {
		t.Fatalf("snoozed1 due_time = %v, want preserved 17:00", snoozed1.DueTime)
	}
	if snoozed1.ScheduledDueDate == nil || *snoozed1.ScheduledDueDate != "2026-12-06" {
		t.Fatalf("snoozed1 scheduled_due_date = %v, want preserved 2026-12-06", snoozed1.ScheduledDueDate)
	}
	if snoozed1.ScheduledDueTime == nil || *snoozed1.ScheduledDueTime != "17:00" {
		t.Fatalf("snoozed1 scheduled_due_time = %v, want preserved 17:00", snoozed1.ScheduledDueTime)
	}
	if snoozed1.ColumnID != todoID || snoozed1.StartDate == nil || *snoozed1.StartDate != "2026-12-05" {
		t.Fatalf("snoozed1 changed column or start_date: %+v", snoozed1)
	}

	// Idempotent replay with same key returns identical task.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+dated.ID+"/snooze", map[string]any{
		"due_date": "2026-12-09",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if replay := decodeIsolation[tasks.TaskResource](t, body); replay.ETag != snoozed1.ETag {
		t.Fatalf("snooze replay etag = %q, want %q", replay.ETag, snoozed1.ETag)
	}

	// Second snooze with new time still preserves original scheduled_due_date and scheduled_due_time.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+dated.ID+"/snooze", map[string]any{
		"due_date": "2026-12-12",
		"due_time": "09:30",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	snoozed2 := decodeIsolation[tasks.TaskResource](t, body)
	if *snoozed2.DueDate != "2026-12-12" || snoozed2.DueTime == nil || *snoozed2.DueTime != "09:30" {
		t.Fatalf("snoozed2 due = %v %v, want 2026-12-12 09:30", snoozed2.DueDate, snoozed2.DueTime)
	}
	if snoozed2.ScheduledDueDate == nil || *snoozed2.ScheduledDueDate != "2026-12-06" ||
		snoozed2.ScheduledDueTime == nil || *snoozed2.ScheduledDueTime != "17:00" {
		t.Fatalf("second snooze overwrote schedule: %+v", snoozed2)
	}

	// Stale If-Match returns 412 with current_etag.
	stale := sameOriginHeaders(f.ti)
	stale["If-Match"] = dated.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+dated.ID+"/snooze", map[string]any{
		"due_date": "2026-12-15",
	}, f.aliceCookie, stale)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

	// 2. Undated task snoozed gets a due date while keeping its Column.
	undated := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Undated idea",
		"column_id": todoID,
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+undated.ID+"/snooze", map[string]any{
		"due_date": "2026-12-10",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	snoozedUndated := decodeIsolation[tasks.TaskResource](t, body)
	if snoozedUndated.DueDate == nil || *snoozedUndated.DueDate != "2026-12-10" || snoozedUndated.ColumnID != todoID {
		t.Fatalf("snoozed undated task = %+v, want due_date=2026-12-10 in To Do", snoozedUndated)
	}
	if snoozedUndated.ScheduledDueDate != nil {
		t.Fatalf("snoozed undated scheduled_due_date = %v, want nil", snoozedUndated.ScheduledDueDate)
	}
}

func TestTasksScheduleTodayRolloverAndDueRangeFilter(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	overdue := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Overdue item",
		"due_date": "2026-12-05",
	})
	todayLate := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Afternoon item",
		"due_date": "2026-12-06",
		"due_time": "17:00",
	})
	todayEarly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Morning item",
		"due_date": "2026-12-06",
		"due_time": "09:00",
	})
	undatedParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Plan trip",
	})
	subDueToday := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Book flights",
		"parent_id": undatedParent.ID,
		"due_date":  "2026-12-06",
	})
	nextWeek := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Next week item",
		"due_date": "2026-12-12",
	})

	// Today view orders Overdue first, then Today (date-only, then chronological due_time), and includes parent_title on Subtasks.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=today&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	todayPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(todayPage.Items) != 4 {
		t.Fatalf("today items len = %d, want 4: %+v", len(todayPage.Items), todayPage.Items)
	}
	if todayPage.Items[0].ID != overdue.ID ||
		todayPage.Items[1].ID != subDueToday.ID ||
		todayPage.Items[2].ID != todayEarly.ID ||
		todayPage.Items[3].ID != todayLate.ID {
		t.Fatalf("unexpected today ordering: [%s, %s, %s, %s]",
			todayPage.Items[0].ID, todayPage.Items[1].ID, todayPage.Items[2].ID, todayPage.Items[3].ID)
	}
	if todayPage.Items[1].ParentTitle == nil || *todayPage.Items[1].ParentTitle != "Plan trip" {
		t.Fatalf("subtask parent_title = %v, want 'Plan trip'", todayPage.Items[1].ParentTitle)
	}

	// Check off todayEarly: stays visible in Today (at end, completed) while today_count drops from 4 to 3.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+todayEarly.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=today&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	todayAfterComplete := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(todayAfterComplete.Items) != 4 || todayAfterComplete.Items[3].ID != todayEarly.ID || todayAfterComplete.Items[3].CompletedAt == nil {
		t.Fatalf("completed-today item missing or misplaced: %+v", todayAfterComplete.Items)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if c := decodeIsolation[tasks.CountsResource](t, body); c.TodayCount != 3 {
		t.Fatalf("today_count after complete = %d, want 3", c.TodayCount)
	}

	// Advance clock to tomorrow (2026-12-07): yesterday's completed task disappears from Today.
	f.ti.Clock.Advance(24 * time.Hour)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=today&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tomorrowPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	for _, item := range tomorrowPage.Items {
		if item.ID == todayEarly.ID {
			t.Fatalf("task finished yesterday should not remain in Today after midnight: %+v", item)
		}
	}

	// due_from / due_to range filter returns only tasks in range (including dated Subtask with parent_title) sorted chronologically.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?due_from=2026-12-06&due_to=2026-12-10&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	rangePage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(rangePage.Items) != 3 {
		t.Fatalf("due range items len = %d, want 3 (subDueToday, todayEarly, todayLate): %+v", len(rangePage.Items), rangePage.Items)
	}
	if rangePage.Items[0].ID != subDueToday.ID ||
		rangePage.Items[1].ID != todayEarly.ID ||
		rangePage.Items[2].ID != todayLate.ID {
		t.Fatalf("unexpected due range order: %+v", rangePage.Items)
	}
	if rangePage.Items[0].ParentTitle == nil || *rangePage.Items[0].ParentTitle != "Plan trip" {
		t.Fatalf("range subtask parent_title = %v, want 'Plan trip'", rangePage.Items[0].ParentTitle)
	}
	_ = nextWeek // explicitly excluded by due_to=2026-12-10

	// Inverted range due_from > due_to returns 422.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?due_from=2026-12-10&due_to=2026-12-06", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
}

func TestTasksScheduleTodayCountAlignsWithTodayViewForFutureStartDate(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	// An open task due today or overdue whose "Show on Board from" (start_date)
	// is still in the future stays off the Board (in Upcoming), yet BOTH view=today
	// and /counts (CountTasksToday) include it so the Rail badge always matches
	// the open tasks displayed in the Today view (Story 2 & Story 31).
	dueTodayFutureStart := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Due today with future start",
		"due_date":   "2026-12-06",
		"start_date": "2026-12-10",
	})
	overdueFutureStart := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Overdue with future start",
		"due_date":   "2026-12-05",
		"start_date": "2026-12-10",
	})
	futureDueFutureStart := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":      "Future due with future start",
		"due_date":   "2026-12-12",
		"start_date": "2026-12-10",
	})

	// Board hides all three because start_date > today.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=board&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if boardPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body); len(boardPage.Items) != 0 {
		t.Fatalf("board items = %+v, want 0 while start_date is in the future", boardPage.Items)
	}

	// Upcoming lists all three because start_date > today.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=upcoming&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if upPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body); len(upPage.Items) != 3 {
		t.Fatalf("upcoming items len = %d, want 3: %+v", len(upPage.Items), upPage.Items)
	}

	// Today view lists the two open tasks due <= today (overdue first, then due today).
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=today&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	todayPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(todayPage.Items) != 2 ||
		todayPage.Items[0].ID != overdueFutureStart.ID ||
		todayPage.Items[1].ID != dueTodayFutureStart.ID {
		t.Fatalf("today items = %+v, want [%s, %s]", todayPage.Items, overdueFutureStart.ID, dueTodayFutureStart.ID)
	}

	// /counts (CountTasksToday) matches view=today's open task count exactly.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	counts := decodeIsolation[tasks.CountsResource](t, body)
	if counts.OverdueCount != 1 || counts.DueTodayCount != 1 || counts.TodayCount != 2 || counts.UpcomingCount != 3 {
		t.Fatalf("counts = %+v, want overdue=1 due_today=1 today=2 upcoming=3", counts)
	}
	_ = futureDueFutureStart
}
