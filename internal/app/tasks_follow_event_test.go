package app_test

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func strPtrVal(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// waitForTaskSSE reads workspace SSE events until it observes an event for
// taskID with the expected op (ignoring calendar/other pillar events).
func waitForTaskSSE(t *testing.T, stream *bufio.Scanner, taskID, wantOp string) httpapi.SyncChangeItem {
	t.Helper()
	for {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar == "tasks" && ev.ResourceType == "task" && ev.ResourceID == taskID && ev.Op == wantOp {
			return ev
		}
	}
}

// TestTasksFollowEventCreateUpdateDetachAndSnooze covers Stories 68, 70, and 73:
//   - Creating a task following a Calendar event computes due_date/due_time +
//     start_date from follow.show_days_before, auto-links the event, populates
//     following_task_count on the event, and rejects mutual-exclusion / subtask rules.
//   - Merely linking an event ("Add to a task…") does not make it follow the event.
//   - Snooze preserves snoozed due_date across non-timing event edits, while an
//     actual event move updates due_date, scheduled_due_date, start_date, clears
//     task_reminder_pushes, bumps version, and emits an SSE item.changed event.
//   - Editing the task's due_date stops following without modifying the event.
func TestTasksFollowEventCreateUpdateDetachAndSnooze(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 10, 0, 0, 0, time.UTC)))
	cal := createCalendarHTTP(t, f)

	// Set calendar_timezone to America/Los_Angeles (UTC-7 in May) to verify timed event projection.
	prefsResp, prefsBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
	assertAccountStatus(t, prefsResp, prefsBody, http.StatusOK, "")
	prefHeaders := sameOriginHeaders(f.ti)
	prefHeaders["If-Match"] = prefsResp.Header.Get("ETag")
	prefsResp, prefsBody = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"calendar_timezone": "America/Los_Angeles",
	}, f.aliceCookie, prefHeaders)
	assertAccountStatus(t, prefsResp, prefsBody, http.StatusOK, "")

	// Timed event: 2027-05-15T16:30:00Z = 09:30 in America/Los_Angeles.
	evt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar": scopedCalendarFixture(
			"UID:follow-slides@example.test",
			"DTSTART:20270515T163000Z",
			"DTEND:20270515T173000Z",
			"SUMMARY:Quarterly Review",
		),
	}, "")

	// Reject manual recurrence alongside event-following (422).
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title":      "Conflicting repeat",
		"due_date":   "2027-05-15",
		"recurrence": map[string]any{"frequency": "weekly", "interval": 1},
		"follow":     map[string]any{"kind": "event", "event_id": evt.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Reject subtask following an event (422).
	parent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Parent container"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title":     "Subtask follower",
		"parent_id": parent.ID,
		"follow":    map[string]any{"kind": "event", "event_id": evt.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Create following task with 7-day lead time ("1 week before").
	following := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Prepare review slides",
		"follow": map[string]any{
			"kind":             "event",
			"event_id":         evt.ID,
			"show_days_before": 7,
		},
	})
	if strPtrVal(following.DueDate) != "2027-05-15" || strPtrVal(following.DueTime) != "09:30" {
		t.Fatalf("following due = (%q, %q), want (2027-05-15, 09:30)", strPtrVal(following.DueDate), strPtrVal(following.DueTime))
	}
	if strPtrVal(following.ScheduledDueDate) != "2027-05-15" || strPtrVal(following.ScheduledDueTime) != "09:30" {
		t.Fatalf("following scheduled_due = (%q, %q), want (2027-05-15, 09:30)", strPtrVal(following.ScheduledDueDate), strPtrVal(following.ScheduledDueTime))
	}
	if strPtrVal(following.StartDate) != "2027-05-08" {
		t.Fatalf("following start_date = %q, want 2027-05-08 (7 days before 2027-05-15)", strPtrVal(following.StartDate))
	}
	if following.Follow == nil || following.Follow.Kind != "event" ||
		strPtrVal(following.Follow.EventID) != evt.ID ||
		strPtrVal(following.Follow.EventUID) != "follow-slides@example.test" ||
		strPtrVal(following.Follow.TargetTitle) != "Quarterly Review" ||
		following.Follow.ShowDaysBefore == nil || *following.Follow.ShowDaysBefore != 7 ||
		following.Follow.Repeating {
		t.Fatalf("unexpected follow metadata: %+v", following.Follow)
	}
	if len(following.Links) != 1 || following.Links[0].Kind != tasks.LinkKindEvent || following.Links[0].TargetID != evt.ID {
		t.Fatalf("expected auto-link to followed event %s, got %+v", evt.ID, following.Links)
	}

	// Nesting a following task as a Subtask must be rejected (422).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+following.ID+"/move", map[string]any{
		"parent_id": parent.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Story 73: Merely linking an event ("Add to a task…") does NOT make it follow the event.
	linkedOnly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Merely linked task",
		"due_date": "2027-05-05",
		"links":    []map[string]string{{"kind": "event", "target_id": evt.ID}},
	})
	if linkedOnly.Follow != nil {
		t.Fatalf("linked-only task should not follow event: %+v", linkedOnly.Follow)
	}

	// Event read reports following_task_count = 1 (excludes merely-linked task).
	doc := readScopedEvent(t, f, evt.ID)
	if doc.FollowingTaskCount != 1 {
		t.Fatalf("following_task_count = %d, want 1", doc.FollowingTaskCount)
	}

	// Snooze the following task to 2027-05-16 11:00; scheduled_due stays 2027-05-15 09:30.
	snoozeHeaders := sameOriginHeaders(f.ti)
	snoozeHeaders["If-Match"] = following.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+following.ID+"/snooze", map[string]any{
		"due_date": "2027-05-16",
		"due_time": "11:00",
	}, f.aliceCookie, snoozeHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	snoozed := decodeIsolation[tasks.TaskResource](t, body)
	if strPtrVal(snoozed.DueDate) != "2027-05-16" || strPtrVal(snoozed.ScheduledDueDate) != "2027-05-15" || snoozed.Follow == nil {
		t.Fatalf("after snooze = %+v", snoozed)
	}

	// Non-timing event edit (summary/location only) MUST preserve the snooze and not bump task version.
	editHeaders := sameOriginHeaders(f.ti)
	editHeaders["If-Match"] = doc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+evt.ID, map[string]any{
		"summary":  "Quarterly Board Review",
		"location": "Room 3B",
	}, f.aliceCookie, editHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	doc = decodeIsolation[httpapi.CalendarEventDocument](t, body)

	afterSummaryEdit := getTaskHTTP(t, f, f.aliceCookie, following.ID)
	if strPtrVal(afterSummaryEdit.DueDate) != "2027-05-16" || strPtrVal(afterSummaryEdit.DueTime) != "11:00" ||
		afterSummaryEdit.Version != snoozed.Version ||
		afterSummaryEdit.Follow == nil || strPtrVal(afterSummaryEdit.Follow.TargetTitle) != "Quarterly Board Review" {
		t.Fatalf("non-timing edit should preserve snooze and resolve new TargetTitle: got %+v", afterSummaryEdit)
	}

	// Seed a task_reminder_pushes row so we can verify moving the event clears it.
	if _, err := f.ti.Instance.DB().Writer().ExecContext(t.Context(), `
		INSERT INTO task_reminder_pushes (workspace_id, task_id, due_at, sent_at)
		VALUES (?, ?, '2027-05-16T18:00:00Z', '2027-05-16T18:00:00Z')
	`, f.alice.WorkspaceID, following.ID); err != nil {
		t.Fatalf("seed task_reminder_pushes: %v", err)
	}

	// Open SSE stream before moving the event.
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	// Move the event to 2027-05-22 14:00 America/Los_Angeles (21:00Z).
	editHeaders = sameOriginHeaders(f.ti)
	editHeaders["If-Match"] = doc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+evt.ID, map[string]any{
		"start":    "2027-05-22T14:00:00",
		"end":      "2027-05-22T15:00:00",
		"timezone": "America/Los_Angeles",
	}, f.aliceCookie, editHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	doc = decodeIsolation[httpapi.CalendarEventDocument](t, body)

	waitForTaskSSE(t, stream, following.ID, "upsert")

	afterMove := getTaskHTTP(t, f, f.aliceCookie, following.ID)
	if strPtrVal(afterMove.DueDate) != "2027-05-22" || strPtrVal(afterMove.DueTime) != "14:00" ||
		strPtrVal(afterMove.ScheduledDueDate) != "2027-05-22" || strPtrVal(afterMove.ScheduledDueTime) != "14:00" ||
		strPtrVal(afterMove.StartDate) != "2027-05-15" ||
		afterMove.Version <= snoozed.Version {
		t.Fatalf("event move did not sync following task: %+v", afterMove)
	}

	// task_reminder_pushes row must have been cleared when the event moved.
	var pushCount int
	if err := f.ti.Instance.DB().Reader().QueryRowContext(t.Context(), `
		SELECT COUNT(*) FROM task_reminder_pushes WHERE workspace_id = ? AND task_id = ?
	`, f.alice.WorkspaceID, following.ID).Scan(&pushCount); err != nil {
		t.Fatalf("query task_reminder_pushes: %v", err)
	}
	if pushCount != 0 {
		t.Fatalf("task_reminder_pushes count after event move = %d, want 0", pushCount)
	}

	// Merely linked task's due date MUST remain untouched at 2027-05-05.
	linkedAfter := getTaskHTTP(t, f, f.aliceCookie, linkedOnly.ID)
	if strPtrVal(linkedAfter.DueDate) != "2027-05-05" || linkedAfter.Version != linkedOnly.Version {
		t.Fatalf("event move mutated merely-linked task: %+v", linkedAfter)
	}

	// Story 70: Editing the following task's due_date stops following without modifying the event.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = afterMove.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+following.ID, map[string]any{
		"due_date": "2027-06-01",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detached := decodeIsolation[tasks.TaskResource](t, body)
	if detached.Follow != nil || strPtrVal(detached.DueDate) != "2027-06-01" || detached.FollowEventDeleted {
		t.Fatalf("editing due_date should detach following cleanly: %+v", detached)
	}
	if len(detached.Links) != 1 || detached.Links[0].TargetID != evt.ID {
		t.Fatalf("detaching should keep event link intact: %+v", detached.Links)
	}
	evtAfterTaskEdit := readScopedEvent(t, f, evt.ID)
	if evtAfterTaskEdit.ETag != doc.ETag || evtAfterTaskEdit.FollowingTaskCount != 0 {
		t.Fatalf("editing task modified event or count: before=%+v after=%+v", doc, evtAfterTaskEdit)
	}
}

