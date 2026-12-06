package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

type contactDocResp struct {
	ID                 string            `json:"id"`
	ETag               string            `json:"etag"`
	AddressBookID      string            `json:"address_book_id"`
	DisplayName        string            `json:"display_name"`
	Details            []contacts.Detail `json:"details"`
	FollowingTaskCount int64             `json:"following_task_count"`
}

func readContactDoc(t *testing.T, f isolationFixture, contactID string) contactDocResp {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, contactsPath+"/"+contactID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[contactDocResp](t, body)
}

func createContactWithBirthdayHTTP(t *testing.T, f isolationFixture, bookPath, firstName, lastName, bday string) contactDocResp {
	t.Helper()
	payload := map[string]any{
		"first_name": firstName,
		"last_name":  lastName,
	}
	if bday != "" {
		payload["details"] = []contacts.Detail{{Kind: "BDAY", Line: -1, Value: bday}}
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, bookPath+"/contacts", payload, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[contactDocResp](t, body)
}

func cardDAVPut(t *testing.T, dav davFixtureClient, path, vcard, ifMatch string, want int) *http.Response {
	t.Helper()
	headers := map[string]string{
		"Content-Type": "text/vcard; charset=utf-8",
	}
	if ifMatch != "" {
		headers["If-Match"] = ifMatch
	}
	resp, _ := dav.call(t, http.MethodPut, path, vcard, headers, want)
	return resp
}

// TestTasksFollowBirthdayCreateUpdateDetachAndSnooze verifies Story 69 & 70:
//   - Full YYYY-MM-DD and yearless --MM-DD vCard birthdays create date-only
//     annual following tasks, auto-link the Contact, and populate
//     following_task_count on GET /api/v1/contacts/{id}.
//   - Rejects missing contact_id, Contact without a parseable birthday,
//     subtask following, manual recurrence + birthday follow, and nesting.
//   - Non-birthday Contact edits (name/phone) preserve snooze, do not bump
//     task version, and reflect updated TargetTitle on read.
//   - Updating follow.show_days_before preserves snooze and updates start_date.
//   - Changing Contact birthday updates due_date/scheduled_due_date/start_date,
//     clears task_reminder_pushes, and emits workspace_changes + SSE.
//   - Editing due_date, bulk due_date, or stop-repeating detaches cleanly
//     without touching the Contact.
func TestTasksFollowBirthdayCreateUpdateDetachAndSnooze(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 10, 0, 0, 0, time.UTC)))
	bookPath := groupBook(t, f, "Family")

	noBday := createContactWithBirthdayHTTP(t, f, bookPath, "Plain", "Contact", "")
	textBday := createContactWithBirthdayHTTP(t, f, bookPath, "Text", "Birthday", "")
	if _, err := f.ti.Instance.DB().Writer().ExecContext(t.Context(),
		`UPDATE contacts SET card = replace(card, 'END:VCARD', 'BDAY;VALUE=TEXT:early summer' || char(13) || char(10) || 'END:VCARD') WHERE id = ?`,
		textBday.ID,
	); err != nil {
		t.Fatalf("seed text BDAY: %v", err)
	}

	ada := createContactWithBirthdayHTTP(t, f, bookPath, "Ada", "Lovelace", "1990-06-15")
	yearless := createContactWithBirthdayHTTP(t, f, bookPath, "Grace", "Hopper", "--1209")

	// Validation rejections (422): missing contact_id, no birthday, text-only birthday, subtask, manual recurrence.
	for _, tc := range []struct {
		name    string
		payload map[string]any
	}{
		{
			name:    "missing contact_id",
			payload: map[string]any{"title": "Missing ID", "follow": map[string]any{"kind": "birthday"}},
		},
		{
			name:    "contact without birthday",
			payload: map[string]any{"title": "No BDAY", "follow": map[string]any{"kind": "birthday", "contact_id": noBday.ID}},
		},
		{
			name:    "contact with text-only birthday",
			payload: map[string]any{"title": "Text BDAY", "follow": map[string]any{"kind": "birthday", "contact_id": textBday.ID}},
		},
		{
			name: "manual recurrence alongside birthday follow",
			payload: map[string]any{
				"title":      "Conflicting repeat",
				"due_date":   "2027-06-15",
				"recurrence": map[string]any{"frequency": "yearly", "interval": 1},
				"follow":     map[string]any{"kind": "birthday", "contact_id": ada.ID},
			},
		},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, tc.payload, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	}

	parent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Parent task"})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title":     "Subtask birthday follower",
		"parent_id": parent.ID,
		"follow":    map[string]any{"kind": "birthday", "contact_id": ada.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Yearless --MM-DD birthday works and computes next civil date cleanly (date-only).
	graceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Send Grace a card",
		"follow": map[string]any{
			"kind":             "birthday",
			"contact_id":       yearless.ID,
			"show_days_before": 3,
		},
	})
	if strPtrVal(graceTask.DueDate) != "2027-12-09" || graceTask.DueTime != nil ||
		strPtrVal(graceTask.StartDate) != "2027-12-06" ||
		!graceTask.HasRecurrence || graceTask.Follow == nil || !graceTask.Follow.Repeating ||
		strPtrVal(graceTask.Follow.TargetTitle) != "Grace Hopper’s birthday" {
		t.Fatalf("yearless birthday task = %+v", graceTask)
	}

	// Create full-date birthday-following task with 7-day lead time.
	following := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Buy Ada's birthday gift",
		"follow": map[string]any{
			"kind":             "birthday",
			"contact_id":       ada.ID,
			"show_days_before": 7,
		},
	})
	if strPtrVal(following.DueDate) != "2027-06-15" || following.DueTime != nil ||
		strPtrVal(following.ScheduledDueDate) != "2027-06-15" || following.ScheduledDueTime != nil ||
		strPtrVal(following.StartDate) != "2027-06-08" ||
		!following.HasRecurrence || following.Follow == nil ||
		following.Follow.Kind != "birthday" ||
		strPtrVal(following.Follow.ContactID) != ada.ID ||
		strPtrVal(following.Follow.TargetTitle) != "Ada Lovelace’s birthday" ||
		following.Follow.ShowDaysBefore == nil || *following.Follow.ShowDaysBefore != 7 ||
		!following.Follow.Repeating {
		t.Fatalf("following birthday task = %+v", following)
	}
	if len(following.Links) != 1 || following.Links[0].Kind != tasks.LinkKindContact || following.Links[0].TargetID != ada.ID {
		t.Fatalf("expected auto-link to Contact %s, got %+v", ada.ID, following.Links)
	}

	// Nesting a birthday-following task as a Subtask must be rejected (422).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+following.ID+"/move", map[string]any{
		"parent_id": parent.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Merely linking the Contact does NOT count as following or move with birthday edits.
	linkedOnly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Merely linked to Ada",
		"due_date": "2027-05-05",
		"links":    []map[string]string{{"kind": "contact", "target_id": ada.ID}},
	})
	if doc := readContactDoc(t, f, ada.ID); doc.FollowingTaskCount != 1 {
		t.Fatalf("following_task_count = %d, want 1", doc.FollowingTaskCount)
	}

	// Snooze following task to 2027-06-17; scheduled_due_date stays 2027-06-15.
	snoozeHeaders := sameOriginHeaders(f.ti)
	snoozeHeaders["If-Match"] = following.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+following.ID+"/snooze", map[string]any{
		"due_date": "2027-06-17",
	}, f.aliceCookie, snoozeHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	snoozed := decodeIsolation[tasks.TaskResource](t, body)
	if strPtrVal(snoozed.DueDate) != "2027-06-17" || strPtrVal(snoozed.ScheduledDueDate) != "2027-06-15" || snoozed.Follow == nil {
		t.Fatalf("after snooze = %+v", snoozed)
	}

	// Non-birthday Contact edit (rename + phone) preserves snooze, does not bump version, updates TargetTitle on read!
	editHeaders := sameOriginHeaders(f.ti)
	editHeaders["If-Match"] = ada.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, contactsPath+"/"+ada.ID, map[string]any{
		"first_name": "Augusta",
		"details": append(ada.Details, contacts.Detail{
			Kind: "TEL", Line: -1, Label: "mobile", Value: "+1 555 0199",
		}),
	}, f.aliceCookie, editHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	ada = decodeIsolation[contactDocResp](t, body)

	afterNameEdit := getTaskHTTP(t, f, f.aliceCookie, following.ID)
	if strPtrVal(afterNameEdit.DueDate) != "2027-06-17" || afterNameEdit.Version != snoozed.Version ||
		afterNameEdit.Follow == nil || strPtrVal(afterNameEdit.Follow.TargetTitle) != "Augusta Lovelace’s birthday" {
		t.Fatalf("non-birthday edit should preserve snooze and update TargetTitle: got %+v", afterNameEdit)
	}

	// Updating only follow.show_days_before from 7 -> 14 preserves snooze and updates start_date to 2027-06-01!
	leadHeaders := sameOriginHeaders(f.ti)
	leadHeaders["If-Match"] = afterNameEdit.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+following.ID, map[string]any{
		"follow": map[string]any{"kind": "birthday", "contact_id": ada.ID, "show_days_before": 14},
	}, f.aliceCookie, leadHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tweaked := decodeIsolation[tasks.TaskResource](t, body)
	if strPtrVal(tweaked.DueDate) != "2027-06-17" || strPtrVal(tweaked.ScheduledDueDate) != "2027-06-15" ||
		strPtrVal(tweaked.StartDate) != "2027-06-01" {
		t.Fatalf("updating show_days_before = %+v, want due 2027-06-17 sched 2027-06-15 start 2027-06-01", tweaked)
	}

	// Seed task_reminder_pushes so we verify birthday edit clears it.
	if _, err := f.ti.Instance.DB().Writer().ExecContext(t.Context(), `
		INSERT INTO task_reminder_pushes (workspace_id, task_id, due_at, sent_at)
		VALUES (?, ?, '2027-06-17T09:00:00Z', '2027-06-17T09:00:00Z')
	`, f.alice.WorkspaceID, following.ID); err != nil {
		t.Fatalf("seed task_reminder_pushes: %v", err)
	}

	// Open SSE stream before editing Contact's birthday.
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	// Edit Contact's birthday from 1990-06-15 -> 1990-07-20.
	updatedDetails := append([]contacts.Detail(nil), ada.Details...)
	for i := range updatedDetails {
		if updatedDetails[i].Kind == "BDAY" {
			updatedDetails[i].Value = "1990-07-20"
		}
	}
	editHeaders = sameOriginHeaders(f.ti)
	editHeaders["If-Match"] = ada.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, contactsPath+"/"+ada.ID, map[string]any{
		"details": updatedDetails,
	}, f.aliceCookie, editHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	ada = decodeIsolation[contactDocResp](t, body)

	waitForTaskSSE(t, stream, following.ID, "upsert")

	afterBdayEdit := getTaskHTTP(t, f, f.aliceCookie, following.ID)
	if strPtrVal(afterBdayEdit.DueDate) != "2027-07-20" || strPtrVal(afterBdayEdit.ScheduledDueDate) != "2027-07-20" ||
		afterBdayEdit.DueTime != nil || strPtrVal(afterBdayEdit.StartDate) != "2027-07-06" ||
		afterBdayEdit.Version <= tweaked.Version {
		t.Fatalf("birthday edit did not sync following task: %+v", afterBdayEdit)
	}

	// task_reminder_pushes must be cleared.
	var pushCount int
	if err := f.ti.Instance.DB().Reader().QueryRowContext(t.Context(), `
		SELECT COUNT(*) FROM task_reminder_pushes WHERE workspace_id = ? AND task_id = ?
	`, f.alice.WorkspaceID, following.ID).Scan(&pushCount); err != nil {
		t.Fatalf("query task_reminder_pushes: %v", err)
	}
	if pushCount != 0 {
		t.Fatalf("task_reminder_pushes count after birthday move = %d, want 0", pushCount)
	}

	// Merely linked task stays untouched.
	linkedAfter := getTaskHTTP(t, f, f.aliceCookie, linkedOnly.ID)
	if strPtrVal(linkedAfter.DueDate) != "2027-05-05" || linkedAfter.Version != linkedOnly.Version {
		t.Fatalf("birthday edit mutated merely-linked task: %+v", linkedAfter)
	}

	// Editing task's due_date detaches cleanly without modifying the Contact.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = afterBdayEdit.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+following.ID, map[string]any{
		"due_date": "2027-08-01",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detached := decodeIsolation[tasks.TaskResource](t, body)
	if detached.Follow != nil || detached.FollowEventDeleted || detached.HasRecurrence || strPtrVal(detached.DueDate) != "2027-08-01" {
		t.Fatalf("editing due_date should detach cleanly: %+v", detached)
	}
	if len(detached.Links) != 1 || detached.Links[0].TargetID != ada.ID {
		t.Fatalf("detaching should keep contact link: %+v", detached.Links)
	}
	if doc := readContactDoc(t, f, ada.ID); doc.ETag != ada.ETag || doc.FollowingTaskCount != 0 {
		t.Fatalf("editing task touched Contact or count: %+v", doc)
	}

	// Bulk due_date also detaches cleanly (tested on graceTask).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"task_ids": []string{graceTask.ID},
		"action":   "due_date",
		"due_date": "2027-12-20",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	graceAfterBulk := getTaskHTTP(t, f, f.aliceCookie, graceTask.ID)
	if graceAfterBulk.Follow != nil || graceAfterBulk.FollowEventDeleted || strPtrVal(graceAfterBulk.DueDate) != "2027-12-20" {
		t.Fatalf("bulk due_date should detach birthday follow: %+v", graceAfterBulk)
	}
}

