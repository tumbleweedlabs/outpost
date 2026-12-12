package app_test

import (
	"context"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// setUndoDelay sets Alice's Undo Send delay, in seconds.
func (f composeFixture) setUndoDelay(t *testing.T, seconds int) {
	t.Helper()
	const path = "/api/v1/me/preferences"
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	prefs := decodeIsolation[settings.Preferences](t, raw)
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{"mail_undo_send_seconds": seconds},
		f.aliceCookie, f.headers("If-Match", prefs.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
}

func (f composeFixture) undo(t *testing.T, outboxID string, wantStatus int, wantCode string) mail.MailDraftResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+outboxID+"/undo", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusOK {
		return mail.MailDraftResource{}
	}
	return decodeIsolation[mail.MailDraftResource](t, raw)
}

func (f composeFixture) sendNow(t *testing.T, outboxID string, wantStatus int, wantCode string) mail.MailOutboxResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+outboxID+"/send-now", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusOK {
		return mail.MailOutboxResource{}
	}
	return decodeIsolation[mail.MailOutboxResource](t, raw)
}

func (f composeFixture) discardOutbox(t *testing.T, outboxID string, wantStatus int, wantCode string) {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodDelete, mailOutboxPath+"/"+outboxID, nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
}

func (f composeFixture) outboxList(t *testing.T) []mail.MailOutboxResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailOutboxPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []mail.MailOutboxResource `json:"items"`
	}](t, raw).Items
}

func (f composeFixture) assertOutboxGone(t *testing.T, outboxID string) {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailOutboxPath+"/"+outboxID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
}

func outboxIDs(list []mail.MailOutboxResource) []string {
	ids := make([]string, len(list))
	for i, o := range list {
		ids[i] = o.ID
	}
	return ids
}

// TestMailComposeUndoSendHTTP holds a sent message for the User's Undo
// delay, and Undo turns it back into the same draft before it ever reaches
// the mail server.
func TestMailComposeUndoSendHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	f.setUndoDelay(t, 10)

	d := f.createDraft(t, map[string]any{
		"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Taken back", "body_html": "<p>Oops</p>",
	})
	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	created, _ := time.Parse(time.RFC3339Nano, o.CreatedAt)
	deliver, _ := time.Parse(time.RFC3339Nano, o.DeliverAt)
	if o.Status != mail.OutboxQueued || deliver.Sub(created) != 10*time.Second {
		t.Fatalf("held entry = %+v, want queued for 10s", o)
	}
	if got := outboxIDs(f.outboxList(t)); !slices.Contains(got, o.ID) {
		t.Fatalf("Outbox %v does not list the held message %s", got, o.ID)
	}

	back := f.undo(t, o.ID, http.StatusOK, "")
	if back.ID != d.ID || back.Subject != "Taken back" || back.BodyHTML != "<p>Oops</p>" ||
		len(back.To) != 1 || back.To[0].Address != "bob@example.test" || back.AccountID != f.account.ID {
		t.Fatalf("undone draft = %+v, want the draft that was sent", back)
	}
	f.assertOutboxGone(t, o.ID)
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")
	// The draft comes back one version on, so the Send request that was
	// undone can't be replayed with the version it carried.
	if back.ETag == d.ETag {
		t.Fatalf("undone draft kept the sent version's ETag %s", d.ETag)
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+d.ID+"/send", nil, f.aliceCookie,
		f.headers("If-Match", d.ETag, "Idempotency-Key", "8d3f0f5e-4c55-4a0b-9d0e-1f6b1b7a3c22"))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailDraftsPath+"/"+d.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	f.undo(t, o.ID, http.StatusNotFound, "not_found")

	// The draft sends again as a new message once the delay runs out.
	again := f.send(t, back.ID, "", http.StatusAccepted, "")
	if again.ID == o.ID {
		t.Fatalf("resend reused the undone entry %s", o.ID)
	}
	if got := f.outbox(t, again.ID); got.Status != mail.OutboxQueued || got.Attempts != 0 {
		t.Fatalf("entry before its delay ran out = %+v", got)
	}
	f.ti.Clock.Advance(10 * time.Second)
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	msgs := f.fake.SMTPMessages()
	if len(msgs) != 1 || !strings.Contains(string(msgs[0].Data), "Taken back") {
		t.Fatalf("SMTP received %d messages, want only the resend", len(msgs))
	}
	if got := outboxIDs(f.outboxList(t)); slices.Contains(got, again.ID) {
		t.Fatalf("Outbox %v still lists the sent message %s", got, again.ID)
	}

	// Once it has gone, Undo is too late and the entry stays.
	f.undo(t, again.ID, http.StatusConflict, "already_sent")
	f.discardOutbox(t, again.ID, http.StatusConflict, "already_sent")
	if got := f.outbox(t, again.ID); got.Status != mail.OutboxSent {
		t.Fatalf("sent entry after a late Undo = %+v", got)
	}
}

