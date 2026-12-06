package app_test

import (
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// authResultsSchemaForOlderSync gives a schema from before mail_auth_results
// the message columns today's sync writes, and undo drops them before the real
// upgrade runs.
func authResultsSchemaForOlderSync(exec func(stmt string)) (undo func()) {
	exec(`ALTER TABLE mail_messages ADD COLUMN auth_dmarc_pass INTEGER NOT NULL DEFAULT 0`)
	exec(`ALTER TABLE mail_messages ADD COLUMN auth_bimi_selector TEXT NOT NULL DEFAULT ''`)
	return func() {
		exec(`ALTER TABLE mail_messages DROP COLUMN auth_bimi_selector`)
		exec(`ALTER TABLE mail_messages DROP COLUMN auth_dmarc_pass`)
	}
}

func rawAuthMessageHTTP(from, to, subject, body string, date time.Time, extraHeaders ...string) []byte {
	lines := append([]string{}, extraHeaders...)
	lines = append(lines,
		"From: "+from,
		"To: "+to,
		"Subject: "+subject,
		"Date: "+date.UTC().Format(time.RFC1123Z),
		"Message-ID: <"+strings.ReplaceAll(strings.ToLower(subject), " ", "-")+"@brand.example>",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		body,
		"",
	)
	return []byte(strings.Join(lines, "\r\n"))
}

type storedAuthResult struct {
	dmarcPass    int64
	bimiSelector string
}

func storedAuthResultsBySubject(t *testing.T, f isolationFixture, accountID string) map[string]storedAuthResult {
	t.Helper()
	rows, err := f.ti.DB.Reader().QueryContext(t.Context(),
		`SELECT subject, auth_dmarc_pass, auth_bimi_selector FROM mail_messages WHERE mail_account_id = ?`,
		accountID)
	if err != nil {
		t.Fatalf("query stored auth results: %v", err)
	}
	defer func() { _ = rows.Close() }()

	out := map[string]storedAuthResult{}
	for rows.Next() {
		var (
			subj string
			res  storedAuthResult
		)
		if err := rows.Scan(&subj, &res.dmarcPass, &res.bimiSelector); err != nil {
			t.Fatalf("scan stored auth result: %v", err)
		}
		out[subj] = res
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows stored auth results: %v", err)
	}
	return out
}

// TestMailAuthResultsUpgradeExistingInstance upgrades a populated Instance from
// before mail_auth_results: existing messages default safely to unauthenticated,
// while newly synced messages record trusted Authentication-Results and ignore
// spoofed headers.
func TestMailAuthResultsUpgradeExistingInstance(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{DisableIdle: true})
	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", "alice@example.test", "Before upgrade", "Synced prior to migration.", localCopyRecent,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=legacy",
	), localCopyRecent)

	network := testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test"))
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir),
		testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "mail_auth_results")), network)
	_, cookie := setupAdminHTTP(t, older, "auth-upgrade@example.test", "auth-upgrade", isolationPassword)
	before := isolationFixture{ti: older, aliceCookie: cookie}

	alterOlder := func(stmt string) {
		t.Helper()
		if _, err := older.DB.Writer().ExecContext(t.Context(), stmt); err != nil {
			t.Fatal(err)
		}
	}
	undoAuth := authResultsSchemaForOlderSync(alterOlder)
	stream := openMailSSE(t, before, cookie)
	acct := createLocalCopyAccount(t, before)
	triggerMailSyncAndWaitSSE(t, before, stream, cookie, acct.ID, "succeeded")
	undoAuth()
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	// Upgrade to the current schema and confirm pre-upgrade rows default safely.
	upgraded := isolationFixture{ti: testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), network), aliceCookie: cookie}
	got := storedAuthResultsBySubject(t, upgraded, acct.ID)
	if prev, ok := got["Before upgrade"]; !ok || prev != (storedAuthResult{0, ""}) {
		t.Fatalf("pre-upgrade message = (%+v, ok=%v), want (0, \"\")", prev, ok)
	}

	// Newly delivered trusted and spoofed mail record the right values after upgrade.
	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", "alice@example.test", "After upgrade trusted", "Verified brand mail.", localCopyRecent,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=brand2026",
	), localCopyRecent)
	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", "alice@example.test", "After upgrade spoofed", "Forged stamp.", localCopyRecent,
		"Authentication-Results: attacker.example; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=evil",
	), localCopyRecent)

	upStream := openMailSSE(t, upgraded, cookie)
	triggerMailSyncAndWaitSSE(t, upgraded, upStream, cookie, acct.ID, "succeeded")

	got = storedAuthResultsBySubject(t, upgraded, acct.ID)
	want := map[string]storedAuthResult{
		"Before upgrade":        {0, ""},
		"After upgrade trusted": {1, "brand2026"},
		"After upgrade spoofed": {0, ""},
	}
	for subj, w := range want {
		if g, ok := got[subj]; !ok || g != w {
			t.Errorf("%q = (%+v, ok=%v), want %+v", subj, g, ok, w)
		}
	}
}

