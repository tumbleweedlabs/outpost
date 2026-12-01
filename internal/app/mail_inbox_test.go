package app_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func triggerMailSyncAndWait(t *testing.T, f isolationFixture, cookie *http.Cookie, accountID, wantStatus string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+accountID+"/sync", nil, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	var accepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(body, &accepted); err != nil {
		t.Fatalf("decode sync accepted: %v", err)
	}
	if !id.IsValid(id.PrefixJob, accepted.JobID) {
		t.Fatalf("invalid job_id %q", accepted.JobID)
	}
	if gotLoc := resp.Header.Get("Location"); gotLoc != "/api/v1/jobs/"+accepted.JobID {
		t.Fatalf("Location = %q, want /api/v1/jobs/%s", gotLoc, accepted.JobID)
	}
	waitUntilApp(t, func() bool {
		jresp, jbody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/jobs/"+accepted.JobID, nil, cookie, nil)
		assertAccountStatus(t, jresp, jbody, http.StatusOK, "")
		got := decodeIsolation[httpapi.JobResponseBody](t, jbody)
		switch got.Status {
		case "succeeded", "failed", "cancelled":
			if got.Status != wantStatus {
				t.Fatalf("mail sync job %s status = %q, want %q: %s", accepted.JobID, got.Status, wantStatus, string(jbody))
			}
			return true
		default:
			return false
		}
	}, "mail sync job "+accepted.JobID)
}

func listMailMessagesHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, query string) struct {
	Items      []mail.MailMessageSummary `json:"items"`
	NextCursor *string                   `json:"next_cursor"`
	HasMore    bool                      `json:"has_more"`
} {
	t.Helper()
	path := mailMessagesPath
	if query != "" {
		path += "?" + query
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var page struct {
		Items      []mail.MailMessageSummary `json:"items"`
		NextCursor *string                   `json:"next_cursor"`
		HasMore    bool                      `json:"has_more"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatalf("decode mail messages page: %v", err)
	}
	return page
}

func TestMailInboxSyncPollReadAndWriteBackHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	imapPass := "alice-inbox-app-password"
	fakeAcct, err := fake.AddAccount("alice@example.test", imapPass)
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	// Deliver initial INBOX messages:
	// 1. Plain text with threading headers & Cc (unread).
	uidPlain, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira Chen <samira@studio.example>",
		To:      []string{"Alice <alice@example.test>"},
		Subject: "Weekend cabin checklist",
		Body:    "Hi Alice,\nCheck-in opens at 4:00 PM on Friday.\nSee you there!",
		Date:    time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC),
		Headers: map[string]string{
			"Cc":          "Devon Ortiz <devon@workshop.example>",
			"Reply-To":    "replies@studio.example",
			"Message-ID":  "<cabin-2@studio.example>",
			"In-Reply-To": "<cabin-1@studio.example>",
			"References":  "<cabin-0@studio.example> <cabin-1@studio.example>",
			"X-Custom":    "outpost-header-probe",
		},
	})
	if err != nil {
		t.Fatalf("DeliverMessage plain: %v", err)
	}

	// 2. Multipart message with attachment, already \Seen and \Flagged.
	rawMultipart := strings.Join([]string{
		"From: Billing <billing@northwind.example>",
		"To: alice@example.test",
		"Subject: November invoice",
		"Date: Mon, 30 Nov 2026 11:00:00 +0000",
		"Message-ID: <inv-nov@northwind.example>",
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="b1"`,
		"",
		"--b1",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Please find your November invoice attached.",
		"--b1",
		`Content-Type: application/pdf; name="november.pdf"`,
		`Content-Disposition: attachment; filename="november.pdf"`,
		"Content-Transfer-Encoding: base64",
		"",
		"JVBERi0xLjQK",
		"--b1--",
		"",
	}, "\r\n")
	uidMultipart, err := fakeAcct.Deliver(
		"INBOX",
		[]byte(rawMultipart),
		fakemail.WithFlags(imap.FlagSeen, imap.FlagFlagged),
		fakemail.WithInternalDate(time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC)),
	)
	if err != nil {
		t.Fatalf("Deliver multipart: %v", err)
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))

	// Connect Alice's Mail Account over verified implicit TLS.
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"color":         "#10b981",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": imapPass,
	})

	// 1. Trigger first sync and wait for completion.
	triggerMailSyncAndWait(t, f, f.aliceCookie, acct.ID, "succeeded")

	// Account status updated to ready with last_synced_at populated.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+acct.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	syncedAcct := decodeIsolation[mail.MailAccountResource](t, body)
	if syncedAcct.State != "ready" || syncedAcct.LastSyncedAt == "" || syncedAcct.LastError != "" {
		t.Fatalf("synced account = %+v, want state=ready with last_synced_at", syncedAcct)
	}

	// Folders list includes INBOX with 2 total, 1 unread.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var foldersResp struct {
		Items []mail.MailFolderResource `json:"items"`
	}
	if err := json.Unmarshal(body, &foldersResp); err != nil {
		t.Fatal(err)
	}
	if len(foldersResp.Items) != 1 || foldersResp.Items[0].Role != "inbox" ||
		foldersResp.Items[0].TotalCount != 2 || foldersResp.Items[0].UnreadCount != 1 {
		t.Fatalf("folders = %+v, want 1 inbox with total=2 unread=1", foldersResp.Items)
	}
	inboxFolder := foldersResp.Items[0]

	// First sync fetched bodies with BODY.PEEK[] so uidPlain is still UNSEEN on the IMAP server.
	serverFlags, err := fakeAcct.MessageFlags("INBOX", uidPlain)
	if err != nil {
		t.Fatalf("MessageFlags(uidPlain): %v", err)
	}
	if slices.Contains(serverFlags, imap.FlagSeen) {
		t.Fatalf("first sync must not set \\Seen on server; got flags %v", serverFlags)
	}

	// Messages list returns both newest-first with stable msg_ IDs.
	page := listMailMessagesHTTP(t, f, f.aliceCookie, "")
	if len(page.Items) != 2 {
		t.Fatalf("messages len = %d, want 2", len(page.Items))
	}
	if page.Items[0].UID != int64(uidMultipart) || page.Items[1].UID != int64(uidPlain) {
		t.Fatalf("unexpected message order: got UIDs [%d, %d], want [%d, %d]",
			page.Items[0].UID, page.Items[1].UID, uidMultipart, uidPlain)
	}
	plainSummary := page.Items[1]
	multipartSummary := page.Items[0]
	if !id.IsValid(id.PrefixMessage, plainSummary.ID) || !id.IsValid(id.PrefixMessage, multipartSummary.ID) {
		t.Fatalf("message IDs missing msg_ prefix: %q, %q", plainSummary.ID, multipartSummary.ID)
	}
	if plainSummary.IsRead || !multipartSummary.IsRead || !multipartSummary.IsFlagged || !multipartSummary.HasAttachments {
		t.Fatalf("unexpected flags/attachment summary: plain=%+v multipart=%+v", plainSummary, multipartSummary)
	}

	// Verify zstd content-addressed blob exists on disk under dataDir/cache/mail/<workspace_id>.
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	var blobSHA, bodyStructJSON string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT raw_blob_sha256, body_structure_json FROM mail_messages WHERE id = ?`, plainSummary.ID,
	).Scan(&blobSHA, &bodyStructJSON); err != nil {
		t.Fatalf("query stored message metadata: %v", err)
	}
	if len(blobSHA) != 64 || bodyStructJSON == "" || bodyStructJSON == "{}" {
		t.Fatalf("unexpected blobSHA=%q bodyStructJSON=%q", blobSHA, bodyStructJSON)
	}
	blobDiskPath := filepath.Join(f.ti.DataDir, "cache", "mail", wsID, blobSHA[:2], blobSHA+".zst")
	onDisk, err := os.ReadFile(blobDiskPath)
	if err != nil {
		t.Fatalf("ReadFile(%s): %v", blobDiskPath, err)
	}
	if !bytes.HasPrefix(onDisk, []byte{0x28, 0xb5, 0x2f, 0xfd}) {
		t.Fatalf("expected zstd-compressed blob at %s", blobDiskPath)
	}

	// 2. Read full message details: plain-text body, sender, recipients, threading headers, attachments.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+plainSummary.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail := decodeIsolation[mail.MailMessageDetail](t, body)
	if detail.Subject != "Weekend cabin checklist" ||
		detail.From == nil || detail.From.Name != "Samira Chen" || detail.From.Address != "samira@studio.example" ||
		len(detail.To) != 1 || detail.To[0].Address != "alice@example.test" ||
		len(detail.Cc) != 1 || detail.Cc[0].Address != "devon@workshop.example" ||
		detail.MessageID != "cabin-2@studio.example" ||
		detail.InReplyTo != "cabin-1@studio.example" ||
		len(detail.References) != 2 ||
		!strings.Contains(detail.TextBody, "Check-in opens at 4:00 PM on Friday.") {
		t.Fatalf("unexpected message detail: %+v", detail)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+multipartSummary.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	mpDetail := decodeIsolation[mail.MailMessageDetail](t, body)
	if len(mpDetail.Attachments) != 1 || mpDetail.Attachments[0].Filename != "november.pdf" {
		t.Fatalf("unexpected multipart attachments: %+v", mpDetail.Attachments)
	}

	// 3. View original source and headers.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+plainSummary.ID+"/source", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	src := decodeIsolation[mail.MailMessageSourceResource](t, body)
	if !strings.Contains(src.Raw, "X-Custom: outpost-header-probe") || !strings.Contains(src.Raw, "Check-in opens at 4:00 PM") {
		t.Fatalf("raw source missing expected content: %q", src.Raw)
	}
	foundCustom := false
	for _, h := range src.Headers {
		if strings.EqualFold(h.Name, "X-Custom") && h.Value == "outpost-header-probe" {
			foundCustom = true
		}
	}
	if !foundCustom {
		t.Fatalf("parsed headers missing X-Custom: %+v", src.Headers)
	}

	// 4. Mark message read via PATCH and verify \Seen is written back to the fake IMAP server.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = detail.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailMessagesPath+"/"+plainSummary.ID, map[string]any{
		"is_read": true,
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	markedRead := decodeIsolation[mail.MailMessageDetail](t, body)
	if !markedRead.IsRead || markedRead.ETag == detail.ETag {
		t.Fatalf("expected is_read=true with bumped ETag, got %+v", markedRead)
	}

	// Stale If-Match returns 412 version_conflict.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailMessagesPath+"/"+plainSummary.ID, map[string]any{
		"is_read": false,
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

	// Wait for durable UID STORE job to write \Seen to the fake IMAP server.
	waitUntilApp(t, func() bool {
		flags, ferr := fakeAcct.MessageFlags("INBOX", uidPlain)
		return ferr == nil && slices.Contains(flags, imap.FlagSeen)
	}, "IMAP server \\Seen write-back")

	// Folder unread count dropped to 0.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if err := json.Unmarshal(body, &foldersResp); err != nil {
		t.Fatal(err)
	}
	if foldersResp.Items[0].ID != inboxFolder.ID || foldersResp.Items[0].UnreadCount != 0 {
		t.Fatalf("expected inbox unread_count=0 after marking read, got %+v", foldersResp.Items[0])
	}

	// Mark unread again and verify \Seen is removed on the fake IMAP server.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailMessagesPath+"/"+plainSummary.ID, map[string]any{
		"is_read": false,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitUntilApp(t, func() bool {
		flags, ferr := fakeAcct.MessageFlags("INBOX", uidPlain)
		return ferr == nil && !slices.Contains(flags, imap.FlagSeen)
	}, "IMAP server \\Seen removal write-back")

	// 5. Scheduled INBOX poll on the Instance test clock (default 15 minutes).
	uidPolled, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alerts <alerts@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "Scheduled poll arrival",
		Body:    "Delivered after first sync to verify 15-minute polling.",
		Date:    time.Date(2026, 11, 30, 12, 30, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("DeliverMessage polled: %v", err)
	}

	// Advancing past the 15-minute poll interval triggers the periodic poller on the test clock.
	f.ti.Clock.Advance(16 * time.Minute)

	waitUntilApp(t, func() bool {
		p := listMailMessagesHTTP(t, f, f.aliceCookie, "")
		for _, item := range p.Items {
			if item.UID == int64(uidPolled) && item.Subject == "Scheduled poll arrival" {
				return true
			}
		}
		return false
	}, "scheduled 15-minute INBOX poll picks up new message")

	// Re-syncing preserves stable msg_ IDs for previously synced messages.
	afterPoll := listMailMessagesHTTP(t, f, f.aliceCookie, "")
	var foundStable bool
	for _, item := range afterPoll.Items {
		if item.UID == int64(uidPlain) {
			if item.ID != plainSummary.ID {
				t.Fatalf("stable msg_ ID changed across poll: %q -> %q", plainSummary.ID, item.ID)
			}
			foundStable = true
		}
	}
	if !foundStable {
		t.Fatal("previously synced message disappeared after poll")
	}
}

func TestMailInboxKeysetPaginationNoSkipsOrDuplicatesHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	fakeAcct, err := fake.AddAccount("alice@example.test", "keyset-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	// Deliver 7 messages, with #3 and #4 sharing the exact same timestamp to test tie-breaking by ID.
	base := time.Date(2026, 11, 30, 9, 0, 0, 0, time.UTC)
	for i := 1; i <= 7; i++ {
		ts := base.Add(time.Duration(i) * time.Minute)
		if i == 4 {
			ts = base.Add(3 * time.Minute)
		}
		if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    fmt.Sprintf("sender%d@example.test", i),
			To:      []string{"alice@example.test"},
			Subject: fmt.Sprintf("Initial message %d", i),
			Body:    fmt.Sprintf("Body %d", i),
			Date:    ts,
		}); err != nil {
			t.Fatalf("DeliverMessage %d: %v", i, err)
		}
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "keyset-pw",
	})
	triggerMailSyncAndWait(t, f, f.aliceCookie, acct.ID, "succeeded")

	// Page 1 (limit=3) captures the 3 newest of the original 7 messages.
	page1 := listMailMessagesHTTP(t, f, f.aliceCookie, "limit=3")
	if len(page1.Items) != 3 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("page1 = %+v, want 3 items with next_cursor", page1)
	}

	// Deliver 2 brand-new messages mid-scroll and sync them!
	for i := 8; i <= 9; i++ {
		if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    fmt.Sprintf("new%d@example.test", i),
			To:      []string{"alice@example.test"},
			Subject: fmt.Sprintf("Mid-scroll arrival %d", i),
			Body:    fmt.Sprintf("New body %d", i),
			Date:    base.Add(time.Duration(i+10) * time.Minute),
		}); err != nil {
			t.Fatalf("DeliverMessage %d: %v", i, err)
		}
	}
	triggerMailSyncAndWait(t, f, f.aliceCookie, acct.ID, "succeeded")

	// Continue scrolling from page1.NextCursor: must return the remaining 4 original messages with zero skips or duplicates.
	page2 := listMailMessagesHTTP(t, f, f.aliceCookie, "limit=3&cursor="+*page1.NextCursor)
	if len(page2.Items) != 3 || !page2.HasMore || page2.NextCursor == nil {
		t.Fatalf("page2 = %+v, want 3 items with next_cursor", page2)
	}
	page3 := listMailMessagesHTTP(t, f, f.aliceCookie, "limit=3&cursor="+*page2.NextCursor)
	if len(page3.Items) != 1 || page3.HasMore || page3.NextCursor != nil {
		t.Fatalf("page3 = %+v, want 1 item with has_more=false", page3)
	}

	seenIDs := make(map[string]bool)
	seenSubjects := make(map[string]bool)
	for _, item := range append(append(page1.Items, page2.Items...), page3.Items...) {
		if seenIDs[item.ID] {
			t.Fatalf("duplicate message %q across keyset pages", item.ID)
		}
		seenIDs[item.ID] = true
		seenSubjects[item.Subject] = true
	}
	if len(seenIDs) != 7 {
		t.Fatalf("collected %d unique messages across pages, want 7", len(seenIDs))
	}
	for i := 1; i <= 7; i++ {
		want := fmt.Sprintf("Initial message %d", i)
		if !seenSubjects[want] {
			t.Fatalf("keyset pagination skipped %q", want)
		}
	}
}

func TestMailInboxBatchedSyncDedupeAndAuthFailureHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	fakeAcct, err := fake.AddAccount("alice@example.test", "batch-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	// Deliver 55 messages (more than one 50-message sync batch), including 2 byte-identical copies.
	base := time.Date(2026, 11, 29, 8, 0, 0, 0, time.UTC)
	identicalRaw := []byte("From: Same <same@example.test>\r\nTo: alice@example.test\r\nSubject: Duplicate raw payload\r\nDate: Sun, 29 Nov 2026 08:00:00 +0000\r\nMessage-ID: <dup@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nIdentical body stored once.\r\n")
	if _, err := fakeAcct.Deliver("INBOX", identicalRaw, fakemail.WithInternalDate(base)); err != nil {
		t.Fatal(err)
	}
	if _, err := fakeAcct.Deliver("INBOX", identicalRaw, fakemail.WithInternalDate(base.Add(time.Second))); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 53; i++ {
		if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    "sender@example.test",
			To:      []string{"alice@example.test"},
			Subject: fmt.Sprintf("Batch message %02d", i),
			Body:    fmt.Sprintf("Payload %02d", i),
			Date:    base.Add(time.Duration(i+1) * time.Minute),
		}); err != nil {
			t.Fatalf("DeliverMessage %d: %v", i, err)
		}
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Batch Account",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "batch-pw",
	})
	triggerMailSyncAndWait(t, f, f.aliceCookie, acct.ID, "succeeded")

	page := listMailMessagesHTTP(t, f, f.aliceCookie, "limit=100")
	if len(page.Items) != 55 {
		t.Fatalf("batched sync returned %d messages, want 55", len(page.Items))
	}

	// Verify content-addressed deduplication: 55 messages with 2 identical payloads produce 54 mail_blobs rows.
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	var blobCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM mail_blobs WHERE workspace_id = ?`, wsID,
	).Scan(&blobCount); err != nil {
		t.Fatal(err)
	}
	if blobCount != 54 {
		t.Fatalf("mail_blobs count = %d, want 54 (identical raw message deduplicated)", blobCount)
	}

	// Permanent auth failure marks account reauthorization_required without leaking password.
	badPass := "wrong-sync-password-secret"
	badAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Wrong Password",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": badPass,
	})
	triggerMailSyncAndWait(t, f, f.aliceCookie, badAcct.ID, "failed")

	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+badAcct.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	gotBad := decodeIsolation[mail.MailAccountResource](t, body)
	if gotBad.State != "reauthorization_required" || gotBad.LastError == "" {
		t.Fatalf("expected reauthorization_required after bad password, got %+v", gotBad)
	}
	if bytes.Contains(body, []byte(badPass)) {
		t.Fatal("account error response leaked IMAP password")
	}
}
