package app_test

import (
	"database/sql"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func deleteMailAccountHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, accountID, ifMatch string) (*http.Response, []byte) {
	t.Helper()
	hdrs := sameOriginHeaders(f.ti)
	if ifMatch != "" {
		hdrs["If-Match"] = ifMatch
	}
	return doJSONReq(t, f.ti, http.MethodDelete, mailAccountsPath+"/"+accountID, nil, cookie, hdrs)
}

func queryCount(t *testing.T, db *sql.DB, q string, args ...any) int {
	t.Helper()
	var n int
	if err := db.QueryRowContext(t.Context(), q, args...).Scan(&n); err != nil {
		t.Fatalf("queryCount(%q): %v", q, err)
	}
	return n
}

func uploadDraftAttachmentHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, draftID, filename, content string) string {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+draftID+"/attachments?"+url.Values{"name": {filename}}.Encode(),
		rawRequestBody{contentType: "text/plain", bytes: []byte(content)}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[mail.MailDraftAttachment](t, body).ID
}

// TestMailAccountRemovalCleansUpEverythingAndLeavesProviderUntouchedHTTP verifies
// that DELETE /api/v1/mail/accounts/{id} stops IDLE, cancels queued jobs, deletes
// all Outpost-side mail data/search/drafts/attachments/outbox/scheduled/snoozes/
// identities/credentials/unshared blobs, keeps blobs still used by another account,
// and leaves the provider mailbox completely untouched.
func TestMailAccountRemovalCleansUpEverythingAndLeavesProviderUntouchedHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames: []string{"imap.example.test", "smtp.example.test"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	boxA, err := fake.AddAccount("alice-a@example.test", "secret-a")
	if err != nil {
		t.Fatalf("AddAccount A: %v", err)
	}
	boxB, err := fake.AddAccount("alice-b@example.test", "secret-b")
	if err != nil {
		t.Fatalf("AddAccount B: %v", err)
	}
	for _, folder := range []string{"Sent", "Drafts", "Snoozed", "Archive"} {
		if err := boxA.CreateMailbox(folder); err != nil {
			t.Fatalf("CreateMailbox A %s: %v", folder, err)
		}
		if err := boxB.CreateMailbox(folder); err != nil {
			t.Fatalf("CreateMailbox B %s: %v", folder, err)
		}
	}

	now := time.Now().UTC().Add(-2 * time.Hour)
	// Deliver one unique message to Account A, one unique message to Account B,
	// and one byte-identical shared message to BOTH Account A and Account B so
	// they share a content-addressed blob in mail_blobs / BlobStore.
	uniqueRawA := []byte("From: Carol Unique <carol-unique@example.test>\r\n" +
		"To: alice-a@example.test\r\n" +
		"Subject: UniqueAlphaSubject\r\n" +
		"Message-ID: <unique-a@example.test>\r\n" +
		"Date: " + now.Format(time.RFC1123Z) + "\r\n\r\n" +
		"UniqueAlphaBodyToken only in account A.\r\n")
	sharedRaw := []byte("From: Shared Sender <shared-sender@example.test>\r\n" +
		"To: team@example.test\r\n" +
		"Subject: SharedBlobSubject\r\n" +
		"Message-ID: <shared-msg@example.test>\r\n" +
		"Date: " + now.Add(time.Minute).Format(time.RFC1123Z) + "\r\n\r\n" +
		"SharedBlobBodyToken present in both A and B.\r\n")
	uniqueRawB := []byte("From: Dave Kept <dave-kept@example.test>\r\n" +
		"To: alice-b@example.test\r\n" +
		"Subject: KeptBravoSubject\r\n" +
		"Message-ID: <unique-b@example.test>\r\n" +
		"Date: " + now.Add(2*time.Minute).Format(time.RFC1123Z) + "\r\n\r\n" +
		"KeptBravoBodyToken only in account B.\r\n")
	snoozeRawA := []byte("From: Snooze Sender <snooze-sender@example.test>\r\n" +
		"To: alice-a@example.test\r\n" +
		"Subject: SnoozedAlphaSubject\r\n" +
		"Message-ID: <snooze-a@example.test>\r\n" +
		"Date: " + now.Add(3*time.Minute).Format(time.RFC1123Z) + "\r\n\r\n" +
		"Snoozed body in account A.\r\n")

	if _, err := boxA.Deliver("INBOX", uniqueRawA, fakemail.WithInternalDate(now)); err != nil {
		t.Fatalf("Deliver A unique: %v", err)
	}
	if _, err := boxA.Deliver("INBOX", sharedRaw, fakemail.WithInternalDate(now.Add(time.Minute))); err != nil {
		t.Fatalf("Deliver A shared: %v", err)
	}
	if _, err := boxA.Deliver("INBOX", snoozeRawA, fakemail.WithInternalDate(now.Add(3*time.Minute))); err != nil {
		t.Fatalf("Deliver A snooze: %v", err)
	}
	if _, err := boxB.Deliver("INBOX", sharedRaw, fakemail.WithInternalDate(now.Add(time.Minute))); err != nil {
		t.Fatalf("Deliver B shared: %v", err)
	}
	if _, err := boxB.Deliver("INBOX", uniqueRawB, fakemail.WithInternalDate(now.Add(2*time.Minute))); err != nil {
		t.Fatalf("Deliver B unique: %v", err)
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)

	acctA := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Work Alpha",
		"email":         "alice-a@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-a@example.test",
		"imap_password": "secret-a",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
	})
	acctB := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal Bravo",
		"email":         "alice-b@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-b@example.test",
		"imap_password": "secret-b",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
	})

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acctA.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acctB.ID, "succeeded")

	// Wait for BOTH accounts to enter IDLE on INBOX.
	if _, err := boxA.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling >= 1 }); err != nil {
		t.Fatalf("Account A did not enter IDLE: %v", err)
	}
	if _, err := boxB.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling >= 1 }); err != nil {
		t.Fatalf("Account B did not enter IDLE: %v", err)
	}

	// Capture blob digests for Account A's unique message and the shared message.
	var uniqueBlobA, sharedBlob string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT raw_blob_sha256 FROM mail_messages WHERE mail_account_id = ? AND subject = 'UniqueAlphaSubject'`,
		acctA.ID).Scan(&uniqueBlobA); err != nil || uniqueBlobA == "" {
		t.Fatalf("lookup uniqueBlobA: %q err=%v", uniqueBlobA, err)
	}
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT raw_blob_sha256 FROM mail_messages WHERE mail_account_id = ? AND subject = 'SharedBlobSubject'`,
		acctA.ID).Scan(&sharedBlob); err != nil || sharedBlob == "" {
		t.Fatalf("lookup sharedBlob: %q err=%v", sharedBlob, err)
	}

	bs, err := f.ti.Instance.Mail().BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	if !bs.Has(f.alice.WorkspaceID, uniqueBlobA) || !bs.Has(f.alice.WorkspaceID, sharedBlob) {
		t.Fatalf("expected both blobs on disk before removal")
	}

	// Add a secondary Sending Identity on Account A.
	createIdentityHTTP(t, f, f.aliceCookie, map[string]any{
		"account_id":   acctA.ID,
		"email":        "alias-a@example.test",
		"display_name": "Alice Alias",
	}, http.StatusCreated, "")

	// Create a local draft + attachment on Account A (also queues debounced mail.sync_draft).
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/drafts", map[string]any{
		"account_id": acctA.ID,
		"to":         []map[string]string{{"address": "bob@example.test"}},
		"subject":    "AlphaDraftSearchToken",
		"body_html":  "<p>AlphaDraftBodyToken</p>",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	draftA := decodeIsolation[mail.MailDraftResource](t, body)
	attID := uploadDraftAttachmentHTTP(t, f, f.aliceCookie, draftA.ID, "notes.txt", "draft attachment payload")
	if n := queryCount(t, f.ti.DB.Reader(), `SELECT count(*) FROM mail_draft_attachments WHERE id = ?`, attID); n != 1 {
		t.Fatalf("draft attachment rows = %d, want 1", n)
	}

	// Create a Scheduled Send on Account A (queues mail.outbox + mail.send in the future).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/drafts", map[string]any{
		"account_id": acctA.ID,
		"to":         []map[string]string{{"address": "bob@example.test"}},
		"subject":    "ScheduledAlphaMustNotSend",
		"body_html":  "<p>Do not send after removal</p>",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	schedDraft := decodeIsolation[mail.MailDraftResource](t, body)
	deliverAt := f.ti.Clock.Now().UTC().Add(2 * time.Hour).Truncate(time.Second)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/drafts/"+schedDraft.ID+"/send", map[string]any{
		"deliver_at": deliverAt.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")

	// Snooze a conversation on Account A (creates mail_snoozes + queues mail.wake_snooze).
	var snoozeThreadID, snoozeFolderID string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT thread_id, folder_id FROM mail_messages WHERE mail_account_id = ? AND subject = 'SnoozedAlphaSubject'`,
		acctA.ID).Scan(&snoozeThreadID, &snoozeFolderID); err != nil {
		t.Fatalf("lookup snoozed conversation: %v", err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailSnoozesPath, map[string]any{
		"conversation_ids": []string{snoozeThreadID},
		"folder_id":        snoozeFolderID,
		"wake_at":          f.ti.Clock.Now().UTC().Add(3 * time.Hour).Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

	// Snapshot Account A's mailbox state on the fake provider BEFORE removal.
	inboxBefore := serverSubjects(t, boxA, "INBOX")
	snoozedBefore := serverSubjects(t, boxA, "Snoozed")
	draftsBefore := serverSubjects(t, boxA, "Drafts")

	// Everything the removal must clear exists first.
	for name, q := range map[string]string{
		"message search":  `SELECT count(*) FROM mail_fts WHERE mail_fts MATCH 'UniqueAlphaBodyToken'`,
		"draft search":    `SELECT count(*) FROM mail_fts WHERE mail_fts MATCH 'AlphaDraftSearchToken'`,
		"correspondent":   `SELECT count(*) FROM mail_correspondents_fts WHERE mail_correspondents_fts MATCH 'carol'`,
		"identity":        `SELECT count(*) FROM mail_identities WHERE email = 'alias-a@example.test'`,
		"scheduled send":  `SELECT count(*) FROM mail_outbox WHERE status = 'queued'`,
		"snooze":          `SELECT count(*) FROM mail_snoozes`,
		"queued send job": `SELECT count(*) FROM jobs WHERE status = 'queued' AND kind = '` + mail.KindSendMessage + `'`,
		"queued wake job": `SELECT count(*) FROM jobs WHERE status = 'queued' AND kind = '` + mail.KindWakeSnooze + `'`,
	} {
		if n := queryCount(t, f.ti.DB.Reader(), q); n == 0 {
			t.Fatalf("before removal: no %s rows", name)
		}
	}

	// Stale If-Match returns 412 without deleting Account A.
	resp, body = deleteMailAccountHTTP(t, f, f.aliceCookie, acctA.ID, `"stale-etag"`)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

	// Remove Account A!
	resp, body = deleteMailAccountHTTP(t, f, f.aliceCookie, acctA.ID, "")
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Deleting again returns 404.
	resp, body = deleteMailAccountHTTP(t, f, f.aliceCookie, acctA.ID, "")
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 1. Account A's IDLE connection is stopped; Account B's IDLE stays open.
	if _, err := boxA.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Open == 0 && s.Idling == 0 }); err != nil {
		t.Fatalf("Account A IDLE did not close after removal: %v", err)
	}
	if got := boxB.Connections().Idling; got != 1 {
		t.Fatalf("Account B Idling = %d after removing A, want 1", got)
	}

	// 2. Every Outpost database table for Account A is empty, including FTS5 and draft attachments.
	reader := f.ti.DB.Reader()
	for name, q := range map[string]string{
		"mail_accounts":           `SELECT count(*) FROM mail_accounts WHERE id = ?`,
		"mail_account_sync_state": `SELECT count(*) FROM mail_account_sync_state WHERE mail_account_id = ?`,
		"mail_folders":            `SELECT count(*) FROM mail_folders WHERE mail_account_id = ?`,
		"mail_messages":           `SELECT count(*) FROM mail_messages WHERE mail_account_id = ?`,
		"mail_message_refs":       `SELECT count(*) FROM mail_message_refs WHERE mail_account_id = ?`,
		"mail_thread_aliases":     `SELECT count(*) FROM mail_thread_aliases WHERE mail_account_id = ?`,
		"mail_drafts":             `SELECT count(*) FROM mail_drafts WHERE mail_account_id = ?`,
		"mail_outbox":             `SELECT count(*) FROM mail_outbox WHERE mail_account_id = ?`,
		"mail_snoozes":            `SELECT count(*) FROM mail_snoozes WHERE mail_account_id = ?`,
		"mail_identities":         `SELECT count(*) FROM mail_identities WHERE mail_account_id = ?`,
		"mail_correspondents":     `SELECT count(*) FROM mail_correspondents WHERE mail_account_id = ?`,
		"mail_draft_remote_del":   `SELECT count(*) FROM mail_draft_remote_deletes WHERE mail_account_id = ?`,
		"sync_oauth_grants":       `SELECT count(*) FROM sync_oauth_grants WHERE mail_account_id = ?`,
	} {
		if n := queryCount(t, reader, q, acctA.ID); n != 0 {
			t.Fatalf("%s still has %d rows for removed account %s", name, n, acctA.ID)
		}
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_draft_attachments WHERE workspace_id = ? AND draft_id = ?`, f.alice.WorkspaceID, draftA.ID); n != 0 {
		t.Fatalf("mail_draft_attachments still has %d rows for removed account's draft", n)
	}
	// Check FTS5 virtual tables directly — triggers don't fire on FK cascade!
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_fts WHERE mail_fts MATCH 'UniqueAlphaBodyToken'`); n != 0 {
		t.Fatalf("mail_fts still has %d rows for removed account's message", n)
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_fts WHERE mail_fts MATCH 'AlphaDraftSearchToken'`); n != 0 {
		t.Fatalf("mail_fts still has %d rows for removed account's draft", n)
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_correspondents_fts WHERE mail_correspondents_fts MATCH 'carol'`); n != 0 {
		t.Fatalf("mail_correspondents_fts still has %d rows for removed account's correspondent", n)
	}

	// 3. Blobs: Account A's unique blob is gone from DB and disk; shared blob stays in DB and on disk!
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_blobs WHERE workspace_id = ? AND sha256 = ?`, f.alice.WorkspaceID, uniqueBlobA); n != 0 {
		t.Fatalf("mail_blobs still has row for removed account's unshared blob %s", uniqueBlobA)
	}
	if bs.Has(f.alice.WorkspaceID, uniqueBlobA) {
		t.Fatalf("BlobStore still has file for removed account's unshared blob %s", uniqueBlobA)
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_blobs WHERE workspace_id = ? AND sha256 = ?`, f.alice.WorkspaceID, sharedBlob); n != 1 {
		t.Fatalf("mail_blobs count for shared blob = %d, want 1", n)
	}
	if !bs.Has(f.alice.WorkspaceID, sharedBlob) {
		t.Fatalf("BlobStore deleted shared blob %s still used by Account B", sharedBlob)
	}

	// Account B's messages and search hits are completely intact!
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/search?q=SharedBlobBodyToken", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	searchRes := decodeIsolation[mail.MailSearchResults](t, body)
	if searchRes.TotalCount != 1 || searchRes.Items[0].AccountID != acctB.ID {
		t.Fatalf("search after removal = %+v, want 1 hit in Account B", searchRes)
	}

	// 4. Queued jobs for Account A were cancelled: advancing past scheduled send & snooze wake
	// sends NOTHING over SMTP and touches NOTHING on Account A's provider mailbox.
	if n := queryCount(t, reader,
		`SELECT count(*) FROM jobs WHERE workspace_id = ? AND status = 'queued' AND kind IN (?, ?, ?)`,
		f.alice.WorkspaceID, mail.KindSendMessage, mail.KindWakeSnooze, mail.KindSyncDraft); n != 0 {
		t.Fatalf("expected 0 queued send/snooze/draft jobs for removed account, got %d", n)
	}

	f.ti.Clock.Advance(4 * time.Hour)
	waitForNoPendingJobs(t, f, mail.KindSendMessage)
	waitForNoPendingJobs(t, f, mail.KindWakeSnooze)

	if msgs := fake.SMTPMessages(); len(msgs) != 0 {
		t.Fatalf("SMTP received %d messages after Account A was removed, want 0", len(msgs))
	}
	if got := serverSubjects(t, boxA, "INBOX"); !slices.Equal(got, inboxBefore) {
		t.Fatalf("provider Account A INBOX changed: got %v want %v", got, inboxBefore)
	}
	if got := serverSubjects(t, boxA, "Snoozed"); !slices.Equal(got, snoozedBefore) {
		t.Fatalf("provider Account A Snoozed changed: got %v want %v", got, snoozedBefore)
	}
	if got := serverSubjects(t, boxA, "Drafts"); !slices.Equal(got, draftsBefore) {
		t.Fatalf("provider Account A Drafts changed: got %v want %v", got, draftsBefore)
	}
}

// TestMailAccountRemovalWhileSyncRunningWritesNothingBackHTTP removes a Mail
// Account while its sync is stuck in the middle of a FETCH. Removal closes
// that connection (the stalled write only returns once the socket closes), and
// the sync writes no rows or blob files back.
func TestMailAccountRemovalWhileSyncRunningWritesNothingBackHTTP(t *testing.T) {
	t.Parallel()
	s := newStallingMailAccount(t)
	f, acct := s.f, s.acct
	s.syncStuckOn(t, "Must not write back")

	resp, body := deleteMailAccountHTTP(t, f, f.aliceCookie, acct.ID, "")
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	// The stalled FETCH returns only when removal closes its socket.
	waitForNoPendingJobs(t, f, mail.KindSyncAccount)

	reader := f.ti.DB.Reader()
	for _, table := range []string{"mail_accounts", "mail_messages", "mail_blobs", "mail_folders", "mail_account_sync_state"} {
		if n := queryCount(t, reader, `SELECT count(*) FROM `+table+` WHERE workspace_id = ?`, f.alice.WorkspaceID); n != 0 {
			t.Fatalf("%s has %d rows after removal, want 0", table, n)
		}
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'failed'`, f.alice.WorkspaceID, mail.KindSyncAccount); n != 0 {
		t.Fatalf("%d sync jobs failed after removal, want them to end cleanly", n)
	}
	wsBlobDir := filepath.Join(f.ti.DataDir, "cache", "mail", f.alice.WorkspaceID)
	_ = filepath.WalkDir(wsBlobDir, func(path string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() && filepath.Ext(path) == ".zst" {
			t.Fatalf("blob file left on disk after removal: %s", path)
		}
		return nil
	})
}

