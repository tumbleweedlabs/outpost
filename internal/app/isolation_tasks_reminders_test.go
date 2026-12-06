package app_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

func TestTaskRemindersWorkspaceIsolation(t *testing.T) {
	t.Parallel()

	startTime := time.Date(2027, 7, 1, 10, 0, 0, 0, time.UTC)
	f := newIsolationFixture(t, testutil.WithStartTime(startTime))
	setTaskReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "UTC", "at_time", "none", "09:00")

	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Alice Private Secret Reminder",
		"due_date": "2027-07-01",
		"due_time": "10:00",
	})

	remindersURL := tasksAPIPath + "/reminders?from=2027-07-01T09:45:00Z&through=2027-07-01T10:05:00Z&timezone=UTC"

	// 1. GET /api/v1/tasks/reminders requires authentication and scopes strictly to the caller's Workspace.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, remindersURL, nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	for _, foreign := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, remindersURL, nil, foreign, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		page := decodeIsolation[pagination.Page[tasks.TaskReminderItem]](t, body)
		if len(page.Items) != 0 {
			t.Fatalf("foreign Workspace received Alice's task reminders: %+v", page.Items)
		}
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, remindersURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	alicePage := decodeIsolation[pagination.Page[tasks.TaskReminderItem]](t, body)
	if len(alicePage.Items) != 1 || alicePage.Items[0].TaskID != aliceTask.ID {
		t.Fatalf("expected Alice's own due task reminder, got %+v", alicePage.Items)
	}

	// 2. GET /api/v1/push/notifications/{id}?type=task_reminder enforces Workspace isolation and type matching.
	detailURL := pushNotificationsPath + "/" + aliceTask.ID + "?type=task_reminder"
	resp, body = doJSONReq(t, f.ti, http.MethodGet, detailURL, nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	for _, foreign := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, detailURL, nil, foreign, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	// Type mismatch returns 404 even for the owning Workspace.
	for _, wrongType := range []string{"mail", "calendar_reminder"} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+aliceTask.ID+"?type="+wrongType, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, detailURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail.Type != webpush.EventTypeTaskReminder || detail.ID != aliceTask.ID || detail.URL != "/tasks/"+aliceTask.Ref {
		t.Fatalf("unexpected task push detail for owner: %+v", detail)
	}
}