// TestMailAuthResultsIMAPAndPOP3HTTP verifies trusted vs spoofed
// Authentication-Results ingestion through the HTTP sync and remote-search
// hydration paths for both IMAP and POP3 accounts.
func TestMailAuthResultsIMAPAndPOP3HTTP(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:   []string{"imap.example.test", "pop.example.test"},
		DisableIdle: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "pw-auth")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatal(err)
	}

	// IMAP messages: trusted recent, trusted old (headers-only), spoofed, and
	// a fail-above-spoofed-pass header pair.
	deliverRaw(t, box, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", "alice@example.test", "IMAP trusted", "Trusted body.", localCopyRecent,
		"Authentication-Results: imap.example.test; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=imapsel",
	), localCopyRecent)
	deliverRaw(t, box, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", "alice@example.test", "IMAP spoofed", "Spoofed body.", localCopyRecent,
		"Authentication-Results: evil.example; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=evil",
	), localCopyRecent)
	deliverRaw(t, box, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", "alice@example.test", "IMAP fail above spoof", "Spoofed lower header.", localCopyRecent,
		"Authentication-Results: mx.example.test; dmarc=fail header.from=brand.example",
		"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example; bimi=pass header.selector=forged",
	), localCopyRecent)

	// POP3 messages: trusted with BIMI-Selector fallback and spoofed.
	box.DeliverPOP3(rawAuthMessageHTTP(
		"Brand <hello@brand.example>", "alice@example.test", "POP3 trusted", "Trusted POP3 body.", localCopyRecent,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example",
		"BIMI-Selector: v=BIMI1; s=popsel;",
	))
	box.DeliverPOP3(rawAuthMessageHTTP(
		"Brand <hello@brand.example>", "alice@example.test", "POP3 spoofed", "Spoofed POP3 body.", localCopyRecent,
		"Authentication-Results: mx.google.com; dmarc=pass header.from=brand.example; bimi=pass header.selector=evil",
	))

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test", "pop.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)

	imapAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "IMAP", "email": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "pw-auth",
	})
	pop3Acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider": "pop3", "name": "POP3", "email": "alice@example.test",
		"imap_host": "pop.example.test", "imap_port": 995, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "pw-auth",
	})

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, pop3Acct.ID, "succeeded")

	// Deliver an unsynced message and hydrate it via remote IMAP search.
	deliverRaw(t, box, "Archive", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", "alice@example.test", "IMAP remote hydrated", "Unique remoteauthneedle text.", localCopyOld,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=remotesel",
	), localCopyOld)
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "remoteauthneedle"), 1, 1, 0, false)

	gotIMAP := storedAuthResultsBySubject(t, f, imapAcct.ID)
	wantIMAP := map[string]storedAuthResult{
		"IMAP trusted":          {1, "imapsel"},
		"IMAP spoofed":          {0, ""},
		"IMAP fail above spoof": {0, ""},
		"IMAP remote hydrated":  {1, "remotesel"},
	}
	for subj, w := range wantIMAP {
		if g, ok := gotIMAP[subj]; !ok || g != w {
			t.Errorf("IMAP %q = (%+v, ok=%v), want %+v", subj, g, ok, w)
		}
	}

	gotPOP3 := storedAuthResultsBySubject(t, f, pop3Acct.ID)
	wantPOP3 := map[string]storedAuthResult{
		"POP3 trusted": {1, "popsel"},
		"POP3 spoofed": {0, ""},
	}
	for subj, w := range wantPOP3 {
		if g, ok := gotPOP3[subj]; !ok || g != w {
			t.Errorf("POP3 %q = (%+v, ok=%v), want %+v", subj, g, ok, w)
		}
	}
}
