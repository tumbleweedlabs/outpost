package app_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// TestTasksFollowBirthdayCrossWorkspaceIsolation verifies that:
//   - Bob and Admin cannot create or patch a Task to follow Alice's Contact (404).
//   - Bob cannot read Alice's Contact or delete Alice's Contact with following_tasks_action=delete (404).
//   - Bob editing or deleting his own Contact with the same name and birthday
//     never touches Alice's birthday-following Task.
//   - Bob cannot call keep-after-event-deleted on Alice's detached birthday Task (404).
func TestTasksFollowBirthdayCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2027, 5, 1, 9, 0, 0, 0, time.UTC)))

	aliceBook := groupBook(t, f, "Alice Personal")
	resp, body := doJSONReq(t, f.ti, http.MethodPost, aliceBook+"/contacts", map[string]any{
		"first_name": "Ada",
		"last_name":  "Lovelace",
		"details":    []contacts.Detail{{Kind: "BDAY", Line: -1, Value: "1990-06-15"}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	aliceContact := decodeIsolation[struct {
		ID   string `json:"id"`
		ETag string `json:"etag"`
	}](t, body)

	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Buy Ada's birthday gift",
		"follow": map[string]any{
			"kind":             "birthday",
			"contact_id":       aliceContact.ID,
			"show_days_before": 7,
		},
	})
	if strPtrVal(aliceTask.DueDate) != "2027-06-15" {
		t.Fatalf("aliceTask initial due_date = %v, want 2027-06-15", aliceTask.DueDate)
	}

	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob own task"})

	// 1. Bob and Admin cannot create or patch a Task to follow Alice's Contact (404).
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
			"title": "Cross-workspace birthday follow",
			"follow": map[string]any{
				"kind":       "birthday",
				"contact_id": aliceContact.ID,
			},
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	bobHeaders := sameOriginHeaders(f.ti)
	bobHeaders["If-Match"] = bobTask.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+bobTask.ID, map[string]any{
		"follow": map[string]any{
			"kind":       "birthday",
			"contact_id": aliceContact.ID,
		},
	}, f.bobCookie, bobHeaders)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	bobAfter := getTaskHTTP(t, f, f.bobCookie, bobTask.ID)
	if bobAfter.Follow != nil || bobAfter.Version != bobTask.Version {
		t.Fatalf("rejected foreign birthday follow mutated Bob's task: %+v", bobAfter)
	}

	// 2. Bob cannot delete Alice's Contact with following_tasks_action=delete (404).
	bobDelAliceHeaders := sameOriginHeaders(f.ti)
	bobDelAliceHeaders["If-Match"] = aliceContact.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+aliceContact.ID+"?following_tasks_action=delete", nil, f.bobCookie, bobDelAliceHeaders)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 3. Bob creates, edits, and deletes his own Contact with the same name and birthday.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{"name": "Bob Personal"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobBookID := decodeIsolation[struct{ ID string }](t, body).ID

	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+bobBookID+"/contacts", map[string]any{
		"first_name": "Ada",
		"last_name":  "Lovelace",
		"details":    []contacts.Detail{{Kind: "BDAY", Line: -1, Value: "1990-06-15"}},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobContact := decodeIsolation[struct {
		ID      string            `json:"id"`
		ETag    string            `json:"etag"`
		Details []contacts.Detail `json:"details"`
	}](t, body)

	bday := bobContact.Details[0]
	bday.Value = "1990-08-20"
	bobEditHeaders := sameOriginHeaders(f.ti)
	bobEditHeaders["If-Match"] = bobContact.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, contactsPath+"/"+bobContact.ID, map[string]any{
		"details": []contacts.Detail{bday},
	}, f.bobCookie, bobEditHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobContactEdited := decodeIsolation[struct {
		ETag string `json:"etag"`
	}](t, body)

	bobDelHeaders := sameOriginHeaders(f.ti)
	bobDelHeaders["If-Match"] = bobContactEdited.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+bobContact.ID+"?following_tasks_action=delete", nil, f.bobCookie, bobDelHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Alice's task MUST remain completely untouched!
	aliceAfter := getTaskHTTP(t, f, f.aliceCookie, aliceTask.ID)
	if aliceAfter.Version != aliceTask.Version ||
		strPtrVal(aliceAfter.DueDate) != "2027-06-15" ||
		aliceAfter.Follow == nil || aliceAfter.Follow.Kind != "birthday" ||
		aliceAfter.FollowEventDeleted || aliceAfter.DeletedAt != nil {
		t.Fatalf("Bob's Contact edit/delete mutated Alice's task: before=%+v after=%+v", aliceTask, aliceAfter)
	}

	// 4. External delete on Alice's Contact flags Alice's task; Bob cannot clear it via keep-after-event-deleted.
	if err := f.ti.Instance.DB().WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return f.ti.Instance.Contacts().DeleteContactByIDTx(ctx, q, contacts.OriginDAV(), f.alice.WorkspaceID, aliceContact.ID)
	}); err != nil {
		t.Fatalf("external delete Alice contact: %v", err)
	}
	flagged := getTaskHTTP(t, f, f.aliceCookie, aliceTask.ID)
	if !flagged.FollowEventDeleted {
		t.Fatalf("expected Alice task follow_event_deleted=true, got %+v", flagged)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+aliceTask.ID+"/keep-after-event-deleted", nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	stillFlagged := getTaskHTTP(t, f, f.aliceCookie, aliceTask.ID)
	if !stillFlagged.FollowEventDeleted {
		t.Fatalf("denied keep-after-event-deleted cleared Alice's flag: %+v", stillFlagged)
	}
}
