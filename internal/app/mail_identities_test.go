package app_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailIdentitiesPath = "/api/v1/mail/identities"

func listIdentitiesHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) []mail.MailIdentityResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailIdentitiesPath, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []mail.MailIdentityResource `json:"items"`
	}](t, raw).Items
}

func createIdentityHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, payload map[string]any, wantStatus int, wantCode string) mail.MailIdentityResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailIdentitiesPath, payload, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusCreated {
		return mail.MailIdentityResource{}
	}
	out := decodeIsolation[mail.MailIdentityResource](t, raw)
	if !id.IsValid(id.PrefixSendingIdentity, out.ID) || resp.Header.Get("ETag") != out.ETag || resp.Header.Get("Location") != mailIdentitiesPath+"/"+out.ID {
		t.Fatalf("created identity %+v, ETag %q, Location %q", out, resp.Header.Get("ETag"), resp.Header.Get("Location"))
	}
	return out
}

func identityByEmail(t *testing.T, list []mail.MailIdentityResource, email string) mail.MailIdentityResource {
	t.Helper()
	for _, i := range list {
		if i.Email == email {
			return i
		}
	}
	t.Fatalf("no identity %q in %+v", email, list)
	return mail.MailIdentityResource{}
}

// addSendingAccount adds a second Mail Account for Alice on the same fake
// server, with Sent and Drafts folders, and waits for its first sync.
func (f composeFixture) addSendingAccount(t *testing.T, email string) (mail.MailAccountResource, *fakemail.Account) {
	t.Helper()
	box, err := f.fake.AddAccount(email, "second-pw")
	if err != nil {
		t.Fatal(err)
	}
	for name, attr := range map[string]imap.MailboxAttr{"Sent": imap.MailboxAttrSent, "Drafts": imap.MailboxAttrDrafts} {
		if err := box.CreateMailbox(name, attr); err != nil {
			t.Fatal(err)
		}
	}
	acct := createMailAccountHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name": "Second", "email": email,
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": email, "imap_password": "second-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
	})
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, acct.ID, "succeeded")
	return acct, box
}

// sentHTML returns the text/html part of a sent message, or "" when it has none.
func sentHTML(t *testing.T, raw []byte) string {
	t.Helper()
	_, parts := sentMessage(t, raw)
	for _, p := range parts {
		if p.contentType == "text/html" {
			return string(p.body)
		}
	}
	return ""
}