// TestTasksFollowEventRepeatingAndExceptions covers Stories 69 & 71:
//   - Repeating event with complex RRULE ("2nd Tuesday" FREQ=MONTHLY;BYDAY=2TU)
//   - Checking off records completion history, advances to next occurrence, sets
//     return_date = nextDue - follow_show_days_before, and returns on return_date.
//   - Uncompleting reverts completion history and restores the previous occurrence.
//   - Snooze moves only the current occurrence without shifting the next repeat.
//   - Moving one occurrence (RECURRENCE-ID override) moves the following task.
//   - Deleting one occurrence (EXDATE) skips that date without prompting.
//   - Deleting "this and following" stops repeating after the last date without prompting.
func TestTasksFollowEventRepeatingAndExceptions(t *testing.T) {
	t.Parallel()
	// Start on 2027-03-01 UTC.
	// 2nd Tuesdays in 2027: Mar 9, Apr 13, May 11, Jun 8.
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2027, 3, 1, 9, 0, 0, 0, time.UTC)))
	cal := createCalendarHTTP(t, f)

	evt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar": scopedCalendarFixture(
			"UID:second-tuesday@example.test",
			"DTSTART;VALUE=DATE:20270309",
			"RRULE:FREQ=MONTHLY;BYDAY=2TU",
			"SUMMARY:Monthly All-Hands",
		),
	}, "")

	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Draft all-hands agenda",
		"follow": map[string]any{
			"kind":             "event",
			"event_id":         evt.ID,
			"show_days_before": 3,
		},
	})
	if strPtrVal(task.DueDate) != "2027-03-09" || strPtrVal(task.StartDate) != "2027-03-06" ||
		!task.HasRecurrence || task.Follow == nil || !task.Follow.Repeating {
		t.Fatalf("initial repeating follow task = %+v", task)
	}

	// Snooze current occurrence from Mar 9 to Mar 10; next occurrence must still be Apr 13.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/snooze", map[string]any{
		"due_date": "2027-03-10",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	snoozed := decodeIsolation[tasks.TaskResource](t, body)
	if strPtrVal(snoozed.DueDate) != "2027-03-10" || strPtrVal(snoozed.ScheduledDueDate) != "2027-03-09" {
		t.Fatalf("snoozed repeating follow = %+v", snoozed)
	}

	// Complete on Mar 8 -> advances to Apr 13, return_date = Apr 10 (3 days before Apr 13).
	f.ti.Clock.Set(time.Date(2027, 3, 8, 12, 0, 0, 0, time.UTC))
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	completed := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if strPtrVal(completed.DueDate) != "2027-04-13" || strPtrVal(completed.ScheduledDueDate) != "2027-04-13" ||
		strPtrVal(completed.ReturnDate) != "2027-04-10" || completed.CompletionCount != 1 {
		t.Fatalf("completed repeating follow = %+v", completed)
	}

	// Uncomplete on Mar 8 -> reverts completion history and restores Mar 10 / scheduled Mar 9 AND start_date Mar 6!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/uncomplete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	uncompleted := decodeIsolation[tasks.TaskResource](t, body)
	if strPtrVal(uncompleted.DueDate) != "2027-03-10" || strPtrVal(uncompleted.ScheduledDueDate) != "2027-03-09" ||
		strPtrVal(uncompleted.StartDate) != "2027-03-06" ||
		uncompleted.ReturnDate != nil || uncompleted.CompletionCount != 0 {
		t.Fatalf("uncompleted repeating follow = %+v, want due 2027-03-10 sched 2027-03-09 start 2027-03-06", uncompleted)
	}

	// Complete again on Mar 8 -> advances to Apr 13, return_date = Apr 10.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// While resting in Done waiting for Apr 13, move the Apr 13 occurrence to Apr 15 (RECURRENCE-ID override).
	doc := readScopedEvent(t, f, evt.ID)
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = doc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(evt.ID, "occurrence", "2027-04-13"), map[string]any{
		"start": "2027-04-15",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	doc = decodeIsolation[httpapi.CalendarEventDocument](t, body)

	movedWaiting := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if strPtrVal(movedWaiting.DueDate) != "2027-04-15" || strPtrVal(movedWaiting.ReturnDate) != "2027-04-12" {
		t.Fatalf("occurrence override while resting in Done = %+v, want due 2027-04-15 return 2027-04-12", movedWaiting)
	}

	// Advance clock to Apr 12 (return_date) and refresh Alice's session: task returns unchecked on read!
	f.ti.Clock.Set(time.Date(2027, 4, 12, 9, 0, 0, 0, time.UTC))
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	returned := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if returned.CompletedAt != nil || returned.ReturnDate != nil || strPtrVal(returned.DueDate) != "2027-04-15" {
		t.Fatalf("task on return_date = %+v, want open due 2027-04-15", returned)
	}

	// Story 71: Delete ONLY the Apr 15 occurrence (EXDATE) -> task skips Apr 15 and moves to May 11 without follow_event_deleted!
	headers = sameOriginHeaders(f.ti)
	headers["If-Match"] = doc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, scopedEventPath(evt.ID, "occurrence", "2027-04-13"), nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	doc = readScopedEvent(t, f, evt.ID)

	skipped := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if strPtrVal(skipped.DueDate) != "2027-05-11" || strPtrVal(skipped.ScheduledDueDate) != "2027-05-11" ||
		skipped.FollowEventDeleted || skipped.Follow == nil {
		t.Fatalf("after deleting one occurrence = %+v, want due 2027-05-11 still following", skipped)
	}

	// Story 71: Delete "this and following" starting at May 11 -> series ends after Mar 9 (no future occurrences left),
	// task stops repeating without prompting and without follow_event_deleted!
	headers = sameOriginHeaders(f.ti)
	headers["If-Match"] = doc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, scopedEventPath(evt.ID, "following", "2027-05-11"), nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	ended := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if ended.Follow != nil || ended.FollowEventDeleted || ended.HasRecurrence {
		t.Fatalf("after deleting this-and-following leaving no future occurrences = %+v, want detached ordinary task without follow_event_deleted", ended)
	}
}

