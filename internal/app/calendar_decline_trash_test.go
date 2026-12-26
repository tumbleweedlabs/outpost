package app_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func listCalendarTrashHTTP(t *testing.T, f isolationFixture) []httpapi.CalendarTrashItemResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/calendar/trash", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []httpapi.CalendarTrashItemResource `json:"items"`
	}](t, body).Items
}

func TestCalendarDeclineToTrashHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	// 1. Accept an emailed invite so it sits live in Calendar, then decline with notify:true + comment + Idempotency-Key.
	inviteID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Design review", "decline-http-1@example.com", "REQUEST", imipFixture(t, "request-timezone.ics"))
	accepted := postMailInvitation(t, f.isolationFixture, mailInvitationPath(inviteID)+"/response", map[string]any{
		"status":      "accepted",
		"calendar_id": cal.ID,
	}, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)
	event := getCalendarEventDoc(t, f.isolationFixture, accepted.Saved.EventID, http.StatusOK)

	const key1 = "11111111-2222-4333-8444-555555555501"
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = event.ETag
	headers["Idempotency-Key"] = key1
	declinePayload := map[string]any{
		"status":  "declined",
		"notify":  true,
		"comment": "Traveling that afternoon",
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+event.ID+"/response", declinePayload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	declinedDoc := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	trashHeader := resp.Header.Get("X-Outpost-Trash-Id")
	if declinedDoc.Participation != "declined" || trashHeader != event.ID {
		t.Fatalf("decline response = part:%q X-Outpost-Trash-Id:%q, want declined/%q", declinedDoc.Participation, trashHeader, event.ID)
	}
	waitSendAndFollowupSync(t, f.stream)

	// Verify 1 decline email sent containing plain-text comment in body AND RFC 5545 COMMENT on VEVENT.
	sent := f.fake.SMTPMessages()
	if len(sent) != 2 {
		t.Fatalf("SMTP count = %d, want 2 (accept + decline)", len(sent))
	}
	if !strings.Contains(string(sent[1].Data), "Traveling that afternoon") {
		t.Fatalf("decline email body missing plain-text comment:\n%s", string(sent[1].Data))
	}
	replyPart, _ := sentCalendarPart(t, sent[1].Data)
	assertICal(t, "decline reply", replyPart, "METHOD:REPLY", "ATTENDEE;CN=Alice;PARTSTAT=DECLINED:mailto:alice@example.test", "COMMENT:Traveling that afternoon")

	// Event moved out of live Calendar and into Calendar Trash with trash_reason='decline'.
	getCalendarEventDoc(t, f.isolationFixture, event.ID, http.StatusNotFound)
	trashItems := listCalendarTrashHTTP(t, f.isolationFixture)
	if len(trashItems) != 1 || trashItems[0].ID != event.ID || trashItems[0].TrashReason != "decline" {
		t.Fatalf("calendar trash after decline = %+v", trashItems)
	}

	// Replaying the same Idempotency-Key after moving to Trash returns the exact saved 200 + X-Outpost-Trash-Id with zero duplicate email.
	replayResp, replayBody := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+event.ID+"/response", declinePayload, f.aliceCookie, headers)
	assertAccountStatus(t, replayResp, replayBody, http.StatusOK, "")
	if replayResp.Header.Get("X-Outpost-Trash-Id") != event.ID {
		t.Fatalf("replayed X-Outpost-Trash-Id = %q, want %q", replayResp.Header.Get("X-Outpost-Trash-Id"), event.ID)
	}
	if n := countOutbox(t, f.isolationFixture); n != 2 {
		t.Fatalf("outbox count after replay = %d, want 2", n)
	}

	// Reusing key1 with notify=false returns 422 idempotency_key_reused.
	conflictResp, conflictBody := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+event.ID+"/response", map[string]any{
		"status": "declined",
		"notify": false,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, conflictResp, conflictBody, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// 2. Legacy {status: "declined"} without notify/comment still notifies, returns 200 event body, moves to Trash,
	//    and matches a pre-upgrade 3-field idempotency hash!
	ics2 := strings.ReplaceAll(imipFixture(t, "request-timezone.ics"), "design-review-1@example.com", "design-review-legacy@example.com")
	invite2ID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Legacy decline", "decline-http-2@example.com", "REQUEST", ics2)
	accepted2 := postMailInvitation(t, f.isolationFixture, mailInvitationPath(invite2ID)+"/response", map[string]any{
		"status":      "accepted",
		"calendar_id": cal.ID,
	}, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)
	event2 := getCalendarEventDoc(t, f.isolationFixture, accepted2.Saved.EventID, http.StatusOK)

	// Seed a pre-upgrade idempotency_keys row using the exact pre-upgrade 3-field request hash.
	const upgradeKey = "11111111-2222-4333-8444-555555555502"
	preUpgradeReqBytes, _ := json.Marshal(struct {
		Status       string `json:"status"`
		Scope        string `json:"scope"`
		RecurrenceID string `json:"recurrence_id"`
	}{Status: "declined", Scope: "", RecurrenceID: ""})
	preUpgradeSum := sha256.Sum256(preUpgradeReqBytes)
	preUpgradeHash := hex.EncodeToString(preUpgradeSum[:])
	savedDoc := event2
	savedDoc.Participation = "declined"
	savedBody, _ := json.Marshal(savedDoc)
	engine := httpx.IdempotencyEngine{Cipher: f.ti.Crypto, Clock: f.ti.Clock}
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return engine.Remember(ctx, q, httpx.RememberRequest{
			UserID: f.alice.ID,
			Key: httpx.IdempotencyKey{
				WorkspaceID: f.alice.WorkspaceID,
				Method:      http.MethodPost,
				Path:        calendarEventsPath + "/" + event2.ID + "/response",
				Key:         upgradeKey,
			},
			RequestHash:        preUpgradeHash,
			ProtectRequestHash: true,
			Status:             http.StatusOK,
			Body:               savedBody,
		})
	}); err != nil {
		t.Fatalf("seed pre-upgrade idempotency key: %v", err)
	}
	upgradeHeaders := sameOriginHeaders(f.ti)
	upgradeHeaders["If-Match"] = event2.ETag
	upgradeHeaders["Idempotency-Key"] = upgradeKey
	upResp, upBody := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+event2.ID+"/response", map[string]any{"status": "declined"}, f.aliceCookie, upgradeHeaders)
	assertAccountStatus(t, upResp, upBody, http.StatusOK, "")
	if got := decodeIsolation[httpapi.CalendarEventDocument](t, upBody); got.Participation != "declined" || got.ID != event2.ID {
		t.Fatalf("upgrade-spanning replay = %+v", got)
	}
	if n := countOutbox(t, f.isolationFixture); n != 3 {
		t.Fatalf("upgrade-spanning replay queued extra email: outbox=%d, want 3", n)
	}

	// 3. Silent decline (notify:false) moves event2 to Trash with ZERO additional Outbox rows.
	silentHeaders := sameOriginHeaders(f.ti)
	silentHeaders["If-Match"] = event2.ETag
	silentResp, silentBody := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+event2.ID+"/response", map[string]any{
		"status": "declined",
		"notify": false,
	}, f.aliceCookie, silentHeaders)
	assertAccountStatus(t, silentResp, silentBody, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 3 {
		t.Fatalf("silent decline queued email: outbox=%d, want 3", n)
	}
	getCalendarEventDoc(t, f.isolationFixture, event2.ID, http.StatusNotFound)
}

func TestReceivedInvitationDeleteDeclineHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	// Deliver and accept a recurring received invitation.
	inviteID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Weekly sync", "del-rec-1@example.com", "REQUEST", imipFixture(t, "request-recurring.ics"))
	accepted := postMailInvitation(t, f.isolationFixture, mailInvitationPath(inviteID)+"/response", map[string]any{
		"status":      "accepted",
		"calendar_id": cal.ID,
	}, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)
	series := getCalendarEventDoc(t, f.isolationFixture, accepted.Saved.EventID, http.StatusOK)

	// 1. Recurring Received Invitation DELETE rejects scope="following" when decline params are supplied.
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = series.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodDelete,
		calendarEventsPath+"/"+series.ID+"?scope=following&recurrence_id="+url.QueryEscape("2026-12-14T16:00:00Z"),
		map[string]any{"notify": true}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_recurrence_scope")

	// 2. DELETE single occurrence with notify:true + comment + Idempotency-Key -> 204 + X-Outpost-Trash-Id + 1 reply with COMMENT.
	const occKey = "22222222-3333-4444-8555-666666666601"
	h["Idempotency-Key"] = occKey
	occPath := calendarEventsPath + "/" + series.ID + "?scope=occurrence&recurrence_id=" + url.QueryEscape("2026-12-14T16:00:00Z")
	occBody := map[string]any{"notify": true, "comment": "Out of office Monday"}
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, occPath, occBody, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	occTrashID := resp.Header.Get("X-Outpost-Trash-Id")
	if occTrashID == "" || occTrashID == series.ID {
		t.Fatalf("expected unique partial Trash ID header, got %q", occTrashID)
	}
	waitSendAndFollowupSync(t, f.stream)
	sent := f.fake.SMTPMessages()
	if len(sent) != 2 || !strings.Contains(string(sent[1].Data), "Out of office Monday") {
		t.Fatalf("expected 2nd SMTP message with comment, got %d messages", len(sent))
	}
	replyPart, _ := sentCalendarPart(t, sent[1].Data)
	assertICal(t, "delete occ reply", replyPart, "METHOD:REPLY", "RECURRENCE-ID:20261214T160000Z", "COMMENT:Out of office Monday", "ATTENDEE;CN=Alice;PARTSTAT=DECLINED:mailto:alice@example.test")

	// Retrying DELETE with the same Idempotency-Key + stale If-Match replays 204 + identical X-Outpost-Trash-Id with zero duplicate email!
	replayResp, replayBody := doJSONReq(t, f.ti, http.MethodDelete, occPath, occBody, f.aliceCookie, h)
	assertAccountStatus(t, replayResp, replayBody, http.StatusNoContent, "")
	if replayResp.Header.Get("X-Outpost-Trash-Id") != occTrashID {
		t.Fatalf("replayed DELETE X-Outpost-Trash-Id = %q, want %q", replayResp.Header.Get("X-Outpost-Trash-Id"), occTrashID)
	}
	if n := countOutbox(t, f.isolationFixture); n != 2 {
		t.Fatalf("outbox count after DELETE replay = %d, want 2", n)
	}

	// Reusing occKey with notify=false returns 422 idempotency_key_reused.
	conflictResp, conflictBody := doJSONReq(t, f.ti, http.MethodDelete, occPath, map[string]any{"notify": false}, f.aliceCookie, h)
	assertAccountStatus(t, conflictResp, conflictBody, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// 3. DELETE whole series with notify:false moves series to Trash with ZERO new Outbox rows.
	seriesNow := getCalendarEventDoc(t, f.isolationFixture, series.ID, http.StatusOK)
	h2 := sameOriginHeaders(f.ti)
	h2["If-Match"] = seriesNow.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, calendarEventsPath+"/"+series.ID+"?scope=series", map[string]any{"notify": false}, f.aliceCookie, h2)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	if resp.Header.Get("X-Outpost-Trash-Id") != series.ID || countOutbox(t, f.isolationFixture) != 2 {
		t.Fatalf("series silent DELETE: trashID=%q outbox=%d", resp.Header.Get("X-Outpost-Trash-Id"), countOutbox(t, f.isolationFixture))
	}

	// 4. Legacy plain DELETE (no body or empty {} body) on recurring Received Invitation still accepts scope="following" and queues zero emails.
	legacyICS := strings.ReplaceAll(imipFixture(t, "request-recurring.ics"), "weekly-sync@example.com", "weekly-sync-legacy@example.com")
	legacyInviteID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Legacy Weekly", "del-rec-legacy@example.com", "REQUEST", legacyICS)
	legacyAccepted := postMailInvitation(t, f.isolationFixture, mailInvitationPath(legacyInviteID)+"/response", map[string]any{
		"status":      "accepted",
		"calendar_id": cal.ID,
	}, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)
	legacySeries := getCalendarEventDoc(t, f.isolationFixture, legacyAccepted.Saved.EventID, http.StatusOK)
	hLegacy := sameOriginHeaders(f.ti)
	hLegacy["If-Match"] = legacySeries.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete,
		calendarEventsPath+"/"+legacySeries.ID+"?scope=following&recurrence_id="+url.QueryEscape("2026-12-14T16:00:00Z"),
		map[string]any{}, f.aliceCookie, hLegacy)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	if n := countOutbox(t, f.isolationFixture); n != 3 {
		t.Fatalf("legacy empty-body DELETE queued email: outbox=%d, want 3", n)
	}

	// 5. Solo recurring event keeps 3-way delete (including scope=following) unchanged.
	solo := createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Solo standup",
		"start":       "2027-04-05T10:00:00",
		"end":         "2027-04-05T10:30:00",
		"timezone":    "UTC",
		"recurrence":  map[string]any{"frequency": "weekly", "count": 4},
	}, "")
	hSolo := sameOriginHeaders(f.ti)
	hSolo["If-Match"] = solo.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete,
		calendarEventsPath+"/"+solo.ID+"?scope=following&recurrence_id="+url.QueryEscape("2027-04-12T10:00:00Z"),
		nil, f.aliceCookie, hSolo)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
}

func TestMailInviteCardDeclineToTrashHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	inviteID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Design review", "mail-decline-1@example.com", "REQUEST", imipFixture(t, "request-timezone.ics"))
	respPath := mailInvitationPath(inviteID) + "/response"

	// 1. Declining a never-saved invite with notify:true + comment + Idempotency-Key creates 1 Trash row, 0 live rows, 1 reply.
	const key1 = "33333333-4444-4555-8666-777777777701"
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = key1
	payload := map[string]any{
		"status":      "declined",
		"calendar_id": cal.ID,
		"notify":      true,
		"comment":     "Double booked",
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, respPath, payload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	view := decodeIsolation[struct {
		Invitation *httpapi.MailInvitation `json:"invitation"`
	}](t, body).Invitation
	trashID := resp.Header.Get("X-Outpost-Trash-Id")
	if view == nil || view.Status != "declined" || view.Saved == nil || !view.Saved.Trashed || trashID == "" || trashID != view.Saved.EventID {
		t.Fatalf("mail decline view = %+v, X-Outpost-Trash-Id = %q", view, trashID)
	}
	waitSendAndFollowupSync(t, f.stream)
	sent := f.fake.SMTPMessages()
	if len(sent) != 1 || !strings.Contains(string(sent[0].Data), "Double booked") {
		t.Fatalf("expected 1 SMTP reply with comment, got %d", len(sent))
	}
	replyPart, _ := sentCalendarPart(t, sent[0].Data)
	assertICal(t, "mail decline reply", replyPart, "METHOD:REPLY", "ATTENDEE;CN=Alice;PARTSTAT=DECLINED:mailto:alice@example.test", "COMMENT:Double booked")

	// Replaying with key1 returns identical 200 + X-Outpost-Trash-Id and zero duplicate Outbox/Trash rows.
	replayResp, replayBody := doJSONReq(t, f.ti, http.MethodPost, respPath, payload, f.aliceCookie, headers)
	assertAccountStatus(t, replayResp, replayBody, http.StatusOK, "")
	if replayResp.Header.Get("X-Outpost-Trash-Id") != trashID || countOutbox(t, f.isolationFixture) != 1 {
		t.Fatalf("mail decline replay: trashID=%q outbox=%d", replayResp.Header.Get("X-Outpost-Trash-Id"), countOutbox(t, f.isolationFixture))
	}
	if len(listCalendarTrashHTTP(t, f.isolationFixture)) != 1 {
		t.Fatalf("expected exactly 1 Calendar Trash row after never-saved mail decline")
	}

	// 2. GET invite card tracks the trashed declined copy ("You declined": status="declined", saved.trashed=true).
	readView := getMailInvitation(t, f.isolationFixture, inviteID)
	if readView.Status != "declined" || readView.Saved == nil || !readView.Saved.Trashed || !readView.CanReply {
		t.Fatalf("GET trashed invite card = %+v", readView)
	}

	// 3. Choosing Maybe from the card brings the copy back LIVE without creating a duplicate.
	maybeView := postMailInvitation(t, f.isolationFixture, respPath, map[string]any{"status": "tentative"}, http.StatusOK, "")
	if maybeView.Status != "tentative" || maybeView.Saved == nil || maybeView.Saved.Trashed {
		t.Fatalf("after Maybe bring-back-live = %+v", maybeView)
	}
	waitSendAndFollowupSync(t, f.stream)
	getCalendarEventDoc(t, f.isolationFixture, maybeView.Saved.EventID, http.StatusOK)
	if len(listCalendarTrashHTTP(t, f.isolationFixture)) != 0 {
		t.Fatalf("expected 0 Trash rows after Maybe brought copy back live")
	}

	// 4. Decline again silently (notify:false) -> moves back to Trash with 0 new emails.
	silentView := postMailInvitation(t, f.isolationFixture, respPath, map[string]any{
		"status": "declined",
		"notify": false,
	}, http.StatusOK, "")
	if silentView.Status != "declined" || silentView.Saved == nil || !silentView.Saved.Trashed || countOutbox(t, f.isolationFixture) != 2 {
		t.Fatalf("silent mail decline = (%+v, outbox=%d)", silentView, countOutbox(t, f.isolationFixture))
	}

	// 5. Upgrade-spanning idempotency hash check on Mail Invite Card (absent notify/comment matches legacy 2-field hash).
	const upgradeKey = "33333333-4444-4555-8666-777777777702"
	legacyReqBytes, _ := json.Marshal(struct {
		Status     string `json:"status"`
		CalendarID string `json:"calendar_id"`
	}{Status: "declined", CalendarID: cal.ID})
	legacySum := sha256.Sum256(legacyReqBytes)
	legacyHash := hex.EncodeToString(legacySum[:])
	savedRespBody, _ := json.Marshal(struct {
		Invitation *httpapi.MailInvitation `json:"invitation"`
	}{Invitation: silentView})
	engine := httpx.IdempotencyEngine{Cipher: f.ti.Crypto, Clock: f.ti.Clock}
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return engine.Remember(ctx, q, httpx.RememberRequest{
			UserID: f.alice.ID,
			Key: httpx.IdempotencyKey{
				WorkspaceID: f.alice.WorkspaceID,
				Method:      http.MethodPost,
				Path:        respPath,
				Key:         upgradeKey,
			},
			RequestHash:        legacyHash,
			ProtectRequestHash: true,
			Status:             http.StatusOK,
			Body:               savedRespBody,
		})
	}); err != nil {
		t.Fatalf("seed legacy mail idempotency key: %v", err)
	}
	upHeaders := sameOriginHeaders(f.ti)
	upHeaders["Idempotency-Key"] = upgradeKey
	upResp, upBody := doJSONReq(t, f.ti, http.MethodPost, respPath, map[string]any{"status": "declined", "calendar_id": cal.ID}, f.aliceCookie, upHeaders)
	assertAccountStatus(t, upResp, upBody, http.StatusOK, "")
	if countOutbox(t, f.isolationFixture) != 2 {
		t.Fatalf("legacy mail replay queued email: outbox=%d", countOutbox(t, f.isolationFixture))
	}

	// 6. Trusted METHOD:CANCEL marks the trashed copy canceled!
	cancelID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Canceled: Design review", "mail-cancel-1@example.com", "CANCEL", imipFixture(t, "cancel.ics"))
	cancelBefore := getMailInvitation(t, f.isolationFixture, cancelID)
	if !cancelBefore.CanApply || !cancelBefore.Trusted {
		t.Fatalf("cancel card before apply = %+v", cancelBefore)
	}
	cancelAfter := postMailInvitation(t, f.isolationFixture, mailInvitationPath(cancelID)+"/apply", nil, http.StatusOK, "")
	if cancelAfter.CanApply || cancelAfter.Saved == nil || !cancelAfter.Saved.Cancelled {
		t.Fatalf("cancel card after apply = %+v", cancelAfter)
	}
	origAfterCancel := getMailInvitation(t, f.isolationFixture, inviteID)
	if origAfterCancel.CanReply || origAfterCancel.ReplyBlocked != "The organizer cancelled this event." || origAfterCancel.Saved == nil || !origAfterCancel.Saved.Cancelled {
		t.Fatalf("original invite card after cancel = %+v", origAfterCancel)
	}
	trashAfterCancel := listCalendarTrashHTTP(t, f.isolationFixture)
	if len(trashAfterCancel) != 1 || trashAfterCancel[0].CancelledAt == "" {
		t.Fatalf("trash item after trusted cancel = %+v, want cancelled_at set", trashAfterCancel)
	}
	// Verify DB row directly has cancelled_at and trash_reason='decline'.
	row, err := f.ti.DB.Queries().GetCalendarEventTrash(t.Context(), sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: f.alice.WorkspaceID,
		ID:          trashAfterCancel[0].ID,
		Cutoff:      f.ti.Clock.Now().Add(-30 * 24 * time.Hour).UTC().Format(time.RFC3339),
	})
	if err != nil || row.TrashReason != "decline" || row.CancelledAt == "" {
		t.Fatalf("trashed DB row after cancel = (%+v, %v)", row, err)
	}
}