// TestMailIdentitiesHTTP manages an account's Sending Identities: the primary
// one exists with the account, others are added, edited and removed, and
// what the User types is checked before it can reach a header.
func TestMailIdentitiesHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)

	list := listIdentitiesHTTP(t, f.isolationFixture, f.aliceCookie)
	if len(list) != 1 {
		t.Fatalf("identities = %+v, want the account's own", list)
	}
	primary := list[0]
	if !primary.IsPrimary || primary.AccountID != f.account.ID || primary.Email != "alice@example.test" || !id.IsValid(id.PrefixSendingIdentity, primary.ID) ||
		primary.NewSignatureID != "" || primary.ReplySignatureID != "" || primary.NewSignatureHTML != "" || primary.ReplySignatureHTML != "" {
		t.Fatalf("primary identity = %+v", primary)
	}

	newSig := createSignatureHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name": "Formal",
		"body_html": `<p>Thanks,<br><b>Alice</b></p><script>alert(1)</script>` +
			`<img src="https://tracker.example/p.gif" onerror="alert(2)"><a href="javascript:alert(3)">x</a>` +
			`<p><a href="https://example.test">Site</a></p>`,
	}, http.StatusCreated, "")
	replySig := createSignatureHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name":      "Short Reply",
		"body_html": "<p>Best,<br>Alice</p>",
	}, http.StatusCreated, "")

	alias := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id":         f.account.ID,
		"email":              " hello@example.test ",
		"display_name":       "Hello\r\nBcc: victim@example.test",
		"reply_to":           "support@example.test",
		"new_signature_id":   newSig.ID,
		"reply_signature_id": "",
	}, http.StatusCreated, "")
	if alias.Email != "hello@example.test" || alias.IsPrimary || alias.ReplyTo != "support@example.test" ||
		alias.NewSignatureID != newSig.ID || alias.ReplySignatureID != "" || alias.ReplySignatureHTML != "" || alias.ReplySignatureText != "" {
		t.Fatalf("alias = %+v", alias)
	}
	if strings.ContainsAny(alias.DisplayName, "\r\n") || alias.DisplayName != "Hello  Bcc: victim@example.test" {
		t.Fatalf("display name kept a line break: %q", alias.DisplayName)
	}
	for _, bad := range []string{"<script", "alert", "<img", "tracker", "javascript:", "onerror"} {
		if strings.Contains(alias.NewSignatureHTML, bad) {
			t.Fatalf("signature keeps %q: %s", bad, alias.NewSignatureHTML)
		}
	}
	if !strings.Contains(alias.NewSignatureHTML, "<strong>Alice</strong>") || !strings.Contains(alias.NewSignatureHTML, `<a href="https://example.test">Site</a>`) {
		t.Fatalf("signature lost its formatting: %s", alias.NewSignatureHTML)
	}
	if !strings.HasPrefix(alias.NewSignatureText, "Thanks,\nAlice") || !strings.HasSuffix(alias.NewSignatureText, "Site <https://example.test>") ||
		strings.Contains(alias.NewSignatureText, "alert") || strings.Contains(alias.NewSignatureText, "<strong") {
		t.Fatalf("signature text = %q", alias.NewSignatureText)
	}

	// Unknown or invalid signature IDs return 404.
	createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "nosig@example.test", "new_signature_id": "not-a-sig",
	}, http.StatusNotFound, "not_found")
	createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "nosig2@example.test", "reply_signature_id": id.MustNew(id.PrefixMailSignature),
	}, http.StatusNotFound, "not_found")

	// Addresses that could start a new header line, or are not addresses.
	for _, payload := range []map[string]any{
		{"account_id": f.account.ID, "email": "evil@example.test\r\nBcc: victim@example.test"},
		{"account_id": f.account.ID, "email": "Evil <evil@example.test>"},
		{"account_id": f.account.ID, "email": "not-an-address"},
		{"account_id": f.account.ID, "email": "ok@example.test", "reply_to": "x@example.test\nBcc: victim@example.test"},
		{"account_id": f.account.ID, "email": "ok@example.test", "reply_to": "nope"},
		{"account_id": f.account.ID, "email": "ok@example.test", "display_name": strings.Repeat("n", 129)},
	} {
		createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, payload, http.StatusUnprocessableEntity, "validation_failed")
	}
	// The same address twice on one account, in any case.
	createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{"account_id": f.account.ID, "email": "HELLO@example.test"}, http.StatusConflict, "identity_exists")
	createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{"account_id": f.account.ID, "email": "Alice@Example.test"}, http.StatusConflict, "identity_exists")
	// Bob can't add an address to Alice's account.
	createIdentityHTTP(t, f.isolationFixture, f.bobCookie, map[string]any{"account_id": f.account.ID, "email": "bob-alias@example.test"}, http.StatusNotFound, "not_found")

	path := mailIdentitiesPath + "/" + alias.ID
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{"display_name": "Help desk"}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusPreconditionRequired, "if_match_required")
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{"display_name": "Help desk"}, f.aliceCookie, f.headers("If-Match", `"`+alias.ID+`-99"`))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"display_name": "Help desk", "new_signature_id": "", "reply_signature_id": replySig.ID,
	}, f.aliceCookie, f.headers("If-Match", alias.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	edited := decodeIsolation[mail.MailIdentityResource](t, raw)
	if edited.DisplayName != "Help desk" || edited.NewSignatureID != "" || edited.NewSignatureHTML != "" || edited.NewSignatureText != "" ||
		edited.ReplySignatureID != replySig.ID || edited.ReplySignatureText != "Best,\nAlice" ||
		edited.ReplyTo != "support@example.test" || edited.Email != "hello@example.test" || edited.ETag == alias.ETag {
		t.Fatalf("edited = %+v", edited)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{"email": "bad\r\naddress@example.test"}, f.aliceCookie, f.headers("If-Match", edited.ETag))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")

	// The primary identity keeps the account's address and can't be removed.
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailIdentitiesPath+"/"+primary.ID, map[string]any{"email": "other@example.test"}, f.aliceCookie, f.headers("If-Match", primary.ETag))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailIdentitiesPath+"/"+primary.ID, map[string]any{
		"display_name": "Alice A.", "new_signature_id": replySig.ID, "reply_signature_id": replySig.ID,
	}, f.aliceCookie, f.headers("If-Match", primary.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if got := decodeIsolation[mail.MailIdentityResource](t, raw); got.Email != "alice@example.test" || got.DisplayName != "Alice A." ||
		got.NewSignatureID != replySig.ID || got.NewSignatureText != "Best,\nAlice" ||
		got.ReplySignatureID != replySig.ID || got.ReplySignatureText != "Best,\nAlice" {
		t.Fatalf("edited primary = %+v", got)
	}
	// Listing resolves signatures in one read.
	listedPrimary := identityByEmail(t, listIdentitiesHTTP(t, f.isolationFixture, f.aliceCookie), "alice@example.test")
	if listedPrimary.NewSignatureID != replySig.ID || listedPrimary.NewSignatureText != "Best,\nAlice" ||
		listedPrimary.ReplySignatureID != replySig.ID || listedPrimary.ReplySignatureText != "Best,\nAlice" {
		t.Fatalf("listed primary = %+v", listedPrimary)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailIdentitiesPath+"/"+primary.ID, nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusConflict, "identity_primary")

	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, f.headers("If-Match", alias.ETag))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, f.headers("If-Match", edited.ETag))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	if list := listIdentitiesHTTP(t, f.isolationFixture, f.aliceCookie); len(list) != 1 || list[0].ID != primary.ID {
		t.Fatalf("after removing the alias: %+v", list)
	}
	if list := listIdentitiesHTTP(t, f.isolationFixture, f.bobCookie); len(list) != 0 {
		t.Fatalf("Bob sees identities: %+v", list)
	}
}

