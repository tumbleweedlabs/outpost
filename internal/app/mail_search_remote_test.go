package app_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailSearchRemotePath = mailSearchPath + "/remote"

func searchMailRemoteHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, q string) mail.MailRemoteSearchResult {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailSearchRemotePath, map[string]any{"q": q}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want private, no-store", cc)
	}
	var out mail.MailRemoteSearchResult
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode server search: %v", err)
	}
	return out
}

// countMessagesWithSubject counts the stored rows for a subject in one
// Workspace, so a test can see a message was never stored twice.
func countMessagesWithSubject(t *testing.T, f isolationFixture, workspaceID, subject string) int {
	t.Helper()
	var n int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM mail_messages WHERE workspace_id = ? AND subject = ?`, workspaceID, subject).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func assertRemoteSearch(t *testing.T, got mail.MailRemoteSearchResult, matched, hydrated, alreadyLocal int, limited bool) {
	t.Helper()
	if got.Matched != matched || got.Hydrated != hydrated || got.AlreadyLocal != alreadyLocal || got.Limited != limited || got.Limit != 50 {
		t.Fatalf("server search = %+v, want matched=%d hydrated=%d already_local=%d limited=%v limit=50",
			got, matched, hydrated, alreadyLocal, limited)
	}
}

// Old mail that Outpost holds only as headers, and mail that reached the
// server after the last sync, are found on the server by a word in their
// body. The search copies them into Outpost without marking them read, Email
// search then finds them, and a later sync does not store them again.
func TestMailSearchRemoteHydratesOlderMailHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	uidOld := deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Spring trip", Body: "We meet at basecamp before dawn.", Date: localCopyOld,
	})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Recent plan", Body: "Basecamp again this week.", Date: localCopyRecent,
	})
	uidTrash := deliverSeed(t, fakeAcct, "Trash", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Discarded trip", Body: "The old basecamp idea.", Date: localCopyOld,
	})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Unrelated note", Body: "Nothing to see.", Date: localCopyOld,
	})

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)

	// Reaches the server after the sync: Outpost has no row for it yet.
	// Include Authentication-Results so remote-search hydration also proves trusted auth extraction.
	uidLate := deliverSeed(t, fakeAcct, "Archive", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Late arrival", Body: "Filed straight to basecamp archive.", Date: localCopyOld,
		Headers: map[string]string{
			"Authentication-Results": "mx.example.test; dmarc=pass header.from=studio.example; bimi=pass header.d=studio.example header.selector=remotesel",
		},
	})

	assertSearchSubjects(t, f, f.aliceCookie, "basecamp", "Recent plan")

	got := searchMailRemoteHTTP(t, f, f.aliceCookie, "basecamp")
	assertRemoteSearch(t, got, 3, 2, 1, false)
	if len(got.Accounts) != 1 || got.Accounts[0].AccountID != acct.ID || got.Accounts[0].Status != mail.RemoteSearchSearched ||
		got.Accounts[0].Matched != 3 || got.Accounts[0].Hydrated != 2 || got.Accounts[0].Message != "" {
		t.Fatalf("accounts = %+v, want Alice's account searched with 3 matches and 2 copied", got.Accounts)
	}
	assertSearchSubjects(t, f, f.aliceCookie, "basecamp", "Recent plan", "Spring trip", "Late arrival")
	for _, m := range []struct {
		box string
		uid imap.UID
	}{{"INBOX", uidOld}, {"Archive", uidLate}, {"Trash", uidTrash}} {
		assertNotSeen(t, fakeAcct, m.box, m.uid)
	}
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	for subject, box := range map[string]string{"Spring trip": "INBOX", "Late arrival": "Archive"} {
		msg := subjectsInFolder(t, f, f.aliceCookie, folders[box].ID)[subject]
		if msg.ID == "" {
			t.Fatalf("%q is not listed in %s after the server search", subject, box)
		}
		if row := localCopyMessageRow(t, f, msg.ID); !row.bodyFetched || row.sha == "" {
			t.Fatalf("%q = %+v, want its body stored", subject, row)
		}
		if subject == "Late arrival" {
			var dmarcPass int64
			var selector string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT auth_dmarc_pass, auth_bimi_selector FROM mail_messages WHERE id = ?`, msg.ID,
			).Scan(&dmarcPass, &selector); err != nil || dmarcPass != 1 || selector != "remotesel" {
				t.Fatalf("remote-hydrated auth results = (%d, %q, %v), want (1, remotesel, nil)", dmarcPass, selector, err)
			}
		}
	}

	// Searching again copies nothing more.
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "basecamp"), 3, 0, 3, false)

	// Trash is searched only when the query asks for it.
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "basecamp in:trash"), 1, 1, 0, false)
	assertSearchSubjects(t, f, f.aliceCookie, "basecamp in:trash", "Discarded trip")

	// The next sync finds the copied messages already stored.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	for _, subject := range []string{"Spring trip", "Late arrival", "Discarded trip", "Recent plan"} {
		if n := countMessagesWithSubject(t, f, wsID, subject); n != 1 {
			t.Fatalf("%q is stored %d times after sync, want once", subject, n)
		}
	}
	assertSearchSubjects(t, f, f.aliceCookie, "basecamp", "Recent plan", "Spring trip", "Late arrival")

	// Operators narrow the server search too.
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "from:nobody@else.example basecamp"), 0, 0, 0, false)
	// Excluded words stay out of the server query, since IMAP would also
	// drop words that merely contain them; local search applies them.
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "basecamp -dawn in:anywhere"), 4, 0, 4, false)
	assertSearchSubjects(t, f, f.aliceCookie, "basecamp -dawn in:anywhere", "Recent plan", "Late arrival", "Discarded trip")
}