// TestTasksFollowEventLocalDeleteModes covers Story 71:
//   - DELETE /api/v1/calendar/events/{id}?following_tasks_action=keep detaches
//     following tasks without follow_event_deleted and preserves their due date.
//   - DELETE /api/v1/calendar/events/{id}?following_tasks_action=delete moves
//     following tasks (and their Subtasks) to Trash while leaving merely-linked
//     tasks active with status="deleted" links.
func TestTasksFollowEventLocalDeleteModes(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
	cal := createCalendarHTTP(t, f)

	// --- Mode 1: following_tasks_action=keep ---
	evtKeep := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   scopedCalendarFixture("UID:local-del-keep@example.test", "DTSTART;VALUE=DATE:20270520", "SUMMARY:Keep Demo"),
	}, "")
	keepTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":  "Prep keep demo",
		"follow": map[string]any{"kind": "event", "event_id": evtKeep.ID, "show_days_before": 1},
	})
	keepLinkedOnly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Linked only keep",
		"links": []map[string]string{{"kind": "event", "target_id": evtKeep.ID}},
	})

	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = evtKeep.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, calendarEventsPath+"/"+evtKeep.ID+"?following_tasks_action=keep", nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	keepAfter := getTaskHTTP(t, f, f.aliceCookie, keepTask.ID)
	if keepAfter.DeletedAt != nil || keepAfter.Follow != nil || keepAfter.FollowEventDeleted || strPtrVal(keepAfter.DueDate) != "2027-05-20" {
		t.Fatalf("after local delete keep = %+v, want active detached task due 2027-05-20 with follow_event_deleted=false", keepAfter)
	}
	keepLinkedAfter := getTaskHTTP(t, f, f.aliceCookie, keepLinkedOnly.ID)
	if keepLinkedAfter.DeletedAt != nil || len(keepLinkedAfter.Links) != 1 || keepLinkedAfter.Links[0].Status != tasks.LinkStatusDeleted {
		t.Fatalf("merely-linked task after local delete keep = %+v", keepLinkedAfter)
	}

	// --- Mode 2: following_tasks_action=delete ---
	evtDel := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   scopedCalendarFixture("UID:local-del-trash@example.test", "DTSTART;VALUE=DATE:20270525", "SUMMARY:Delete Demo"),
	}, "")
	delTask1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":  "Prep delete demo 1",
		"follow": map[string]any{"kind": "event", "event_id": evtDel.ID},
	})
	delSubtask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Child checklist item",
		"parent_id": delTask1.ID,
	})
	delTask2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":  "Prep delete demo 2",
		"follow": map[string]any{"kind": "event", "event_id": evtDel.ID},
	})
	delLinkedOnly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Linked only must survive",
		"links": []map[string]string{{"kind": "event", "target_id": evtDel.ID}},
	})

	if doc := readScopedEvent(t, f, evtDel.ID); doc.FollowingTaskCount != 2 {
		t.Fatalf("following_task_count = %d, want 2", doc.FollowingTaskCount)
	}

	headers = sameOriginHeaders(f.ti)
	headers["If-Match"] = evtDel.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, calendarEventsPath+"/"+evtDel.ID+"?following_tasks_action=delete", nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	for _, id := range []string{delTask1.ID, delSubtask.ID, delTask2.ID} {
		got := getTaskHTTP(t, f, f.aliceCookie, id)
		if got.DeletedAt == nil || got.Follow != nil || got.FollowEventDeleted {
			t.Fatalf("task %s after local delete=delete should be in Trash and detached: %+v", id, got)
		}
	}
	survivingLinked := getTaskHTTP(t, f, f.aliceCookie, delLinkedOnly.ID)
	if survivingLinked.DeletedAt != nil || len(survivingLinked.Links) != 1 || survivingLinked.Links[0].Status != tasks.LinkStatusDeleted {
		t.Fatalf("merely-linked task must survive local delete=delete with deleted link: %+v", survivingLinked)
	}
}