// TestMailIdentitySendHTTP sends as another address of the account: the
// envelope sender, From and Reply-To come from the identity, and the copy
// lands in the account's Sent folder.
func TestMailIdentitySendHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	alias := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "hello@example.test", "display_name": "Hello Team", "reply_to": "support@example.test",
	}, http.StatusCreated, "")

	d := f.createDraft(t, map[string]any{
		"identity_id": alias.ID,
		"to":          []map[string]string{{"address": "bob@example.test"}},
		"subject":     "From the team",
		"body_html":   "<p>Hi Bob</p>",
	})
	if d.IdentityID != alias.ID {
		t.Fatalf("draft identity = %q, want %q", d.IdentityID, alias.ID)
	}
	raw := f.sendAndWait(t, d.ID)
	got := f.fake.SMTPMessages()
	if env := got[len(got)-1].From; env != "hello@example.test" {
		t.Fatalf("envelope sender = %q, want the identity's address", env)
	}
	parsed, err := mail.ParseMIME(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed.From) != 1 || parsed.From[0].Address != "hello@example.test" || parsed.From[0].Name != "Hello Team" {
		t.Fatalf("From = %+v", parsed.From)
	}
	if len(parsed.ReplyTo) != 1 || parsed.ReplyTo[0].Address != "support@example.test" {
		t.Fatalf("Reply-To = %+v", parsed.ReplyTo)
	}
	sent, err := f.box.Messages("Sent")
	if err != nil {
		t.Fatal(err)
	}
	if len(sent) != 1 || !strings.Contains(string(sent[0].Raw), "hello@example.test") {
		t.Fatalf("Sent holds %d messages, want the identity's copy", len(sent))
	}

	// With no identity named, the account's own address sends, with no Reply-To.
	d = f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Plain", "body_html": "<p>x</p>"})
	if d.IdentityID != "" {
		t.Fatalf("draft identity = %q, want empty", d.IdentityID)
	}
	raw = f.sendAndWait(t, d.ID)
	got = f.fake.SMTPMessages()
	parsed, err = mail.ParseMIME(raw)
	if err != nil {
		t.Fatal(err)
	}
	if got[len(got)-1].From != "alice@example.test" || parsed.From[0].Address != "alice@example.test" || len(parsed.ReplyTo) != 0 {
		t.Fatalf("primary send: envelope %q From %+v Reply-To %+v", got[len(got)-1].From, parsed.From, parsed.ReplyTo)
	}

	// An identity removed after the draft named it is refused, never swapped
	// for the account's own address behind the User's back.
	d = f.createDraft(t, map[string]any{"identity_id": alias.ID, "to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Late", "body_html": "<p>x</p>"})
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, mailIdentitiesPath+"/"+alias.ID, nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	before := len(f.fake.SMTPMessages())
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+d.ID+"/send", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	if !strings.Contains(string(body), "was removed") {
		t.Fatalf("refusal = %s, want it to say the address was removed", body)
	}
	if got := len(f.fake.SMTPMessages()); got != before {
		t.Fatalf("SMTP received %d messages after the refused send, want %d", got, before)
	}
}