// One server search copies at most 50 messages, newest first, and says when
// it left some on the server. The next search copies the rest.
func TestMailSearchRemoteLimitHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	// Delivered oldest first, so the newest message has the highest UID.
	for i := range 55 {
		deliverSeed(t, fakeAcct, "Old", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", Subject: fmt.Sprintf("Expedition log %02d", i),
			Body: "Notes from the zephyr route.", Date: localCopyOld.AddDate(0, 0, i-60),
		})
	}
	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	if res := searchMailHTTP(t, f, f.aliceCookie, "zephyr"); res.TotalCount != 0 {
		t.Fatalf("local search before the server search found %d, want 0", res.TotalCount)
	}
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "zephyr"), 55, 50, 0, true)
	res := searchMailHTTP(t, f, f.aliceCookie, "zephyr")
	if res.TotalCount != 50 {
		t.Fatalf("local search after the server search found %d, want 50", res.TotalCount)
	}
	// Newest first: the newest message was copied, the oldest was not.
	assertSearchSubjects(t, f, f.aliceCookie, `zephyr "Expedition log 54"`, "Expedition log 54")
	assertSearchSubjects(t, f, f.aliceCookie, `zephyr "Expedition log 00"`)

	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "zephyr"), 55, 5, 50, false)
	if res := searchMailHTTP(t, f, f.aliceCookie, "zephyr"); res.TotalCount != 55 {
		t.Fatalf("local search after the second server search found %d, want 55", res.TotalCount)
	}
}

