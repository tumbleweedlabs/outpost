package app_test

import (
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailDraftsViewPath = mailDraftsPath + "/view"

// newDraftsSyncFixture is newComposeFixture with a Drafts folder on the
// provider, so saved drafts are copied there.
func newDraftsSyncFixture(t *testing.T, opts fakemail.Options) composeFixture {
	t.Helper()
	opts.Hostnames = []string{"imap.example.test", "smtp.example.test"}
	fake, err := fakemail.Start(opts)
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "drafts-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Drafts", imap.MailboxAttrDrafts); err != nil {
		t.Fatal(err)
	}
	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Work",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "drafts-pw",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     587,
		"smtp_security": "starttls",
	})
	// The first sync finds the Sent and Drafts folders.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	cf := composeFixture{isolationFixture: f, fake: fake, box: box, stream: stream, account: acct}
	cf.setUndoDelay(t, 0)
	return cf
}

// remoteDrafts returns what the provider holds in Drafts.
func (f composeFixture) remoteDrafts(t *testing.T) []fakemail.StoredMessage {
	t.Helper()
	msgs, err := f.box.Messages("Drafts")
	if err != nil {
		t.Fatalf("read provider Drafts: %v", err)
	}
	return msgs
}

// assertOneRemoteDraft checks the provider holds exactly one draft, flagged as
// a draft, whose raw message contains every want string.
func (f composeFixture) assertOneRemoteDraft(t *testing.T, want ...string) fakemail.StoredMessage {
	t.Helper()
	msgs := f.remoteDrafts(t)
	if len(msgs) != 1 {
		t.Fatalf("provider Drafts holds %d messages, want 1", len(msgs))
	}
	if !slices.Contains(msgs[0].Flags, imap.FlagDraft) {
		t.Fatalf("provider draft flags = %v, want \\Draft", msgs[0].Flags)
	}
	for _, w := range want {
		if !strings.Contains(string(msgs[0].Raw), w) {
			t.Fatalf("provider draft does not contain %q:\n%s", w, msgs[0].Raw)
		}
	}
	return msgs[0]
}

// syncDrafts lets the autosave pause run out and waits for the drafts sync job.
func (f composeFixture) syncDrafts(t *testing.T) {
	t.Helper()
	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	f.stream.waitJob(t, "", mail.KindSyncDraft, "succeeded")
}

// saveDraft overwrites a draft the way the composer's autosave does.
func (f composeFixture) saveDraft(t *testing.T, d mail.MailDraftResource, body map[string]any) mail.MailDraftResource {
	t.Helper()
	payload := map[string]any{"account_id": d.AccountID}
	maps.Copy(payload, body)
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+d.ID, payload, f.aliceCookie, f.headers("If-Match", d.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[mail.MailDraftResource](t, raw)
}

func draftsViewHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) mail.MailDraftsViewPage {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailDraftsViewPath, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[mail.MailDraftsViewPage](t, raw)
}

// assertDraftsView checks the Drafts view counts total drafts and lists one
// item of the given kind and ID (ID may be empty to skip that check).
func assertDraftsView(t *testing.T, f isolationFixture, cookie *http.Cookie, kind, id string) mail.MailDraftsViewItem {
	t.Helper()
	page := draftsViewHTTP(t, f, cookie)
	if page.TotalCount != 1 || len(page.Items) != 1 || page.Items[0].Kind != kind || (id != "" && page.Items[0].ID != id) {
		t.Fatalf("Drafts view = %+v, want one %s %s", page, kind, id)
	}
	return page.Items[0]
}

// waitJobRetry reads the stream until a job of kind is put back in the queue
// after a failed attempt.
func (s *mailSSEStream) waitJobRetry(t *testing.T, kind string) sse.JobUpdatedEvent {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for a %s retry: %v", kind, t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error: %v", err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed before a %s retry", kind)
			}
			var ev sse.JobUpdatedEvent
			if frame.Event != sse.EventJobUpdated || json.Unmarshal([]byte(frame.Data), &ev) != nil || ev.Kind != kind {
				continue
			}
			if ev.Status == "queued" && ev.LastError != nil {
				return ev
			}
			if ev.Status == "succeeded" || ev.Status == "failed" {
				t.Fatalf("%s job finished %q before any retry", kind, ev.Status)
			}
		}
	}
}

