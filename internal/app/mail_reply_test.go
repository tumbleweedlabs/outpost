package app_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// replyOriginalRaw is a message Bob sent to Alice and Carol, copying Dave,
// that itself answers an earlier one.
const replyOriginalRaw = "From: Bob <bob@example.test>\r\n" +
	"To: Alice <alice@example.test>, carol@example.test\r\n" +
	"Cc: dave@example.test\r\n" +
	"Subject: Trip plans\r\n" +
	"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\n" +
	"Message-ID: <plans-2@example.test>\r\n" +
	"In-Reply-To: <plans-1@example.test>\r\n" +
	"References: <plans-1@example.test>\r\n" +
	"MIME-Version: 1.0\r\n" +
	"Content-Type: text/html; charset=utf-8\r\n" +
	"\r\n" +
	`<p>Shall we go <b>Friday</b>?<img src="https://tracker.example/p.gif"></p><script>alert(1)</script>` + "\r\n"

// replyListRaw is a mailing-list message whose replies go to the list.
const replyListRaw = "From: Erin <erin@example.test>\r\n" +
	"Reply-To: hikers@lists.example.test\r\n" +
	"To: hikers@lists.example.test\r\n" +
	"Subject: Re: Trail report\r\n" +
	"Date: Mon, 30 Nov 2026 10:00:00 +0000\r\n" +
	"Message-ID: <trail@example.test>\r\n" +
	"MIME-Version: 1.0\r\n" +
	"Content-Type: text/plain; charset=utf-8\r\n" +
	"\r\n" +
	"Mud on the upper loop.\r\n"

func (f composeFixture) replySeed(t *testing.T, messageID, kind string) mail.MailReplySeed {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+messageID+"/reply-seed?kind="+kind, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[mail.MailReplySeed](t, raw)
}

// draftFromSeed saves a draft that starts from seed, with what Alice wrote.
func draftFromSeed(seed mail.MailReplySeed, body string) map[string]any {
	return map[string]any{
		"account_id":        seed.AccountID,
		"to":                seed.To,
		"cc":                seed.Cc,
		"subject":           seed.Subject,
		"body_html":         body,
		"quote_html":        seed.QuoteHTML,
		"source_message_id": seed.SourceMessageID,
		"source_kind":       seed.SourceKind,
	}
}

// inboxMessages syncs and returns the Inbox by Message-ID header subject.
func (f composeFixture) inboxBySubject(t *testing.T) map[string]mail.MailMessageSummary {
	t.Helper()
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	inbox := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID)["INBOX"]
	page := listMailMessagesHTTP(t, f.isolationFixture, f.aliceCookie, "folder_id="+inbox.ID)
	out := map[string]mail.MailMessageSummary{}
	for _, m := range page.Items {
		out[m.Subject] = m
	}
	return out
}

func addressList(list []mail.MailAddress) []string {
	out := make([]string, len(list))
	for i, a := range list {
		out[i] = a.Address
	}
	return out
}