// A folder the server renumbered (new UIDVALIDITY) is not copied from: its
// old rows would point at the wrong messages. The search queues a sync,
// which replaces the folder, and the next server search copies the match.
func TestMailSearchRemoteSkipsRenumberedFolderHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Ice field", Body: "The glacier crossing.", Date: localCopyOld,
	})
	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	// A sync still going would take the search's request as its own, and
	// may already have read the folder before it was renumbered.
	f.waitSyncsSettled(t)
	syncsBefore := countJobsOfKind(t, f, mail.KindSyncAccount)

	if err := fakeAcct.ResetUIDValidity("INBOX"); err != nil {
		t.Fatal(err)
	}
	got := searchMailRemoteHTTP(t, f, f.aliceCookie, "glacier")
	assertRemoteSearch(t, got, 0, 0, 0, false)
	if len(got.Accounts) != 1 || got.Accounts[0].Status != mail.RemoteSearchSearched {
		t.Fatalf("accounts = %+v, want the account searched", got.Accounts)
	}
	if n := countJobsOfKind(t, f, mail.KindSyncAccount); n <= syncsBefore {
		t.Fatalf("sync jobs = %d, want one more queued for the renumbered folder (had %d)", n, syncsBefore)
	}
	var jobID string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM jobs WHERE kind = ? ORDER BY created_at DESC, id DESC LIMIT 1`, mail.KindSyncAccount).Scan(&jobID); err != nil {
		t.Fatal(err)
	}
	stream.waitJob(t, jobID, mail.KindSyncAccount, "succeeded")

	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "glacier"), 1, 1, 0, false)
	assertSearchSubjects(t, f, f.aliceCookie, "glacier", "Ice field")
	if n := countMessagesWithSubject(t, f, wsID, "Ice field"); n != 1 {
		t.Fatalf("message stored %d times, want once", n)
	}
}

// A server that only searches US-ASCII refuses a search with other letters.
// The account reports that in plain words and the request still succeeds;
// an ASCII search on the same server works.
func TestMailSearchRemoteCharsetUnsupportedHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{DisableUTF8Search: true})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Coffee stop", Body: "Meet at the cafe or the café.", Date: localCopyOld,
	})
	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	got := searchMailRemoteHTTP(t, f, f.aliceCookie, "café")
	if len(got.Accounts) != 1 || got.Accounts[0].Status != mail.RemoteSearchCharsetUnsupported || got.Accounts[0].Message == "" {
		t.Fatalf("accounts = %+v, want charset_unsupported with a message", got.Accounts)
	}
	assertRemoteSearch(t, got, 0, 0, 0, false)
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "cafe"), 1, 1, 0, false)
	assertSearchSubjects(t, f, f.aliceCookie, "cafe", "Coffee stop")
}

// A server search only ever reaches the caller's own accounts. Naming
// another Workspace's account or folder searches nothing, an Admin with no
// accounts searches nothing, and the request needs a session.
func TestMailSearchRemoteWorkspaceIsolationHTTP(t *testing.T) {
	t.Parallel()
	// No IDLE: a live watch would fetch the late deliveries by itself, and
	// this test needs the server search to be the only thing that stores them.
	fake, aliceMail := seedFolderAccount(t, fakemail.Options{DisableIdle: true})
	bobMail, err := fake.AddAccount("bob@example.test", "bob-folders-pw")
	if err != nil {
		t.Fatal(err)
	}
	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	aliceStream := openMailSSE(t, f, f.aliceCookie)
	aliceAcct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, aliceStream, f.aliceCookie, aliceAcct.ID, "succeeded")
	bobStream := openMailSSE(t, f, f.bobCookie)
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name": "Bob mail", "email": "bob@example.test", "imap_host": "imap.example.test", "imap_port": 993,
		"imap_security": "tls", "imap_username": "bob@example.test", "imap_password": "bob-folders-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, bobStream, f.bobCookie, bobAcct.ID, "succeeded")
	aliceWS, _ := lookupWorkspaceForMailAccount(t, f, aliceAcct.ID)
	aliceInbox := listMailFoldersHTTP(t, f, f.aliceCookie, aliceAcct.ID)["INBOX"]

	// Both arrive after the sync, so only a server search stores them.
	deliverSeed(t, aliceMail, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Summit plan for Alice", Body: "The summit route.", Date: localCopyOld,
	})
	deliverSeed(t, bobMail, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", To: []string{"bob@example.test"}, Subject: "Summit plan for Bob", Body: "The summit route.", Date: localCopyOld,
	})

	for _, q := range []string{
		"summit account:" + aliceAcct.ID,
		"summit account:alice@example.test",
		"summit folder:" + aliceInbox.ID,
	} {
		got := searchMailRemoteHTTP(t, f, f.bobCookie, q)
		if len(got.Accounts) != 0 || got.Matched != 0 || got.Hydrated != 0 {
			t.Fatalf("bob's server search %q = %+v, want nothing searched", q, got)
		}
	}
	got := searchMailRemoteHTTP(t, f, f.bobCookie, "summit")
	if len(got.Accounts) != 1 || got.Accounts[0].AccountID != bobAcct.ID || got.Hydrated != 1 {
		t.Fatalf("bob's server search = %+v, want only his account searched and his message copied", got)
	}
	assertSearchSubjects(t, f, f.bobCookie, "summit", "Summit plan for Bob")
	if n := countMessagesWithSubject(t, f, aliceWS, "Summit plan for Alice"); n != 0 {
		t.Fatalf("Alice's message stored %d times by Bob's search, want 0", n)
	}
	assertSearchSubjects(t, f, f.aliceCookie, "summit")

	if got := searchMailRemoteHTTP(t, f, f.adminCookie, "summit"); len(got.Accounts) != 0 || got.Matched != 0 {
		t.Fatalf("admin's server search = %+v, want nothing searched", got)
	}

	got = searchMailRemoteHTTP(t, f, f.aliceCookie, "summit")
	if len(got.Accounts) != 1 || got.Accounts[0].AccountID != aliceAcct.ID || got.Hydrated != 1 {
		t.Fatalf("alice's server search = %+v, want only her account searched", got)
	}
	assertSearchSubjects(t, f, f.aliceCookie, "summit", "Summit plan for Alice")

	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailSearchRemotePath, map[string]any{"q": "summit"}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	for _, q := range []string{"has:attachment", "   ", "account:" + aliceAcct.ID} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailSearchRemotePath, map[string]any{"q": q}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
		if q == "has:attachment" && !strings.Contains(string(body), `"Add words, a sender, a recipient, a flag or a date to search the server."`) {
			t.Fatalf("422 for %q = %s, want a plain reason", q, body)
		}
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailSearchRemotePath, map[string]any{"q": "summit", "timezone": "Mars/Olympus"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
}