// TestMailIdentityUndoKeepsIdentityHTTP takes a send back with Undo: the draft
// still names the identity it was sent as.
func TestMailIdentityUndoKeepsIdentityHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	alias := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{"account_id": f.account.ID, "email": "hello@example.test"}, http.StatusCreated, "")
	f.setUndoDelay(t, 10)
	d := f.createDraft(t, map[string]any{"identity_id": alias.ID, "to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Undo me", "body_html": "<p>x</p>"})
	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	back := f.undo(t, o.ID, http.StatusOK, "")
	if back.IdentityID != alias.ID {
		t.Fatalf("undone draft identity = %q, want %q", back.IdentityID, alias.ID)
	}
}

// TestMailIdentityRefusesAnotherAccountsIdentityHTTP keeps a draft's identity
// on the draft's account, and never lets Bob send as Alice's identity.
func TestMailIdentityRefusesAnotherAccountsIdentityHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	second, _ := f.addSendingAccount(t, "work@example.test")
	workPrimary := identityByEmail(t, listIdentitiesHTTP(t, f.isolationFixture, f.aliceCookie), "work@example.test")
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
		"account_id": f.account.ID, "identity_id": workPrimary.ID, "subject": "Mismatch",
	}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")
	if second.ID == f.account.ID {
		t.Fatal("expected two accounts")
	}

	// Bob's draft may name Alice's identity, but it never sends as it.
	bobBox, err := f.fake.AddAccount("bob@example.test", "bob-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := bobBox.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}
	bobAcct := createMailAccountHTTP(t, f.isolationFixture, f.bobCookie, map[string]any{
		"name": "Bob", "email": "bob@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "bob@example.test", "imap_password": "bob-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
	})
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
		"account_id": bobAcct.ID, "identity_id": workPrimary.ID, "subject": "Not yours",
		"to": []map[string]string{{"address": "carol@example.test"}}, "body_html": "<p>x</p>",
	}, f.bobCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	// Bob can't send as it: to his Workspace it is an address that isn't there.
	bobDraft := decodeIsolation[mail.MailDraftResource](t, raw)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+bobDraft.ID+"/send", nil, f.bobCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")
	if strings.Contains(string(raw), "work@example.test") {
		t.Fatalf("refusal names Alice's address: %s", raw)
	}
}