// TestTasksFollowBirthdayAnnualRepeatLeapDayAndAutoArchive verifies Story 69:
//   - Feb 29 birthday clamps to Feb 28 in non-leap year 2027, advances to Feb 29
//     in leap year 2028, and clamps back to Feb 28 in non-leap year 2029.
//   - Completion records completion_history, cascades Subtasks, rests in Done
//     until return_date (using show_days_before), and resets Subtasks on return.
//   - Uncomplete/Undo reverts completion history and restores due_date + start_date.
//   - Archive-done and maintenance.auto_archive_tasks skip birthday-following tasks.
//   - Birthday edit while resting in Done updates next due_date and return_date.
func TestTasksFollowBirthdayAnnualRepeatLeapDayAndAutoArchive(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2027, 2, 1, 9, 0, 0, 0, time.UTC)))
	bookPath := groupBook(t, f, "Leap")

	leap := createContactWithBirthdayHTTP(t, f, bookPath, "Leo", "Leapday", "--0229")

	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Plan Leo's leap-day party",
		"follow": map[string]any{
			"kind":             "birthday",
			"contact_id":       leap.ID,
			"show_days_before": 7,
		},
	})
	if strPtrVal(task.DueDate) != "2027-02-28" || strPtrVal(task.StartDate) != "2027-02-21" || !task.HasRecurrence {
		t.Fatalf("initial leap-day task in 2027 = %+v, want due 2027-02-28 start 2027-02-21", task)
	}
	sub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Order cake",
		"parent_id": task.ID,
	})

	// Complete on 2027-02-25 -> cascades subtask, advances to leap year 2028-02-29, return_date = 2028-02-22!
	f.ti.Clock.Set(time.Date(2027, 2, 25, 12, 0, 0, 0, time.UTC))
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	completed := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if strPtrVal(completed.DueDate) != "2028-02-29" || strPtrVal(completed.ScheduledDueDate) != "2028-02-29" ||
		completed.DueTime != nil || strPtrVal(completed.ReturnDate) != "2028-02-22" ||
		completed.StartDate != nil || completed.CompletionCount != 1 ||
		len(completed.CascadedSubtaskIDs) != 1 || completed.CascadedSubtaskIDs[0] != sub.ID {
		t.Fatalf("completed leap-day task = %+v", completed)
	}

	// Uncomplete (Undo) on 2027-02-25 -> reverts history, restores due_date=2027-02-28 AND start_date=2027-02-21!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/uncomplete", map[string]any{
		"restore_subtask_ids": completed.CascadedSubtaskIDs,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	uncompleted := decodeIsolation[tasks.TaskResource](t, body)
	if strPtrVal(uncompleted.DueDate) != "2027-02-28" || strPtrVal(uncompleted.ScheduledDueDate) != "2027-02-28" ||
		strPtrVal(uncompleted.StartDate) != "2027-02-21" || uncompleted.ReturnDate != nil || uncompleted.CompletionCount != 0 {
		t.Fatalf("uncompleted leap-day task = %+v", uncompleted)
	}

	// Complete again on 2027-02-25 -> rests in Done waiting for 2028-02-22.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	completed = decodeIsolation[tasks.CompleteTaskResource](t, body)

	// Also create a birthday-following task directly in Done (completed_at set,
	// return_date NULL) so archive-done and maintenance.auto_archive_tasks
	// genuinely exercise the follow_kind <> 'birthday' SQL guard too.
	doneDirectTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Birthday task created in Done",
		"column_id": completed.ColumnID,
		"follow": map[string]any{
			"kind":       "birthday",
			"contact_id": leap.ID,
		},
	})
	if doneDirectTask.CompletedAt == nil || doneDirectTask.ReturnDate != nil {
		t.Fatalf("expected direct-in-Done task to have completed_at set and return_date nil: %+v", doneDirectTask)
	}

	// Advance 30 days (past default 2-week auto-archive window): neither archive-done nor auto_archive_tasks archives either task!
	f.ti.Clock.Set(time.Date(2027, 3, 27, 12, 0, 0, 0, time.UTC))
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	f.adminCookie = loginAccount(t, f.ti, "admin", isolationPassword)

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/columns/"+completed.ColumnID+"/archive-done", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	archRes := decodeIsolation[tasks.ArchiveDoneResult](t, body)
	if archRes.ArchivedCount != 0 {
		t.Fatalf("archive-done archived birthday-following task: %+v", archRes)
	}

	// Wait on Admin SSE EventJobUpdated (no wall-clock deadline).
	adminStreamCtx, cancelAdminStream := context.WithCancel(t.Context())
	defer cancelAdminStream()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminStreamCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	job, err := f.ti.Instance.Jobs().Enqueue(t.Context(), jobs.EnqueueInput{
		Kind: jobs.KindAutoArchiveTasks,
		Pool: jobs.PoolMaintenance,
	})
	if err != nil {
		t.Fatalf("enqueue auto-archive job: %v", err)
	}
	for {
		ev, err := readAdminSSEEvent(adminReader)
		if err != nil {
			t.Fatalf("read admin SSE waiting for auto-archive job %s: %v", job.ID, err)
		}
		if ev.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			continue
		}
		if payload.Job.ID != job.ID {
			continue
		}
		if payload.Job.Status == "succeeded" {
			break
		}
		if payload.Job.Status == "failed" || payload.Job.Status == "cancelled" {
			t.Fatalf("auto-archive job %s ended unexpectedly: %+v", job.ID, payload.Job)
		}
	}
	stillInDone := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if stillInDone.ArchivedAt != nil || stillInDone.CompletedAt == nil || strPtrVal(stillInDone.ReturnDate) != "2028-02-22" {
		t.Fatalf("auto-archive should skip resting birthday-following task: %+v", stillInDone)
	}
	directStillInDone := getTaskHTTP(t, f, f.aliceCookie, doneDirectTask.ID)
	if directStillInDone.ArchivedAt != nil || directStillInDone.CompletedAt == nil {
		t.Fatalf("auto-archive should skip return_date-NULL birthday-following task: %+v", directStillInDone)
	}

	// While resting in Done, edit Contact birthday to --0410 -> updates due_date=2027-04-10, return_date=2027-04-03!
	bdayDetail := leap.Details[0]
	bdayDetail.Value = "--0410"
	editHeaders := sameOriginHeaders(f.ti)
	editHeaders["If-Match"] = leap.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, contactsPath+"/"+leap.ID, map[string]any{
		"details": []contacts.Detail{bdayDetail},
	}, f.aliceCookie, editHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	leap = decodeIsolation[contactDocResp](t, body)

	restingEdited := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if strPtrVal(restingEdited.DueDate) != "2027-04-10" || strPtrVal(restingEdited.ReturnDate) != "2027-04-03" {
		t.Fatalf("resting task after birthday change = %+v, want due 2027-04-10 return 2027-04-03", restingEdited)
	}

	// Change birthday back to --0229 -> updates due_date=2028-02-29, return_date=2028-02-22!
	bdayDetail = leap.Details[0]
	bdayDetail.Value = "--0229"
	editHeaders = sameOriginHeaders(f.ti)
	editHeaders["If-Match"] = leap.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, contactsPath+"/"+leap.ID, map[string]any{
		"details": []contacts.Detail{bdayDetail},
	}, f.aliceCookie, editHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	restingRestored := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if strPtrVal(restingRestored.DueDate) != "2028-02-29" || strPtrVal(restingRestored.ReturnDate) != "2028-02-22" {
		t.Fatalf("resting task after restoring Feb 29 = %+v, want due 2028-02-29 return 2028-02-22", restingRestored)
	}

	// Advance clock to 2028-02-22 (return_date) -> task AND its subtask return open!
	f.ti.Clock.Set(time.Date(2028, 2, 22, 9, 0, 0, 0, time.UTC))
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)

	returned := getTaskHTTP(t, f, f.aliceCookie, task.ID)
	if returned.CompletedAt != nil || returned.ReturnDate != nil || strPtrVal(returned.DueDate) != "2028-02-29" {
		t.Fatalf("returned leap-day task = %+v, want open due 2028-02-29", returned)
	}
	if len(returned.Subtasks) != 1 || returned.Subtasks[0].CompletedAt != nil {
		t.Fatalf("subtask should project open on return: %+v", returned.Subtasks)
	}

	// Complete on 2028-02-29 -> advances to non-leap 2029-02-28, completion_count = 2!
	f.ti.Clock.Set(time.Date(2028, 2, 29, 10, 0, 0, 0, time.UTC))
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	completed2 := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if strPtrVal(completed2.DueDate) != "2029-02-28" || strPtrVal(completed2.ReturnDate) != "2029-02-21" || completed2.CompletionCount != 2 {
		t.Fatalf("second leap-day completion = %+v, want due 2029-02-28 return 2029-02-21 count 2", completed2)
	}
}

