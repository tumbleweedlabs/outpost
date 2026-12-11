package app_test

import (
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailRecipientSuggestionsPath = "/api/v1/mail/recipient-suggestions"

type recipientSuggestion struct {
	Name          string   `json:"name"`
	Address       string   `json:"address"`
	Source        string   `json:"source"`
	ContactID     string   `json:"contact_id"`
	AddressBookID string   `json:"address_book_id"`
	AddressBook   string   `json:"address_book"`
	Organization  string   `json:"organization"`
	Aliases       []string `json:"aliases"`
}

func suggestRecipients(t *testing.T, f isolationFixture, cookie *http.Cookie, query string) []recipientSuggestion {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailRecipientSuggestionsPath+"?"+query, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); !strings.Contains(got, "no-store") {
		t.Fatalf("suggestions Cache-Control = %q, want no-store", got)
	}
	return decodeIsolation[struct{ Items []recipientSuggestion }](t, body).Items
}

func suggestionAddresses(items []recipientSuggestion) []string {
	out := make([]string, 0, len(items))
	for _, item := range items {
		out = append(out, item.Source+":"+item.Address)
	}
	return out
}

func suggestQ(s string) string { return "q=" + url.QueryEscape(s) }

// createContactWithEmail adds a Contact through the same endpoint the Add to
// Contacts dialog uses.
func createContactWithEmail(t *testing.T, f isolationFixture, cookie *http.Cookie, bookID, first, last, email string, wantStatus int, wantCode string) string {
	t.Helper()
	body := map[string]any{"first_name": first, "last_name": last}
	if email != "" {
		body["details"] = []map[string]any{{"line": -1, "kind": "EMAIL", "label": "", "value": email}}
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+bookID+"/contacts", body, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusCreated {
		return ""
	}
	return decodeIsolation[struct{ ID string }](t, raw).ID
}

func deliverMail(t *testing.T, box *fakemail.Account, mailbox string, msg fakemail.SeedMessage) {
	t.Helper()
	if _, err := box.DeliverMessage(mailbox, msg); err != nil {
		t.Fatal(err)
	}
}

func TestMailRecipientSuggestionsRankingHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	for name, attr := range map[string]imap.MailboxAttr{"Junk": imap.MailboxAttrJunk, "Trash": imap.MailboxAttrTrash, "Drafts": imap.MailboxAttrDrafts} {
		if err := f.box.CreateMailbox(name, attr); err != nil {
			t.Fatal(err)
		}
	}
	base := time.Date(2026, 11, 1, 9, 0, 0, 0, time.UTC)
	// Heard from, most recently of all (including an accented name).
	deliverMail(t, f.box, "INBOX", fakemail.SeedMessage{From: "Dana Reed <dana@corp.test>", Subject: "Hi", Date: base.Add(3 * time.Hour)})
	deliverMail(t, f.box, "INBOX", fakemail.SeedMessage{From: "Élodie Laurent <Elodie.Laurent@accent.test>", Subject: "Bonjour", Date: base.Add(2 * time.Hour)})
	// An incoming message in INBOX carrying the account's own From header must
	// not promote its recipients into the sent tier.
	deliverMail(t, f.box, "INBOX", fakemail.SeedMessage{
		From: "Alice <alice@example.test>", To: []string{"Spoofed <spoofed.dan@evil.test>"},
		Subject: "Spoof", Date: base.Add(5 * time.Hour),
	})
	// Written to: one recipient a Contact owns, one nobody saved, one the
	// Contact knows by another name.
	deliverMail(t, f.box, "Sent", fakemail.SeedMessage{
		From: "Alice <alice@example.test>", Subject: "Plans", Date: base,
		To:      []string{"Dan Brown <DAN.BROWN@corp.test>", "Danielle <danielle@else.test>"},
		Headers: map[string]string{"Cc": "Bobby <rob@corp.test>, Alice <alice@example.test>"},
	})
	// Spam, Trash and Drafts never suggest anyone.
	deliverMail(t, f.box, "Junk", fakemail.SeedMessage{From: "Dangerous <dangerous@spam.test>", Subject: "Win", Date: base.Add(4 * time.Hour)})
	deliverMail(t, f.box, "Trash", fakemail.SeedMessage{From: "Dante Trash <dante@trash.test>", Subject: "Old", Date: base.Add(4 * time.Hour)})
	deliverMail(t, f.box, "Drafts", fakemail.SeedMessage{
		From: "alice@example.test", To: []string{"dan.draft@draft.test"}, Subject: "Unsent", Date: base.Add(4 * time.Hour),
		Flags: []imap.Flag{imap.FlagDraft},
	})
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")

	friends := createAddressBookFor(t, f.isolationFixture, f.aliceCookie, "Friends")
	work := createAddressBookFor(t, f.isolationFixture, f.aliceCookie, "Work")
	danielID := createContactWithEmail(t, f.isolationFixture, f.aliceCookie, friends.ID, "Daniel", "Contact", "dan.brown@corp.test", http.StatusCreated, "")
	robertID := createContactWithEmail(t, f.isolationFixture, f.aliceCookie, work.ID, "Robert", "Field", "Rob@Corp.test", http.StatusCreated, "")
	createContactWithEmail(t, f.isolationFixture, f.aliceCookie, work.ID, "Danforth", "NoMail", "", http.StatusCreated, "")
	// Bob's own Contact and mail never reach Alice.
	bobBook := createAddressBookFor(t, f.isolationFixture, f.bobCookie, "Bob's")
	createContactWithEmail(t, f.isolationFixture, f.bobCookie, bobBook.ID, "Danish", "Bob", "danish@bob.test", http.StatusCreated, "")

	got := suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("dan"))
	want := []string{
		"contact:dan.brown@corp.test",
		"correspondent:danielle@else.test",
		"correspondent:dana@corp.test",
	}
	if strings.Join(suggestionAddresses(got), ",") != strings.Join(want, ",") {
		t.Fatalf("q=dan suggested %v, want %v", suggestionAddresses(got), want)
	}
	if got[0].Name != "Daniel Contact" || got[0].ContactID != danielID || got[0].AddressBookID != friends.ID || got[0].AddressBook != "Friends" {
		t.Fatalf("Contact suggestion = %+v", got[0])
	}
	if got[1].Name != "Danielle" || got[2].Name != "Dana Reed" || got[1].ContactID != "" || got[1].AddressBook != "" || got[1].Organization != "" || len(got[1].Aliases) != 0 {
		t.Fatalf("correspondent suggestions = %+v", got[1:])
	}

	// A correspondent matched by the name on their mail is shown as the
	// Contact who owns the address.
	got = suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("bobby"))
	if len(got) != 1 || got[0].Source != "contact" || got[0].ContactID != robertID || got[0].Name != "Robert Field" || got[0].Address != "Rob@Corp.test" {
		t.Fatalf("q=bobby suggested %+v, want only the Contact Robert Field", got)
	}

	// The domain matches; Contacts come first, then people written to, then
	// people only heard from.
	got = suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("corp"))
	if len(got) != 3 || got[0].Source != "contact" || got[1].Source != "contact" || got[2].Address != "dana@corp.test" {
		t.Fatalf("q=corp suggested %v", suggestionAddresses(got))
	}

	// The User's own address is never suggested.
	if got := suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("alice")); len(got) != 0 {
		t.Fatalf("q=alice suggested %v, want nothing", suggestionAddresses(got))
	}
	if got := suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("dan")+"&limit=1"); len(got) != 1 || got[0].Address != "dan.brown@corp.test" {
		t.Fatalf("limit=1 suggested %v", suggestionAddresses(got))
	}

	// Accented names match case-insensitively and preserve address casing.
	for _, query := range []string{"Élo", "élo", "elo"} {
		got := suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ(query))
		if len(got) != 1 || got[0].Address != "Elodie.Laurent@accent.test" || got[0].Name != "Élodie Laurent" {
			t.Fatalf("q=%q suggested %+v, want Élodie Laurent <Elodie.Laurent@accent.test>", query, got)
		}
	}

	// Copies of one address that rank higher do not crowd out the next saved
	// address: even 20 copies at limit=2 still find the Contact matched only
	// by its organization.
	for range 20 {
		createContactWithEmail(t, f.isolationFixture, f.aliceCookie, work.ID, "Zed", "Copy", "zed@copy.test", http.StatusCreated, "")
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+work.ID+"/contacts", map[string]any{
		"first_name": "Other", "last_name": "Person", "organization": "Zedcorp",
		"details": []map[string]any{{"line": -1, "kind": "EMAIL", "label": "", "value": "other@person.test"}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	got = suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("zed")+"&limit=2")
	if want := "contact:zed@copy.test,contact:other@person.test"; strings.Join(suggestionAddresses(got), ",") != want {
		t.Fatalf("q=zed&limit=2 suggested %v, want %s", suggestionAddresses(got), want)
	}
	if got[1].Organization != "Zedcorp" || len(got[1].Aliases) != 0 {
		t.Fatalf("q=zed org Contact = %+v, want Organization=Zedcorp and no extra aliases", got[1])
	}

	// Contact suggestions expose organization and aliases (nicknames) so the
	// composer can keep matching items visible across keystrokes.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+work.ID+"/contacts", map[string]any{
		"first_name": "Jane", "last_name": "Doe", "organization": "Acme Corp",
		"details": []map[string]any{
			{"line": -1, "kind": "EMAIL", "label": "", "value": "jane@acme.test"},
			{"line": -1, "kind": "NICKNAME", "label": "", "value": "Janie"},
		},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	for _, query := range []string{"acm", "jani"} {
		got = suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ(query))
		if len(got) != 1 || got[0].Address != "jane@acme.test" || got[0].Organization != "Acme Corp" || !slices.Equal(got[0].Aliases, []string{"Janie"}) {
			t.Fatalf("q=%q suggested %+v, want Jane Doe with Organization=Acme Corp and Aliases=[Janie]", query, got)
		}
	}

	// Bob and Admin see none of Alice's correspondents or Contacts, and she none of theirs.
	if got := suggestRecipients(t, f.isolationFixture, f.bobCookie, suggestQ("dan")); len(got) != 1 || got[0].Address != "danish@bob.test" {
		t.Fatalf("Bob's q=dan suggested %v, want only his own Contact", suggestionAddresses(got))
	}
	if got := suggestRecipients(t, f.isolationFixture, f.adminCookie, suggestQ("dan")); len(got) != 0 {
		t.Fatalf("Admin's q=dan suggested %v, want nothing", suggestionAddresses(got))
	}
	if got := suggestRecipients(t, f.isolationFixture, f.adminCookie, suggestQ("corp")); len(got) != 0 {
		t.Fatalf("Admin's q=corp suggested %v, want nothing", suggestionAddresses(got))
	}
	for _, item := range suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("danish")) {
		t.Fatalf("Alice was suggested %+v from Bob's Workspace", item)
	}

	// Search syntax, wildcards and quotes are plain text: no errors and no
	// match-everything.
	for _, raw := range []string{`"`, `dan"`, `*`, `%`, `_`, `NEAR(dan`, `dan OR zzz`, `-dan`, `display_name:dan`, `{emails}:dan`, `\`, `@`, `.`} {
		got := suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ(raw))
		for _, item := range got {
			if item.Address == "danish@bob.test" || item.Address == "dangerous@spam.test" {
				t.Fatalf("q=%q leaked %+v", raw, item)
			}
		}
		if (raw == "*" || raw == "%" || raw == "_" || raw == `"` || raw == `\`) && len(got) != 0 {
			t.Fatalf("q=%q matched %v, want nothing", raw, suggestionAddresses(got))
		}
	}
	if got := suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("  ")); len(got) != 0 {
		t.Fatalf("blank query suggested %v", suggestionAddresses(got))
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailRecipientSuggestionsPath+"?"+suggestQ(strings.Repeat("d", 257)), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailRecipientSuggestionsPath+"?"+suggestQ("dan")+"&limit=21", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailRecipientSuggestionsPath+"?"+suggestQ("dan"), nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "")
}

func TestMailAddToContactsHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	deliverMail(t, f.box, "INBOX", fakemail.SeedMessage{From: "Quinn Harper <quinn@harper.test>", Subject: "Hello", Date: time.Date(2026, 11, 2, 8, 0, 0, 0, time.UTC)})
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	if got := suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("quinn")); len(got) != 1 || got[0].Source != "correspondent" || got[0].Name != "Quinn Harper" {
		t.Fatalf("before saving, q=quinn suggested %+v", got)
	}

	// A read-only Address Book refuses the new Contact.
	synced := createAddressBookFor(t, f.isolationFixture, f.aliceCookie, "Synced")
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE address_books SET read_only = 1 WHERE id = ?", synced.ID); err != nil {
		t.Fatal(err)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, addressBooksPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	books := decodeIsolation[struct {
		Items []struct {
			ID       string `json:"id"`
			Writable bool   `json:"writable"`
		}
	}](t, body).Items
	for _, book := range books {
		if book.ID == synced.ID && book.Writable {
			t.Fatalf("read-only book listed as writable: %s", body)
		}
	}
	createContactWithEmail(t, f.isolationFixture, f.aliceCookie, synced.ID, "Quinn", "Harper", "quinn@harper.test", http.StatusForbidden, "read_only_address_book")
	// Bob and Admin cannot add to Alice's Address Book.
	personal := createAddressBookFor(t, f.isolationFixture, f.aliceCookie, "Personal")
	createContactWithEmail(t, f.isolationFixture, f.bobCookie, personal.ID, "Quinn", "Harper", "quinn@harper.test", http.StatusNotFound, "")
	createContactWithEmail(t, f.isolationFixture, f.adminCookie, personal.ID, "Quinn", "Harper", "quinn@harper.test", http.StatusNotFound, "")

	contactID := createContactWithEmail(t, f.isolationFixture, f.aliceCookie, personal.ID, "Quinn", "Harper", "quinn@harper.test", http.StatusCreated, "")
	got := suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("quinn"))
	if len(got) != 1 || got[0].Source != "contact" || got[0].ContactID != contactID || got[0].AddressBook != "Personal" {
		t.Fatalf("after saving, q=quinn suggested %+v, want the Contact once", got)
	}
	if got := suggestRecipients(t, f.isolationFixture, f.bobCookie, suggestQ("quinn")); len(got) != 0 {
		t.Fatalf("Bob was suggested %+v", got)
	}
	if got := suggestRecipients(t, f.isolationFixture, f.adminCookie, suggestQ("quinn")); len(got) != 0 {
		t.Fatalf("Admin was suggested %+v", got)
	}
}

