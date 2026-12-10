package app_test

import (
	"context"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailScheduledPath = "/api/v1/mail/scheduled"

type mailScheduledPage struct {
	Items      []mail.MailOutboxResource `json:"items"`
	NextCursor string                    `json:"next_cursor"`
	TotalCount int64                     `json:"total_count"`
}

func (f composeFixture) scheduleSend(t *testing.T, draftID string, deliverAt time.Time, extraHeaders ...string) (int, []byte, mail.MailOutboxResource) {
	t.Helper()
	body := map[string]any{"deliver_at": deliverAt.UTC().Format(time.RFC3339)}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+draftID+"/send", body, f.aliceCookie, f.headers(extraHeaders...))
	if resp.StatusCode != http.StatusAccepted {
		return resp.StatusCode, raw, mail.MailOutboxResource{}
	}
	return resp.StatusCode, raw, decodeIsolation[mail.MailOutboxResource](t, raw)
}

func (f composeFixture) listScheduled(t *testing.T, query string) mailScheduledPage {
	t.Helper()
	path := mailScheduledPath
	if query != "" {
		path += "?" + query
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[mailScheduledPage](t, raw)
}

func (f composeFixture) reschedule(t *testing.T, outboxID string, deliverAt time.Time, wantStatus int, wantCode string, extraHeaders ...string) mail.MailOutboxResource {
	t.Helper()
	body := map[string]any{"deliver_at": deliverAt.UTC().Format(time.RFC3339)}
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, mailScheduledPath+"/"+outboxID, body, f.aliceCookie, f.headers(extraHeaders...))
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusOK {
		return mail.MailOutboxResource{}
	}
	return decodeIsolation[mail.MailOutboxResource](t, raw)
}