// TestMailDraftsSyncToProviderHTTP saves a draft, finds it by search at once,
// copies each new version to the provider's Drafts folder in place of the
// last, refuses a stale autosave, and removes the copy when it is discarded.
func TestMailDraftsSyncToProviderHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})

	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"name": "Bob", "address": "bob@example.test"}},
		"bcc":       []map[string]string{{"address": "carol@example.test"}},
		"subject":   "Lighthouse trip",
		"body_html": "<p>Pack the lanterns</p>",
	})
	// Search finds it as soon as it is saved, before anything reaches the provider.
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns", "Lighthouse trip")
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns account:alice@example.test", "Lighthouse trip")
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns -account:alice@example.test")
	if n := len(f.remoteDrafts(t)); n != 0 {
		t.Fatalf("provider Drafts holds %d messages before the autosave pause ran out", n)
	}

	f.syncDrafts(t)
	// The draft copy keeps Bcc so another device can finish it.
	first := f.assertOneRemoteDraft(t, "Subject: Lighthouse trip", "carol@example.test", "Pack the lanterns")

	// A newer version replaces the copy on the provider.
	tabA := f.saveDraft(t, d, map[string]any{"subject": "Lighthouse trip v2", "body_html": "<p>Pack the lanterns and rope</p>"})
	f.syncDrafts(t)
	second := f.assertOneRemoteDraft(t, "Subject: Lighthouse trip v2", "lanterns and rope")
	if second.UID == first.UID {
		t.Fatalf("provider kept UID %d for the new version", first.UID)
	}

	// Account sync recognises Outpost's own copy and does not import it as a
	// second draft.
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns", "Lighthouse trip v2")

	// A second tab still holding the first version cannot overwrite the newer
	// save; it is told the current version, and keeping its own text is a
	// deliberate save against that version.
	stale := map[string]any{"account_id": f.account.ID, "subject": "Lighthouse trip (tab B)", "body_html": "<p>Tab B text</p>"}
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+d.ID, stale, f.aliceCookie, f.headers("If-Match", d.ETag))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	if problem := decodeIsolation[struct {
		CurrentETag string `json:"current_etag"`
	}](t, raw); problem.CurrentETag != tabA.ETag {
		t.Fatalf("412 names ETag %q, want %q", problem.CurrentETag, tabA.ETag)
	}
	f.assertOneRemoteDraft(t, "Subject: Lighthouse trip v2")
	tabB := f.saveDraft(t, tabA, stale)
	f.syncDrafts(t)
	f.assertOneRemoteDraft(t, "Subject: Lighthouse trip (tab B)", "Tab B text")

	// Bob sees none of Alice's drafts.
	if page := draftsViewHTTP(t, f.isolationFixture, f.bobCookie); page.TotalCount != 0 || len(page.Items) != 0 {
		t.Fatalf("Bob's Drafts view = %+v", page)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailDraftsViewPath+"?account_id="+f.account.ID, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	assertSearchSubjects(t, f.isolationFixture, f.bobCookie, "lanterns")

	// Discarding removes the copy on the provider.
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailDraftsPath+"/"+d.ID, nil, f.aliceCookie, f.headers("If-Match", tabB.ETag))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	f.stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")
	if n := len(f.remoteDrafts(t)); n != 0 {
		t.Fatalf("provider Drafts holds %d messages after the draft was discarded", n)
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 0 {
		t.Fatalf("Drafts view after discard = %+v", page)
	}
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns")
}