// TestMailAccountRemovalPOP3UnpinsSharedBlobAndUntouchedServerHTTP verifies
// that removing a POP3 account deletes its mail_pop3_seen rows, unpins a blob
// shared with an IMAP account while keeping the blob, and sends no DELE to POP3.
func TestMailAccountRemovalPOP3UnpinsSharedBlobAndUntouchedServerHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames: []string{"pop.example.test", "imap.example.test"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	popBox, err := fake.AddAccount("alice-pop@example.test", "pop-pw")
	if err != nil {
		t.Fatalf("AddAccount POP3: %v", err)
	}
	imapBox, err := fake.AddAccount("alice-imap@example.test", "imap-pw")
	if err != nil {
		t.Fatalf("AddAccount IMAP: %v", err)
	}

	now := time.Now().UTC().Add(-time.Hour)
	sharedRaw := []byte("From: shared@example.test\r\nTo: alice@example.test\r\nSubject: SharedPOP3IMAP\r\nMessage-ID: <shared-pop@example.test>\r\nDate: " + now.Format(time.RFC1123Z) + "\r\n\r\nShared POP3 and IMAP body.\r\n")
	popOnlyRaw := []byte("From: poponly@example.test\r\nTo: alice-pop@example.test\r\nSubject: POPOnlyMessage\r\nMessage-ID: <pop-only@example.test>\r\nDate: " + now.Format(time.RFC1123Z) + "\r\n\r\nOnly in POP3.\r\n")
	popBox.DeliverPOP3(sharedRaw)
	popBox.DeliverPOP3(popOnlyRaw)
	if _, err := imapBox.Deliver("INBOX", sharedRaw, fakemail.WithInternalDate(now)); err != nil {
		t.Fatalf("Deliver IMAP shared: %v", err)
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "pop.example.test", "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)

	popAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "POP3 Box",
		"email":         "alice-pop@example.test",
		"provider":      "pop3",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-pop@example.test",
		"imap_password": "pop-pw",
	})
	imapAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "IMAP Box",
		"email":         "alice-imap@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-imap@example.test",
		"imap_password": "imap-pw",
	})

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, popAcct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")

	var sharedBlob, popOnlyBlob string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT raw_blob_sha256 FROM mail_messages WHERE mail_account_id = ? AND subject = 'SharedPOP3IMAP'`, popAcct.ID).Scan(&sharedBlob); err != nil {
		t.Fatalf("lookup sharedBlob: %v", err)
	}
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT raw_blob_sha256 FROM mail_messages WHERE mail_account_id = ? AND subject = 'POPOnlyMessage'`, popAcct.ID).Scan(&popOnlyBlob); err != nil {
		t.Fatalf("lookup popOnlyBlob: %v", err)
	}

	// Confirm the shared blob is pinned while POP3 owns it.
	var pinned int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT pinned FROM mail_blobs WHERE workspace_id = ? AND sha256 = ?`, f.alice.WorkspaceID, sharedBlob).Scan(&pinned); err != nil || pinned != 1 {
		t.Fatalf("shared blob pinned before POP3 removal = %d (err=%v), want 1", pinned, err)
	}

	// Remove the POP3 account.
	resp, body := deleteMailAccountHTTP(t, f, f.aliceCookie, popAcct.ID, "")
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// mail_pop3_seen rows are gone, POP-only blob is gone, shared blob is kept AND unpinned!
	reader := f.ti.DB.Reader()
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_pop3_seen WHERE mail_account_id = ?`, popAcct.ID); n != 0 {
		t.Fatalf("mail_pop3_seen count = %d, want 0", n)
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_blobs WHERE workspace_id = ? AND sha256 = ?`, f.alice.WorkspaceID, popOnlyBlob); n != 0 {
		t.Fatalf("POP-only blob row still exists")
	}
	if err := reader.QueryRowContext(t.Context(),
		`SELECT pinned FROM mail_blobs WHERE workspace_id = ? AND sha256 = ?`, f.alice.WorkspaceID, sharedBlob).Scan(&pinned); err != nil || pinned != 0 {
		t.Fatalf("shared blob pinned after POP3 removal = %d (err=%v), want 0", pinned, err)
	}
	bs, err := f.ti.Instance.Mail().BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	if bs.Has(f.alice.WorkspaceID, popOnlyBlob) {
		t.Fatalf("POP-only blob file still on disk")
	}
	if !bs.Has(f.alice.WorkspaceID, sharedBlob) {
		t.Fatalf("shared blob file missing after POP3 removal")
	}
	// POP3 server mailbox still has both messages untouched!
	if got := popBox.POP3Messages(); len(got) != 2 {
		t.Fatalf("POP3 server has %d messages, want 2 untouched", len(got))
	}
}

func getMailAccountRemovalPreviewHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, accountID string) int {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+accountID+"/removal-preview", nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want private, no-store", got)
	}
	return decodeIsolation[httpapi.MailAccountRemovalPreview](t, body).UpcomingOrganizedEvents
}

// TestMailAccountRemovalPreviewHTTP verifies GET /api/v1/mail/accounts/{id}/removal-preview
// across zero events, past events, upcoming events (primary and alias addresses),
// running and ended recurring series, synced/read-only and invited events,
// an address shared with a second Mail Account, and another User's account.
func TestMailAccountRemovalPreviewHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)
	now := f.ti.Clock.Now().UTC().Truncate(time.Second)
	utc := func(at time.Time) string { return at.UTC().Format("20060102T150405Z") }
	icalEvent := func(uid, summary string, lines ...string) string {
		return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
			"UID:" + uid + "\r\nDTSTAMP:" + utc(now) + "\r\nSUMMARY:" + summary + "\r\n" +
			strings.Join(lines, "\r\n") + "\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	}

	// 1. No events -> 0.
	if got := getMailAccountRemovalPreviewHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID); got != 0 {
		t.Fatalf("preview with no events = %d, want 0", got)
	}

	// 2. Past events only (non-recurring ended 2 hours ago, finite recurring
	// series that ended 7 days ago, and an event with no ORGANIZER) -> still 0.
	createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"icalendar": icalEvent("past-1@example.test", "Past meeting",
			"DTSTART:"+utc(now.Add(-3*time.Hour)),
			"DTEND:"+utc(now.Add(-2*time.Hour)),
			"ORGANIZER:mailto:"+f.account.Email,
			"ATTENDEE:mailto:guest@example.org",
		),
	}, "")
	createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"icalendar": icalEvent("ended-series@example.test", "Ended series",
			"DTSTART:"+utc(now.AddDate(0, 0, -10)),
			"DTEND:"+utc(now.AddDate(0, 0, -10).Add(time.Hour)),
			"RRULE:FREQ=DAILY;COUNT=3",
			"ORGANIZER:mailto:"+f.account.Email,
			"ATTENDEE:mailto:guest@example.org",
		),
	}, "")
	createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"icalendar": icalEvent("no-org@example.test", "Solo upcoming",
			"DTSTART:"+utc(now.Add(24*time.Hour)),
			"DTEND:"+utc(now.Add(25*time.Hour)),
		),
	}, "")
	createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"icalendar": icalEvent("org-no-guests@example.test", "Organizer with no guests",
			"DTSTART:"+utc(now.Add(24*time.Hour)),
			"DTEND:"+utc(now.Add(25*time.Hour)),
			"ORGANIZER:mailto:"+f.account.Email,
			"ATTENDEE:mailto:"+f.account.Email,
		),
	}, "")
	createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"icalendar": icalEvent("someone-else@example.test", "Other organizer",
			"DTSTART:"+utc(now.Add(24*time.Hour)),
			"DTEND:"+utc(now.Add(25*time.Hour)),
			"ORGANIZER:mailto:someone-else@example.org",
			"ATTENDEE:mailto:"+f.account.Email,
		),
	}, "")
	if got := getMailAccountRemovalPreviewHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID); got != 0 {
		t.Fatalf("preview with only past/non-owned events = %d, want 0", got)
	}

	// 3. Events on synced Calendars, read-only Calendars, and received
	// invitations in calendar_event_invitations do not count even when
	// ORGANIZER matches.
	syncedCal := createCalendarHTTP(t, f.isolationFixture)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO sync_connections (id, workspace_id, kind, state)
		VALUES ('scn_00000000000000000000000001', ?, 'caldav', 'synced')`,
		f.alice.WorkspaceID,
	); err != nil {
		t.Fatalf("insert sync_connection: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE calendars SET sync_connection_id = 'scn_00000000000000000000000001' WHERE workspace_id = ? AND id = ?`, f.alice.WorkspaceID, syncedCal.ID); err != nil {
		t.Fatalf("mark calendar synced: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO calendar_events (id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, ends_at, unresolved_end_zone, editable_start, recurring)
		VALUES ('evt_00000000000000000000000002', ?, ?, 'synced@example.test', ?, 'Synced upcoming', ?, '', ?, '', 0, 0)`,
		f.alice.WorkspaceID, syncedCal.ID,
		icalEvent("synced@example.test", "Synced upcoming",
			"DTSTART:"+utc(now.Add(24*time.Hour)),
			"DTEND:"+utc(now.Add(25*time.Hour)),
			"ORGANIZER:mailto:"+f.account.Email,
			"ATTENDEE:mailto:guest@example.org",
		),
		now.Add(24*time.Hour).Format(time.RFC3339),
		now.Add(25*time.Hour).Format(time.RFC3339),
	); err != nil {
		t.Fatalf("insert synced calendar event: %v", err)
	}
	readOnlyCal := createCalendarHTTP(t, f.isolationFixture)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE calendars SET read_only = 1 WHERE workspace_id = ? AND id = ?`, f.alice.WorkspaceID, readOnlyCal.ID); err != nil {
		t.Fatalf("mark calendar read_only: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO calendar_events (id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, ends_at, unresolved_end_zone, editable_start, recurring)
		VALUES ('evt_00000000000000000000000001', ?, ?, 'ro@example.test', ?, 'Read-only upcoming', ?, '', ?, '', 0, 0)`,
		f.alice.WorkspaceID, readOnlyCal.ID,
		icalEvent("ro@example.test", "Read-only upcoming",
			"DTSTART:"+utc(now.Add(24*time.Hour)),
			"DTEND:"+utc(now.Add(25*time.Hour)),
			"ORGANIZER:mailto:"+f.account.Email,
			"ATTENDEE:mailto:guest@example.org",
		),
		now.Add(24*time.Hour).Format(time.RFC3339),
		now.Add(25*time.Hour).Format(time.RFC3339),
	); err != nil {
		t.Fatalf("insert read-only calendar event: %v", err)
	}
	invitedEvent := createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"icalendar": icalEvent("invited@example.test", "Received invite",
			"DTSTART:"+utc(now.Add(26*time.Hour)),
			"DTEND:"+utc(now.Add(27*time.Hour)),
			"ORGANIZER:mailto:"+f.account.Email,
			"ATTENDEE:mailto:guest@example.org",
		),
	}, "")
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO calendar_event_invitations (event_id, workspace_id, mail_account_id, attendee_address, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)`,
		invitedEvent.ID, f.alice.WorkspaceID, f.account.ID, f.account.Email, now.Format(time.RFC3339), now.Format(time.RFC3339),
	); err != nil {
		t.Fatalf("insert calendar_event_invitations row: %v", err)
	}
	if got := getMailAccountRemovalPreviewHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID); got != 0 {
		t.Fatalf("preview with read-only and invited events = %d, want 0", got)
	}

	// 4. One upcoming event organized through the real send_invitations_from
	// path -> 1.
	primaryID := "sid_" + strings.TrimPrefix(f.account.ID, "mac_")
	resp, body := doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, primaryID), map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Upcoming sync",
		"start":       now.Add(48 * time.Hour).Format("2006-01-02T15:04:05"),
		"end":         now.Add(49 * time.Hour).Format("2006-01-02T15:04:05"),
		"timezone":    "UTC",
		"attendees":   []string{"guest@example.org"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	waitSends(t, f.stream, 1)
	if got := getMailAccountRemovalPreviewHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID); got != 1 {
		t.Fatalf("preview with 1 upcoming event = %d, want 1", got)
	}

	// 5. A recurring series started in the past that still has occurrences
	// (matching organizer domain case-insensitively) -> 2.
	createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"icalendar": icalEvent("running-series@example.test", "Weekly standup",
			"DTSTART:"+utc(now.AddDate(0, 0, -14)),
			"DTEND:"+utc(now.AddDate(0, 0, -14).Add(time.Hour)),
			"RRULE:FREQ=WEEKLY",
			"ORGANIZER:mailto:"+strings.Replace(f.account.Email, "@example.test", "@EXAMPLE.TEST", 1),
			"ATTENDEE:mailto:guest@example.org",
		),
	}, "")
	if got := getMailAccountRemovalPreviewHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID); got != 2 {
		t.Fatalf("preview with upcoming + running recurring series = %d, want 2", got)
	}

	// 6. An upcoming event organized from a custom Sending Identity on this
	// account counts until a second Mail Account also provides that address.
	alias := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID,
		"email":      "events@example.test",
	}, http.StatusCreated, "")
	createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"icalendar": icalEvent("alias-upcoming@example.test", "Alias event",
			"DTSTART:"+utc(now.Add(72*time.Hour)),
			"DTEND:"+utc(now.Add(73*time.Hour)),
			"ORGANIZER:mailto:"+alias.Email,
			"ATTENDEE:mailto:guest@example.org",
		),
	}, "")
	if got := getMailAccountRemovalPreviewHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID); got != 3 {
		t.Fatalf("preview with alias event = %d, want 3", got)
	}

	secondAcct := createMailAccountHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name":          "Work",
		"email":         "work@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "work@example.test",
		"imap_password": "secret",
	})
	createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": secondAcct.ID,
		"email":      "events@EXAMPLE.TEST",
	}, http.StatusCreated, "")
	if got := getMailAccountRemovalPreviewHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID); got != 2 {
		t.Fatalf("preview after second account shares alias = %d, want 2", got)
	}
	if got := getMailAccountRemovalPreviewHTTP(t, f.isolationFixture, f.aliceCookie, secondAcct.ID); got != 0 {
		t.Fatalf("second account preview = %d, want 0", got)
	}

	// 7. Another User's events do not bleed into Alice's count, and asking for
	// another User's account ID gives the exact same 404 as an unknown ID.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Bob"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobCal := decodeIsolation[httpapi.CalendarResource](t, body)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, map[string]any{
		"calendar_id": bobCal.ID,
		"icalendar": icalEvent("bob-upcoming@example.test", "Bob event",
			"DTSTART:"+utc(now.Add(24*time.Hour)),
			"DTEND:"+utc(now.Add(25*time.Hour)),
			"ORGANIZER:mailto:"+f.account.Email,
			"ATTENDEE:mailto:guest@example.org",
		),
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	if got := getMailAccountRemovalPreviewHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID); got != 2 {
		t.Fatalf("preview after Bob's event = %d, want 2", got)
	}

	crossResp, crossBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+f.account.ID+"/removal-preview", nil, f.bobCookie, nil)
	assertAccountStatus(t, crossResp, crossBody, http.StatusNotFound, "not_found")
	unknownResp, unknownBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/mac_00000000000000000000000000/removal-preview", nil, f.bobCookie, nil)
	assertAccountStatus(t, unknownResp, unknownBody, http.StatusNotFound, "not_found")
	crossProblem := decodeIsolation[httpapi.Problem](t, crossBody)
	unknownProblem := decodeIsolation[httpapi.Problem](t, unknownBody)
	if crossProblem.Status != unknownProblem.Status || crossProblem.Code != unknownProblem.Code || crossProblem.Detail != unknownProblem.Detail {
		t.Fatalf("cross-workspace 404 (%+v) differs from unknown-id 404 (%+v)", crossProblem, unknownProblem)
	}
}