// waitForNoDueSendJobs waits until no mail.send job is running or due on the
// test clock, so a negative SMTP check cannot race a wrongly-due send job.
func waitForNoDueSendJobs(t *testing.T, ti *testutil.TestInstance) {
	t.Helper()
	for {
		var due int
		if err := ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT count(*) FROM jobs WHERE kind = ? AND (status = 'running' OR (status = 'queued' AND run_at <= ?))`,
			mail.KindSendMessage, db.FormatTime(ti.Clock.Now().UTC()),
		).Scan(&due); err != nil {
			t.Fatalf("count due send jobs: %v", err)
		}
		if due == 0 {
			return
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for due send jobs (remaining=%d): %v", due, err)
		}
		runtime.Gosched()
	}
}

// TestMailScheduleSendHTTP schedules messages for the future, verifies they
// stay in Scheduled (not Outbox) until deliver_at, and delivers them on the
// test clock with no tab open.
func TestMailScheduleSendHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, map[string]any{"saves_sent_mail": true})
	f.setUndoDelay(t, 10)

	// Past or current deliver_at is rejected and leaves the draft intact.
	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Later note",
		"body_html": "<p>See you tomorrow</p>",
	})
	now := f.ti.Clock.Now().UTC()
	status, raw, _ := f.scheduleSend(t, d.ID, now)
	if status != http.StatusUnprocessableEntity || !strings.Contains(string(raw), "mail_schedule_time_passed") {
		t.Fatalf("scheduling at now = %d %s, want 422 mail_schedule_time_passed", status, string(raw))
	}
	status, raw, _ = f.scheduleSend(t, d.ID, now.Add(-time.Minute))
	if status != http.StatusUnprocessableEntity || !strings.Contains(string(raw), "mail_schedule_time_passed") {
		t.Fatalf("scheduling in the past = %d %s, want 422 mail_schedule_time_passed", status, string(raw))
	}

	// Schedule two messages; Scheduled lists them soonest first with total_count.
	laterTime := now.Add(5 * time.Hour).Truncate(time.Second)
	soonerTime := now.Add(2 * time.Hour).Truncate(time.Second)

	status, raw, oLater := f.scheduleSend(t, d.ID, laterTime, "Idempotency-Key", "c6d1b642-81a0-4a88-90b5-1a1a1a1a1a01")
	if status != http.StatusAccepted {
		t.Fatalf("schedule later = %d %s", status, string(raw))
	}
	if !oLater.Scheduled || oLater.Status != mail.OutboxQueued {
		t.Fatalf("scheduled entry = %+v, want scheduled=true status=queued", oLater)
	}
	gotLaterAt, err := time.Parse(time.RFC3339Nano, oLater.DeliverAt)
	if err != nil || !gotLaterAt.Equal(laterTime) {
		t.Fatalf("deliver_at = %q, want %s", oLater.DeliverAt, laterTime)
	}

	// Retrying with the same Idempotency-Key returns the same entry without duplicating.
	status, raw, oLaterRetry := f.scheduleSend(t, d.ID, laterTime, "Idempotency-Key", "c6d1b642-81a0-4a88-90b5-1a1a1a1a1a01")
	if status != http.StatusAccepted || oLaterRetry.ID != oLater.ID {
		t.Fatalf("idempotent retry = %d %+v (%s), want %s", status, oLaterRetry, string(raw), oLater.ID)
	}

	d2 := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "carol@example.test"}},
		"subject":   "Sooner note",
		"body_html": "<p>First out the door</p>",
	})
	status, raw, oSooner := f.scheduleSend(t, d2.ID, soonerTime)
	if status != http.StatusAccepted {
		t.Fatalf("schedule sooner = %d %s", status, string(raw))
	}

	// Scheduled entries do not appear in Outbox while waiting.
	if outbox := f.outboxList(t); len(outbox) != 0 {
		t.Fatalf("Outbox = %+v, want empty while scheduled messages are waiting", outbox)
	}

	// Scheduled view lists soonest first and supports keyset pagination.
	page1 := f.listScheduled(t, "limit=1")
	if page1.TotalCount != 2 || len(page1.Items) != 1 || page1.Items[0].ID != oSooner.ID || page1.NextCursor == "" {
		t.Fatalf("page1 = %+v, want total=2 item=%s with cursor", page1, oSooner.ID)
	}
	page2 := f.listScheduled(t, "limit=1&cursor="+page1.NextCursor)
	if page2.TotalCount != 2 || len(page2.Items) != 1 || page2.Items[0].ID != oLater.ID || page2.NextCursor != "" {
		t.Fatalf("page2 = %+v, want total=2 item=%s no cursor", page2, oLater.ID)
	}

	// Advance 1 hour (before soonerTime): nothing is due or sent yet.
	f.ti.Clock.Advance(time.Hour)
	waitForNoDueSendJobs(t, f.ti)
	if msgs := f.fake.SMTPMessages(); len(msgs) != 0 {
		t.Fatalf("SMTP received %d messages before deliver_at", len(msgs))
	}

	// Advance to soonerTime: only the sooner message goes out, with Date matching send time.
	f.ti.Clock.Advance(time.Hour)
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	// A keyless retry arriving after soonerTime still returns the existing entry instead of 422.
	status, raw, oSoonerRetry := f.scheduleSend(t, d2.ID, soonerTime)
	if status != http.StatusAccepted || oSoonerRetry.ID != oSooner.ID {
		t.Fatalf("late keyless retry = %d %+v (%s), want %s", status, oSoonerRetry, string(raw), oSooner.ID)
	}
	msgs := f.fake.SMTPMessages()
	if len(msgs) != 1 || !strings.Contains(string(msgs[0].Data), "Sooner note") {
		t.Fatalf("SMTP messages = %d, want only Sooner note", len(msgs))
	}
	wantDate := soonerTime.UTC().Format(time.RFC1123Z)
	if !strings.Contains(string(msgs[0].Data), "Date: "+wantDate) {
		t.Fatalf("expected Date header %q in sent message:\n%s", wantDate, string(msgs[0].Data))
	}
	if page := f.listScheduled(t, ""); page.TotalCount != 1 || len(page.Items) != 1 || page.Items[0].ID != oLater.ID {
		t.Fatalf("scheduled after first send = %+v, want only %s", page, oLater.ID)
	}

	// Advance to laterTime: second message goes out.
	f.ti.Clock.Advance(3 * time.Hour)
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if msgs := f.fake.SMTPMessages(); len(msgs) != 2 {
		t.Fatalf("SMTP received %d messages, want 2", len(msgs))
	}
	if page := f.listScheduled(t, ""); page.TotalCount != 0 || len(page.Items) != 0 {
		t.Fatalf("scheduled after both sent = %+v, want empty", page)
	}
}

// TestMailScheduleRescheduleAndActionsHTTP covers rescheduling (later and
// earlier), Send now, and turning a scheduled message back into a draft while
// preserving Sending Identity, signature, attachments, inline images and
// plain-text mode.
func TestMailScheduleRescheduleAndActionsHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, map[string]any{"saves_sent_mail": true})
	f.setUndoDelay(t, 10)

	// Add a custom Sending Identity with signature so we verify it survives
	// scheduling and turning back into a draft.
	aliasSig := createSignatureHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name":      "Alice Alias",
		"body_html": "<p>-- Alice Alias</p>",
	}, http.StatusCreated, "")
	alias := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id":         f.account.ID,
		"email":              "alias@example.test",
		"display_name":       "Alice Alias",
		"new_signature_id":   aliasSig.ID,
		"reply_signature_id": aliasSig.ID,
	}, http.StatusCreated, "")

	now := f.ti.Clock.Now().UTC()

	// 1) Reschedule later, then earlier, checking validation and conflicts.
	d1 := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Movable send",
		"body_html": "<p>Reschedule me</p>",
	})
	t1 := now.Add(2 * time.Hour).Truncate(time.Second)
	status, raw, o1 := f.scheduleSend(t, d1.ID, t1)
	if status != http.StatusAccepted {
		t.Fatalf("schedule d1 = %d %s", status, string(raw))
	}

	// Past time and stale If-Match are rejected.
	f.reschedule(t, o1.ID, now, http.StatusUnprocessableEntity, "mail_schedule_time_passed")
	f.reschedule(t, o1.ID, t1.Add(time.Hour), http.StatusPreconditionFailed, "version_conflict", "If-Match", `"obx_stale-999"`)

	// Reschedule later (to now+5h): advancing to now+2h leaves the job queued in the future and sends nothing.
	tLater := now.Add(5 * time.Hour).Truncate(time.Second)
	o1 = f.reschedule(t, o1.ID, tLater, http.StatusOK, "", "If-Match", o1.ETag)
	f.ti.Clock.Advance(2 * time.Hour)
	waitForNoDueSendJobs(t, f.ti)
	if n := len(f.fake.SMTPMessages()); n != 0 {
		t.Fatalf("SMTP received %d messages at old time after rescheduling later", n)
	}

	// Reschedule earlier (to current+30m): advancing 30m sends it once.
	tEarlier := f.ti.Clock.Now().UTC().Add(30 * time.Minute).Truncate(time.Second)
	o1 = f.reschedule(t, o1.ID, tEarlier, http.StatusOK, "")
	f.ti.Clock.Advance(30 * time.Minute)
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages after rescheduling earlier, want 1", n)
	}
	// Rescheduling an already-sent entry returns 409 already_sent.
	f.reschedule(t, o1.ID, f.ti.Clock.Now().UTC().Add(time.Hour), http.StatusConflict, "already_sent")

	// A normal Undo-held Outbox entry cannot be rescheduled (409 not_scheduled).
	dUndo := f.createDraft(t, map[string]any{
		"to":      []map[string]string{{"address": "bob@example.test"}},
		"subject": "Undo held",
	})
	oUndo := f.send(t, dUndo.ID, "", http.StatusAccepted, "")
	f.reschedule(t, oUndo.ID, f.ti.Clock.Now().UTC().Add(time.Hour), http.StatusConflict, "not_scheduled")
	f.undo(t, oUndo.ID, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")

	// 2) Send now sends immediately with current Date (not future Date) and never sends twice.
	dNow := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Send right now",
		"body_html": "<p>Urgent</p>",
	})
	futureAt := f.ti.Clock.Now().UTC().Add(24 * time.Hour).Truncate(time.Second)
	status, raw, oNow := f.scheduleSend(t, dNow.ID, futureAt)
	if status != http.StatusAccepted {
		t.Fatalf("schedule dNow = %d %s", status, string(raw))
	}
	sendNowAt := f.ti.Clock.Now().UTC()
	sentNow := f.sendNow(t, oNow.ID, http.StatusOK, "")
	if sentNow.Scheduled {
		t.Fatalf("sendNow left scheduled=true: %+v", sentNow)
	}
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	msgs := f.fake.SMTPMessages()
	if len(msgs) != 2 || !strings.Contains(string(msgs[1].Data), "Send right now") {
		t.Fatalf("SMTP messages after Send now = %d, want 2", len(msgs))
	}
	wantNowDate := sendNowAt.Format(time.RFC1123Z)
	if !strings.Contains(string(msgs[1].Data), "Date: "+wantNowDate) {
		t.Fatalf("Send now kept future Date instead of %q:\n%s", wantNowDate, string(msgs[1].Data))
	}
	if page := f.listScheduled(t, ""); page.TotalCount != 0 {
		t.Fatalf("Scheduled after Send now = %+v, want empty", page)
	}

	// 3) Back to draft restores HTML draft with identity, signature, file attachment and inline image.
	dRich := f.createDraft(t, map[string]any{
		"identity_id": alias.ID,
		"to":          []map[string]string{{"address": "carol@example.test"}},
		"subject":     "Rich scheduled draft",
		"body_html":   "<p>Draft body</p>",
	})
	fileAtt := f.uploadAttachment(t, dRich.ID, "report.txt", "text/plain", []byte("quarterly numbers"), false, http.StatusCreated, "")
	inlinePNG := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82")
	inlineAtt := f.uploadAttachment(t, dRich.ID, "pixel.png", "image/png", inlinePNG, true, http.StatusCreated, "")
	richHTML := `<p>Draft body <img src="` + inlineAtt.ContentURL + `" alt="pixel"></p><div data-outpost-signature="true"><p>-- Alice Alias</p></div>`
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+dRich.ID, map[string]any{
		"account_id":  f.account.ID,
		"identity_id": alias.ID,
		"to":          []map[string]string{{"address": "carol@example.test"}},
		"subject":     "Rich scheduled draft",
		"body_html":   richHTML,
		"attachments": attachmentRefs(fileAtt.ID),
	}, f.aliceCookie, f.headers("If-Match", dRich.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	status, raw, oRich := f.scheduleSend(t, dRich.ID, f.ti.Clock.Now().UTC().Add(3*time.Hour))
	if status != http.StatusAccepted {
		t.Fatalf("schedule rich = %d %s", status, string(raw))
	}
	restoredRich := f.undo(t, oRich.ID, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")
	if restoredRich.ID != dRich.ID || restoredRich.IdentityID != alias.ID || restoredRich.PlainText ||
		!strings.Contains(restoredRich.BodyHTML, "data-outpost-signature") ||
		!strings.Contains(restoredRich.BodyHTML, inlineAtt.ContentURL) ||
		len(restoredRich.Attachments) != 2 {
		t.Fatalf("restored rich draft lost state: %+v", restoredRich)
	}

	// 4) Back to draft restores plain-text mode and plain-text signature.
	plainTrue := true
	dPlain := f.createDraft(t, map[string]any{
		"identity_id": alias.ID,
		"to":          []map[string]string{{"address": "carol@example.test"}},
		"subject":     "Plain scheduled draft",
		"plain_text":  plainTrue,
		"body_text":   "Plain hello\n\n-- \nAlice Alias",
	})
	status, raw, oPlain := f.scheduleSend(t, dPlain.ID, f.ti.Clock.Now().UTC().Add(3*time.Hour))
	if status != http.StatusAccepted {
		t.Fatalf("schedule plain = %d %s", status, string(raw))
	}
	restoredPlain := f.undo(t, oPlain.ID, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")
	if restoredPlain.ID != dPlain.ID || restoredPlain.IdentityID != alias.ID || !restoredPlain.PlainText ||
		restoredPlain.BodyText != "Plain hello\n\n-- \nAlice Alias" {
		t.Fatalf("restored plain draft lost state: %+v", restoredPlain)
	}

	// Advancing past both old schedule times sends nothing more.
	f.ti.Clock.Advance(25 * time.Hour)
	waitForNoPendingJobs(t, f.isolationFixture, mail.KindSendMessage)
	if n := len(f.fake.SMTPMessages()); n != 2 {
		t.Fatalf("SMTP received %d messages after undo and Send now, want still 2", n)
	}

	// 5) Regression fix from #334: Edit as draft on an Outbox entry without a
	// draft_id (e.g. an iMIP reply) restores under a valid drf_ ID, never "".
	wsID, _ := lookupWorkspaceForMailAccount(t, f.isolationFixture, f.account.ID)
	noDraftOutboxID := id.MustNew(id.PrefixMailOutbox)
	nowStr := db.FormatTime(f.ti.Clock.Now().UTC())
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.CreateMailOutbox(ctx, sqlcgen.CreateMailOutboxParams{
			ID:                 noDraftOutboxID,
			WorkspaceID:        wsID,
			MailAccountID:      f.account.ID,
			DraftID:            "",
			MessageIDHeader:    "imip-reply@example.test",
			Subject:            "Accepted: Design sync",
			EnvelopeFrom:       "alice@example.test",
			RecipientsJson:     `["organizer@example.test"]`,
			RawMessage:         []byte("Subject: Accepted: Design sync\r\n\r\nAccepted"),
			DraftJson:          "{}",
			DeliverAt:          nowStr,
			CalendarEventState: mail.CalendarEventStateNone,
			CreatedAt:          nowStr,
			UpdatedAt:          nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed outbox without draft_id: %v", err)
	}
	restoredNoDraft := f.undo(t, noDraftOutboxID, http.StatusOK, "")
	if !id.IsValid(id.PrefixMailDraft, restoredNoDraft.ID) || restoredNoDraft.Subject != "Accepted: Design sync" ||
		len(restoredNoDraft.To) != 1 || restoredNoDraft.To[0].Address != "organizer@example.test" {
		t.Fatalf("undo on empty draft_id outbox = %+v, want valid drf_ ID and fallback fields", restoredNoDraft)
	}
}

// TestMailScheduleRestartAndMissedTimeHTTP verifies that a scheduled message
// survives a server restart, sends immediately if its deliver_at passed while
// Outpost was down, and does not send early if deliver_at is still ahead.
func TestMailScheduleRestartAndMissedTimeHTTP(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test", "smtp.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "restart-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}
	network := testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test"))
	startAt := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

	ti1 := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithStartTime(startAt), network)
	_, cookie := setupAdminHTTP(t, ti1, "alice@example.test", "alice", isolationPassword)
	f1 := isolationFixture{ti: ti1, aliceCookie: cookie}
	stream1 := openMailSSE(t, f1, cookie)
	acct := createMailAccountHTTP(t, f1, cookie, map[string]any{
		"name": "Work", "email": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "restart-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
		"saves_sent_mail": true,
	})
	triggerMailSyncAndWaitSSE(t, f1, stream1, cookie, acct.ID, "succeeded")
	cf1 := composeFixture{isolationFixture: f1, fake: fake, box: box, stream: stream1, account: acct}

	dMissed := cf1.createDraft(t, map[string]any{
		"to":      []map[string]string{{"address": "bob@example.test"}},
		"subject": "Missed while down",
	})
	dFuture := cf1.createDraft(t, map[string]any{
		"to":      []map[string]string{{"address": "bob@example.test"}},
		"subject": "Still in the future",
	})
	if status, raw, _ := cf1.scheduleSend(t, dMissed.ID, startAt.Add(1*time.Hour)); status != http.StatusAccepted {
		t.Fatalf("schedule missed = %d %s", status, string(raw))
	}
	if status, raw, _ := cf1.scheduleSend(t, dFuture.ID, startAt.Add(3*time.Hour)); status != http.StatusAccepted {
		t.Fatalf("schedule future = %d %s", status, string(raw))
	}

	// Shut down the first Instance cleanly before either time arrives.
	if err := ti1.Instance.Close(); err != nil {
		t.Fatalf("close first instance: %v", err)
	}
	if n := len(fake.SMTPMessages()); n != 0 {
		t.Fatalf("SMTP received %d messages before restart", n)
	}

	// Restart 2 hours later: dMissed is overdue and sends once immediately;
	// dFuture is still 1 hour away and waits.
	restartedAt := startAt.Add(2 * time.Hour)
	ti2 := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithStartTime(restartedAt), network)
	msgs, err := fake.WaitSMTPMessages(t.Context(), 1)
	if err != nil {
		t.Fatalf("wait for overdue scheduled message after restart: %v", err)
	}
	if len(msgs) != 1 || !strings.Contains(string(msgs[0].Data), "Missed while down") {
		t.Fatalf("after restart got %d messages, want only Missed while down", len(msgs))
	}
	// Wait for the overdue job itself to finish committing before opening SSE
	// and advancing the clock, so its succeeded event cannot be mistaken for dFuture's.
	waitForNoDueSendJobs(t, ti2)

	// Sign in on the restarted Instance to inspect Scheduled and advance to dFuture.
	cookie2 := loginAccount(t, ti2, "alice", isolationPassword)
	f2 := isolationFixture{ti: ti2, aliceCookie: cookie2}
	stream2 := openMailSSE(t, f2, cookie2)
	cf2 := composeFixture{isolationFixture: f2, fake: fake, box: box, stream: stream2, account: acct}
	if page := cf2.listScheduled(t, ""); page.TotalCount != 1 || len(page.Items) != 1 || page.Items[0].Subject != "Still in the future" {
		t.Fatalf("Scheduled after restart = %+v, want only Still in the future", page)
	}

	ti2.Clock.Advance(1 * time.Hour)
	stream2.waitJob(t, "", mail.KindSendMessage, "succeeded")
	msgs, err = fake.WaitSMTPMessages(t.Context(), 2)
	if err != nil {
		t.Fatalf("wait for future scheduled message: %v", err)
	}
	if len(msgs) != 2 || !strings.Contains(string(msgs[1].Data), "Still in the future") {
		t.Fatalf("SMTP messages after future time = %d, want 2", len(msgs))
	}
	if page := cf2.listScheduled(t, ""); page.TotalCount != 0 {
		t.Fatalf("Scheduled after both sent = %+v, want empty", page)
	}
}

// TestMailSchedulePausedAccountAndSuspendedUserHTTP verifies that a scheduled
// send whose time arrives while its account is paused or its User is suspended
// never dials SMTP and is never dropped: it moves to Outbox as failed.
func TestMailSchedulePausedAccountAndSuspendedUserHTTP(t *testing.T) {
	t.Parallel()

	t.Run("paused account moves scheduled message to failed Outbox without dialing SMTP", func(t *testing.T) {
		t.Parallel()
		f := newComposeFixture(t, map[string]any{"saves_sent_mail": true})
		d := f.createDraft(t, map[string]any{
			"to":      []map[string]string{{"address": "bob@example.test"}},
			"subject": "Account got paused",
		})
		deliverAt := f.ti.Clock.Now().UTC().Add(1 * time.Hour).Truncate(time.Second)
		status, raw, o := f.scheduleSend(t, d.ID, deliverAt)
		if status != http.StatusAccepted {
			t.Fatalf("schedule = %d %s", status, string(raw))
		}

		// Pause the account before deliver_at arrives.
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_accounts SET state = 'reauthorization_required', last_error = ? WHERE id = ?`,
			mail.ErrMailAuthFailed.Error(), f.account.ID); err != nil {
			t.Fatalf("pause account: %v", err)
		}
		smtpBefore := f.box.SMTPAuthAttempts()

		f.ti.Clock.Advance(1 * time.Hour)
		f.stream.waitJob(t, "", mail.KindSendMessage, "failed")
		if f.box.SMTPAuthAttempts() != smtpBefore {
			t.Fatalf("paused account dialed SMTP %d times", f.box.SMTPAuthAttempts()-smtpBefore)
		}
		if len(f.fake.SMTPMessages()) != 0 {
			t.Fatalf("SMTP received %d messages from paused account", len(f.fake.SMTPMessages()))
		}
		got := f.outbox(t, o.ID)
		if got.Status != mail.OutboxFailed || got.Scheduled || got.LastError != mail.ErrMailAuthFailed.Error() {
			t.Fatalf("outbox entry = %+v, want failed and not scheduled with auth error", got)
		}
		if page := f.listScheduled(t, ""); page.TotalCount != 0 {
			t.Fatalf("Scheduled = %+v, want empty once failed into Outbox", page)
		}
		if outbox := f.outboxList(t); len(outbox) != 1 || outbox[0].ID != o.ID {
			t.Fatalf("Outbox = %+v, want preserved failed entry %s", outbox, o.ID)
		}

		// Reconnecting does not auto-send the overdue message; explicit Retry sends it once.
		reconnectHTTP(t, f.isolationFixture, f.account.ID, map[string]any{"imap_password": "compose-pw"}, http.StatusOK, "")
		waitForNoPendingJobs(t, f.isolationFixture, mail.KindSendMessage)
		if len(f.fake.SMTPMessages()) != 0 {
			t.Fatalf("reconnect auto-sent overdue message")
		}
		f.sendNow(t, o.ID, http.StatusOK, "")
		f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
		if len(f.fake.SMTPMessages()) != 1 {
			t.Fatalf("SMTP received %d messages after Retry, want 1", len(f.fake.SMTPMessages()))
		}
	})

	t.Run("suspended user moves scheduled message to failed Outbox without dialing SMTP", func(t *testing.T) {
		t.Parallel()
		f := newComposeFixture(t, map[string]any{"saves_sent_mail": true})
		d := f.createDraft(t, map[string]any{
			"to":      []map[string]string{{"address": "bob@example.test"}},
			"subject": "User got suspended",
		})
		deliverAt := f.ti.Clock.Now().UTC().Add(1 * time.Hour).Truncate(time.Second)
		status, raw, o := f.scheduleSend(t, d.ID, deliverAt)
		if status != http.StatusAccepted {
			t.Fatalf("schedule = %d %s", status, string(raw))
		}

		// Suspended in the database, so Alice's session and event stream
		// stay open for the checks after she is reactivated.
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE users SET status = 'suspended' WHERE id = ?`, f.alice.ID); err != nil {
			t.Fatalf("suspend user: %v", err)
		}
		smtpBefore := f.box.SMTPAuthAttempts()

		f.ti.Clock.Advance(1 * time.Hour)
		f.stream.waitJob(t, "", mail.KindSendMessage, "failed")
		if f.box.SMTPAuthAttempts() != smtpBefore {
			t.Fatalf("suspended user dialed SMTP %d times", f.box.SMTPAuthAttempts()-smtpBefore)
		}
		if len(f.fake.SMTPMessages()) != 0 {
			t.Fatalf("SMTP received %d messages for suspended user", len(f.fake.SMTPMessages()))
		}

		// Reactivating Alice, through the Admin API so everything that runs
		// on reactivation runs, sends nothing by itself, then or later. The
		// entry stays in Outbox as failed and says why in plain words.
		setUserStatusHTTP(t, f.isolationFixture, f.alice.ID, "active")
		waitForNoPendingJobs(t, f.isolationFixture, mail.KindSendMessage)
		f.ti.Clock.Advance(24 * time.Hour)
		waitForNoPendingJobs(t, f.isolationFixture, mail.KindSendMessage)
		if f.box.SMTPAuthAttempts() != smtpBefore || len(f.fake.SMTPMessages()) != 0 {
			t.Fatalf("reactivation auto-sent the overdue message: %d SMTP sign-ins, %d messages",
				f.box.SMTPAuthAttempts()-smtpBefore, len(f.fake.SMTPMessages()))
		}
		got := f.outbox(t, o.ID)
		if got.Status != mail.OutboxFailed || got.Scheduled || got.LastError != mail.OutboxOwnerSuspendedError {
			t.Fatalf("outbox entry for suspended user = %+v, want failed, not scheduled, with the suspended message", got)
		}
		if page := f.listScheduled(t, ""); page.TotalCount != 0 {
			t.Fatalf("Scheduled = %+v, want empty once failed into Outbox", page)
		}

		// Retry, which the message points to, sends it once.
		f.sendNow(t, o.ID, http.StatusOK, "")
		f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
		if len(f.fake.SMTPMessages()) != 1 {
			t.Fatalf("SMTP received %d messages after Retry, want 1", len(f.fake.SMTPMessages()))
		}
	})
}

// TestMailScheduleDeliveryRacesHTTP pauses the SMTP server mid-DATA so the
// delivery job is running, then fires Reschedule, Send now, and Back to draft
// concurrently to verify the message is never lost or sent twice.
func TestMailScheduleDeliveryRacesHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, map[string]any{"saves_sent_mail": true})
	d := f.createDraft(t, map[string]any{
		"to":      []map[string]string{{"address": "bob@example.test"}},
		"subject": "Race at send time",
	})
	deliverAt := f.ti.Clock.Now().UTC().Add(1 * time.Hour).Truncate(time.Second)
	status, raw, o := f.scheduleSend(t, d.ID, deliverAt)
	if status != http.StatusAccepted {
		t.Fatalf("schedule = %d %s", status, string(raw))
	}

	entered, release := f.fake.HoldNextSMTPData()
	defer release()

	f.ti.Clock.Advance(1 * time.Hour)
	select {
	case <-entered:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for delivery job to reach SMTP DATA: %v", t.Context().Err())
	}

	// While SMTP DATA is in flight: Reschedule and Back to draft are refused
	// with 409 already_sent, and Send now returns the sending entry unchanged.
	f.reschedule(t, o.ID, f.ti.Clock.Now().UTC().Add(2*time.Hour), http.StatusConflict, "already_sent")
	f.undo(t, o.ID, http.StatusConflict, "already_sent")
	gotNow := f.sendNow(t, o.ID, http.StatusOK, "")
	if gotNow.Status != mail.OutboxSending {
		t.Fatalf("sendNow during active send = %+v, want status=sending", gotNow)
	}

	release()
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages after concurrent actions, want 1", n)
	}
	if page := f.listScheduled(t, ""); page.TotalCount != 0 {
		t.Fatalf("Scheduled after send = %+v, want empty", page)
	}
}

// TestMailScheduledUpgradeHTTP upgrades a populated Instance from before
// mail_scheduled_send: existing Outbox rows default to scheduled=false and
// stay in Outbox while newly scheduled messages appear in Scheduled.
func TestMailScheduledUpgradeHTTP(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "mail_scheduled_send")))
	_, cookie := setupAdminHTTP(t, older, "scheduled-upgrade@example.test", "scheduled-upgrade", isolationPassword)
	acct := createMailAccountHTTP(t, isolationFixture{ti: older}, cookie, map[string]any{
		"name": "Upgrade", "email": "scheduled-upgrade@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "scheduled-upgrade@example.test", "imap_password": "upgrade-password-1",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
	})
	// Seed a failed Outbox row prior to the migration.
	wsID, _ := lookupWorkspaceForMailAccount(t, isolationFixture{ti: older}, acct.ID)
	outboxID := id.MustNew(id.PrefixMailOutbox)
	nowStr := db.FormatTime(older.Clock.Now().UTC())
	if _, err := older.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_outbox (
			id, workspace_id, mail_account_id, draft_id, idempotency_key, message_id_header,
			subject, envelope_from, recipients_json, raw_message, draft_json,
			status, attempts, last_error, deliver_at, smtp_accepted_at, sent_copy_state,
			version, created_at, updated_at
		) VALUES (?, ?, ?, '', '', 'pre-upgrade@example.test', 'Failed before upgrade', ?, '["bob@example.test"]', X'4869', '{}', 'failed', 1, '550 refused', ?, '', 'pending', 1, ?, ?)`,
		outboxID, wsID, acct.ID, acct.Email, nowStr, nowStr, nowStr,
	); err != nil {
		t.Fatalf("seed pre-upgrade outbox row: %v", err)
	}
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	upgraded := isolationFixture{ti: testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))}
	resp, raw := doJSONReq(t, upgraded.ti, http.MethodGet, mailScheduledPath, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if page := decodeIsolation[mailScheduledPage](t, raw); page.TotalCount != 0 || len(page.Items) != 0 {
		t.Fatalf("Scheduled after upgrade = %+v, want empty", page)
	}
	resp, raw = doJSONReq(t, upgraded.ti, http.MethodGet, mailOutboxPath, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	outbox := decodeIsolation[struct {
		Items []mail.MailOutboxResource `json:"items"`
	}](t, raw).Items
	if len(outbox) != 1 || outbox[0].ID != outboxID || outbox[0].Scheduled {
		t.Fatalf("Outbox after upgrade = %+v, want pre-upgrade row with scheduled=false", outbox)
	}
}