// TestMailDraftsRemoteCopyAfterSendHTTP keeps the provider's draft through the
// Undo delay and an Undo, and removes it once the message is really sent.
func TestMailDraftsRemoteCopyAfterSendHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})
	f.setUndoDelay(t, 10)

	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"bcc":       []map[string]string{{"address": "carol@example.test"}},
		"subject":   "Quarterly numbers",
		"body_html": "<p>Attached below</p>",
	})
	f.syncDrafts(t)
	kept := f.assertOneRemoteDraft(t, "Subject: Quarterly numbers")

	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	f.assertOneRemoteDraft(t, "Subject: Quarterly numbers")
	back := f.undo(t, o.ID, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")
	// Undo brings back the same draft, and the copy on the provider was never touched.
	if got := f.assertOneRemoteDraft(t, "Subject: Quarterly numbers"); got.UID != kept.UID {
		t.Fatalf("provider draft UID %d after Undo, want the untouched %d", got.UID, kept.UID)
	}
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)

	f.send(t, back.ID, "", http.StatusAccepted, "")
	f.ti.Clock.Advance(10 * time.Second)
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if n := len(f.remoteDrafts(t)); n != 0 {
		t.Fatalf("provider Drafts holds %d messages after the send", n)
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 0 {
		t.Fatalf("Drafts view after the send = %+v", page)
	}
	// Bcc stays out of the message that went out.
	msgs := f.fake.SMTPMessages()
	if len(msgs) != 1 || strings.Contains(string(msgs[0].Data), "carol@example.test") || !slices.Contains(msgs[0].To, "carol@example.test") {
		t.Fatalf("SMTP got %d messages; Bcc must be a recipient but not a header", len(msgs))
	}
	// An account sync afterwards brings nothing back.
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 0 {
		t.Fatalf("Drafts view after an account sync = %+v", page)
	}
}

// TestMailDraftsOpenRemoteDraftHTTP opens a draft saved on another device,
// finishes it in Outpost, and sends it.
func TestMailDraftsOpenRemoteDraftHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})

	raw := "From: Alice <alice@example.test>\r\nTo: Dan <dan@example.test>\r\nSubject: Started on my phone\r\n" +
		"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\nMessage-ID: <phone-draft-1@example.test>\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\nFirst half of the note\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(raw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	item := assertDraftsView(t, f.isolationFixture, f.aliceCookie, "message", "")
	if item.Subject != "Started on my phone" {
		t.Fatalf("Drafts view item = %+v", item)
	}

	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailMessagesPath+"/"+item.ID+"/draft", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	d := decodeIsolation[mail.MailDraftResource](t, body)
	if d.Subject != "Started on my phone" || len(d.To) != 1 || d.To[0].Address != "dan@example.test" ||
		!strings.Contains(d.BodyHTML, "First half of the note") || resp.Header.Get("ETag") != d.ETag {
		t.Fatalf("opened draft = %+v", d)
	}
	// The view now lists it once, as Outpost's draft.
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)
	// A second tab opening the same message finds it already moved into Outpost.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailMessagesPath+"/"+item.ID+"/draft", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	// Opening it changes nothing on the provider until it is edited.
	f.assertOneRemoteDraft(t, "phone-draft-1@example.test")

	// Finishing it in Outpost replaces the phone's copy.
	f.saveDraft(t, d, map[string]any{
		"to":        []map[string]string{{"address": "dan@example.test"}},
		"subject":   "Started on my phone",
		"body_html": "<p>First half of the note, and the second half</p>",
	})
	f.syncDrafts(t)
	got := f.assertOneRemoteDraft(t, "and the second half")
	if strings.Contains(string(got.Raw), "phone-draft-1@example.test") {
		t.Fatal("provider still holds the phone's copy")
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)

	f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if n := len(f.remoteDrafts(t)); n != 0 {
		t.Fatalf("provider Drafts holds %d messages after the send", n)
	}
}