// TestMailComposeSendNowHTTP skips the rest of the Undo delay, and skips the
// wait before the next retry after a temporary refusal.
func TestMailComposeSendNowHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, map[string]any{"saves_sent_mail": true})
	f.setUndoDelay(t, 30)

	d := f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Right away"})
	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	now := f.sendNow(t, o.ID, http.StatusOK, "")
	if now.ID != o.ID || now.DeliverAt >= o.DeliverAt {
		t.Fatalf("send now = %+v, want deliver_at before %s", now, o.DeliverAt)
	}
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages, want 1", n)
	}
	// Pressing it again once the message went changes nothing.
	if got := f.sendNow(t, o.ID, http.StatusOK, ""); got.Status != mail.OutboxSent {
		t.Fatalf("send now after sending = %+v", got)
	}

	// A temporary refusal waits out a backoff; Send now tries again at once.
	f.fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 451, Message: "try again later"})
	d = f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Busy server"})
	o = f.send(t, d.ID, "", http.StatusAccepted, "")
	f.sendNow(t, o.ID, http.StatusOK, "")
	f.stream.waitSendRetry(t)
	if got := f.outbox(t, o.ID); got.Status != mail.OutboxQueued || got.Attempts != 1 || !strings.Contains(got.LastError, "451") {
		t.Fatalf("entry after a 451 = %+v", got)
	}
	f.sendNow(t, o.ID, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if got := f.outbox(t, o.ID); got.Status != mail.OutboxSent || got.Attempts != 2 {
		t.Fatalf("entry after Send now = %+v", got)
	}
	if n := len(f.fake.SMTPMessages()); n != 2 {
		t.Fatalf("SMTP received %d messages, want 2", n)
	}
}

// TestMailComposeOutboxFailedActionsHTTP leaves a permanently refused
// message in the Outbox, where the User retries it, edits it as a draft or
// discards it.
func TestMailComposeOutboxFailedActionsHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, map[string]any{"saves_sent_mail": true})

	fail := func(subject string) mail.MailOutboxResource {
		t.Helper()
		f.fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "no such user"})
		d := f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "nobody@example.test"}}, "subject": subject})
		o := f.send(t, d.ID, "", http.StatusAccepted, "")
		f.stream.waitJob(t, "", mail.KindSendMessage, "failed")
		got := f.outbox(t, o.ID)
		if got.Status != mail.OutboxFailed || !strings.Contains(got.LastError, "550") {
			t.Fatalf("entry after a 550 = %+v", got)
		}
		if ids := outboxIDs(f.outboxList(t)); !slices.Contains(ids, o.ID) {
			t.Fatalf("Outbox %v does not list the failed message %s", ids, o.ID)
		}
		return got
	}

	// Retry hands the same message to the server again.
	o := fail("Retried by hand")
	if got := f.sendNow(t, o.ID, http.StatusOK, ""); got.Status != mail.OutboxQueued || got.LastError != "" {
		t.Fatalf("entry after Retry = %+v", got)
	}
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	msgs := f.fake.SMTPMessages()
	if len(msgs) != 1 || !strings.Contains(string(msgs[0].Data), "Retried by hand") {
		t.Fatalf("SMTP received %d messages, want the retried one", len(msgs))
	}

	// Edit as draft brings the message back as the draft it came from.
	o = fail("Needs a fix")
	back := f.undo(t, o.ID, http.StatusOK, "")
	if back.ID != o.DraftID || back.Subject != "Needs a fix" || len(back.To) != 1 || back.To[0].Address != "nobody@example.test" {
		t.Fatalf("draft from a failed message = %+v", back)
	}
	f.assertOutboxGone(t, o.ID)

	// Discard drops it, with no draft left behind.
	o = fail("Not worth sending")
	f.discardOutbox(t, o.ID, http.StatusNoContent, "")
	f.assertOutboxGone(t, o.ID)
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailDraftsPath+"/"+o.DraftID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	if ids := outboxIDs(f.outboxList(t)); len(ids) != 0 {
		t.Fatalf("Outbox after every action = %v, want empty", ids)
	}
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages, want still 1", n)
	}
}

