package app_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// TestCalendarLinkedEmailLifecycleAndPrivacy verifies the full HTTP lifecycle
// of private Outpost-only Linked Emails on Calendar events:
//   - Create with linked_email_id + zero trace in VEVENT / exports
//   - PATCH omitted (preserves link), replaced (updates link), null & "" (clears link)
//   - Archive/move survival via Message-ID fallback (new msg_ ID, status="live")
//   - Trash resolution (status="in_trash") and deletion snapshot (status="deleted")
//   - Event deletion cascades calendar_event_email_links cleanup
//   - Recurring series split (scope=following) preserves the linked email
func TestCalendarLinkedEmailLifecycleAndPrivacy(t *testing.T) {
	t.Parallel()
	start := time.Date(2027, 3, 14, 10, 0, 0, 0, time.UTC)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Mail",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "secret-password",
	})
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)

	const (
		msg1Header  = "linked-q1@grove.example"
		msg1Subject = "PRIVATE-Q1-PLANNING-771"
		msg1Sender  = "Rowan Park"
		msg1Addr    = "rowan@grove.example"
	)
	msg1ID := seedMailMessageInWorkspace(
		t, f, wsID, acct.ID, "INBOX", "inbox", 101,
		msg1Header, msg1Subject, msg1Sender, msg1Addr, start.Add(-2*time.Hour),
	)
	msg2ID := seedMailMessageInWorkspace(
		t, f, wsID, acct.ID, "INBOX", "inbox", 102,
		"linked-q2@grove.example", "Q2 Follow-up", "Dana", "dana@grove.example", start.Add(-time.Hour),
	)

	cal := createCalendarHTTP(t, f)

	// 1. Create event with linked_email_id.
	created := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id":     cal.ID,
		"summary":         "Planning sync",
		"start":           "2027-03-16T09:00:00",
		"end":             "2027-03-16T10:00:00",
		"timezone":        "UTC",
		"linked_email_id": msg1ID,
	}, "")
	if created.LinkedEmail == nil {
		t.Fatalf("expected linked_email on create response")
	}
	if created.LinkedEmail.MessageID != msg1ID ||
		created.LinkedEmail.Status != "live" ||
		created.LinkedEmail.Subject != msg1Subject ||
		created.LinkedEmail.Sender == nil || *created.LinkedEmail.Sender != msg1Sender ||
		created.LinkedEmail.MessageIDHeader == nil || *created.LinkedEmail.MessageIDHeader != msg1Header ||
		created.LinkedEmail.ThreadID == nil || *created.LinkedEmail.ThreadID == "" {
		t.Fatalf("unexpected linked_email on create: %+v", created.LinkedEmail)
	}

	// Verify strict privacy boundary: stored icalendar and .ics exports have ZERO trace.
	resp, exportEvtBody := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+created.ID+"/export", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, exportEvtBody, http.StatusOK, "")
	resp, exportCalBody := doJSONReq(t, f.ti, http.MethodGet, calendarsPath+"/"+cal.ID+"/export", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, exportCalBody, http.StatusOK, "")
	for name, raw := range map[string]string{
		"icalendar":       created.ICalendar,
		"event_export":    string(exportEvtBody),
		"calendar_export": string(exportCalBody),
	} {
		for _, secret := range []string{msg1ID, msg1Header, msg1Subject, msg1Sender, msg1Addr} {
			if strings.Contains(raw, secret) {
				t.Errorf("%s leaked private linked email token %q:\n%s", name, secret, raw)
			}
		}
	}

	// 2. PATCH omitting linked_email_id preserves the existing link.
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = created.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+created.ID, map[string]any{
		"summary": "Planning sync updated",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterSummaryEdit := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if afterSummaryEdit.LinkedEmail == nil || afterSummaryEdit.LinkedEmail.MessageID != msg1ID {
		t.Fatalf("omitting linked_email_id dropped link: %+v", afterSummaryEdit.LinkedEmail)
	}

	// 3. PATCH replacing linked_email_id only (no iCalendar fields) updates link and bumps ETag.
	headers["If-Match"] = afterSummaryEdit.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+created.ID, map[string]any{
		"linked_email_id": msg2ID,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterReplace := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if afterReplace.ETag == afterSummaryEdit.ETag {
		t.Fatalf("expected ETag to advance on link-only PATCH")
	}
	if afterReplace.LinkedEmail == nil || afterReplace.LinkedEmail.MessageID != msg2ID || afterReplace.LinkedEmail.Subject != "Q2 Follow-up" {
		t.Fatalf("unexpected linked_email after replace: %+v", afterReplace.LinkedEmail)
	}

	// 4. PATCH with explicit null clears the link.
	headers["If-Match"] = afterReplace.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+created.ID, map[string]any{
		"linked_email_id": nil,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterNull := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if afterNull.LinkedEmail != nil {
		t.Fatalf("expected nil linked_email after null PATCH, got %+v", afterNull.LinkedEmail)
	}

	// 5. Re-attach msg1ID, then clear with empty string "".
	headers["If-Match"] = afterNull.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+created.ID, map[string]any{
		"linked_email_id": msg1ID,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	reattached := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	headers["If-Match"] = reattached.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+created.ID, map[string]any{
		"linked_email_id": "",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterEmpty := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if afterEmpty.LinkedEmail != nil {
		t.Fatalf("expected nil linked_email after empty-string PATCH, got %+v", afterEmpty.LinkedEmail)
	}

	// Re-attach msg1ID for survival / Trash / Deleted checks.
	headers["If-Match"] = afterEmpty.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+created.ID, map[string]any{
		"linked_email_id": msg1ID,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	current := decodeIsolation[httpapi.CalendarEventDocument](t, body)

	// 6. Archive / IMAP move survival: delete old msg1 row and insert a new copy
	// in Archive with the same Message-ID header.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE id = ?`, msg1ID); err != nil {
		t.Fatalf("delete original message: %v", err)
	}
	archivedMsgID := seedMailMessageInWorkspace(
		t, f, wsID, acct.ID, "Archive", "archive", 201,
		msg1Header, msg1Subject, msg1Sender, msg1Addr, start.Add(-2*time.Hour),
	)
	gotMoved := readScopedEvent(t, f, created.ID)
	if gotMoved.LinkedEmail == nil || gotMoved.LinkedEmail.Status != "live" || gotMoved.LinkedEmail.MessageID != archivedMsgID {
		t.Fatalf("expected Message-ID fallback to archived copy %s, got %+v", archivedMsgID, gotMoved.LinkedEmail)
	}

	// 7. Move email to Trash -> resolves with status="in_trash" and still navigable.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE id = ?`, archivedMsgID); err != nil {
		t.Fatalf("delete archived message: %v", err)
	}
	trashedMsgID := seedMailMessageInWorkspace(
		t, f, wsID, acct.ID, "Trash", "trash", 301,
		msg1Header, msg1Subject, msg1Sender, msg1Addr, start.Add(-2*time.Hour),
	)
	gotTrashed := readScopedEvent(t, f, created.ID)
	if gotTrashed.LinkedEmail == nil || gotTrashed.LinkedEmail.Status != "in_trash" || gotTrashed.LinkedEmail.MessageID != trashedMsgID ||
		gotTrashed.LinkedEmail.ThreadID == nil || *gotTrashed.LinkedEmail.ThreadID == "" {
		t.Fatalf("expected status=in_trash for %s, got %+v", trashedMsgID, gotTrashed.LinkedEmail)
	}

	// 8. Permanently delete email -> resolves with status="deleted" and preserves snapshot.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE id = ?`, trashedMsgID); err != nil {
		t.Fatalf("delete trashed message: %v", err)
	}
	gotDeleted := readScopedEvent(t, f, created.ID)
	if gotDeleted.LinkedEmail == nil || gotDeleted.LinkedEmail.Status != "deleted" ||
		gotDeleted.LinkedEmail.Subject != msg1Subject ||
		gotDeleted.LinkedEmail.Sender == nil || *gotDeleted.LinkedEmail.Sender != msg1Sender {
		t.Fatalf("expected status=deleted with snapshot, got %+v", gotDeleted.LinkedEmail)
	}

	// 9. Deleting the Calendar event cascades and removes the link row.
	headers["If-Match"] = current.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, calendarEventsPath+"/"+created.ID, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	var linkRows int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM calendar_event_email_links WHERE event_id = ?`, created.ID).Scan(&linkRows); err != nil {
		t.Fatalf("count calendar_event_email_links: %v", err)
	}
	if linkRows != 0 {
		t.Fatalf("expected 0 link rows after event delete, got %d", linkRows)
	}

	// 10. Recurring series rules:
	//     - scope=occurrence and scope=following reject linked_email_id changes (422) without splitting or modifying the link
	//     - scope=following (without linked_email_id) preserves the link on the split future half
	//     - scope=series clears the link cleanly without mutating iCalendar
	series := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id":     cal.ID,
		"summary":         "Weekly review",
		"start":           "2027-03-15T09:00:00",
		"end":             "2027-03-15T10:00:00",
		"timezone":        "UTC",
		"recurrence":      map[string]any{"frequency": "daily", "count": 5},
		"linked_email_id": msg2ID,
	}, "")
	scopeHeaders := sameOriginHeaders(f.ti)
	scopeHeaders["If-Match"] = series.ETag

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(series.ID, "occurrence", "2027-03-16T09:00:00Z"), map[string]any{
		"linked_email_id": nil,
	}, f.aliceCookie, scopeHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_recurrence_scope")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(series.ID, "following", "2027-03-17T09:00:00Z"), map[string]any{
		"linked_email_id": nil,
	}, f.aliceCookie, scopeHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_recurrence_scope")

	// Series still has its original ETag and link (no accidental split or removal).
	seriesUnchanged := readScopedEvent(t, f, series.ID)
	if seriesUnchanged.ETag != series.ETag || seriesUnchanged.LinkedEmail == nil || seriesUnchanged.LinkedEmail.MessageID != msg2ID {
		t.Fatalf("series mutated after rejected scoped link edit: %+v", seriesUnchanged)
	}

	// Normal following split (without linked_email_id) copies the link to the future half.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(series.ID, "following", "2027-03-17T09:00:00Z"), map[string]any{
		"summary": "Weekly review future",
	}, f.aliceCookie, scopeHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	future := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if future.ID == series.ID {
		t.Fatalf("expected following split to create a new event ID")
	}
	if future.LinkedEmail == nil || future.LinkedEmail.MessageID != msg2ID {
		t.Fatalf("expected split future series to preserve linked email %s, got %+v", msg2ID, future.LinkedEmail)
	}

	// Series-scope link-only clear removes the link without changing iCalendar.
	seriesClearHeaders := sameOriginHeaders(f.ti)
	seriesClearHeaders["If-Match"] = future.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+future.ID+"?scope=series", map[string]any{
		"linked_email_id": nil,
	}, f.aliceCookie, seriesClearHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	futureCleared := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if futureCleared.LinkedEmail != nil {
		t.Fatalf("expected nil linked_email after series-scope clear, got %+v", futureCleared.LinkedEmail)
	}
	if futureCleared.ICalendar != future.ICalendar {
		t.Fatalf("series-scope link-only clear unexpectedly mutated iCalendar")
	}
}