// TestMailReplyHTTP replies to everyone on a message, reads what the fake
// SMTP server received, and checks the sent copy joins the conversation.
func TestMailReplyHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	if _, err := f.box.Deliver("INBOX", []byte(replyOriginalRaw)); err != nil {
		t.Fatal(err)
	}
	original := f.inboxBySubject(t)["Trip plans"]
	if original.ID == "" {
		t.Fatal("the original message did not sync")
	}

	reply := f.replySeed(t, original.ID, mail.ReplyKindReply)
	if reply.AccountID != f.account.ID || !slices.Equal(addressList(reply.To), []string{"bob@example.test"}) || len(reply.Cc) != 0 || reply.Subject != "Re: Trip plans" {
		t.Fatalf("reply seed = %+v", reply)
	}
	for _, bad := range []string{"<script", "alert", "<img", "tracker"} {
		if strings.Contains(reply.QuoteHTML, bad) {
			t.Fatalf("quote keeps %q: %s", bad, reply.QuoteHTML)
		}
	}
	if !strings.Contains(reply.QuoteHTML, "<blockquote>") || !strings.Contains(reply.QuoteHTML, "<strong>Friday</strong>") || !strings.Contains(reply.QuoteHTML, "On Mon, 30 Nov 2026 at 9:00 AM UTC, Bob &lt;bob@example.test&gt; wrote:") {
		t.Fatalf("quote = %s", reply.QuoteHTML)
	}

	// Passing an explicit IANA timezone query param localizes the quote header.
	respTZ, rawTZ := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+original.ID+"/reply-seed?kind=reply&timezone=America/New_York", nil, f.aliceCookie, nil)
	assertAccountStatus(t, respTZ, rawTZ, http.StatusOK, "")
	replyNY := decodeIsolation[mail.MailReplySeed](t, rawTZ)
	if !strings.Contains(replyNY.QuoteHTML, "On Mon, 30 Nov 2026 at 4:00 AM EST, Bob &lt;bob@example.test&gt; wrote:") {
		t.Fatalf("localized quote = %s", replyNY.QuoteHTML)
	}

	// OpenAPI maxLength (128) rejects overlong timezone parameters.
	respLongTZ, rawLongTZ := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+original.ID+"/reply-seed?kind=reply&timezone="+strings.Repeat("a", 129), nil, f.aliceCookie, nil)
	assertAccountStatus(t, respLongTZ, rawLongTZ, http.StatusUnprocessableEntity, "")

	all := f.replySeed(t, original.ID, mail.ReplyKindReplyAll)
	if !slices.Equal(addressList(all.To), []string{"bob@example.test"}) || !slices.Equal(addressList(all.Cc), []string{"carol@example.test", "dave@example.test"}) {
		t.Fatalf("reply-all seed to %v cc %v", addressList(all.To), addressList(all.Cc))
	}

	d := f.createDraft(t, draftFromSeed(all, "<p>Friday works.</p>"))
	if d.SourceMessageID != original.ID || d.SourceKind != mail.ReplyKindReplyAll || d.QuoteHTML == "" {
		t.Fatalf("reply draft = %+v", d)
	}
	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	got := f.fake.SMTPMessages()
	if len(got) != 1 {
		t.Fatalf("SMTP received %d messages, want 1", len(got))
	}
	rcpts := slices.Clone(got[0].To)
	slices.Sort(rcpts)
	if !slices.Equal(rcpts, []string{"bob@example.test", "carol@example.test", "dave@example.test"}) {
		t.Fatalf("reply all went to %v", rcpts)
	}
	parsed, err := mail.ParseMIME(got[0].Data)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.InReplyTo != "plans-2@example.test" || !slices.Equal(parsed.References, []string{"plans-1@example.test", "plans-2@example.test"}) {
		t.Fatalf("In-Reply-To %q, References %v", parsed.InReplyTo, parsed.References)
	}
	if parsed.Subject != "Re: Trip plans" || !strings.Contains(parsed.TextBody, "Friday works.") || !strings.Contains(parsed.TextBody, "> Shall we go Friday?") {
		t.Fatalf("subject %q, text %q", parsed.Subject, parsed.TextBody)
	}
	if strings.Contains(string(got[0].Data), "tracker.example") {
		t.Fatal("the sent reply carries the original's tracking pixel")
	}

	// The send syncs Sent, and the reply joins Bob's conversation.
	f.stream.waitJob(t, "", mail.KindSyncAccount, "succeeded")
	sentFolder := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID)["Sent"]
	sent := listMailMessagesHTTP(t, f.isolationFixture, f.aliceCookie, "folder_id="+sentFolder.ID)
	if len(sent.Items) != 1 || sent.Items[0].ThreadID != original.ThreadID {
		t.Fatalf("Sent = %+v, want the reply in thread %s (outbox %s)", sent.Items, original.ThreadID, o.ID)
	}
}

