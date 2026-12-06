package app_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// Cross-Workspace isolation case for POST /api/v1/tasks/{id}/keep-after-event-deleted.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, tasksAPIPath + "/{id}/keep-after-event-deleted"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cal := createCalendarHTTP(t, f)
				evt := createCalendarEventHTTP(t, f, map[string]string{
					"calendar_id": cal.ID,
					"icalendar":   scopedCalendarFixture("UID:iso-keep-after-del@example.test", "DTSTART;VALUE=DATE:20270515", "SUMMARY:Alice External Event"),
				}, "")
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
					"title": "Alice following task",
					"follow": map[string]any{
						"kind":     "event",
						"event_id": evt.ID,
					},
				})
				// Simulate external delete so follow_event_deleted = true.
				err := f.ti.Instance.DB().WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
					row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
						WorkspaceID: f.alice.WorkspaceID,
						ID:          evt.ID,
					})
					if err != nil {
						return err
					}
					return f.ti.Instance.Calendar().DeleteEventTx(ctx, q, calendar.OriginDAV(), row)
				})
				if err != nil {
					t.Fatalf("external delete event: %v", err)
				}
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if !got.FollowEventDeleted {
							t.Fatalf("denied keep-after-event-deleted cleared Alice's follow_event_deleted flag: %+v", got)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

// TestTasksFollowEventCrossWorkspaceIsolation verifies that:
//   - Creating or updating a Task to follow another Workspace's event fails with 404.
//   - Calling keep-after-event-deleted on another Workspace's task fails with 404.
//   - Editing or deleting an event with the SAME UID in Bob's Workspace never
//     touches Alice's task following her own event with that UID.
func TestTasksFollowEventCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	const sharedUID = "shared-follow-uid@example.test"
	aliceCal := createCalendarHTTP(t, f)
	aliceEvt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": aliceCal.ID,
		"icalendar":   scopedCalendarFixture("UID:"+sharedUID, "DTSTART;VALUE=DATE:20270610", "SUMMARY:Alice Private Sync"),
	}, "")

	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Prepare Alice slides",
		"follow": map[string]any{
			"kind":             "event",
			"event_id":         aliceEvt.ID,
			"show_days_before": 3,
		},
	})
	if aliceTask.DueDate == nil || *aliceTask.DueDate != "2027-06-10" {
		t.Fatalf("aliceTask initial due_date = %v, want 2027-06-10", aliceTask.DueDate)
	}

	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob own task"})

	// 1. Bob and Admin cannot create or patch a Task to follow Alice's event (404).
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
			"title": "Cross-workspace follow create",
			"follow": map[string]any{
				"kind":     "event",
				"event_id": aliceEvt.ID,
			},
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	bobHeaders := sameOriginHeaders(f.ti)
	bobHeaders["If-Match"] = bobTask.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+bobTask.ID, map[string]any{
		"follow": map[string]any{
			"kind":     "event",
			"event_id": aliceEvt.ID,
		},
	}, f.bobCookie, bobHeaders)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	bobAfter := getTaskHTTP(t, f, f.bobCookie, bobTask.ID)
	if bobAfter.Follow != nil || bobAfter.Version != bobTask.Version {
		t.Fatalf("rejected foreign follow patch mutated Bob's task: %+v", bobAfter)
	}

	// 2. Bob creates, moves, and deletes an event with the EXACT same UID in Bob's Workspace.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Bob Cal"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobCal := decodeIsolation[struct {
		ID string `json:"id"`
	}](t, body)

	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, map[string]string{
		"calendar_id": bobCal.ID,
		"icalendar":   scopedCalendarFixture("UID:"+sharedUID, "DTSTART;VALUE=DATE:20270610", "SUMMARY:Bob Event"),
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobEvt := decodeIsolation[struct {
		ID   string `json:"id"`
		ETag string `json:"etag"`
	}](t, body)

	// Bob moves his event to a different date.
	bobEditHeaders := sameOriginHeaders(f.ti)
	bobEditHeaders["If-Match"] = bobEvt.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+bobEvt.ID, map[string]any{
		"start": "2027-08-20",
	}, f.bobCookie, bobEditHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobEvtMoved := decodeIsolation[struct {
		ID   string `json:"id"`
		ETag string `json:"etag"`
	}](t, body)

	// Bob deletes his event (both external and user origin).
	bobDelHeaders := sameOriginHeaders(f.ti)
	bobDelHeaders["If-Match"] = bobEvtMoved.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, calendarEventsPath+"/"+bobEvtMoved.ID+"?following_tasks_action=delete", nil, f.bobCookie, bobDelHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Alice's task MUST remain completely untouched!
	aliceAfter := getTaskHTTP(t, f, f.aliceCookie, aliceTask.ID)
	if aliceAfter.Version != aliceTask.Version ||
		aliceAfter.DueDate == nil || *aliceAfter.DueDate != "2027-06-10" ||
		aliceAfter.Follow == nil || aliceAfter.Follow.Kind != "event" ||
		aliceAfter.FollowEventDeleted || aliceAfter.DeletedAt != nil {
		t.Fatalf("Bob's same-UID event edit/delete mutated Alice's task: before=%+v after=%+v", aliceTask, aliceAfter)
	}
}