// TestMailDraftsSyncRetryLeavesOneCopyHTTP drops the link right after the
// provider stores a draft, on a server without UIDPLUS (which reports no UID
// for an append), and checks retries never leave a second copy.
func TestMailDraftsSyncRetryLeavesOneCopyHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{DisableUIDPlus: true})

	d := f.createDraft(t, map[string]any{"subject": "Packing list", "body_html": "<p>Tent</p>"})
	// The retry finds the copy the dropped attempt stored instead of appending again.
	f.fake.DropAfterAppend("Drafts")
	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	f.stream.waitJobRetry(t, mail.KindSyncDraft)
	f.ti.Clock.Advance(time.Minute)
	f.stream.waitJob(t, "", mail.KindSyncDraft, "succeeded")
	f.assertOneRemoteDraft(t, "Tent")

	// The next version's append is dropped too, and the draft changes again
	// before the retry: the retry appends the newest version and removes both
	// the old copy and the one the dropped attempt left behind.
	d2 := f.saveDraft(t, d, map[string]any{"subject": "Packing list", "body_html": "<p>Tent, stove</p>"})
	f.fake.DropAfterAppend("Drafts")
	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	f.stream.waitJobRetry(t, mail.KindSyncDraft)
	if n := len(f.remoteDrafts(t)); n != 2 {
		t.Fatalf("provider Drafts holds %d messages after the dropped append, want the old copy and the dropped one", n)
	}
	f.saveDraft(t, d2, map[string]any{"subject": "Packing list", "body_html": "<p>Tent, stove, map</p>"})
	f.ti.Clock.Advance(time.Minute)
	f.stream.waitJob(t, "", mail.KindSyncDraft, "succeeded")
	f.assertOneRemoteDraft(t, "Tent, stove, map")

	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)
}

// TestMailDraftsOpenRemoteDraftWithAttachmentHTTP refuses to open a draft
// whose attachments Outpost cannot keep, and leaves the provider's copy alone.
func TestMailDraftsOpenRemoteDraftWithAttachmentHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})

	raw := "From: Alice <alice@example.test>\r\nTo: Dan <dan@example.test>\r\nSubject: Route map\r\n" +
		"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\nMessage-ID: <phone-draft-2@example.test>\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b1\r\n\r\n" +
		"--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nMap attached\r\n" +
		"--b1\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=map.pdf\r\n" +
		"Content-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n--b1--\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(raw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	item := assertDraftsView(t, f.isolationFixture, f.aliceCookie, "message", "")

	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailMessagesPath+"/"+item.ID+"/draft", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	if !strings.Contains(string(body), "attachments") {
		t.Fatalf("refusal does not mention attachments: %s", body)
	}
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "message", item.ID)
	f.assertOneRemoteDraft(t, "phone-draft-2@example.test", "map.pdf")
}

// TestMailDraftsCleanupKeepsOtherDeletedMailHTTP removes a discarded draft on
// a server without UIDPLUS, where EXPUNGE would also remove every message
// another mail app had marked deleted. With such a message present, the copy
// is only marked deleted and the other message stays. (With none present the
// copy is removed: TestMailDraftsSyncRetryLeavesOneCopyHTTP.)
func TestMailDraftsCleanupKeepsOtherDeletedMailHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{DisableUIDPlus: true})

	otherRaw := "From: Alice <alice@example.test>\r\nSubject: Old idea\r\nMessage-ID: <old-idea@example.test>\r\n\r\nMaybe later\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(otherRaw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen, imap.FlagDeleted)); err != nil {
		t.Fatal(err)
	}

	d := f.createDraft(t, map[string]any{"subject": "Camp menu", "body_html": "<p>Beans</p>"})
	f.syncDrafts(t)
	var ours fakemail.StoredMessage
	for _, m := range f.remoteDrafts(t) {
		if strings.Contains(string(m.Raw), "Camp menu") {
			ours = m
		}
	}
	if ours.UID == 0 {
		t.Fatal("provider Drafts has no copy of the draft")
	}

	resp, raw := doJSONReq(t, f.ti, http.MethodDelete, mailDraftsPath+"/"+d.ID, nil, f.aliceCookie, f.headers("If-Match", d.ETag))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	f.stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")
	msgs := f.remoteDrafts(t)
	if len(msgs) != 2 {
		t.Fatalf("provider Drafts holds %d messages, want the other app's and ours (marked deleted)", len(msgs))
	}
	for _, m := range msgs {
		if !slices.Contains(m.Flags, imap.FlagDeleted) {
			t.Fatalf("message %d flags = %v, want \\Deleted", m.UID, m.Flags)
		}
	}
}
