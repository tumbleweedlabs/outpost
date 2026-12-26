package app_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func restoreCalendarTrashHTTP(t *testing.T, f isolationFixture, trashID string) (*http.Response, httpapi.CalendarTrashRestoreDocument) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendar/trash/"+trashID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return resp, decodeIsolation[httpapi.CalendarTrashRestoreDocument](t, body)
}

func TestCalendarRestoreStructuredMetadataAndDeterministicClockHTTP(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	f := newComposeFixture(t, nil, testutil.WithStartTime(start))
	cal := createCalendarHTTP(t, f.isolationFixture)

	// 1. Plain-deleted solo event -> was_declined=false, is_past=false, organizer_cancelled=false.
	solo := createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Solo Planning",
		"start":       "2026-12-10T16:00:00",
		"end":         "2026-12-10T17:00:00",
		"timezone":    "UTC",
	}, "")
	delHeaders := sameOriginHeaders(f.ti)
	delHeaders["If-Match"] = solo.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, calendarEventsPath+"/"+solo.ID, nil, f.aliceCookie, delHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	_, soloRestored := restoreCalendarTrashHTTP(t, f.isolationFixture, solo.ID)
	if soloRestored.ID != solo.ID || soloRestored.WasDeclined || soloRestored.IsPast || soloRestored.OrganizerCancelled || soloRestored.RecurrenceID != "" {
		t.Fatalf("solo restore = %+v, want was_declined=false is_past=false organizer_cancelled=false", soloRestored)
	}

	// 2. Local declined invite spanning 2026-12-10T16:00:00Z..17:00:00Z.
	ics := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:clock-meta-1@example.com",
		"DTSTAMP:20261201T000000Z",
		"SEQUENCE:0",
		"DTSTART:20261210T160000Z",
		"DTEND:20261210T170000Z",
		"SUMMARY:Clock Check Sync",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	inviteID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Clock Check Sync", "clock-meta-msg-1@example.com", "REQUEST", ics)
	declinedView := postMailInvitation(t, f.isolationFixture, mailInvitationPath(inviteID)+"/response", map[string]any{
		"status":      "declined",
		"calendar_id": cal.ID,
		"notify":      false,
	}, http.StatusOK, "")
	trashID := declinedView.Saved.EventID

	// At 14:00 (future): was_declined=true, is_past=false.
	_, futureRes := restoreCalendarTrashHTTP(t, f.isolationFixture, trashID)
	if !futureRes.WasDeclined || futureRes.IsPast || futureRes.OrganizerCancelled || futureRes.Participation != "declined" {
		t.Fatalf("future restore = {declined:%v past:%v cancelled:%v part:%q}", futureRes.WasDeclined, futureRes.IsPast, futureRes.OrganizerCancelled, futureRes.Participation)
	}

	// Advance clock to 16:30 (in-progress): decline silently and restore -> is_past MUST still be false!
	f.ti.Clock.Set(time.Date(2026, 12, 10, 16, 30, 0, 0, time.UTC))
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = futureRes.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+futureRes.ID+"/response", map[string]any{
		"status": "declined",
		"notify": false,
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	_, inProgRes := restoreCalendarTrashHTTP(t, f.isolationFixture, futureRes.ID)
	if !inProgRes.WasDeclined || inProgRes.IsPast || inProgRes.OrganizerCancelled {
		t.Fatalf("in-progress restore = {declined:%v past:%v cancelled:%v}, want declined=true past=false", inProgRes.WasDeclined, inProgRes.IsPast, inProgRes.OrganizerCancelled)
	}

	// Advance clock to 17:00 (exact end time -> ended): decline silently and restore -> is_past=true!
	f.ti.Clock.Set(time.Date(2026, 12, 10, 17, 0, 0, 0, time.UTC))
	h["If-Match"] = inProgRes.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+inProgRes.ID+"/response", map[string]any{
		"status": "declined",
		"notify": false,
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	_, pastRes := restoreCalendarTrashHTTP(t, f.isolationFixture, inProgRes.ID)
	if !pastRes.WasDeclined || !pastRes.IsPast || pastRes.OrganizerCancelled {
		t.Fatalf("past restore = {declined:%v past:%v cancelled:%v}, want declined=true past=true", pastRes.WasDeclined, pastRes.IsPast, pastRes.OrganizerCancelled)
	}
	if n := countOutbox(t, f.isolationFixture); n != 0 {
		t.Fatalf("expected 0 Outbox rows across silent declines & restores, got %d", n)
	}
}

func TestCalendarRestoreReconcilesNewerMailRequestAndCancelHTTP(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	f := newComposeFixture(t, nil, testutil.WithStartTime(start))
	cal := createCalendarHTTP(t, f.isolationFixture)

	buildICS := func(method, uid, seq, dtstamp, dtstart, dtend, summary, location string) string {
		lines := []string{
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Test//EN",
			"METHOD:" + method,
			"BEGIN:VEVENT",
			"UID:" + uid,
			"DTSTAMP:" + dtstamp,
			"SEQUENCE:" + seq,
			"DTSTART:" + dtstart,
			"DTEND:" + dtend,
			"SUMMARY:" + summary,
		}
		if location != "" {
			lines = append(lines, "LOCATION:"+location)
		}
		lines = append(lines,
			"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
			"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		)
		return strings.Join(lines, "\r\n")
	}

	deliverVerified := func(from, subject, msgID, method, ics string) string {
		t.Helper()
		raw := invitationMessageWithHeaders(from, subject, msgID, method, ics,
			"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com")
		if _, err := f.box.Deliver("INBOX", raw); err != nil {
			t.Fatal(err)
		}
		triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
		return findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", subject)
	}

	// --- Part A: Newer verified trusted METHOD:REQUEST (auto-apply OFF) merges details while preserving PARTSTAT=DECLINED,
	//     and forged/unverified From: messages (auth_sender_verified=0) are NEVER applied! ---
	const reqUID = "restore-req-http@example.com"
	reqInviteID := deliverVerified("Ada Organizer <ada@example.com>", "Invitation: Design review v0", "req-v0@example.com", "REQUEST",
		buildICS("REQUEST", reqUID, "0", "20261201T000000Z", "20261215T160000Z", "20261215T170000Z", "Design review", "Room A"))
	declinedReq := postMailInvitation(t, f.isolationFixture, mailInvitationPath(reqInviteID)+"/response", map[string]any{
		"status":      "declined",
		"calendar_id": cal.ID,
		"notify":      false,
	}, http.StatusOK, "")

	// Deliver:
	// 1) Spoofed wrong-From update (even with Authentication-Results) -> ignored.
	// 2) Forged matching-From update WITHOUT verified Authentication-Results (auth_sender_verified=0) -> MUST be ignored!
	// 3) Verified trusted update (SEQ 1, moved time & room) -> MUST be applied!
	deliverVerified("Mallory <mallory@evil.test>", "Invitation: Hijacked", "req-spoof@evil.test", "REQUEST",
		buildICS("REQUEST", reqUID, "99", "20261209T000000Z", "20261215T210000Z", "20261215T220000Z", "Hijacked Meeting", "Evil Room"))
	f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Forged Unverified Update", "req-forged-unverified@example.com", "REQUEST",
		buildICS("REQUEST", reqUID, "50", "20261209T000000Z", "20261215T200000Z", "20261215T210000Z", "Forged Unverified", "Forged Room"))
	deliverVerified("Ada Organizer <ada@example.com>", "Updated: Design review", "req-v1@example.com", "REQUEST",
		buildICS("REQUEST", reqUID, "1", "20261205T120000Z", "20261215T180000Z", "20261215T190000Z", "Design review (Moved)", "Room Z"))

	// Restore merges verified SEQ 1 update while ignoring forged/unverified messages, keeping PARTSTAT=DECLINED and queuing zero emails.
	restoreResp, restored := restoreCalendarTrashHTTP(t, f.isolationFixture, declinedReq.Saved.EventID)
	if restoreResp.Header.Get("ETag") == "" || !restored.WasDeclined || restored.IsPast || restored.OrganizerCancelled || !restored.ReconciledUpdate {
		t.Fatalf("reconciled restore meta = {etag:%q declined:%v past:%v cancelled:%v reconciled:%v}",
			restoreResp.Header.Get("ETag"), restored.WasDeclined, restored.IsPast, restored.OrganizerCancelled, restored.ReconciledUpdate)
	}
	if restored.Summary != "Design review (Moved)" || restored.Location != "Room Z" || restored.Start != "2026-12-15T18:00:00Z" {
		t.Fatalf("reconciled event details = {summary:%q loc:%q start:%q}", restored.Summary, restored.Location, restored.Start)
	}
	if restored.Participation != "declined" || !strings.Contains(restored.ICalendar, "PARTSTAT=DECLINED") {
		t.Fatalf("reconciled restore failed to preserve PARTSTAT=DECLINED: part=%q\n%s", restored.Participation, restored.ICalendar)
	}
	if countOutbox(t, f.isolationFixture) != 0 {
		t.Fatalf("restore unexpectedly queued email: outbox=%d", countOutbox(t, f.isolationFixture))
	}

	// --- Part B: Newer verified trusted METHOD:CANCEL (auto-apply OFF) reports organizer_cancelled without restoring live ---
	const cancelUID = "restore-cancel-http@example.com"
	cancelInviteID := deliverVerified("Ada Organizer <ada@example.com>", "Invitation: Canceled Sync", "can-v0@example.com", "REQUEST",
		buildICS("REQUEST", cancelUID, "0", "20261201T000000Z", "20261216T160000Z", "20261216T170000Z", "Canceled Sync", "Room B"))
	declinedCan := postMailInvitation(t, f.isolationFixture, mailInvitationPath(cancelInviteID)+"/response", map[string]any{
		"status":      "declined",
		"calendar_id": cal.ID,
		"notify":      false,
	}, http.StatusOK, "")

	// Deliver trusted verified METHOD:CANCEL (auto-apply is OFF, so Trash row does NOT yet have cancelled_at).
	deliverVerified("Ada Organizer <ada@example.com>", "Canceled: Canceled Sync", "can-v1@example.com", "CANCEL",
		buildICS("CANCEL", cancelUID, "1", "20261206T000000Z", "20261216T160000Z", "20261216T170000Z", "Canceled Sync", "Room B"))

	cancelResp, cancelDoc := restoreCalendarTrashHTTP(t, f.isolationFixture, declinedCan.Saved.EventID)
	if !cancelDoc.OrganizerCancelled || !cancelDoc.WasDeclined || cancelDoc.IsPast || cancelResp.Header.Get("ETag") != "" {
		t.Fatalf("canceled restore = {cancelled:%v declined:%v past:%v etag:%q}",
			cancelDoc.OrganizerCancelled, cancelDoc.WasDeclined, cancelDoc.IsPast, cancelResp.Header.Get("ETag"))
	}
	// Must NOT exist as a live Calendar event!
	getCalendarEventDoc(t, f.isolationFixture, declinedCan.Saved.EventID, http.StatusNotFound)
	// Trash row is marked cancelled_at and original Mail Invite Card reflects cancellation.
	trashItems := listCalendarTrashHTTP(t, f.isolationFixture)
	if len(trashItems) != 1 || trashItems[0].ID != declinedCan.Saved.EventID || trashItems[0].CancelledAt == "" {
		t.Fatalf("trash after organizer-canceled restore = %+v, want cancelled_at set", trashItems)
	}
	origCard := getMailInvitation(t, f.isolationFixture, cancelInviteID)
	if origCard.CanReply || origCard.ReplyBlocked != "The organizer cancelled this event." {
		t.Fatalf("original invite card after canceled restore = %+v", origCard)
	}
}

func TestCalendarRestoreSingleDeclinedOccurrenceAndReplyFromOriginalAccountHTTP(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	f := newComposeFixture(t, nil, testutil.WithStartTime(start))
	cal := createCalendarHTTP(t, f.isolationFixture)

	// Add a SECOND Mail Account for Alice so we prove BOTH:
	// 1. Reply uses the preserved receiving account (secondary), not just the first account.
	// 2. Updates/cancellations delivered to the primary account do not bleed onto the secondary account's invite!
	secondaryBox, err := f.fake.AddAccount("alice-work@example.test", "secret-work")
	if err != nil {
		t.Fatal(err)
	}
	if err := secondaryBox.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}
	secondaryAcct := createMailAccountHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name":          "Work Mail",
		"email":         "alice-work@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-work@example.test",
		"imap_password": "secret-work",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     587,
		"smtp_security": "starttls",
		"smtp_username": "alice-work@example.test",
		"smtp_password": "secret-work",
	})
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, secondaryAcct.ID, "succeeded")

	deliverToSecondary := func(from, subject, msgID, method, ics string) string {
		t.Helper()
		raw := []byte(strings.Join([]string{
			"From: " + from,
			"To: Alice Work <alice-work@example.test>",
			"Subject: " + subject,
			"Date: Tue, 01 Dec 2026 10:00:00 +0000",
			"Message-ID: <" + msgID + ">",
			"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
			"MIME-Version: 1.0",
			`Content-Type: multipart/alternative; boundary="alt"`,
			"",
			"--alt",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Invitation update.",
			"--alt",
			"Content-Type: text/calendar; charset=utf-8; method=" + method,
			"",
			ics,
			"--alt--",
			"",
		}, "\r\n"))
		if _, err := secondaryBox.Deliver("INBOX", raw); err != nil {
			t.Fatal(err)
		}
		triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, secondaryAcct.ID, "succeeded")
		inbox := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, secondaryAcct.ID)["INBOX"]
		page := listMailMessagesHTTP(t, f.isolationFixture, f.aliceCookie, "folder_id="+inbox.ID)
		for _, m := range page.Items {
			if m.Subject == subject {
				return m.ID
			}
		}
		t.Fatalf("%q not found in secondary INBOX: %+v", subject, page.Items)
		return ""
	}

	recICS := strings.ReplaceAll(imipFixture(t, "request-recurring.ics"), "alice@example.test", "alice-work@example.test")
	const origThreadMsgID = "orig-work-recurring@example.com"
	inviteID := deliverToSecondary("Ada Organizer <ada@example.com>", "Invitation: Weekly sync", origThreadMsgID, "REQUEST", recICS)

	accepted := postMailInvitation(t, f.isolationFixture, mailInvitationPath(inviteID)+"/response", map[string]any{
		"status":      "accepted",
		"calendar_id": cal.ID,
	}, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)
	series := getCalendarEventDoc(t, f.isolationFixture, accepted.Saved.EventID, http.StatusOK)

	// Decline ONLY the 2nd occurrence (2026-12-14T16:00:00Z) silently into partial Calendar Trash.
	const occ2 = "2026-12-14T16:00:00Z"
	const occ3 = "2026-12-21T16:00:00Z"
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = series.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", map[string]any{
		"status":        "declined",
		"scope":         "occurrence",
		"recurrence_id": occ2,
		"notify":        false,
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	occ2TrashID := resp.Header.Get("X-Outpost-Trash-Id")
	if occ2TrashID == "" || occ2TrashID == series.ID {
		t.Fatalf("expected partial Trash ID for occ2, got %q", occ2TrashID)
	}

	// Deliver a VERIFIED CANCEL for the SAME UID to Alice's PRIMARY account (must still be ignored for secondary account's invite!)
	// AND a newer verified single-occurrence REQUEST for occ2 to Alice's SECONDARY account (Studio B).
	wrongAcctCancelICS := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"METHOD:CANCEL",
		"BEGIN:VEVENT",
		"UID:weekly-sync@example.com",
		"DTSTAMP:20261205T000000Z",
		"SEQUENCE:9",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"SUMMARY:Weekly sync",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Canceled on primary", "wrong-acct-can@example.com", "CANCEL", wrongAcctCancelICS,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")

	occ2UpdateICS := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:weekly-sync@example.com",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTAMP:20261204T000000Z",
		"SEQUENCE:1",
		"DTSTART:20261214T180000Z",
		"DTEND:20261214T183000Z",
		"SUMMARY:Weekly sync (Studio B)",
		"LOCATION:Studio B",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice-work@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	deliverToSecondary("Ada Organizer <ada@example.com>", "Updated: Weekly sync (Studio B)", "occ2-upd@example.com", "REQUEST", occ2UpdateICS)

	// Restore occ2 -> reconciles Studio B with PARTSTAT=DECLINED, ignores primary account's CANCEL, returns recurrence_id!
	_, restoredOcc2 := restoreCalendarTrashHTTP(t, f.isolationFixture, occ2TrashID)
	if restoredOcc2.ID != series.ID || restoredOcc2.RecurrenceID != occ2 || !restoredOcc2.WasDeclined || restoredOcc2.IsPast || restoredOcc2.OrganizerCancelled || !restoredOcc2.ReconciledUpdate || restoredOcc2.Participation != "declined" {
		t.Fatalf("restored occ2 = {id:%q rid:%q declined:%v past:%v cancelled:%v reconciled:%v part:%q}",
			restoredOcc2.ID, restoredOcc2.RecurrenceID, restoredOcc2.WasDeclined, restoredOcc2.IsPast, restoredOcc2.OrganizerCancelled, restoredOcc2.ReconciledUpdate, restoredOcc2.Participation)
	}
	if !strings.Contains(restoredOcc2.ICalendar, "LOCATION:Studio B") || !strings.Contains(restoredOcc2.ICalendar, "PARTSTAT=DECLINED") {
		t.Fatalf("restored occ2 missing Studio B or PARTSTAT=DECLINED:\n%s", restoredOcc2.ICalendar)
	}

	// Now Accept occ2 -> sends single-occurrence iMIP reply from alice-work@example.test on the original thread!
	h["If-Match"] = restoredOcc2.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+restoredOcc2.ID+"/response", map[string]any{
		"status":        "accepted",
		"scope":         "occurrence",
		"recurrence_id": restoredOcc2.RecurrenceID,
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)

	sent := f.fake.SMTPMessages()
	if len(sent) != 2 {
		t.Fatalf("SMTP count = %d, want 2 (initial series accept + restored occ2 accept)", len(sent))
	}
	occ2Sent := sent[1]
	if occ2Sent.From != "alice-work@example.test" {
		t.Fatalf("occ2 reply From = %q, want alice-work@example.test", occ2Sent.From)
	}
	if !strings.Contains(string(occ2Sent.Data), "In-Reply-To: <"+origThreadMsgID+">") {
		t.Fatalf("occ2 reply missing original thread In-Reply-To:\n%s", string(occ2Sent.Data))
	}
	occ2ReplyPart, _ := sentCalendarPart(t, occ2Sent.Data)
	assertICal(t, "occ2 accept reply", occ2ReplyPart,
		"METHOD:REPLY",
		"UID:weekly-sync@example.com",
		"RECURRENCE-ID:20261214T160000Z",
		"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:alice-work@example.test",
	)

	// Also verify fallback standalone occurrence restore (parent series deleted) -> Maybe reply still uses
	// original receiving Mail Account + original thread + RECURRENCE-ID!
	seriesNow := getCalendarEventDoc(t, f.isolationFixture, series.ID, http.StatusOK)
	h["If-Match"] = seriesNow.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+series.ID+"/response", map[string]any{
		"status":        "declined",
		"scope":         "occurrence",
		"recurrence_id": occ3,
		"notify":        false,
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	occ3TrashID := resp.Header.Get("X-Outpost-Trash-Id")

	seriesBeforeDel := getCalendarEventDoc(t, f.isolationFixture, series.ID, http.StatusOK)
	h["If-Match"] = seriesBeforeDel.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, calendarEventsPath+"/"+series.ID+"?scope=series", map[string]any{"notify": false}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	_, restoredOcc3 := restoreCalendarTrashHTTP(t, f.isolationFixture, occ3TrashID)
	if restoredOcc3.RecurrenceID != occ3 || !restoredOcc3.WasDeclined || restoredOcc3.IsPast || restoredOcc3.Participation != "declined" {
		t.Fatalf("standalone occ3 restore = {rid:%q declined:%v past:%v part:%q}",
			restoredOcc3.RecurrenceID, restoredOcc3.WasDeclined, restoredOcc3.IsPast, restoredOcc3.Participation)
	}
	h["If-Match"] = restoredOcc3.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+restoredOcc3.ID+"/response", map[string]any{
		"status":        "tentative",
		"scope":         "occurrence",
		"recurrence_id": restoredOcc3.RecurrenceID,
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)

	sent = f.fake.SMTPMessages()
	if len(sent) != 3 {
		t.Fatalf("SMTP count = %d, want 3 (+ standalone occ3 Maybe)", len(sent))
	}
	occ3Sent := sent[2]
	if occ3Sent.From != "alice-work@example.test" {
		t.Fatalf("standalone occ3 reply From = %q, want alice-work@example.test", occ3Sent.From)
	}
	if !strings.Contains(string(occ3Sent.Data), "In-Reply-To: <"+origThreadMsgID+">") {
		t.Fatalf("standalone occ3 reply missing original thread In-Reply-To:\n%s", string(occ3Sent.Data))
	}
	occ3ReplyPart, _ := sentCalendarPart(t, occ3Sent.Data)
	assertICal(t, "standalone occ3 maybe reply", occ3ReplyPart,
		"METHOD:REPLY",
		"UID:weekly-sync@example.com",
		"RECURRENCE-ID:20261221T160000Z",
		"ATTENDEE;CN=Alice;PARTSTAT=TENTATIVE:mailto:alice-work@example.test",
	)

	// Minor #13: End-to-end HTTP test for single-occurrence METHOD:CANCEL on restore
	// (declined occurrence superseded by a verified single-occurrence CANCEL reports organizer_cancelled=true
	// with recurrence_id set and does NOT re-attach onto the live series).
	recCancelICS := strings.ReplaceAll(recICS, "weekly-sync@example.com", "weekly-sync-occ-cancel@example.com")
	cancelSeriesInviteID := deliverToSecondary("Ada Organizer <ada@example.com>", "Invitation: Weekly cancel occ", "orig-occ-can@example.com", "REQUEST", recCancelICS)
	accCancelSeries := postMailInvitation(t, f.isolationFixture, mailInvitationPath(cancelSeriesInviteID)+"/response", map[string]any{
		"status":      "accepted",
		"calendar_id": cal.ID,
	}, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)
	canSeries := getCalendarEventDoc(t, f.isolationFixture, accCancelSeries.Saved.EventID, http.StatusOK)

	h["If-Match"] = canSeries.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+canSeries.ID+"/response", map[string]any{
		"status":        "declined",
		"scope":         "occurrence",
		"recurrence_id": occ2,
		"notify":        false,
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	canOcc2TrashID := resp.Header.Get("X-Outpost-Trash-Id")

	occ2CancelICS := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"METHOD:CANCEL",
		"BEGIN:VEVENT",
		"UID:weekly-sync-occ-cancel@example.com",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTAMP:20261205T000000Z",
		"SEQUENCE:1",
		"DTSTART:20261214T160000Z",
		"DTEND:20261214T163000Z",
		"SUMMARY:Weekly sync",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice:mailto:alice-work@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	deliverToSecondary("Ada Organizer <ada@example.com>", "Canceled: Dec 14 Weekly sync", "occ2-can-http@example.com", "CANCEL", occ2CancelICS)

	canOcc2Resp, canOcc2Doc := restoreCalendarTrashHTTP(t, f.isolationFixture, canOcc2TrashID)
	if !canOcc2Doc.OrganizerCancelled || !canOcc2Doc.WasDeclined || canOcc2Doc.IsPast || canOcc2Doc.RecurrenceID != occ2 || canOcc2Resp.Header.Get("ETag") != "" {
		t.Fatalf("canceled single-occurrence HTTP restore = {cancelled:%v declined:%v past:%v rid:%q etag:%q}",
			canOcc2Doc.OrganizerCancelled, canOcc2Doc.WasDeclined, canOcc2Doc.IsPast, canOcc2Doc.RecurrenceID, canOcc2Resp.Header.Get("ETag"))
	}
	// Verify occ2 was NOT re-attached onto live parent series.
	liveAfterCanOcc2 := getCalendarEventDoc(t, f.isolationFixture, canSeries.ID, http.StatusOK)
	if !strings.Contains(liveAfterCanOcc2.ICalendar, "EXDATE") {
		t.Fatalf("expected live parent series to keep EXDATE excluding canceled occ2:\n%s", liveAfterCanOcc2.ICalendar)
	}
}