func TestMailRecipientSuggestionsFromSentMailHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	d := f.createDraft(t, map[string]any{
		"to":      []map[string]string{{"name": "Visible Val", "address": "val@example.test"}},
		"bcc":     []map[string]string{{"name": "Hidden Helper", "address": "Hidden.Helper@else.test"}},
		"subject": "Quiet copy",
	})
	f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	// Bcc is not in the copy saved to Sent, so only the send itself can have
	// recorded this recipient, keeping its original address casing.
	got := suggestRecipients(t, f.isolationFixture, f.aliceCookie, suggestQ("hidden"))
	if len(got) != 1 || got[0].Address != "Hidden.Helper@else.test" || got[0].Name != "Hidden Helper" || got[0].Source != "correspondent" {
		t.Fatalf("after sending, q=hidden suggested %+v", got)
	}
}

func TestMailCorrespondentsUpgradeBackfill(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test", "smtp.example.test"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "compose-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, 10, 1, 9, 0, 0, 0, time.UTC)
	deliverMail(t, box, "INBOX", fakemail.SeedMessage{From: "Old Friend <old@friend.test>", Subject: "Back then", Date: base})
	deliverMail(t, box, "Sent", fakemail.SeedMessage{From: "alice@example.test", To: []string{"Older Pal <older@pal.test>"}, Subject: "Reply", Date: base.Add(-time.Hour)})

	network := fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test")
	dataDir := t.TempDir()
	older := newIsolationFixture(t, testutil.WithDataDir(dataDir), testutil.WithProviderNetwork(network),
		testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "mail_correspondents")))
	// Today's sync reads mail_messages.modseq, which the mail_message_modseq
	// migration after mail_correspondents adds. The older schema has the
	// column for this sync only, and loses it before the upgrade adds it for
	// real.
	//
	// Today's account code reads mail_accounts.plain_text_default and
	// smtp_max_message_bytes, which the mail_draft_attachments migration after
	// mail_correspondents adds. The older schema has the columns for this sync
	// only, and loses them before the upgrade adds them for real.
	//
	// Today's sync reads mail_accounts.oauth_application_id and
	// credential_generation, which the mail_oauth migration after mail_correspondents
	// adds. The older schema has the columns for this sync only, and loses
	// them before the upgrade adds them for real.
	alterOlder := func(stmt string) {
		t.Helper()
		if _, err := older.ti.DB.Writer().ExecContext(t.Context(), stmt); err != nil {
			t.Fatal(err)
		}
	}
	alterOlder(`ALTER TABLE mail_messages ADD COLUMN modseq INTEGER NOT NULL DEFAULT 0`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN plain_text_default BOOLEAN NOT NULL DEFAULT FALSE`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN smtp_max_message_bytes INTEGER NOT NULL DEFAULT 0`)
	// The same goes for the POP3 retention columns from mail_pop3.
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN pop3_retention TEXT NOT NULL DEFAULT 'keep'`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN pop3_retention_days INTEGER NOT NULL DEFAULT 14`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN pop3_delete_on_empty_trash BOOLEAN NOT NULL DEFAULT FALSE`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN oauth_application_id TEXT`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN credential_generation INTEGER NOT NULL DEFAULT 0`)
	undoSnooze := snoozeSchemaForOlderSync(alterOlder)
	stream := openMailSSE(t, older, older.aliceCookie)
	acct := createMailAccountHTTP(t, older, older.aliceCookie, map[string]any{
		"name": "Work", "email": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "compose-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
	})
	triggerMailSyncAndWaitSSE(t, older, stream, older.aliceCookie, acct.ID, "succeeded")
	// Mail the SMTP server accepted before the upgrade: its Bcc recipient is
	// not in any synced copy.
	accepted := base.Add(-2 * time.Hour).Format(time.RFC3339Nano)
	if _, err := older.ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO mail_outbox
		(id, workspace_id, mail_account_id, draft_id, message_id_header, envelope_from, raw_message, draft_json,
		 status, deliver_at, smtp_accepted_at, created_at, updated_at)
		VALUES ('obx_upgrade', ?, ?, 'drf_upgrade', '<upgrade@example.test>', 'alice@example.test', x'',
		 '{"to":[{"name":"","address":"older@pal.test"}],"bcc":[{"name":"Hidden Oldie","address":"Oldie@Hidden.test"}]}',
		 'sent', ?, ?, ?, ?)`,
		older.alice.WorkspaceID, acct.ID, accepted, accepted, accepted, accepted); err != nil {
		t.Fatal(err)
	}
	undoSnooze()
	alterOlder(`ALTER TABLE mail_messages DROP COLUMN modseq`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN plain_text_default`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN smtp_max_message_bytes`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN pop3_retention`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN pop3_retention_days`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN pop3_delete_on_empty_trash`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN oauth_application_id`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN credential_generation`)
	if err := older.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	upgraded := older
	upgraded.ti = testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithProviderNetwork(network))
	got := suggestRecipients(t, upgraded, upgraded.aliceCookie, suggestQ("old"))
	want := []string{"correspondent:older@pal.test", "correspondent:Oldie@Hidden.test", "correspondent:old@friend.test"}
	if strings.Join(suggestionAddresses(got), ",") != strings.Join(want, ",") {
		t.Fatalf("after upgrade, q=old suggested %v, want %v", suggestionAddresses(got), want)
	}
}