// TestTasksFollowBirthdayLocalCardDAVAndProviderSync verifies the shared
// Contact storage write/delete hook across EVERY contact write/delete surface:
//   - Local HTTP edits (birthday removal), default delete, keep vs delete
//     following_tasks_action, bulk delete, and whole Address Book delete.
//   - Embedded CardDAV PUT (edit/remove birthday) and DELETE.
//   - CardDAV provider sync (pull birthday change, birthday removal, contact
//     deletion, and sync disconnect keep_copies=false vs true).
//   - Google Contacts provider mirror write/delete path (OriginProviderMirror).
func TestTasksFollowBirthdayLocalCardDAVAndProviderSync(t *testing.T) {
	t.Parallel()

	// 1. Local HTTP: birthday removal, default delete, keep/delete actions, bulk delete, whole address-book delete.
	t.Run("local_delete_modes_and_birthday_removal", func(t *testing.T) {
		t.Parallel()
		f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
		bookPath := groupBook(t, f, "Local Friends")

		// A: Remove BDAY locally -> detaches, keeps due_date, sets follow_event_deleted=true, emits SSE, clearable via keep-after-event-deleted!
		cRemoveBday := createContactWithBirthdayHTTP(t, f, bookPath, "Nora", "NoBday", "1992-07-04")
		tRemoveBday := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Nora gift",
			"follow": map[string]any{"kind": "birthday", "contact_id": cRemoveBday.ID, "show_days_before": 3},
		})

		baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

		clearBday := cRemoveBday.Details[0]
		clearBday.Value = ""
		editHeaders := sameOriginHeaders(f.ti)
		editHeaders["If-Match"] = cRemoveBday.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, contactsPath+"/"+cRemoveBday.ID, map[string]any{
			"details": []contacts.Detail{clearBday},
		}, f.aliceCookie, editHeaders)
		assertAccountStatus(t, resp, body, http.StatusOK, "")

		waitForTaskSSE(t, stream, tRemoveBday.ID, "upsert")

		flagged := getTaskHTTP(t, f, f.aliceCookie, tRemoveBday.ID)
		if !flagged.FollowEventDeleted || flagged.Follow != nil || strPtrVal(flagged.DueDate) != "2027-07-04" {
			t.Fatalf("after removing BDAY = %+v, want follow_event_deleted=true due 2027-07-04", flagged)
		}

		// Clear via POST /keep-after-event-deleted with If-Match + Idempotency-Key.
		keepHeaders := sameOriginHeaders(f.ti)
		keepHeaders["If-Match"] = flagged.ETag
		keepHeaders["Idempotency-Key"] = "22222222-2222-4222-8222-222222222222"
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+tRemoveBday.ID+"/keep-after-event-deleted", nil, f.aliceCookie, keepHeaders)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		kept := decodeIsolation[tasks.TaskResource](t, body)
		if kept.FollowEventDeleted || kept.Follow != nil || strPtrVal(kept.DueDate) != "2027-07-04" {
			t.Fatalf("after keep-after-event-deleted = %+v", kept)
		}

		// B: Default DELETE /api/v1/contacts/{id} (no following_tasks_action) -> detaches, sets follow_event_deleted=true, emits SSE!
		cDefaultDel := createContactWithBirthdayHTTP(t, f, bookPath, "Sam", "DefaultDel", "1991-08-10")
		tDefaultDel := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Sam gift",
			"follow": map[string]any{"kind": "birthday", "contact_id": cDefaultDel.ID},
		})
		delHeaders := sameOriginHeaders(f.ti)
		delHeaders["If-Match"] = cDefaultDel.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+cDefaultDel.ID, nil, f.aliceCookie, delHeaders)
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
		waitForTaskSSE(t, stream, tDefaultDel.ID, "upsert")
		if got := getTaskHTTP(t, f, f.aliceCookie, tDefaultDel.ID); !got.FollowEventDeleted || got.Follow != nil || strPtrVal(got.DueDate) != "2027-08-10" {
			t.Fatalf("after default local delete = %+v, want follow_event_deleted=true due 2027-08-10", got)
		}

		// C: DELETE with following_tasks_action=keep -> detaches cleanly without follow_event_deleted.
		cKeep := createContactWithBirthdayHTTP(t, f, bookPath, "Kim", "KeepTask", "1991-09-12")
		tKeep := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Kim gift",
			"follow": map[string]any{"kind": "birthday", "contact_id": cKeep.ID},
		})
		delHeaders = sameOriginHeaders(f.ti)
		delHeaders["If-Match"] = cKeep.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+cKeep.ID+"?following_tasks_action=keep", nil, f.aliceCookie, delHeaders)
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
		if got := getTaskHTTP(t, f, f.aliceCookie, tKeep.ID); got.FollowEventDeleted || got.Follow != nil || got.DeletedAt != nil || strPtrVal(got.DueDate) != "2027-09-12" {
			t.Fatalf("after local delete keep = %+v, want active detached task due 2027-09-12 without follow_event_deleted", got)
		}

		// D: DELETE with following_tasks_action=delete -> trashes following task + subtask, keeps merely-linked task active!
		cDel := createContactWithBirthdayHTTP(t, f, bookPath, "Dan", "DeleteTasks", "1991-10-14")
		tDel := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Dan gift",
			"follow": map[string]any{"kind": "birthday", "contact_id": cDel.ID},
		})
		tDelSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":     "Wrap gift",
			"parent_id": tDel.ID,
		})
		tLinkedOnly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title": "Just linked to Dan",
			"links": []map[string]string{{"kind": "contact", "target_id": cDel.ID}},
		})
		delHeaders = sameOriginHeaders(f.ti)
		delHeaders["If-Match"] = cDel.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+cDel.ID+"?following_tasks_action=delete", nil, f.aliceCookie, delHeaders)
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
		for _, tid := range []string{tDel.ID, tDelSub.ID} {
			got := getTaskHTTP(t, f, f.aliceCookie, tid)
			if got.DeletedAt == nil || got.Follow != nil || got.FollowEventDeleted {
				t.Fatalf("task %s after local delete=delete should be in Trash and detached: %+v", tid, got)
			}
		}
		if got := getTaskHTTP(t, f, f.aliceCookie, tLinkedOnly.ID); got.DeletedAt != nil || len(got.Links) != 1 || got.Links[0].Status != tasks.LinkStatusDeleted {
			t.Fatalf("merely-linked task should survive delete=delete with deleted link: %+v", got)
		}

		// E: Bulk Contact delete -> detaches with follow_event_deleted=true.
		cBulk := createContactWithBirthdayHTTP(t, f, bookPath, "Bea", "BulkDel", "1993-11-05")
		tBulk := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Bea gift",
			"follow": map[string]any{"kind": "birthday", "contact_id": cBulk.ID},
		})
		resp, body = doJSONReq(t, f.ti, http.MethodPost, bookPath+"/contacts/bulk", map[string]any{
			"action":   "delete",
			"contacts": []map[string]string{{"id": cBulk.ID, "if_match": cBulk.ETag}},
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		if got := getTaskHTTP(t, f, f.aliceCookie, tBulk.ID); !got.FollowEventDeleted || got.Follow != nil || strPtrVal(got.DueDate) != "2027-11-05" {
			t.Fatalf("after bulk contact delete = %+v, want follow_event_deleted=true due 2027-11-05", got)
		}

		// F: Whole local Address Book delete -> detaches with follow_event_deleted=true + SSE.
		cBookDel := createContactWithBirthdayHTTP(t, f, bookPath, "Zoe", "BookDel", "1994-12-01")
		tBookDel := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Zoe gift",
			"follow": map[string]any{"kind": "birthday", "contact_id": cBookDel.ID},
		})
		resp, body = doJSONReq(t, f.ti, http.MethodDelete, bookPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
		waitForTaskSSE(t, stream, tBookDel.ID, "upsert")
		if got := getTaskHTTP(t, f, f.aliceCookie, tBookDel.ID); !got.FollowEventDeleted || got.Follow != nil || strPtrVal(got.DueDate) != "2027-12-01" {
			t.Fatalf("after whole address-book delete = %+v, want follow_event_deleted=true due 2027-12-01", got)
		}
	})

	// 2. Embedded CardDAV: PUT birthday update, PUT birthday removal, and DELETE contact.
	t.Run("embedded_carddav", func(t *testing.T) {
		t.Parallel()
		f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
		dav := newDAVFixtureClientFor(t, f, f.aliceCookie, "read_write")
		contactsHome := strings.Replace(dav.home, "calendars/", "contacts/", 1)

		resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{"name": "DAV Book"}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusCreated, "")
		book := decodeIsolation[struct {
			ID   string `json:"id"`
			Slug string `json:"slug"`
		}](t, body)

		c := createContactWithBirthdayHTTP(t, f, addressBooksPath+"/"+book.ID, "Clara", "DAV", "1988-06-10")
		tFollow := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Clara birthday",
			"follow": map[string]any{"kind": "birthday", "contact_id": c.ID, "show_days_before": 3},
		})
		if strPtrVal(tFollow.DueDate) != "2027-06-10" || strPtrVal(tFollow.StartDate) != "2027-06-07" {
			t.Fatalf("initial DAV task = %+v", tFollow)
		}

		// Fetch canonical vCard to keep its UID for CardDAV PUT.
		rawCard, cardETag := rawContactVCard(t, f, c.ID)
		cardPath := contactsHome + book.Slug + "/" + c.ID + ".vcf"

		// CardDAV PUT changing birthday to yearless --06-25.
		baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

		updatedCard := strings.Replace(rawCard, "1988-06-10", "--06-25", 1)
		if updatedCard == rawCard {
			updatedCard = strings.Replace(rawCard, "19880610", "--0625", 1)
		}
		putResp := cardDAVPut(t, dav, cardPath, updatedCard, cardETag, http.StatusNoContent)
		waitForTaskSSE(t, stream, tFollow.ID, "upsert")

		afterDAVPut := getTaskHTTP(t, f, f.aliceCookie, tFollow.ID)
		if strPtrVal(afterDAVPut.DueDate) != "2027-06-25" || strPtrVal(afterDAVPut.StartDate) != "2027-06-22" {
			t.Fatalf("after CardDAV PUT birthday update = %+v, want due 2027-06-25 start 2027-06-22", afterDAVPut)
		}

		// CardDAV DELETE -> detaches with follow_event_deleted=true, keeps 2027-06-25, emits SSE!
		dav.call(t, http.MethodDelete, cardPath, "", map[string]string{"If-Match": putResp.Header.Get("ETag")}, http.StatusNoContent)
		waitForTaskSSE(t, stream, tFollow.ID, "upsert")

		afterDAVDel := getTaskHTTP(t, f, f.aliceCookie, tFollow.ID)
		if !afterDAVDel.FollowEventDeleted || afterDAVDel.Follow != nil || strPtrVal(afterDAVDel.DueDate) != "2027-06-25" {
			t.Fatalf("after CardDAV DELETE = %+v, want follow_event_deleted=true due 2027-06-25", afterDAVDel)
		}
	})

	// 3. CardDAV provider sync (birthday update, birthday removal, contact delete, disconnect keep_copies=false vs true).
	t.Run("provider_carddav_sync_and_disconnect", func(t *testing.T) {
		t.Parallel()
		base := newDAVConnectFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
		provider := base.provider
		provider.addBook("people", "People")
		provider.put("people", "anchor.vcf", providerCard(daveUID, "Anchor Dave", "BDAY:1980-01-10\r\n"))
		provider.put("people", "ada.vcf", providerCard(adaUID, "Ada Provider", "BDAY:1990-06-15\r\n"))
		provider.put("people", "bob.vcf", providerCard(bobUID, "Bob Provider", "BDAY:1985-08-20\r\n"))
		provider.put("people", "carol.vcf", providerCard(carolUID, "Carol Provider", "BDAY:1992-09-10\r\n"))

		acct := base.account(davProviderPassword)
		found := base.discoverAll(t, acct)
		awaitSyncJob(t, base.isolationFixture, base.connectAll(t, acct, found), "succeeded")

		peopleCol := base.collection(t, "People")
		byName := contactsByName(t, base, peopleCol.AddressBookID)
		ada := byName["Ada Provider"]
		bob := byName["Bob Provider"]
		carol := byName["Carol Provider"]
		if ada.ID == "" || bob.ID == "" || carol.ID == "" {
			t.Fatalf("missing synced contacts: %+v", byName)
		}

		tAda := createTaskHTTP(t, base.isolationFixture, base.aliceCookie, map[string]any{
			"title":  "Ada synced gift",
			"follow": map[string]any{"kind": "birthday", "contact_id": ada.ID, "show_days_before": 7},
		})
		tBob := createTaskHTTP(t, base.isolationFixture, base.aliceCookie, map[string]any{
			"title":  "Bob synced gift",
			"follow": map[string]any{"kind": "birthday", "contact_id": bob.ID, "show_days_before": 3},
		})
		tCarol := createTaskHTTP(t, base.isolationFixture, base.aliceCookie, map[string]any{
			"title":  "Carol synced gift",
			"follow": map[string]any{"kind": "birthday", "contact_id": carol.ID, "show_days_before": 2},
		})
		if strPtrVal(tAda.DueDate) != "2027-06-15" || strPtrVal(tBob.DueDate) != "2027-08-20" || strPtrVal(tCarol.DueDate) != "2027-09-10" {
			t.Fatalf("initial synced tasks = (%v, %v, %v)", tAda.DueDate, tBob.DueDate, tCarol.DueDate)
		}

		// Provider updates Ada's birthday -> 06-28, removes Bob's birthday, deletes Carol!
		provider.put("people", "ada.vcf", providerCard(adaUID, "Ada Provider", "BDAY:1990-06-28\r\n"))
		provider.put("people", "bob.vcf", providerCard(bobUID, "Bob Provider"))
		provider.remove("people", "carol.vcf")
		base.syncNow(t, "succeeded")

		if got := getTaskHTTP(t, base.isolationFixture, base.aliceCookie, tAda.ID); strPtrVal(got.DueDate) != "2027-06-28" || strPtrVal(got.StartDate) != "2027-06-21" || got.FollowEventDeleted {
			t.Fatalf("after provider CardDAV birthday update = %+v, want due 2027-06-28 start 2027-06-21", got)
		}
		if got := getTaskHTTP(t, base.isolationFixture, base.aliceCookie, tBob.ID); !got.FollowEventDeleted || got.Follow != nil || strPtrVal(got.DueDate) != "2027-08-20" {
			t.Fatalf("after provider CardDAV birthday removal = %+v, want follow_event_deleted=true due 2027-08-20", got)
		}
		if got := getTaskHTTP(t, base.isolationFixture, base.aliceCookie, tCarol.ID); !got.FollowEventDeleted || got.Follow != nil || strPtrVal(got.DueDate) != "2027-09-10" {
			t.Fatalf("after provider CardDAV contact delete = %+v, want follow_event_deleted=true due 2027-09-10", got)
		}

		// Disconnect sync connection with keep_copies=false -> whole synced address book deleted -> Ada's task detached with follow_event_deleted=true + SSE!
		baseSeq := latestWorkspaceChange(t, base.ti, base.alice.WorkspaceID)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		stream := openWorkspaceStream(t, ctx, base.ti, base.aliceCookie, nil, baseSeq)

		connID := base.connection(t).ID
		resp, body := base.post(t, connectionsPath+"/"+connID+"/disconnect", map[string]any{
			"expected_events":   0,
			"expected_contacts": 3,
			"keep_copies":       false,
		})
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
		waitForTaskSSE(t, stream, tAda.ID, "upsert")

		if got := getTaskHTTP(t, base.isolationFixture, base.aliceCookie, tAda.ID); !got.FollowEventDeleted || got.Follow != nil || strPtrVal(got.DueDate) != "2027-06-28" {
			t.Fatalf("after synced address book disconnect(keep_copies=false) = %+v, want follow_event_deleted=true due 2027-06-28", got)
		}

		// Reconnect and verify disconnect(keep_copies=true) preserves following!
		found2 := base.discoverAll(t, acct)
		awaitSyncJob(t, base.isolationFixture, base.connectAll(t, acct, found2), "succeeded")
		peopleCol2 := base.collection(t, "People")
		ada2 := contactsByName(t, base, peopleCol2.AddressBookID)["Ada Provider"]
		tKeepCopy := createTaskHTTP(t, base.isolationFixture, base.aliceCookie, map[string]any{
			"title":  "Keep local copy birthday",
			"follow": map[string]any{"kind": "birthday", "contact_id": ada2.ID},
		})
		connID2 := base.connection(t).ID
		resp, body = base.post(t, connectionsPath+"/"+connID2+"/disconnect", map[string]any{
			"expected_events":   0,
			"expected_contacts": 3,
			"keep_copies":       true,
		})
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")

		if got := getTaskHTTP(t, base.isolationFixture, base.aliceCookie, tKeepCopy.ID); got.FollowEventDeleted || got.Follow == nil || strPtrVal(got.Follow.ContactID) != ada2.ID {
			t.Fatalf("disconnect(keep_copies=true) should preserve following: %+v", got)
		}
	})

	// 4. Google Contacts provider mirror boundary (OriginProviderMirror replace + delete).
	t.Run("provider_google_contacts_mirror", func(t *testing.T) {
		t.Parallel()
		f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
		bookPath := groupBook(t, f, "Google Mirror")
		bookID := strings.TrimPrefix(bookPath, addressBooksPath+"/")

		var mirrorContact sqlcgen.Contact
		if err := f.ti.Instance.DB().WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			mirrorContact, err = f.ti.Instance.Contacts().InsertContactTx(
				ctx, q, contacts.OriginProviderMirror(),
				f.alice.WorkspaceID, bookID, "cnt_01950000000070008000000000000001", "google-c1001", "",
				providerCard("google-c1001", "Google Ada", "BDAY:1990-06-15\r\nX-OUTPOST-GOOGLE-RESOURCE:people/c1001\r\n"),
			)
			return err
		}); err != nil {
			t.Fatalf("insert mirrored Google contact: %v", err)
		}

		tGoogle := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":  "Google Ada birthday",
			"follow": map[string]any{"kind": "birthday", "contact_id": mirrorContact.ID, "show_days_before": 5},
		})
		if strPtrVal(tGoogle.DueDate) != "2027-06-15" || strPtrVal(tGoogle.StartDate) != "2027-06-10" {
			t.Fatalf("initial Google mirror task = %+v", tGoogle)
		}

		// Google pull updates birthday to yearless --07-12.
		if err := f.ti.Instance.DB().WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			mirrorContact, err = f.ti.Instance.Contacts().ReplaceContactTx(
				ctx, q, contacts.OriginProviderMirror(), mirrorContact,
				providerCard("google-c1001", "Google Ada", "BDAY:--07-12\r\nX-OUTPOST-GOOGLE-RESOURCE:people/c1001\r\n"),
			)
			return err
		}); err != nil {
			t.Fatalf("replace mirrored Google contact: %v", err)
		}
		if got := getTaskHTTP(t, f, f.aliceCookie, tGoogle.ID); strPtrVal(got.DueDate) != "2027-07-12" || strPtrVal(got.StartDate) != "2027-07-07" || got.FollowEventDeleted {
			t.Fatalf("after Google mirror birthday update = %+v, want due 2027-07-12 start 2027-07-07", got)
		}

		// Google pull deletes contact -> detaches cleanly with follow_event_deleted=true, keeping 2027-07-12.
		if err := f.ti.Instance.DB().WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			return f.ti.Instance.Contacts().DeleteContactByIDTx(ctx, q, contacts.OriginProviderMirror(), f.alice.WorkspaceID, mirrorContact.ID)
		}); err != nil {
			t.Fatalf("delete mirrored Google contact: %v", err)
		}
		if got := getTaskHTTP(t, f, f.aliceCookie, tGoogle.ID); !got.FollowEventDeleted || got.Follow != nil || strPtrVal(got.DueDate) != "2027-07-12" {
			t.Fatalf("after Google mirror contact delete = %+v, want follow_event_deleted=true due 2027-07-12", got)
		}
	})
}