// TestMailIdentityMovesDraftAcrossAccountsHTTP switches a synced draft's From
// to an identity on another account: the draft keeps its body and files, its
// copy moves to the new account's Drafts, and the old copy is removed.
func TestMailIdentityMovesDraftAcrossAccountsHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})
	second, secondBox := f.addSendingAccount(t, "work@example.test")
	workAlias := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": second.ID, "email": "team@example.test", "display_name": "The Team",
	}, http.StatusCreated, "")

	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Moving",
		"body_html": "<p>Body stays</p>",
	})
	file := f.uploadAttachment(t, d.ID, "notes.txt", "text/plain", []byte("file stays"), false, http.StatusCreated, "")
	d = f.saveDraft(t, d, map[string]any{
		"to": d.To, "subject": d.Subject, "body_html": d.BodyHTML, "attachments": attachmentRefs(file.ID),
	})
	f.syncDrafts(t)
	f.assertOneRemoteDraft(t, "Subject: Moving", "alice@example.test")

	moved := f.saveDraft(t, d, map[string]any{
		"account_id": second.ID, "identity_id": workAlias.ID,
		"to": d.To, "subject": d.Subject, "body_html": d.BodyHTML, "attachments": attachmentRefs(file.ID),
	})
	if moved.ID != d.ID || moved.AccountID != second.ID || moved.IdentityID != workAlias.ID || moved.BodyHTML != "<p>Body stays</p>" ||
		len(moved.To) != 1 || len(moved.Attachments) != 1 || moved.Attachments[0].ID != file.ID {
		t.Fatalf("moved draft = %+v", moved)
	}
	// The new copy is saved by the drafts sync and the old account's copy is
	// removed by a cleanup job on that account. They finish in either order.
	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	f.stream.waitJobs(t, mail.KindSyncDraft, mail.KindCleanupDraft)
	if left := f.remoteDrafts(t); len(left) != 0 {
		t.Fatalf("the first account's Drafts still holds %d messages", len(left))
	}
	copies, err := secondBox.Messages("Drafts")
	if err != nil {
		t.Fatal(err)
	}
	if len(copies) != 1 {
		t.Fatalf("the second account's Drafts holds %d messages, want 1", len(copies))
	}
	for _, want := range []string{"The Team", "team@example.test", "Subject: Moving", "notes.txt"} {
		if !strings.Contains(string(copies[0].Raw), want) {
			t.Fatalf("moved remote draft lacks %q:\n%s", want, copies[0].Raw)
		}
	}
	if drafts := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); len(drafts.Items) != 1 {
		t.Fatalf("drafts view lists %d drafts, want the one moved draft", len(drafts.Items))
	}

	raw := f.sendAndWait(t, moved.ID)
	got := f.fake.SMTPMessages()
	if got[len(got)-1].From != "team@example.test" || got[len(got)-1].Username != "work@example.test" {
		t.Fatalf("sent with envelope %q as %q, want team@ through the second account", got[len(got)-1].From, got[len(got)-1].Username)
	}
	if !strings.Contains(string(raw), "notes.txt") {
		t.Fatal("the moved draft lost its file")
	}
}

// replyToAliasRaw is a message Bob sent to Alice's hello@ address.
const replyToAliasRaw = "From: Bob <bob@example.test>\r\n" +
	"To: Hello <hello@example.test>\r\n" +
	"Subject: Question\r\n" +
	"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\n" +
	"Message-ID: <question-1@example.test>\r\n" +
	"MIME-Version: 1.0\r\n" +
	"Content-Type: text/plain; charset=utf-8\r\n" +
	"\r\n" +
	"Are you open on Friday?\r\n"

