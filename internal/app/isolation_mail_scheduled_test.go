package app_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation cases for scheduled send endpoints taking an ID.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPatch, mailScheduledPath + "/{id}"}: {
			target:  mailScheduledIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func mailScheduledIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	draft := mailDraftIsolationTarget(t, f)
	deliverAt := f.ti.Clock.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+draft.id+"/send",
		map[string]any{"deliver_at": deliverAt}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	o := decodeIsolation[mail.MailOutboxResource](t, body)
	newTime := f.ti.Clock.Now().Add(4 * time.Hour).UTC().Format(time.RFC3339)
	return isolationTarget{
		id:      o.ID,
		payload: map[string]any{"deliver_at": newTime},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailOutboxPath+"/"+o.ID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			got := decodeIsolation[mail.MailOutboxResource](t, body)
			if got.DeliverAt != o.DeliverAt || got.ETag != o.ETag || !got.Scheduled {
				t.Fatalf("cross-Workspace call changed Alice's scheduled message: %+v, was %+v", got, o)
			}
		},
	}
}

// TestMailScheduledCrossWorkspaceIsolation checks that another User cannot
// list, reschedule, send now, or turn Alice's scheduled message into a draft.
func TestMailScheduledCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixture(t, map[string]any{"saves_sent_mail": true})
	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "carol@example.test"}},
		"subject":   "Alice private scheduled",
		"body_html": "<p>Secret</p>",
	})
	deliverAt := f.ti.Clock.Now().Add(3 * time.Hour).UTC()
	status, raw, scheduled := f.scheduleSend(t, d.ID, deliverAt)
	if status != http.StatusAccepted {
		t.Fatalf("schedule = %d %s", status, string(raw))
	}

	// Bob's Scheduled list is empty.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailScheduledPath, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobPage := decodeIsolation[mailScheduledPage](t, body)
	if bobPage.TotalCount != 0 || len(bobPage.Items) != 0 {
		t.Fatalf("Bob saw scheduled messages: %+v", bobPage)
	}

	// Bob cannot reschedule, send now, or turn Alice's scheduled entry back into a draft.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailScheduledPath+"/"+scheduled.ID,
		map[string]any{"deliver_at": deliverAt.Add(time.Hour).Format(time.RFC3339)}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+scheduled.ID+"/send-now", nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+scheduled.ID+"/undo", nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Alice's scheduled message is untouched.
	got := f.outbox(t, scheduled.ID)
	if !got.Scheduled || got.DeliverAt != scheduled.DeliverAt || got.ETag != scheduled.ETag {
		t.Fatalf("Alice's scheduled message changed after Bob's calls: %+v", got)
	}
}
