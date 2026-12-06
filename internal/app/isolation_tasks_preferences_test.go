package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

// PATCH /api/v1/me/preferences is already registered in isolation_notes_test.go;
// this file verifies cross-Workspace isolation for Tasks preference Column ID
// references, along with the full Tasks and two-level Calendar preferences
// HTTP contract and legacy calendar_birthdays_hidden migration.
func TestTasksPreferencesFloatSourceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceCols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	if len(aliceCols) < 2 {
		t.Fatalf("expected Alice to have default task columns, got %d", len(aliceCols))
	}

	const path = "/api/v1/me/preferences"
	for name, cookie := range map[string]*http.Cookie{
		"other user": f.bobCookie,
		"admin":      f.adminCookie,
	} {
		t.Run(name, func(t *testing.T) {
			for _, foreignCol := range aliceCols[:2] {
				resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
					"tasks_float_source": foreignCol.ID,
				}, cookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
			}

			checkResp, checkBody := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
			assertAccountStatus(t, checkResp, checkBody, http.StatusOK, "")
			prefs := decodeIsolation[settings.Preferences](t, checkBody)
			if prefs.TasksFloatSource != "today" {
				t.Fatalf("%s persisted foreign Column ID: %q", name, prefs.TasksFloatSource)
			}
		})
	}

	// Alice can save her own Workspace Column ID.
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"tasks_float_source": aliceCols[1].ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	alicePrefs := decodeIsolation[settings.Preferences](t, body)
	if alicePrefs.TasksFloatSource != aliceCols[1].ID {
		t.Fatalf("Alice TasksFloatSource = %q, want %q", alicePrefs.TasksFloatSource, aliceCols[1].ID)
	}
}