// TestMailReplyToAndForwardHTTP follows Reply-To and forwards a message
// unthreaded with its headers above it.
func TestMailReplyToAndForwardHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	if _, err := f.box.Deliver("INBOX", []byte(replyListRaw)); err != nil {
		t.Fatal(err)
	}
	list := f.inboxBySubject(t)["Re: Trail report"]
	if list.ID == "" {
		t.Fatal("the list message did not sync")
	}

	reply := f.replySeed(t, list.ID, mail.ReplyKindReply)
	if !slices.Equal(addressList(reply.To), []string{"hikers@lists.example.test"}) || reply.Subject != "Re: Trail report" {
		t.Fatalf("reply seed = %+v", reply)
	}
	d := f.createDraft(t, draftFromSeed(reply, "<p>Thanks.</p>"))
	f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")

	fwd := f.replySeed(t, list.ID, mail.ReplyKindForward)
	if len(fwd.To) != 0 || len(fwd.Cc) != 0 || fwd.Subject != "Fwd: Re: Trail report" || !strings.Contains(fwd.QuoteHTML, "Forwarded message") {
		t.Fatalf("forward seed = %+v", fwd)
	}
	body := draftFromSeed(fwd, "<p>FYI</p>")
	body["to"] = []map[string]string{{"address": "frank@example.test"}}
	d = f.createDraft(t, body)
	f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")

	got := f.fake.SMTPMessages()
	if len(got) != 2 {
		t.Fatalf("SMTP received %d messages, want 2", len(got))
	}
	if !slices.Equal(got[0].To, []string{"hikers@lists.example.test"}) {
		t.Fatalf("reply went to %v, want the Reply-To address", got[0].To)
	}
	if parsed, err := mail.ParseMIME(got[0].Data); err != nil || parsed.InReplyTo != "trail@example.test" {
		t.Fatalf("reply In-Reply-To %q (%v)", parsed.InReplyTo, err)
	}
	parsed, err := mail.ParseMIME(got[1].Data)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got[1].To, []string{"frank@example.test"}) || parsed.Subject != "Fwd: Re: Trail report" {
		t.Fatalf("forward to %v, subject %q", got[1].To, parsed.Subject)
	}
	if parsed.InReplyTo != "" || len(parsed.References) != 0 {
		t.Fatalf("a forward is threaded: In-Reply-To %q, References %v", parsed.InReplyTo, parsed.References)
	}
	for _, want := range []string{"FYI", "Forwarded message", "From: Erin <erin@example.test>", "Subject: Re: Trail report", "Mud on the upper loop."} {
		if !strings.Contains(parsed.TextBody, want) {
			t.Errorf("forward text lacks %q: %q", want, parsed.TextBody)
		}
	}
}

// TestMailReplyRefusesOtherWorkspaceHTTP never lets a reply quote or thread
// on a message from another Workspace, and refuses a made-up kind.
func TestMailReplyRefusesOtherWorkspaceHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixture(t, nil)
	if _, err := f.box.Deliver("INBOX", []byte(replyOriginalRaw)); err != nil {
		t.Fatal(err)
	}
	original := f.inboxBySubject(t)["Trip plans"]

	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+original.ID+"/reply-seed?kind=redirect", nil, f.aliceCookie, nil)
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("an unknown kind returned %d: %s", resp.StatusCode, raw)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+original.ID+"/reply-seed?kind=reply", nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	bobAcct := createMailAccountHTTP(t, f.isolationFixture, f.bobCookie, map[string]any{
		"name": "Bob", "email": "bob@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "bob@example.test", "imap_password": "bob-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
	})
	for _, source := range []string{original.ID, id.MustNew(id.PrefixMessage), "not-an-id"} {
		resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
			"account_id": bobAcct.ID, "subject": "Re: Trip plans",
			"source_message_id": source, "source_kind": "reply",
		}, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")
	}
}