// TestMailIdentityReplySignatureHTTP replies to a message sent to an alias:
// the reply starts from that identity, with its reply signature above the quote,
// in HTML and in plain text, and without it when reply_signature_id is empty
// (even when new_signature_id is set).
func TestMailIdentityReplySignatureHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	newSig := createSignatureHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name":      "Hello Formal",
		"body_html": "<p>Warm regards,<br><b>Hello New Only</b></p>",
	}, http.StatusCreated, "")
	replySig := createSignatureHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name":      "Hello Reply",
		"body_html": "<p>Cheers,<br><b>The Hello Team</b></p>",
	}, http.StatusCreated, "")
	alias := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "hello@example.test", "display_name": "Hello Team",
		"new_signature_id": newSig.ID, "reply_signature_id": replySig.ID,
	}, http.StatusCreated, "")
	if _, err := f.box.Deliver("INBOX", []byte(replyToAliasRaw)); err != nil {
		t.Fatal(err)
	}
	original := f.inboxBySubject(t)["Question"]
	if original.ID == "" {
		t.Fatal("the original did not sync")
	}

	seed := f.replySeed(t, original.ID, mail.ReplyKindReply)
	if seed.AccountID != f.account.ID || seed.IdentityID != alias.ID || seed.ReplySignatureID != replySig.ID {
		t.Fatalf("reply seed account %s identity %s sig %s, want %s / %s", seed.AccountID, seed.IdentityID, seed.ReplySignatureID, alias.ID, replySig.ID)
	}
	if !strings.Contains(seed.BodyHTML, "data-signature") || !strings.Contains(seed.BodyHTML, "<strong>The Hello Team</strong>") || strings.Contains(seed.BodyHTML, "Hello New Only") {
		t.Fatalf("seed body = %s", seed.BodyHTML)
	}
	if seed.BodyText != "\n\n-- \nCheers,\nThe Hello Team" {
		t.Fatalf("seed text = %q", seed.BodyText)
	}
	if strings.Contains(seed.QuoteHTML, "Hello Team</strong>") {
		t.Fatal("the signature is in the quote")
	}

	// HTML: the signature is sent once, above the quote, without its marker.
	body := draftFromSeed(seed, "<p>Yes, all day.</p>"+seed.BodyHTML)
	body["identity_id"] = seed.IdentityID
	d := f.createDraft(t, body)
	raw := f.sendAndWait(t, d.ID)
	html := sentHTML(t, raw)
	sig, quote := strings.Index(html, "The Hello Team"), strings.Index(html, "<blockquote")
	if sig < 0 || quote < 0 || sig > quote || strings.Count(html, "The Hello Team") != 1 || strings.Contains(html, "data-signature") {
		t.Fatalf("sent HTML signature at %d, quote at %d:\n%s", sig, quote, html)
	}
	parsed, err := mail.ParseMIME(raw)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.From[0].Address != "hello@example.test" {
		t.Fatalf("reply From = %+v", parsed.From)
	}

	// Plain text: the signature's text form, after the "-- " line, above the quote, and no HTML.
	body = draftFromSeed(seed, "")
	body["identity_id"] = seed.IdentityID
	body["plain_text"] = true
	body["body_text"] = "Yes, all day." + seed.BodyText
	d = f.createDraft(t, body)
	raw = f.sendAndWait(t, d.ID)
	if html := sentHTML(t, raw); html != "" {
		t.Fatalf("plain-text reply has an HTML part: %s", html)
	}
	if parsed, err = mail.ParseMIME(raw); err != nil {
		t.Fatal(err)
	}
	text := strings.ReplaceAll(parsed.TextBody, "\r\n", "\n")
	sig, quote = strings.Index(text, "-- \nCheers,\nThe Hello Team"), strings.Index(text, "> Are you open on Friday?")
	if sig < 0 || quote < 0 || sig > quote || strings.Contains(text, "<strong>") {
		t.Fatalf("plain-text reply:\n%s", text)
	}

	// With reply_signature_id cleared, replies/forwards start empty even though new_signature_id stays set.
	resp, rawResp := doJSONReq(t, f.ti, http.MethodPatch, mailIdentitiesPath+"/"+alias.ID, map[string]any{"reply_signature_id": ""}, f.aliceCookie, f.headers("If-Match", alias.ETag))
	assertAccountStatus(t, resp, rawResp, http.StatusOK, "")
	if seed := f.replySeed(t, original.ID, mail.ReplyKindForward); seed.IdentityID != alias.ID || seed.ReplySignatureID != "" || seed.BodyHTML != "" || seed.BodyText != "" {
		t.Fatalf("forward seed without reply signature = %+v", seed)
	}
}