// TestTasksFollowEventAllSixOriginsAndWholeCalendarDelete verifies all 6
// Calendar Origins (User, DAV, Import, Invitation/iMIP, ProviderMirror,
// Subscription) plus whole-calendar disconnect cascades, SSE emission, and
// POST /api/v1/tasks/{id}/keep-after-event-deleted (with If-Match & Idempotency-Key).
func TestTasksFollowEventAllSixOriginsAndWholeCalendarDelete(t *testing.T) {
	t.Parallel()

	// 1. OriginDAV (embedded CalDAV PUT move + DELETE external detach + SSE + keep-after-event-deleted)
	//    + OriginImport (.ics import replace moving the event)
	//    + OriginUser (local move)
	t.Run("user_dav_import", func(t *testing.T) {
		t.Parallel()
		f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
		cal := createCalendarHTTP(t, f)
		dav := newDAVFixtureClientFor(t, f, f.aliceCookie, "read_write")

		const uid = "origins-dav-import@example.test"
		evt := createCalendarEventHTTP(t, f, map[string]string{
			"calendar_id": cal.ID,
			"icalendar":   scopedCalendarFixture("UID:"+uid, "DTSTART;VALUE=DATE:20270510", "SUMMARY:Origin Test Event"),
		}, "")
		task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Track origin moves",
			"follow": map[string]any{"kind": "event", "event_id": evt.ID, "show_days_before": 2},
		})
		if strPtrVal(task.DueDate) != "2027-05-10" || strPtrVal(task.StartDate) != "2027-05-08" {
			t.Fatalf("initial = %+v", task)
		}

		// OriginUser move -> 2027-05-12
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = evt.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+evt.ID, map[string]any{"start": "2027-05-12"}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		evt = decodeIsolation[httpapi.CalendarEventDocument](t, body)
		if got := getTaskHTTP(t, f, f.aliceCookie, task.ID); strPtrVal(got.DueDate) != "2027-05-12" || strPtrVal(got.StartDate) != "2027-05-10" {
			t.Fatalf("after OriginUser move = %+v", got)
		}

		// OriginImport update via POST /api/v1/calendar/imports -> 2027-05-18
		importICal := scopedCalendarFixture("UID:"+uid, "DTSTART;VALUE=DATE:20270518", "SUMMARY:Imported Move")
		resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarImportsPath, map[string]any{
			"calendar_id":      cal.ID,
			"icalendar":        importICal,
			"duplicate_policy": "update",
			"expected_etags":   map[string]string{uid: evt.ETag},
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusAccepted, "")
		importJobID := decodeIsolation[struct {
			JobID string `json:"job_id"`
		}](t, body).JobID
		doneFeedJob(t, f, importJobID, "succeeded")
		if got := getTaskHTTP(t, f, f.aliceCookie, task.ID); strPtrVal(got.DueDate) != "2027-05-18" || strPtrVal(got.StartDate) != "2027-05-16" {
			t.Fatalf("after OriginImport replace = %+v", got)
		}

		// OriginDAV PUT move -> 2027-05-24
		davPath := dav.home + cal.Slug + "/" + evt.ID + ".ics"
		evt = readScopedEvent(t, f, evt.ID)
		davICal := scopedCalendarFixture("UID:"+uid, "DTSTART;VALUE=DATE:20270524", "SUMMARY:DAV Moved Event")
		putResp, _ := dav.call(t, http.MethodPut, davPath, davICal, map[string]string{"If-Match": evt.ETag}, http.StatusNoContent)
		if got := getTaskHTTP(t, f, f.aliceCookie, task.ID); strPtrVal(got.DueDate) != "2027-05-24" || strPtrVal(got.StartDate) != "2027-05-22" {
			t.Fatalf("after OriginDAV PUT = %+v", got)
		}

		// Open SSE stream before OriginDAV DELETE.
		baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

		dav.call(t, http.MethodDelete, davPath, "", map[string]string{"If-Match": putResp.Header.Get("ETag")}, http.StatusNoContent)
		waitForTaskSSE(t, stream, task.ID, "upsert")

		flagged := getTaskHTTP(t, f, f.aliceCookie, task.ID)
		if !flagged.FollowEventDeleted || flagged.Follow != nil || strPtrVal(flagged.DueDate) != "2027-05-24" {
			t.Fatalf("after OriginDAV DELETE = %+v, want follow_event_deleted=true, follow=nil, due 2027-05-24", flagged)
		}

		// Stale If-Match on keep-after-event-deleted must return 412.
		staleHeaders := sameOriginHeaders(f.ti)
		staleHeaders["If-Match"] = task.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/keep-after-event-deleted", nil, f.aliceCookie, staleHeaders)
		assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

		// POST /keep-after-event-deleted with valid If-Match + Idempotency-Key clears follow_event_deleted and replays cleanly.
		keepHeaders := sameOriginHeaders(f.ti)
		keepHeaders["If-Match"] = flagged.ETag
		keepHeaders["Idempotency-Key"] = "11111111-1111-4111-8111-111111111111"
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/keep-after-event-deleted", nil, f.aliceCookie, keepHeaders)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		kept := decodeIsolation[tasks.TaskResource](t, body)
		if kept.FollowEventDeleted || kept.Follow != nil || strPtrVal(kept.DueDate) != "2027-05-24" || kept.Version <= flagged.Version {
			t.Fatalf("after keep-after-event-deleted = %+v", kept)
		}

		// Idempotent replay with same Idempotency-Key returns identical result.
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/keep-after-event-deleted", nil, f.aliceCookie, keepHeaders)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		replayed := decodeIsolation[tasks.TaskResource](t, body)
		if replayed.Version != kept.Version || replayed.FollowEventDeleted {
			t.Fatalf("idempotent replay mismatch: first=%+v replay=%+v", kept, replayed)
		}
	})

	// 2. OriginInvitation (iMIP email REQUEST update moving event + iMIP CANCEL deleting event)
	t.Run("invitation_imip", func(t *testing.T) {
		t.Parallel()
		f := newComposeFixture(t, nil)
		cal := createCalendarHTTP(t, f.isolationFixture)

		inviteID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Design review", "follow-inv-1@example.com", "REQUEST", imipFixture(t, "request-timezone.ics"))
		accepted := postMailInvitation(t, f.isolationFixture, mailInvitationPath(inviteID)+"/response",
			map[string]string{"status": "accepted", "calendar_id": cal.ID}, http.StatusOK, "")
		waitSendAndFollowupSync(t, f.stream)

		task := createTaskHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
			"title":  "Prep for design review",
			"follow": map[string]any{"kind": "event", "event_id": accepted.Saved.EventID},
		})
		if strPtrVal(task.DueDate) != "2026-12-03" || strPtrVal(task.DueTime) != "17:00" {
			t.Fatalf("initial invitation task = (%q, %q), want (2026-12-03, 17:00)", strPtrVal(task.DueDate), strPtrVal(task.DueTime))
		}

		// Organizer sends iMIP REQUEST update moving the meeting from 17:00Z to 19:00Z.
		updateID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Updated: Design review", "follow-inv-2@example.com", "REQUEST", imipFixture(t, "request-update.ics"))
		postMailInvitation(t, f.isolationFixture, mailInvitationPath(updateID)+"/apply", nil, http.StatusOK, "")
		afterUpdate := getTaskHTTP(t, f.isolationFixture, f.aliceCookie, task.ID)
		if strPtrVal(afterUpdate.DueDate) != "2026-12-03" || strPtrVal(afterUpdate.DueTime) != "19:00" || afterUpdate.Follow == nil {
			t.Fatalf("after iMIP REQUEST update = %+v, want 2026-12-03 19:00", afterUpdate)
		}

		// Organizer sends iMIP CANCEL -> deletes local event with OriginInvitation -> sets follow_event_deleted = true.
		cancelID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Cancelled: Design review", "follow-inv-3@example.com", "CANCEL", imipFixture(t, "cancel.ics"))
		postMailInvitation(t, f.isolationFixture, mailInvitationPath(cancelID)+"/apply", nil, http.StatusOK, "")
		afterCancel := getTaskHTTP(t, f.isolationFixture, f.aliceCookie, task.ID)
		if !afterCancel.FollowEventDeleted || afterCancel.Follow != nil || strPtrVal(afterCancel.DueDate) != "2026-12-03" || strPtrVal(afterCancel.DueTime) != "19:00" {
			t.Fatalf("after iMIP CANCEL = %+v, want follow_event_deleted=true keeping 2026-12-03 19:00", afterCancel)
		}
	})

	// 3. OriginProviderMirror (CalDAV provider sync pull move, cross-calendar UID move, and external delete)
	t.Run("provider_mirror", func(t *testing.T) {
		t.Parallel()
		base := newDAVConnectFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
		provider := base.provider
		provider.addCollection("home", "Home", "#aa3300", "VEVENT")
		provider.addCollection("work", "Work", "#0055aa", "VEVENT")
		const uid = "provider-follow@example.test"
		provider.put("home", "anchor-home.ics", providerEvent("anchor-home@example.test", "Anchor Home", "20270501"))
		provider.put("home", "summit.ics", providerEvent(uid, "Team Summit", "20270515"))
		provider.put("work", "anchor-work.ics", providerEvent("anchor-work@example.test", "Anchor Work", "20270502"))

		acct := base.account(davProviderPassword)
		awaitSyncJob(t, base.isolationFixture, base.connect(t, acct, base.discover(t, acct)), "succeeded")
		homeCol := base.collection(t, "Home")
		f := twoWayFixture{davConnectFixture: base, connectionID: base.connection(t).ID, cal: base.calendar(t, homeCol.CalendarID)}
		events := subscriptionEvents(t, f.isolationFixture)
		summit := events["Team Summit"]
		if summit.ID == "" {
			t.Fatalf("missing Team Summit event: %+v", events)
		}

		task := createTaskHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
			"title":  "Book summit flights",
			"follow": map[string]any{"kind": "event", "event_id": summit.ID, "show_days_before": 7},
		})
		if strPtrVal(task.DueDate) != "2027-05-15" || strPtrVal(task.StartDate) != "2027-05-08" {
			t.Fatalf("initial provider task = %+v", task)
		}

		// Provider moves the event date -> OriginProviderMirror ReplaceEventTx.
		provider.put("home", "summit.ics", providerEvent(uid, "Team Summit", "20270520"))
		f.syncNow(t, "succeeded")
		if got := getTaskHTTP(t, f.isolationFixture, f.aliceCookie, task.ID); strPtrVal(got.DueDate) != "2027-05-20" || strPtrVal(got.StartDate) != "2027-05-13" {
			t.Fatalf("after provider move = %+v", got)
		}

		// Provider moves the event across calendars (Home -> Work) AND changes date, keeping UID!
		provider.put("work", "summit.ics", providerEvent(uid, "Team Summit (Work)", "20270528"))
		provider.mu.Lock()
		delete(provider.collections["home"].objects, "summit.ics")
		provider.revision++
		provider.collections["home"].changes["summit.ics"] = provider.revision
		provider.mu.Unlock()
		f.syncNow(t, "succeeded")

		afterCrossCal := getTaskHTTP(t, f.isolationFixture, f.aliceCookie, task.ID)
		movedEvt := subscriptionEvents(t, f.isolationFixture)["Team Summit (Work)"]
		if afterCrossCal.FollowEventDeleted || afterCrossCal.Follow == nil ||
			strPtrVal(afterCrossCal.Follow.EventID) != movedEvt.ID ||
			strPtrVal(afterCrossCal.DueDate) != "2027-05-28" || strPtrVal(afterCrossCal.StartDate) != "2027-05-21" {
			t.Fatalf("after provider cross-calendar move = %+v, want healed -> %s due 2027-05-28", afterCrossCal, movedEvt.ID)
		}

		// Provider deletes the event externally -> follow_event_deleted = true keeping last due date.
		provider.mu.Lock()
		delete(provider.collections["work"].objects, "summit.ics")
		provider.revision++
		provider.collections["work"].changes["summit.ics"] = provider.revision
		provider.mu.Unlock()
		f.syncNow(t, "succeeded")

		afterProviderDel := getTaskHTTP(t, f.isolationFixture, f.aliceCookie, task.ID)
		if !afterProviderDel.FollowEventDeleted || afterProviderDel.Follow != nil || strPtrVal(afterProviderDel.DueDate) != "2027-05-28" {
			t.Fatalf("after provider delete = %+v, want follow_event_deleted=true due 2027-05-28", afterProviderDel)
		}
	})

	// 4. OriginSubscription (feed refresh move + removal) + Whole-calendar delete cascade (keep_copies=false vs true)
	t.Run("subscription_and_whole_calendar_delete", func(t *testing.T) {
		t.Parallel()
		var (
			mu       sync.Mutex
			feedBody = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Feed//EN\r\n" +
				"BEGIN:VEVENT\r\nUID:feed-anchor@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270601\r\nSUMMARY:Feed Anchor\r\nEND:VEVENT\r\n" +
				"BEGIN:VEVENT\r\nUID:feed-race@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270615\r\nSUMMARY:City Marathon\r\nEND:VEVENT\r\n" +
				"BEGIN:VEVENT\r\nUID:feed-expo@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270620\r\nSUMMARY:Design Expo\r\nEND:VEVENT\r\n" +
				"END:VCALENDAR\r\n"
		)
		server, _, netOpt := testFeed(t, func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			data := feedBody
			mu.Unlock()
			w.Header().Set("Content-Type", "text/calendar; charset=utf-8")
			_, _ = fmt.Fprint(w, data)
		})
		f := newSingleUserFixture(t, netOpt, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
		source := feedAddress(server, "published.example.test") + "/schedule.ics"

		jobID := submitSubscription(t, f, source, "")
		doneFeedJob(t, f, jobID, "succeeded")
		conns := listConnections(t, f, f.aliceCookie)
		if len(conns) != 1 {
			t.Fatalf("connections = %+v", conns)
		}
		connID := conns[0].ID

		events := subscriptionEvents(t, f)
		raceEvt := events["City Marathon"]
		expoEvt := events["Design Expo"]
		if raceEvt.ID == "" || expoEvt.ID == "" {
			t.Fatalf("missing feed events: %+v", events)
		}

		raceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Pick up race bib",
			"follow": map[string]any{"kind": "event", "event_id": raceEvt.ID, "show_days_before": 1},
		})
		expoTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Print expo badges",
			"follow": map[string]any{"kind": "event", "event_id": expoEvt.ID, "show_days_before": 3},
		})

		// Update feed: move City Marathon to 2027-06-18, remove Design Expo.
		mu.Lock()
		feedBody = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Feed//EN\r\n" +
			"BEGIN:VEVENT\r\nUID:feed-anchor@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270601\r\nSUMMARY:Feed Anchor\r\nEND:VEVENT\r\n" +
			"BEGIN:VEVENT\r\nUID:feed-race@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270618\r\nSUMMARY:City Marathon\r\nEND:VEVENT\r\n" +
			"END:VCALENDAR\r\n"
		mu.Unlock()

		resp, body := doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/"+connID+"/refresh", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusAccepted, "")
		refreshJob := decodeIsolation[struct {
			JobID string `json:"job_id"`
		}](t, body).JobID
		doneFeedJob(t, f, refreshJob, "succeeded")

		if got := getTaskHTTP(t, f, f.aliceCookie, raceTask.ID); strPtrVal(got.DueDate) != "2027-06-18" || strPtrVal(got.StartDate) != "2027-06-17" {
			t.Fatalf("after OriginSubscription move = %+v", got)
		}
		if got := getTaskHTTP(t, f, f.aliceCookie, expoTask.ID); !got.FollowEventDeleted || got.Follow != nil || strPtrVal(got.DueDate) != "2027-06-20" {
			t.Fatalf("after OriginSubscription removal = %+v", got)
		}

		// Whole-calendar delete cascade: disconnect subscription with keep_copies=false!
		baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

		resp, body = doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/"+connID+"/disconnect", map[string]any{
			"expected_events": 2,
			"keep_copies":     false,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")

		waitForTaskSSE(t, stream, raceTask.ID, "upsert")

		raceAfterCalDel := getTaskHTTP(t, f, f.aliceCookie, raceTask.ID)
		if !raceAfterCalDel.FollowEventDeleted || raceAfterCalDel.Follow != nil || strPtrVal(raceAfterCalDel.DueDate) != "2027-06-18" {
			t.Fatalf("after whole-calendar delete = %+v, want follow_event_deleted=true keeping 2027-06-18", raceAfterCalDel)
		}

		// Verify keep_copies=true preserves following when disconnecting a subscription.
		jobID2 := submitSubscription(t, f, source, "")
		doneFeedJob(t, f, jobID2, "succeeded")
		conns2 := listConnections(t, f, f.aliceCookie)
		events2 := subscriptionEvents(t, f)
		raceEvt2 := events2["City Marathon"]
		keepCopyTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Keep local copy task",
			"follow": map[string]any{"kind": "event", "event_id": raceEvt2.ID},
		})
		resp, body = doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/"+conns2[0].ID+"/disconnect", map[string]any{
			"expected_events": 2,
			"keep_copies":     true,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")

		afterKeepCopies := getTaskHTTP(t, f, f.aliceCookie, keepCopyTask.ID)
		if afterKeepCopies.FollowEventDeleted || afterKeepCopies.Follow == nil || strPtrVal(afterKeepCopies.Follow.EventID) != raceEvt2.ID {
			t.Fatalf("disconnect with keep_copies=true should keep task following detached event: %+v", afterKeepCopies)
		}
	})
}