// TestMailReplyUndoSendKeepsHeadersAndQuoteHTTP verifies that undoing a sent
// reply restores its source message, kind, quote and threading headers so
// sending it again still threads with the original conversation.
func TestMailReplyUndoSendKeepsHeadersAndQuoteHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	if _, err := f.box.Deliver("INBOX", []byte(replyOriginalRaw)); err != nil {
		t.Fatal(err)
	}
	original := f.inboxBySubject(t)["Trip plans"]
	if original.ID == "" {
		t.Fatal("the original message did not sync")
	}
	f.setUndoDelay(t, 10)

	seed := f.replySeed(t, original.ID, mail.ReplyKindReply)
	d := f.createDraft(t, draftFromSeed(seed, "<p>First draft.</p>"))
	o := f.send(t, d.ID, "", http.StatusAccepted, "")

	restored := f.undo(t, o.ID, http.StatusOK, "")
	if restored.ID != d.ID || restored.SourceMessageID != original.ID || restored.SourceKind != mail.ReplyKindReply || restored.QuoteHTML != seed.QuoteHTML {
		t.Fatalf("restored reply draft = %+v, want source %s/%s and original quote", restored, original.ID, mail.ReplyKindReply)
	}
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")

	// Edit the restored draft and send it for real; threading headers survive.
	updatedBody := draftFromSeed(seed, "<p>Edited after undo.</p>")
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+restored.ID, updatedBody,
		f.aliceCookie, f.headers("If-Match", restored.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	edited := decodeIsolation[mail.MailDraftResource](t, raw)

	again := f.send(t, edited.ID, "", http.StatusAccepted, "")
	f.sendNow(t, again.ID, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")

	got := f.fake.SMTPMessages()
	if len(got) != 1 {
		t.Fatalf("SMTP received %d messages, want 1", len(got))
	}
	parsed, err := mail.ParseMIME(got[0].Data)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.InReplyTo != "plans-2@example.test" || !slices.Equal(parsed.References, []string{"plans-1@example.test", "plans-2@example.test"}) {
		t.Fatalf("after undo: In-Reply-To %q, References %v", parsed.InReplyTo, parsed.References)
	}
	if !strings.Contains(parsed.TextBody, "Edited after undo.") || !strings.Contains(parsed.TextBody, "> Shall we go Friday?") {
		t.Fatalf("after undo: text = %q", parsed.TextBody)
	}
}

// TestMailReplyStartsFromReceivingAccountHTTP verifies that with multiple Mail
// Accounts, a reply starts from the account that received the message and
// Reply All skips every own account address.
func TestMailReplyStartsFromReceivingAccountHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	workBox, err := f.fake.AddAccount("work@example.test", "work-pw")
	if err != nil {
		t.Fatal(err)
	}
	workAcct := createMailAccountHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name": "Secondary", "email": "work@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "work@example.test", "imap_password": "work-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
	})
	rawMsg := "From: Client <client@example.test>\r\n" +
		"To: Work <work@example.test>, Alice <alice@example.test>\r\n" +
		"Cc: partner@example.test\r\n" +
		"Subject: Contract\r\n" +
		"Date: Mon, 30 Nov 2026 11:00:00 +0000\r\n" +
		"Message-ID: <contract-1@example.test>\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n" +
		"\r\n" +
		"Please review.\r\n"
	if _, err := workBox.Deliver("INBOX", []byte(rawMsg)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, workAcct.ID, "succeeded")
	inbox := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, workAcct.ID)["INBOX"]
	page := listMailMessagesHTTP(t, f.isolationFixture, f.aliceCookie, "folder_id="+inbox.ID)
	if len(page.Items) != 1 {
		t.Fatalf("work inbox = %+v, want 1 message", page.Items)
	}
	seed := f.replySeed(t, page.Items[0].ID, mail.ReplyKindReplyAll)
	if seed.AccountID != workAcct.ID {
		t.Fatalf("reply account = %s, want receiving account %s", seed.AccountID, workAcct.ID)
	}
	if !slices.Equal(addressList(seed.To), []string{"client@example.test"}) || !slices.Equal(addressList(seed.Cc), []string{"partner@example.test"}) {
		t.Fatalf("reply-all to=%v cc=%v, want client and partner only", addressList(seed.To), addressList(seed.Cc))
	}
}