// TestMailIdentityReplyDefaultsHTTP picks the identity a message was sent
// to: on the receiving account first, then on another account, and the
// receiving account's own address when none matches.
func TestMailIdentityReplyDefaultsHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	second, _ := f.addSendingAccount(t, "work@example.test")
	workAlias := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{"account_id": second.ID, "email": "team@example.test"}, http.StatusCreated, "")
	list := listIdentitiesHTTP(t, f.isolationFixture, f.aliceCookie)
	alicePrimary := identityByEmail(t, list, "alice@example.test")

	deliver := func(subject, to string) {
		raw := "From: Bob <bob@example.test>\r\nTo: " + to + "\r\nSubject: " + subject +
			"\r\nDate: Mon, 30 Nov 2026 09:00:00 +0000\r\nMessage-ID: <" + strings.ReplaceAll(subject, " ", "-") + "@example.test>\r\n" +
			"MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHi\r\n"
		if _, err := f.box.Deliver("INBOX", []byte(raw)); err != nil {
			t.Fatal(err)
		}
	}
	deliver("To the team", "team@example.test")
	deliver("Undisclosed", "undisclosed-recipients:;")
	// A message Alice sent from this account to her own work alias: replying
	// to it is writing to team@ again, from the address she sent it from.
	own := "From: Alice <alice@example.test>\r\nTo: team@example.test\r\nSubject: Note to the team\r\n" +
		"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\nMessage-ID: <note-to-team@example.test>\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHi\r\n"
	if _, err := f.box.Deliver("INBOX", []byte(own)); err != nil {
		t.Fatal(err)
	}
	inbox := f.inboxBySubject(t)

	seed := f.replySeed(t, inbox["To the team"].ID, mail.ReplyKindReply)
	if seed.IdentityID != workAlias.ID || seed.AccountID != second.ID {
		t.Fatalf("reply to team@ starts from identity %s account %s, want %s on %s", seed.IdentityID, seed.AccountID, workAlias.ID, second.ID)
	}
	seed = f.replySeed(t, inbox["Undisclosed"].ID, mail.ReplyKindReply)
	if seed.IdentityID != alicePrimary.ID || seed.AccountID != f.account.ID {
		t.Fatalf("reply with no matching address starts from %s on %s, want the receiving account's own", seed.IdentityID, seed.AccountID)
	}
	if !slices.Equal(addressList(seed.To), []string{"bob@example.test"}) {
		t.Fatalf("reply to = %v", addressList(seed.To))
	}
	seed = f.replySeed(t, inbox["Note to the team"].ID, mail.ReplyKindReply)
	if seed.IdentityID != alicePrimary.ID || seed.AccountID != f.account.ID || !slices.Equal(addressList(seed.To), []string{"team@example.test"}) {
		t.Fatalf("reply to own message starts from %s on %s to %v, want alice@ to team@", seed.IdentityID, seed.AccountID, addressList(seed.To))
	}
}

// TestMailIdentitiesUpgradeAddsPrimaries upgrades an Instance that has Mail
// Accounts: each gets its primary identity, and drafts send as it.
func TestMailIdentitiesUpgradeAddsPrimaries(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "mail_identities")))
	_, cookie := setupAdminHTTP(t, older, "identities-upgrade@example.test", "identities-upgrade", isolationPassword)
	// Today's account code reads mail_accounts.oauth_application_id and
	// credential_generation, which the mail_oauth migration after
	// mail_identities adds, and the POP3 columns from mail_pop3. The older schema has the columns for this create
	// only, and loses them before the upgrade adds them for real.
	alterOlder := func(stmt string) {
		t.Helper()
		if _, err := older.DB.Writer().ExecContext(t.Context(), stmt); err != nil {
			t.Fatal(err)
		}
	}
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN oauth_application_id TEXT`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN credential_generation INTEGER NOT NULL DEFAULT 0`)
	undoPOP3 := pop3SchemaForOlderSync(alterOlder)
	acct := createMailAccountHTTP(t, isolationFixture{ti: older}, cookie, map[string]any{
		"name": "Old", "email": "old@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "old@example.test", "imap_password": "old-password-1",
	})
	undoPOP3()
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN oauth_application_id`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN credential_generation`)
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	upgraded := isolationFixture{ti: testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))}
	list := listIdentitiesHTTP(t, upgraded, cookie)
	if len(list) != 1 || !list[0].IsPrimary || list[0].AccountID != acct.ID || list[0].Email != "old@example.test" || !id.IsValid(id.PrefixSendingIdentity, list[0].ID) {
		t.Fatalf("identities after upgrade = %+v", list)
	}
	added := createMailAccountHTTP(t, upgraded, cookie, map[string]any{
		"name": "New", "email": "new@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "new@example.test", "imap_password": "new-password-1",
	})
	if got := identityByEmail(t, listIdentitiesHTTP(t, upgraded, cookie), "new@example.test"); !got.IsPrimary || got.AccountID != added.ID {
		t.Fatalf("new account's identity = %+v", got)
	}
}
