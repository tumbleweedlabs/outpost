package app_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// A POP3 account downloads into local folders that the folder list, the
// message list and search all show, and its server retention is set over
// the API.
func TestMailPOP3SyncsIntoLocalFoldersHTTP(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"pop.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "pop3-pw")
	if err != nil {
		t.Fatal(err)
	}
	for _, subject := range []string{"Harbour schedule", "Lighthouse rota"} {
		box.DeliverPOP3Message(fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: subject, Body: "The quokka ferry leaves at noon.",
		})
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "pop.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice POP3",
		"email":         "alice@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "pop3-pw",
	})
	if acct.Protocol != "pop3" || acct.POP3 == nil || acct.POP3.Retention != "keep" || acct.POP3.DeleteOnEmptyTrash {
		t.Fatalf("new POP3 account = %+v, want protocol pop3 leaving mail on the server", acct)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	for _, name := range []string{"INBOX", "Sent", "Drafts", "Archive", "Trash"} {
		if _, ok := folders[name]; !ok {
			t.Fatalf("folders = %v, want local %s", folders, name)
		}
	}
	page := listMailMessagesHTTP(t, f, f.aliceCookie, "folder_id="+folders["INBOX"].ID)
	if len(page.Items) != 2 {
		t.Fatalf("inbox = %+v, want both POP3 messages", page.Items)
	}
	assertSearchSubjects(t, f, f.aliceCookie, "quokka", "Harbour schedule", "Lighthouse rota")
	if n := len(box.POP3Messages()); n != 2 {
		t.Fatalf("server has %d messages after the default sync, want both left there", n)
	}

	// Retention over the API: a stale ETag is refused, the current one saves.
	path := mailAccountsPath + "/" + acct.ID + "/pop3"
	body := map[string]any{"retention": "immediate", "retention_days": 30, "delete_on_empty_trash": false}
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = `"stale"`
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, path, body, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "")
	headers["If-Match"] = acct.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, path, body, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if got := decodeIsolation[mail.MailAccountResource](t, raw); got.POP3 == nil || got.POP3.Retention != "immediate" {
		t.Fatalf("after PATCH pop3 = %+v", got.POP3)
	}

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if msgs := box.POP3Messages(); len(msgs) != 0 {
		t.Fatalf("server keeps %d messages after an immediate-retention sync", len(msgs))
	}
	if !strings.HasSuffix(strings.Join(fake.POP3Log(), ","), "QUIT") {
		t.Fatalf("session did not end with QUIT: %v", fake.POP3Log())
	}
	assertSearchSubjects(t, f, f.aliceCookie, "quokka", "Harbour schedule", "Lighthouse rota")
}

// pop3SchemaForOlderSync gives a schema from before the mail_pop3 migration
// the account columns today's code reads, and undo takes them away again so
// the upgrade can add them for real.
func pop3SchemaForOlderSync(exec func(stmt string)) (undo func()) {
	exec(`ALTER TABLE mail_accounts ADD COLUMN pop3_retention TEXT NOT NULL DEFAULT 'keep'`)
	exec(`ALTER TABLE mail_accounts ADD COLUMN pop3_retention_days INTEGER NOT NULL DEFAULT 14`)
	exec(`ALTER TABLE mail_accounts ADD COLUMN pop3_delete_on_empty_trash BOOLEAN NOT NULL DEFAULT FALSE`)
	return func() {
		exec(`ALTER TABLE mail_accounts DROP COLUMN pop3_delete_on_empty_trash`)
		exec(`ALTER TABLE mail_accounts DROP COLUMN pop3_retention_days`)
		exec(`ALTER TABLE mail_accounts DROP COLUMN pop3_retention`)
	}
}