func TestTasksAndTwoLevelCalendarPreferencesHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const path = "/api/v1/me/preferences"

	getPrefs := func(cookie *http.Cookie) (settings.Preferences, map[string]any) {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var raw map[string]any
		if err := json.Unmarshal(body, &raw); err != nil {
			t.Fatalf("unmarshal raw prefs: %v", err)
		}
		return decodeIsolation[settings.Preferences](t, body), raw
	}

	assertDefaults := func(t *testing.T, prefs settings.Preferences, raw map[string]any) {
		t.Helper()
		if _, hasLegacy := raw["calendar_birthdays_hidden"]; hasLegacy {
			t.Errorf("response unexpectedly included legacy calendar_birthdays_hidden")
		}
		if !prefs.CalendarBirthdaysEnabled || !prefs.CalendarBirthdaysVisible {
			t.Errorf("Birthdays = (%v, %v), want (true, true)", prefs.CalendarBirthdaysEnabled, prefs.CalendarBirthdaysVisible)
		}
		if !prefs.CalendarTasksEnabled || !prefs.CalendarTasksVisible {
			t.Errorf("Tasks calendar = (%v, %v), want (true, true)", prefs.CalendarTasksEnabled, prefs.CalendarTasksVisible)
		}
		if prefs.TasksAutoArchive != "2w" {
			t.Errorf("TasksAutoArchive = %q, want 2w", prefs.TasksAutoArchive)
		}
		if prefs.TasksDefaultTimedReminder != "at_time" {
			t.Errorf("TasksDefaultTimedReminder = %q, want at_time", prefs.TasksDefaultTimedReminder)
		}
		if prefs.TasksDefaultDateReminder != "none" {
			t.Errorf("TasksDefaultDateReminder = %q, want none", prefs.TasksDefaultDateReminder)
		}
		if prefs.TasksDateReminderTime != "09:00" {
			t.Errorf("TasksDateReminderTime = %q, want 09:00", prefs.TasksDateReminderTime)
		}
		if !prefs.TasksFloatShown {
			t.Errorf("TasksFloatShown = false, want true")
		}
		if prefs.TasksFloatSource != "today" {
			t.Errorf("TasksFloatSource = %q, want today", prefs.TasksFloatSource)
		}
		if prefs.TasksDesktopNotifications {
			t.Errorf("TasksDesktopNotifications = true, want false")
		}
		if prefs.TasksBadgeMode != "count" {
			t.Errorf("TasksBadgeMode = %q, want count", prefs.TasksBadgeMode)
		}
	}

	// Fresh User gets all Tasks and two-level Calendar defaults.
	prefs, raw := getPrefs(f.aliceCookie)
	assertDefaults(t, prefs, raw)

	// Task reads with browser timezone query parameter must never write into Preferences.
	initialETag := prefs.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?timezone=America/New_York", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts?timezone=America/New_York", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterRead, _ := getPrefs(f.aliceCookie)
	if afterRead.ETag != initialETag || afterRead.CalendarTimezone != "" {
		t.Fatalf("read with timezone modified Preferences: etag=%q (want %q) tz=%q", afterRead.ETag, initialETag, afterRead.CalendarTimezone)
	}

	// Unrelated PATCH preserves all non-zero defaults.
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = prefs.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{"mode": "dark"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	prefs, raw = getPrefs(f.aliceCookie)
	assertDefaults(t, prefs, raw)

	// Patch all Tasks & two-level Calendar preferences, including false overrides.
	aliceCols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	headers["If-Match"] = prefs.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"calendar_birthdays_enabled":   false,
		"calendar_birthdays_visible":   false,
		"calendar_tasks_enabled":       false,
		"calendar_tasks_visible":       false,
		"tasks_auto_archive":           "1w",
		"tasks_default_timed_reminder": "30m",
		"tasks_default_date_reminder":  "on_day",
		"tasks_date_reminder_time":     "07:45",
		"tasks_float_shown":            false,
		"tasks_float_source":           aliceCols[2].ID,
		"tasks_desktop_notifications":  true,
		"tasks_badge_mode":             "dot",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	updated, _ := getPrefs(f.aliceCookie)
	if updated.CalendarBirthdaysEnabled || updated.CalendarBirthdaysVisible ||
		updated.CalendarTasksEnabled || updated.CalendarTasksVisible ||
		updated.TasksAutoArchive != "1w" ||
		updated.TasksDefaultTimedReminder != "30m" ||
		updated.TasksDefaultDateReminder != "on_day" ||
		updated.TasksDateReminderTime != "07:45" ||
		updated.TasksFloatShown ||
		updated.TasksFloatSource != aliceCols[2].ID ||
		!updated.TasksDesktopNotifications ||
		updated.TasksBadgeMode != "dot" {
		t.Fatalf("Tasks/Calendar preferences did not persist: %+v", updated)
	}

	// Exercise remaining valid enum values and clock boundaries.
	for _, tc := range []map[string]any{
		{"tasks_auto_archive": "never", "tasks_default_timed_reminder": "none", "tasks_default_date_reminder": "day_before", "tasks_date_reminder_time": "00:00", "tasks_float_source": "upcoming", "tasks_badge_mode": "off"},
		{"tasks_auto_archive": "1m", "tasks_default_timed_reminder": "5m", "tasks_date_reminder_time": "23:59", "tasks_float_source": "inbox", "tasks_badge_mode": "count"},
		{"tasks_auto_archive": "2w", "tasks_default_timed_reminder": "15m", "tasks_float_source": "today"},
		{"tasks_default_timed_reminder": "60m"},
		{"tasks_default_timed_reminder": "1d"},
		{"tasks_default_timed_reminder": "at_time"},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, tc, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}

	// Invalid enum, clock time, and non-column float source values return 422.
	for name, payload := range map[string]map[string]any{
		"bad auto archive":      {"tasks_auto_archive": "10d"},
		"bad timed reminder":    {"tasks_default_timed_reminder": "2h"},
		"bad date reminder":     {"tasks_default_date_reminder": "week_before"},
		"bad reminder time":     {"tasks_date_reminder_time": "25:00"},
		"unpadded reminder":     {"tasks_date_reminder_time": "9:00"},
		"bad float source":      {"tasks_float_source": "archive"},
		"empty float source":    {"tasks_float_source": ""},
		"bad tasks badge mode":  {"tasks_badge_mode": "number"},
	} {
		t.Run(name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, payload, f.aliceCookie, sameOriginHeaders(f.ti))
			if resp.StatusCode != http.StatusUnprocessableEntity {
				t.Fatalf("%s: status = %d, want 422; body=%s", name, resp.StatusCode, body)
			}
		})
	}

	// Unknown col_ ID returns 404.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"tasks_float_source": "col_nonexistent",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Legacy calendar_birthdays_hidden: true in Bob's stored preferences migrates on read & save.
	var bobWorkspaceID string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT w.id FROM workspaces w JOIN users u ON u.id = w.user_id WHERE u.username = 'bob'`,
	).Scan(&bobWorkspaceID); err != nil {
		t.Fatalf("find bob workspace: %v", err)
	}
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: bobWorkspaceID,
			Document:    `{"theme":"nordic","calendar_birthdays_hidden":true}`,
			Revision:    7,
			UpdatedAt:   db.FormatTime(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)),
		})
	}); err != nil {
		t.Fatalf("seed bob legacy preferences: %v", err)
	}

	bobPrefs, bobRaw := getPrefs(f.bobCookie)
	if _, hasLegacy := bobRaw["calendar_birthdays_hidden"]; hasLegacy {
		t.Fatalf("GET leaked calendar_birthdays_hidden: %v", bobRaw)
	}
	if bobPrefs.Theme != "nordic" || !bobPrefs.CalendarBirthdaysEnabled || bobPrefs.CalendarBirthdaysVisible {
		t.Fatalf("Bob legacy read = %+v, want theme=nordic enabled=true visible=false", bobPrefs)
	}
	if bobPrefs.ETag != `"preferences-7"` {
		t.Fatalf("Bob legacy read bumped ETag to %q, want \"preferences-7\"", bobPrefs.ETag)
	}

	// Saving an unrelated field preserves migrated visibility and rewrites JSON without legacy key.
	bobHeaders := sameOriginHeaders(f.ti)
	bobHeaders["If-Match"] = bobPrefs.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{"mode": "light"}, f.bobCookie, bobHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobSaved := decodeIsolation[settings.Preferences](t, body)
	if !bobSaved.CalendarBirthdaysEnabled || bobSaved.CalendarBirthdaysVisible {
		t.Fatalf("Bob saved prefs lost migrated Birthdays visibility: %+v", bobSaved)
	}
	storedBob, err := f.ti.DB.Queries().GetPreferences(t.Context(), bobWorkspaceID)
	if err != nil {
		t.Fatalf("read stored bob preferences: %v", err)
	}
	var storedDoc map[string]any
	if err := json.Unmarshal([]byte(storedBob.Document), &storedDoc); err != nil {
		t.Fatalf("unmarshal stored bob document: %v", err)
	}
	if _, hasLegacy := storedDoc["calendar_birthdays_hidden"]; hasLegacy {
		t.Fatalf("stored bob document still contains calendar_birthdays_hidden: %s", storedBob.Document)
	}
	if storedDoc["calendar_birthdays_enabled"] != true || storedDoc["calendar_birthdays_visible"] != false {
		t.Fatalf("stored bob document Birthdays = (%v, %v), want (true, false)", storedDoc["calendar_birthdays_enabled"], storedDoc["calendar_birthdays_visible"])
	}
}
