package app_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

// setUndoDelay sets Alice's Undo Send delay, in seconds.
func (f composeFixture) setUndoDelay(t *testing.T, seconds int) {
	t.Helper()
	const path = "/api/v1/me/preferences"
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	prefs := decodeIsolation[auth.Preferences](t, raw)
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