// TestMailOutboxSentThenFailedActionsHTTP covers a failed entry for an email
// the mail server already took: Retry finishes saving it without sending it
// again, Discard removes it, and Edit as draft refuses it.
func TestMailOutboxSentThenFailedActionsHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)

	// The state the send job leaves when the User is suspended after the
	// mail server took the message and before the copy in Sent was saved.
	// A refused send gives a failed entry that still holds its message; the
	// database write then marks it as taken by the server.
	sentThenFailed := func(subject string) mail.MailOutboxResource {
		t.Helper()
		f.fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "no such user"})
		d := f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": subject})
		o := f.send(t, d.ID, "", http.StatusAccepted, "")
		f.stream.waitJob(t, "", mail.KindSendMessage, "failed")
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_outbox SET smtp_accepted_at = ?, last_error = ? WHERE id = ? AND status = 'failed'`,
			db.FormatTime(f.ti.Clock.Now().UTC()), mail.OutboxOwnerSuspendedAfterSendError, o.ID); err != nil {
			t.Fatalf("mark the entry as taken by the mail server: %v", err)
		}
		got := f.outbox(t, o.ID)
		if got.Status != mail.OutboxFailed || got.SMTPAcceptedAt == "" || got.LastError != mail.OutboxOwnerSuspendedAfterSendError {
			t.Fatalf("entry = %+v, want failed after the mail server took it", got)
		}
		return got
	}

	// Edit as draft refuses: the email was sent.
	o := sentThenFailed("Sent, then stuck")
	f.undo(t, o.ID, http.StatusConflict, "already_sent")

	// Retry saves the copy to Sent and never sends the email again.
	if got := f.sendNow(t, o.ID, http.StatusOK, ""); got.Status != mail.OutboxSending || got.LastError != "" {
		t.Fatalf("entry after Retry = %+v, want sending with no error", got)
	}
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	done := f.outbox(t, o.ID)
	if done.Status != mail.OutboxSent || done.SentCopy != mail.SentCopyAppended {
		t.Fatalf("entry after the retried job = %+v, want sent with its copy saved", done)
	}
	sent, err := f.box.Messages("Sent")
	if err != nil {
		t.Fatal(err)
	}
	if len(sent) != 1 || !strings.Contains(string(sent[0].Raw), "Sent, then stuck") {
		t.Fatalf("Sent holds %d messages, want the retried one", len(sent))
	}
	if ids := outboxIDs(f.outboxList(t)); slices.Contains(ids, o.ID) {
		t.Fatalf("Outbox %v still lists the finished message %s", ids, o.ID)
	}

	// Discard removes an entry like it.
	o = sentThenFailed("Sent, then discarded")
	f.discardOutbox(t, o.ID, http.StatusNoContent, "")
	f.assertOutboxGone(t, o.ID)

	if n := len(f.fake.SMTPMessages()); n != 0 {
		t.Fatalf("the mail server received %d messages, want none: nothing here may send", n)
	}
}

// TestMailOutboxFailsWhenSendLeaseExpiresAtMaxAttemptsHTTP reproduces #353
// (road 1): Outpost stops mid-send on every attempt until the send job runs
// out of attempts through expired leases. The Outbox entry must be marked
// failed (not left stuck on "sending") so Retry, Edit as draft, and Discard
// all work.
func TestMailOutboxFailsWhenSendLeaseExpiresAtMaxAttemptsHTTP(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)

	var stallSMTP atomic.Bool
	smtpDialed := make(chan struct{}, 4)
	wrapNetwork := func(base outbound.Network) outbound.Network {
		origDial := base.Dial
		base.Dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
			if _, port, err := net.SplitHostPort(addr); err == nil && port == "587" && stallSMTP.Load() {
				smtpDialed <- struct{}{}
				<-ctx.Done()
				return nil, ctx.Err()
			}
			return origDial(ctx, network, addr)
		}
		return base
	}

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test", "smtp.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "compose-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Sent", `\Sent`); err != nil {
		t.Fatal(err)
	}

	newInstanceAt := func(at time.Time) *testutil.TestInstance {
		t.Helper()
		return testutil.NewTestInstance(t,
			testutil.WithDataDir(dataDir),
			testutil.WithStartTime(at),
			testutil.WithJobLeaseDuration(30*time.Second),
			testutil.WithProviderNetwork(wrapNetwork(fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test"))),
		)
	}
	crashInstance := func(ti *testutil.TestInstance) {
		t.Helper()
		ti.Jobs.Abort()
		if ti.SSE != nil {
			ti.SSE.Shutdown()
		}
		ti.Server.Close()
		if err := ti.Instance.Close(); err != nil {
			t.Fatalf("close instance after crash: %v", err)
		}
	}

	// Boot 1: set up Alice, mail account, and send 3 drafts whose jobs each have
	// 2 attempts, so Boot 3 can exercise Retry, Edit as draft, and Discard.
	f1 := newSingleUserFixture(t,
		testutil.WithDataDir(dataDir),
		testutil.WithStartTime(t0),
		testutil.WithJobLeaseDuration(30*time.Second),
		testutil.WithProviderNetwork(wrapNetwork(fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test"))),
	)
	ti1 := f1.ti
	stream1 := openMailSSE(t, f1, f1.aliceCookie)
	acct := createMailAccountHTTP(t, f1, f1.aliceCookie, map[string]any{
		"name": "Work", "email": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "compose-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
		"saves_sent_mail": true,
	})
	triggerMailSyncAndWaitSSE(t, f1, stream1, f1.aliceCookie, acct.ID, "succeeded")
	cf1 := composeFixture{isolationFixture: f1, fake: fake, box: box, stream: stream1, account: acct}
	cf1.setUndoDelay(t, 30)

	queueCrashed := func(subject string) mail.MailOutboxResource {
		t.Helper()
		d := cf1.createDraft(t, map[string]any{
			"to":      []map[string]string{{"address": "bob@example.test"}},
			"subject": subject,
		})
		o := cf1.send(t, d.ID, "", http.StatusAccepted, "")
		if _, err := ti1.DB.Writer().ExecContext(t.Context(),
			`UPDATE jobs SET max_attempts = 2 WHERE dedupe_key = ?`, mail.KindSendMessage+":"+o.ID); err != nil {
			t.Fatalf("cap send job max_attempts: %v", err)
		}
		return o
	}
	oRetry := queueCrashed("Crashed then retried")
	oUndo := queueCrashed("Crashed then edited")
	oDiscard := queueCrashed("Crashed then discarded")
	entries := []mail.MailOutboxResource{oRetry, oUndo, oDiscard}

	// Attempt 1 enters SMTP for all 3 entries and Outpost stops before finishing.
	stallSMTP.Store(true)
	for _, o := range entries {
		cf1.sendNow(t, o.ID, http.StatusOK, "")
	}
	for i := range entries {
		select {
		case <-smtpDialed:
		case <-t.Context().Done():
			t.Fatalf("context ended waiting for attempt 1 dial %d: %v", i+1, t.Context().Err())
		}
	}
	for _, o := range entries {
		if got := cf1.outbox(t, o.ID); got.Status != mail.OutboxSending {
			t.Fatalf("outbox %s during attempt 1 = %+v, want sending", o.ID, got)
		}
	}
	crashInstance(ti1)

	// Boot 2 after lease expires: attempt 2 is reclaimed for all 3, enters SMTP, and Outpost stops again.
	ti2 := newInstanceAt(t0.Add(35 * time.Second))
	for i := range entries {
		select {
		case <-smtpDialed:
		case <-t.Context().Done():
			t.Fatalf("context ended waiting for attempt 2 dial %d: %v", i+1, t.Context().Err())
		}
	}
	crashInstance(ti2)

	// Boot 3 while attempt 2's lease still has 25s left; open SSE, then advance past expiry.
	stallSMTP.Store(false)
	ti3 := newInstanceAt(t0.Add(40 * time.Second))
	f3 := isolationFixture{ti: ti3, aliceCookie: f1.aliceCookie}
	stream3 := openMailSSE(t, f3, f3.aliceCookie)
	cf3 := composeFixture{isolationFixture: f3, fake: fake, box: box, stream: stream3, account: acct}

	ti3.Clock.Advance(30 * time.Second)
	ti3.Jobs.Wake()
	for range entries {
		stream3.waitJob(t, "", mail.KindSendMessage, "failed")
	}

	listed := outboxIDs(cf3.outboxList(t))
	for _, o := range entries {
		got := cf3.outbox(t, o.ID)
		if got.Status != mail.OutboxFailed {
			t.Fatalf("outbox %s after expired leases at max attempts = %+v, want failed", o.ID, got)
		}
		if !strings.Contains(got.LastError, "Check your Sent folder") {
			t.Fatalf("outbox %s last_error = %q, want guidance to check Sent", o.ID, got.LastError)
		}
		if !slices.Contains(listed, o.ID) {
			t.Fatalf("Outbox %v does not list failed entry %s", listed, o.ID)
		}
	}

	// 1. Retry starts a fresh job and delivers the email.
	if retried := cf3.sendNow(t, oRetry.ID, http.StatusOK, ""); retried.Status != mail.OutboxQueued || retried.LastError != "" {
		t.Fatalf("outbox after Retry = %+v, want queued with cleared error", retried)
	}
	stream3.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if done := cf3.outbox(t, oRetry.ID); done.Status != mail.OutboxSent {
		t.Fatalf("outbox after Retry succeeded = %+v, want sent", done)
	}
	if n := len(fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages, want 1", n)
	}

	// 2. Edit as draft restores the draft and removes the outbox entry.
	back := cf3.undo(t, oUndo.ID, http.StatusOK, "")
	if back.ID != oUndo.DraftID || back.Subject != "Crashed then edited" {
		t.Fatalf("undone draft = %+v, want draft %s", back, oUndo.DraftID)
	}
	cf3.assertOutboxGone(t, oUndo.ID)

	// 3. Discard removes the outbox entry with no draft left behind.
	cf3.discardOutbox(t, oDiscard.ID, http.StatusNoContent, "")
	cf3.assertOutboxGone(t, oDiscard.ID)
	resp, raw := doJSONReq(t, ti3, http.MethodGet, mailDraftsPath+"/"+oDiscard.DraftID, nil, f3.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	if n := len(fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages after Edit/Discard, want still 1", n)
	}
}

// TestMailOutboxFailsWhenSendJobErrorsOnEveryAttemptHTTP reproduces #353
// (road 2): plain `return err` paths in runSendMessageJob (such as database
// errors when recording SMTP acceptance, marking sent, or marking sending)
// leave the Outbox entry failed rather than stuck once the job runs out of
// attempts.
func TestMailOutboxFailsWhenSendJobErrorsOnEveryAttemptHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	f.setUndoDelay(t, 30)

	sendWithMaxAttempts := func(subject string, maxAttempts int) mail.MailOutboxResource {
		t.Helper()
		d := f.createDraft(t, map[string]any{
			"to":      []map[string]string{{"address": "bob@example.test"}},
			"subject": subject,
		})
		o := f.send(t, d.ID, "", http.StatusAccepted, "")
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE jobs SET max_attempts = ? WHERE dedupe_key = ?`, maxAttempts, mail.KindSendMessage+":"+o.ID); err != nil {
			t.Fatalf("cap send job max_attempts: %v", err)
		}
		f.sendNow(t, o.ID, http.StatusOK, "")
		return o
	}

	// 1. Failure in MarkMailOutboxSent (after SMTP accepted & Sent copy appended).
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		CREATE TRIGGER test_fail_mark_sent
		BEFORE UPDATE OF status ON mail_outbox
		WHEN NEW.status = 'sent'
		BEGIN
			SELECT RAISE(ABORT, 'simulated mark sent error');
		END;
	`); err != nil {
		t.Fatalf("create trigger test_fail_mark_sent: %v", err)
	}

	o1 := sendWithMaxAttempts("Fail on MarkMailOutboxSent", 2)
	f.stream.waitSendRetry(t)
	f.ti.Clock.Advance(time.Minute)
	f.stream.waitJob(t, "", mail.KindSendMessage, "failed")

	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DROP TRIGGER test_fail_mark_sent`); err != nil {
		t.Fatalf("drop trigger test_fail_mark_sent: %v", err)
	}

	got1 := f.outbox(t, o1.ID)
	if got1.Status != mail.OutboxFailed || got1.SMTPAcceptedAt == "" ||
		!strings.Contains(got1.LastError, "mail server accepted this email") ||
		!strings.Contains(got1.LastError, "simulated mark sent error") {
		t.Fatalf("outbox after MarkMailOutboxSent errors = %+v, want failed with smtp_accepted_at, guidance, and error", got1)
	}
	// Retry finishes marking it sent without handing it to SMTP again.
	if retried := f.sendNow(t, o1.ID, http.StatusOK, ""); retried.Status != mail.OutboxSending || retried.LastError != "" {
		t.Fatalf("entry after Retry = %+v, want sending with no error", retried)
	}
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if done := f.outbox(t, o1.ID); done.Status != mail.OutboxSent {
		t.Fatalf("entry after Retry succeeded = %+v, want sent", done)
	}
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages, want 1 (no resend after smtp_accepted_at)", n)
	}

	// 2. Failure in MarkMailOutboxAccepted (entry is already "sending", smtp_accepted_at is still empty).
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		CREATE TRIGGER test_fail_mark_accepted
		BEFORE UPDATE OF smtp_accepted_at ON mail_outbox
		WHEN NEW.smtp_accepted_at <> ''
		BEGIN
			SELECT RAISE(ABORT, 'simulated mark accepted error');
		END;
	`); err != nil {
		t.Fatalf("create trigger test_fail_mark_accepted: %v", err)
	}

	o2 := sendWithMaxAttempts("Fail on MarkMailOutboxAccepted", 2)
	f.stream.waitSendRetry(t)
	f.ti.Clock.Advance(time.Minute)
	f.stream.waitJob(t, "", mail.KindSendMessage, "failed")

	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DROP TRIGGER test_fail_mark_accepted`); err != nil {
		t.Fatalf("drop trigger test_fail_mark_accepted: %v", err)
	}

	got2 := f.outbox(t, o2.ID)
	if got2.Status != mail.OutboxFailed ||
		!strings.Contains(got2.LastError, "Check your Sent folder") ||
		!strings.Contains(got2.LastError, "simulated mark accepted error") {
		t.Fatalf("outbox after MarkMailOutboxAccepted errors = %+v, want failed with Check your Sent folder guidance and error", got2)
	}
	f.discardOutbox(t, o2.ID, http.StatusNoContent, "")
	f.assertOutboxGone(t, o2.ID)

	// 3. Failure in MarkMailOutboxSending (entry is still "queued").
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		CREATE TRIGGER test_fail_mark_sending
		BEFORE UPDATE OF status ON mail_outbox
		WHEN NEW.status = 'sending'
		BEGIN
			SELECT RAISE(ABORT, 'simulated mark sending error');
		END;
	`); err != nil {
		t.Fatalf("create trigger test_fail_mark_sending: %v", err)
	}

	o3 := sendWithMaxAttempts("Fail on MarkMailOutboxSending", 2)
	f.stream.waitSendRetry(t)
	f.ti.Clock.Advance(time.Minute)
	f.stream.waitJob(t, "", mail.KindSendMessage, "failed")

	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DROP TRIGGER test_fail_mark_sending`); err != nil {
		t.Fatalf("drop trigger test_fail_mark_sending: %v", err)
	}

	got3 := f.outbox(t, o3.ID)
	if got3.Status != mail.OutboxFailed ||
		!strings.Contains(got3.LastError, "could not start sending") ||
		!strings.Contains(got3.LastError, "simulated mark sending error") {
		t.Fatalf("outbox after MarkMailOutboxSending errors = %+v, want failed with guidance and error", got3)
	}
	back := f.undo(t, o3.ID, http.StatusOK, "")
	if back.ID != o3.DraftID {
		t.Fatalf("undone draft = %+v, want draft %s", back, o3.DraftID)
	}
}