// TestTasksFollowEventBulkDueDateDetaches verifies that bulk due_date clears
// event-following cleanly without touching the Calendar event.
func TestTasksFollowEventBulkDueDateDetaches(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
	cal := createCalendarHTTP(t, f)
	evt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   scopedCalendarFixture("UID:bulk-follow@example.test", "DTSTART;VALUE=DATE:20270515", "SUMMARY:Bulk Target"),
	}, "")
	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":  "Bulk follow task",
		"follow": map[string]any{"kind": "event", "event_id": evt.ID},
	})

	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"task_ids": []string{task.ID},
		"action":   "due_date",
		"due_date": "2027-05-30",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	after := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if after.Follow != nil || strPtrVal(after.DueDate) != "2027-05-30" {
		t.Fatalf("bulk due_date should detach follow: %+v", after)
	}
	if doc := readScopedEvent(t, f, evt.ID); doc.Start != "2027-05-15" || doc.FollowingTaskCount != 0 {
		t.Fatalf("bulk due_date touched event: %+v", doc)
	}
}

// TestTasksFollowEventCriticRegressionCases verifies edge cases caught during
// critic review:
//   - "this and following" series split rebinds following tasks to the new future event
//   - Unset calendar_timezone preserves the browser timezone stored at follow time
//   - Editing due_date/recurrence on an externally-deleted task clears heal state
//     so re-importing the same UID never overrides the user's manual schedule
//   - Same-UID copies across two calendars report accurate per-event following_task_count
//   - Updating only follow.show_days_before preserves snooze without resetting due_date
func TestTasksFollowEventCriticRegressionCases(t *testing.T) {
	t.Parallel()

	// 1. "this and following" series split rebinds following task to the new future event.
	t.Run("following_scope_split_rebinds", func(t *testing.T) {
		t.Parallel()
		// Mondays: 2027-05-03, 2027-05-10, 2027-05-17, 2027-05-24.
		f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2027, 5, 5, 9, 0, 0, 0, time.UTC)))
		cal := createCalendarHTTP(t, f)
		evt := createCalendarEventHTTP(t, f, map[string]string{
			"calendar_id": cal.ID,
			"icalendar": scopedCalendarFixture(
				"UID:split-series@example.test",
				"DTSTART:20270503T100000Z",
				"DTEND:20270503T110000Z",
				"RRULE:FREQ=WEEKLY",
				"SUMMARY:Weekly Sync",
			),
		}, "")

		task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Prep weekly notes",
			"follow": map[string]any{"kind": "event", "event_id": evt.ID, "show_days_before": 1},
		})
		if strPtrVal(task.DueDate) != "2027-05-10" || strPtrVal(task.DueTime) != "10:00" {
			t.Fatalf("initial split task = %+v, want 2027-05-10 10:00", task)
		}

		// Edit "this and following" starting at 2027-05-10 -> move to Tuesday 2027-05-11 15:00Z!
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = evt.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(evt.ID, "following", "2027-05-10T10:00:00Z"), map[string]any{
			"start":    "2027-05-11T15:00:00",
			"end":      "2027-05-11T16:00:00",
			"timezone": "UTC",
		}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		futureEvt := decodeIsolation[httpapi.CalendarEventDocument](t, body)
		if futureEvt.ID == evt.ID {
			t.Fatalf("expected split to create a new future event ID, got same %s", futureEvt.ID)
		}

		afterSplit := getTaskHTTP(t, f, f.aliceCookie, task.ID)
		if afterSplit.Follow == nil || strPtrVal(afterSplit.Follow.EventID) != futureEvt.ID ||
			afterSplit.FollowEventDeleted ||
			strPtrVal(afterSplit.DueDate) != "2027-05-11" || strPtrVal(afterSplit.DueTime) != "15:00" ||
			strPtrVal(afterSplit.StartDate) != "2027-05-10" {
			t.Fatalf("after following-scope split = %+v, want rebound to %s at 2027-05-11 15:00", afterSplit, futureEvt.ID)
		}
	})

	// 2. Unset calendar_timezone preserves browser ?timezone= across later event edits + snooze + show_days_before tweak.
	t.Run("unset_calendar_timezone_and_lead_days_tweak", func(t *testing.T) {
		t.Parallel()
		f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2027, 6, 1, 12, 0, 0, 0, time.UTC)))
		cal := createCalendarHTTP(t, f)
		// 2027-06-11T03:00:00Z is 2027-06-10 20:00 in America/Los_Angeles (UTC-7).
		evt := createCalendarEventHTTP(t, f, map[string]string{
			"calendar_id": cal.ID,
			"icalendar": scopedCalendarFixture(
				"UID:browser-tz-follow@example.test",
				"DTSTART:20270611T030000Z",
				"DTEND:20270611T040000Z",
				"SUMMARY:Evening Dinner",
			),
		}, "")

		resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"?timezone=America/Los_Angeles", map[string]any{
			"title":  "Buy wine",
			"follow": map[string]any{"kind": "event", "event_id": evt.ID, "show_days_before": 1},
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusCreated, "")
		task := decodeIsolation[tasks.TaskResource](t, body)
		if strPtrVal(task.DueDate) != "2027-06-10" || strPtrVal(task.DueTime) != "20:00" || strPtrVal(task.StartDate) != "2027-06-09" {
			t.Fatalf("initial browser-tz task = %+v, want 2027-06-10 20:00 start 2027-06-09", task)
		}

		// Snooze to 2027-06-10 18:00.
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/snooze?timezone=America/Los_Angeles", map[string]any{
			"due_date": "2027-06-10",
			"due_time": "18:00",
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		snoozed := decodeIsolation[tasks.TaskResource](t, body)

		// Non-timing edit on the event MUST NOT shift to UTC (2027-06-11 03:00) or wipe snooze!
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = evt.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+evt.ID, map[string]any{
			"summary": "Evening Birthday Dinner",
		}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")

		afterTitleEdit := getTaskHTTP(t, f, f.aliceCookie, task.ID)
		if strPtrVal(afterTitleEdit.DueDate) != "2027-06-10" || strPtrVal(afterTitleEdit.DueTime) != "18:00" ||
			strPtrVal(afterTitleEdit.ScheduledDueDate) != "2027-06-10" || strPtrVal(afterTitleEdit.ScheduledDueTime) != "20:00" ||
			afterTitleEdit.Version != snoozed.Version {
			t.Fatalf("unset calendar_timezone shifted date or wiped snooze: %+v", afterTitleEdit)
		}

		// Updating only follow.show_days_before from 1 -> 3 updates start_date without dropping snooze!
		patchHeaders := sameOriginHeaders(f.ti)
		patchHeaders["If-Match"] = afterTitleEdit.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+task.ID+"?timezone=America/Los_Angeles", map[string]any{
			"follow": map[string]any{"kind": "event", "event_id": evt.ID, "show_days_before": 3},
		}, f.aliceCookie, patchHeaders)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		tweaked := decodeIsolation[tasks.TaskResource](t, body)
		if strPtrVal(tweaked.DueDate) != "2027-06-10" || strPtrVal(tweaked.DueTime) != "18:00" ||
			strPtrVal(tweaked.StartDate) != "2027-06-07" {
			t.Fatalf("changing show_days_before should preserve snooze and update start_date: %+v", tweaked)
		}
	})

	// 3. Manual edit on externally-deleted task prevents later UID re-insert from overriding user's date/recurrence.
	t.Run("flagged_task_manual_edit_prevents_resurrection", func(t *testing.T) {
		t.Parallel()
		f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
		cal := createCalendarHTTP(t, f)
		dav := newDAVFixtureClientFor(t, f, f.aliceCookie, "read_write")

		const uid = "no-resurrect@example.test"
		evt := createCalendarEventHTTP(t, f, map[string]string{
			"calendar_id": cal.ID,
			"icalendar":   scopedCalendarFixture("UID:"+uid, "DTSTART;VALUE=DATE:20270515", "SUMMARY:Original"),
		}, "")
		task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Do not resurrect",
			"follow": map[string]any{"kind": "event", "event_id": evt.ID},
		})

		// External delete via DAV -> flagged with follow_event_deleted = true.
		davPath := dav.home + cal.Slug + "/" + evt.ID + ".ics"
		dav.call(t, http.MethodDelete, davPath, "", map[string]string{"If-Match": evt.ETag}, http.StatusNoContent)
		flagged := getTaskHTTP(t, f, f.aliceCookie, task.ID)
		if !flagged.FollowEventDeleted {
			t.Fatalf("expected follow_event_deleted=true, got %+v", flagged)
		}

		// User sets their own due_date and manual weekly recurrence on the flagged task.
		patchHeaders := sameOriginHeaders(f.ti)
		patchHeaders["If-Match"] = flagged.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+task.ID, map[string]any{
			"due_date":   "2027-07-01",
			"recurrence": map[string]any{"frequency": "weekly", "interval": 1},
		}, f.aliceCookie, patchHeaders)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		manual := decodeIsolation[tasks.TaskResource](t, body)
		if manual.FollowEventDeleted || manual.Follow != nil || strPtrVal(manual.DueDate) != "2027-07-01" || manual.Recurrence == nil {
			t.Fatalf("manual edit on flagged task = %+v", manual)
		}

		// Later, an event with the same UID is inserted on a calendar -> must NOT override user's manual schedule!
		_ = createCalendarEventHTTP(t, f, map[string]string{
			"calendar_id": cal.ID,
			"icalendar":   scopedCalendarFixture("UID:"+uid, "DTSTART;VALUE=DATE:20270909", "SUMMARY:Re-imported"),
		}, "")

		afterReinsert := getTaskHTTP(t, f, f.aliceCookie, task.ID)
		if afterReinsert.Follow != nil || afterReinsert.FollowEventDeleted ||
			strPtrVal(afterReinsert.DueDate) != "2027-07-01" ||
			afterReinsert.Recurrence == nil || afterReinsert.Recurrence.Frequency != "weekly" {
			t.Fatalf("same-UID re-insert resurrected follow and clobbered manual schedule: %+v", afterReinsert)
		}
	})

	// 4. Same-UID copies across two calendars count only the tasks following each specific live copy.
	t.Run("following_task_count_exact_for_duplicate_uid", func(t *testing.T) {
		t.Parallel()
		f := newSingleUserFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
		calA := createCalendarHTTP(t, f)
		resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Secondary"}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusCreated, "")
		calB := decodeIsolation[httpapi.CalendarResource](t, body)

		const dupUID = "dup-uid-count@example.test"
		evtA := createCalendarEventHTTP(t, f, map[string]string{
			"calendar_id": calA.ID,
			"icalendar":   scopedCalendarFixture("UID:"+dupUID, "DTSTART;VALUE=DATE:20270515", "SUMMARY:Copy A"),
		}, "")
		evtB := createCalendarEventHTTP(t, f, map[string]string{
			"calendar_id": calB.ID,
			"icalendar":   scopedCalendarFixture("UID:"+dupUID, "DTSTART;VALUE=DATE:20270515", "SUMMARY:Copy B"),
		}, "")

		_ = createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Follows Copy A",
			"follow": map[string]any{"kind": "event", "event_id": evtA.ID},
		})
		_ = createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Follows Copy B 1",
			"follow": map[string]any{"kind": "event", "event_id": evtB.ID},
		})
		_ = createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Follows Copy B 2",
			"follow": map[string]any{"kind": "event", "event_id": evtB.ID},
		})

		if docA := readScopedEvent(t, f, evtA.ID); docA.FollowingTaskCount != 1 {
			t.Fatalf("evtA following_task_count = %d, want 1", docA.FollowingTaskCount)
		}
		if docB := readScopedEvent(t, f, evtB.ID); docB.FollowingTaskCount != 2 {
			t.Fatalf("evtB following_task_count = %d, want 2", docB.FollowingTaskCount)
		}
	})
}