// TestTasksFollowBirthdayCriticRegressionCases verifies edge cases caught during
// critic review:
//   - Unarchiving or restoring a birthday-following task reconciles against the
//     live Contact (detaching + flagging follow_event_deleted if deleted/removed,
//     or syncing to the updated birthday if moved while inactive).
//   - Merging Contacts rebinds tasks following a duplicate Contact onto the
//     surviving Contact (absorbing its birthday and linking survivor) instead of
//     falsely marking them deleted.
//   - Tasks search reports has_recurrence = true for birthday-following tasks.
func TestTasksFollowBirthdayCriticRegressionCases(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))
	bookPath := groupBook(t, f, "Critic Regressions")

	// 1. Archived task whose Contact is deleted while archived -> detached + flagged on unarchive.
	cDeletedWhileArchived := createContactWithBirthdayHTTP(t, f, bookPath, "Arch", "Deleted", "1990-06-10")
	tArchDel := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":  "Archived then contact deleted",
		"follow": map[string]any{"kind": "birthday", "contact_id": cDeletedWhileArchived.ID, "show_days_before": 3},
	})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+tArchDel.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	delHeaders := sameOriginHeaders(f.ti)
	delHeaders["If-Match"] = cDeletedWhileArchived.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+cDeletedWhileArchived.ID, nil, f.aliceCookie, delHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+tArchDel.ID+"/unarchive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	unarchivedDel := decodeIsolation[tasks.TaskResource](t, body)
	if !unarchivedDel.FollowEventDeleted || unarchivedDel.Follow != nil || unarchivedDel.HasRecurrence || strPtrVal(unarchivedDel.DueDate) != "2027-06-10" {
		t.Fatalf("unarchived task after contact delete = %+v, want follow_event_deleted=true detached due 2027-06-10", unarchivedDel)
	}

	// 2. Trashed task whose Contact's birthday moves while trashed -> synced on restore!
	cMovedWhileTrashed := createContactWithBirthdayHTTP(t, f, bookPath, "Trash", "Moved", "1990-06-12")
	tTrashMove := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":  "Trashed then birthday moved",
		"follow": map[string]any{"kind": "birthday", "contact_id": cMovedWhileTrashed.ID, "show_days_before": 5},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+tTrashMove.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	movedBday := cMovedWhileTrashed.Details[0]
	movedBday.Value = "1990-08-25"
	editHeaders := sameOriginHeaders(f.ti)
	editHeaders["If-Match"] = cMovedWhileTrashed.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, contactsPath+"/"+cMovedWhileTrashed.ID, map[string]any{
		"details": []contacts.Detail{movedBday},
	}, f.aliceCookie, editHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+tTrashMove.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	restoredMoved := decodeIsolation[tasks.TaskResource](t, body)
	if restoredMoved.FollowEventDeleted || restoredMoved.Follow == nil || strPtrVal(restoredMoved.DueDate) != "2027-08-25" || strPtrVal(restoredMoved.StartDate) != "2027-08-20" {
		t.Fatalf("restored task after birthday move = %+v, want active follow due 2027-08-25 start 2027-08-20", restoredMoved)
	}

	// 3. Merging duplicate Contact into survivor rebinds following task to survivor instead of flagging deleted!
	survivor := createContactWithBirthdayHTTP(t, f, bookPath, "Maya", "Survivor", "")
	duplicate := createContactWithBirthdayHTTP(t, f, bookPath, "Maya", "Duplicate", "1995-09-18")
	tMerged := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":  "Celebrate Maya's birthday",
		"follow": map[string]any{"kind": "birthday", "contact_id": duplicate.ID, "show_days_before": 7},
	})
	if strPtrVal(tMerged.DueDate) != "2027-09-18" {
		t.Fatalf("pre-merge task = %+v", tMerged)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, bookPath+contactMergeSuffix, map[string]any{
		"survivor_id": survivor.ID,
		"confirmed":   true,
		"contacts": []map[string]string{
			{"id": survivor.ID, "if_match": survivor.ETag},
			{"id": duplicate.ID, "if_match": duplicate.ETag},
		},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	afterMerge := getTaskHTTP(t, f, f.aliceCookie, tMerged.ID)
	if afterMerge.FollowEventDeleted || afterMerge.Follow == nil ||
		strPtrVal(afterMerge.Follow.ContactID) != survivor.ID ||
		strPtrVal(afterMerge.DueDate) != "2027-09-18" ||
		strPtrVal(afterMerge.StartDate) != "2027-09-11" {
		t.Fatalf("task after merging duplicate into survivor = %+v, want rebound to %s due 2027-09-18", afterMerge, survivor.ID)
	}
	hasSurvivorLink := false
	for _, l := range afterMerge.Links {
		if l.Kind == tasks.LinkKindContact && l.TargetID == survivor.ID && l.Status == tasks.LinkStatusLive {
			hasSurvivorLink = true
			break
		}
	}
	if !hasSurvivorLink {
		t.Fatalf("expected live link to surviving Contact %s after merge, got %+v", survivor.ID, afterMerge.Links)
	}
	if doc := readContactDoc(t, f, survivor.ID); doc.FollowingTaskCount != 1 {
		t.Fatalf("survivor following_task_count = %d, want 1", doc.FollowingTaskCount)
	}

	// 4. Tasks search reports has_recurrence = true for birthday-following tasks.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/search?q=Celebrate", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	searchRes := decodeIsolation[tasks.TaskSearchResults](t, body)
	if len(searchRes.Items) != 1 || searchRes.Items[0].ID != tMerged.ID || !searchRes.Items[0].HasRecurrence {
		t.Fatalf("search result for birthday-following task = %+v, want has_recurrence=true", searchRes.Items)
	}
}
