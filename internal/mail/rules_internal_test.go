package mail

import (
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestListHeadersPersistedByIMAPAndPOP3Sync(t *testing.T) {
	t.Parallel()

	t.Run("IMAP full-body and headers-only sync", func(t *testing.T) {
		fake, err := fakemail.Start(fakemail.Options{DisableIdle: true})
		if err != nil {
			t.Fatalf("fakemail.Start: %v", err)
		}
		t.Cleanup(func() { _ = fake.Close() })
		box, err := fake.AddAccount("alice@example.test", "secret")
		if err != nil {
			t.Fatalf("AddAccount: %v", err)
		}

		f := newThreadFixture(t)
		dataDir := t.TempDir()
		f.svc.config = func() *config.Config { return &config.Config{DataDir: dataDir} }
		f.svc.providerNetwork = fake.ProviderNetwork(true, "imap.example.test")
		acctID := f.account(f.ws)
		f.exec(`UPDATE mail_accounts SET email = ?, imap_host = ?, imap_port = ?, imap_security = ?, imap_username = ?, local_copy_window = '30d' WHERE id = ?`,
			"alice@example.test", "imap.example.test", 993, SecurityTLS, "alice@example.test", acctID)

		// One recent message (inside 30d window -> full body) and one old message (outside 30d window -> headers-only Phase A).
		if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    "Digest <digest@lists.example.test>",
			To:      []string{"alice@example.test"},
			Subject: "Recent newsletter",
			Body:    "Fresh content",
			Date:    f.svc.clock.Now().Add(-2 * time.Hour),
			Headers: map[string]string{
				"List-Id":          "Product News <product.lists.example.test>",
				"List-Unsubscribe": "<https://lists.example.test/unsub/recent>",
			},
		}); err != nil {
			t.Fatalf("deliver recent: %v", err)
		}
		if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    "Archive List <archive@lists.example.test>",
			To:      []string{"alice@example.test"},
			Subject: "Old newsletter",
			Body:    "Older content",
			Date:    f.svc.clock.Now().Add(-90 * 24 * time.Hour),
			Headers: map[string]string{
				"List-Id":          "<old-archive.lists.example.test>",
				"List-Unsubscribe": "<mailto:unsub-old@lists.example.test>",
			},
		}); err != nil {
			t.Fatalf("deliver old: %v", err)
		}

		syncAcct, err := f.store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: f.ws, ID: acctID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.svc.runSyncAccountIMAP(t.Context(), syncAcct, AccountCredentials{IMAPPassword: "secret"}); err != nil {
			t.Fatalf("runSyncAccountIMAP: %v", err)
		}

		rows, err := f.store.Reader().QueryContext(t.Context(),
			`SELECT subject, body_fetched, list_id, list_unsubscribe FROM mail_messages WHERE workspace_id = ? ORDER BY subject ASC`,
			f.ws)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		type gotRow struct {
			subject     string
			bodyFetched int
			listID      string
			unsub       string
		}
		var got []gotRow
		for rows.Next() {
			var r gotRow
			if err := rows.Scan(&r.subject, &r.bodyFetched, &r.listID, &r.unsub); err != nil {
				t.Fatal(err)
			}
			got = append(got, r)
		}
		if len(got) != 2 {
			t.Fatalf("synced %d messages, want 2: %+v", len(got), got)
		}
		// Old newsletter (headers-only, body_fetched == 0)
		if got[0].subject != "Old newsletter" || got[0].bodyFetched != 0 ||
			got[0].listID != "<old-archive.lists.example.test>" ||
			got[0].unsub != "<mailto:unsub-old@lists.example.test>" {
			t.Fatalf("headers-only row = %+v", got[0])
		}
		// Recent newsletter (full body, body_fetched == 1)
		if got[1].subject != "Recent newsletter" || got[1].bodyFetched != 1 ||
			got[1].listID != "Product News <product.lists.example.test>" ||
			got[1].unsub != "<https://lists.example.test/unsub/recent>" {
			t.Fatalf("full-body row = %+v", got[1])
		}
	})

	t.Run("POP3 download persists List-Id and List-Unsubscribe", func(t *testing.T) {
		h := newPOP3Harness(t, pop3HarnessOptions{})
		h.box.DeliverPOP3Message(fakemail.SeedMessage{
			From:    "POP News <news@pop.example.test>",
			To:      []string{"alice@example.test"},
			Subject: "POP3 mailing list",
			Body:    "Hello POP3",
			Date:    h.clk.Now().Add(-time.Hour),
			Headers: map[string]string{
				"List-Id":          "<pop-news.example.test>",
				"List-Unsubscribe": "<https://pop.example.test/unsub>",
			},
		})
		h.mustSync()

		var listID, unsub string
		if err := h.store.Reader().QueryRowContext(t.Context(),
			`SELECT list_id, list_unsubscribe FROM mail_messages WHERE workspace_id = ? AND subject = 'POP3 mailing list'`,
			h.ws).Scan(&listID, &unsub); err != nil {
			t.Fatalf("query POP3 message: %v", err)
		}
		if listID != "<pop-news.example.test>" || unsub != "<https://pop.example.test/unsub>" {
			t.Fatalf("POP3 list headers = (%q, %q)", listID, unsub)
		}
	})
}
