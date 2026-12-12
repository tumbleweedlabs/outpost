package app_test

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// The FakeClock starts at 2026-11-26, so with the default 90-day window mail
// received in November is prefetched and mail from January is not.
var (
	localCopyRecent = time.Date(2026, 11, 20, 9, 0, 0, 0, time.UTC)
	localCopyOld    = time.Date(2026, 1, 15, 9, 0, 0, 0, time.UTC)
)

const localCopyAttachmentName = "trail map.png"

// localCopyRawWithAttachment is a message with a text body and a PNG
// attachment.
func localCopyRawWithAttachment(t *testing.T, subject string, date time.Time) []byte {
	t.Helper()
	png := base64.StdEncoding.EncodeToString(htmlMailLogoPNG(t))
	return []byte(strings.Join([]string{
		"From: Samira <samira@studio.example>",
		"To: alice@example.test",
		"Subject: " + subject,
		"Date: " + date.Format(time.RFC1123Z),
		"Message-ID: <" + strings.ReplaceAll(strings.ToLower(subject), " ", "-") + "@studio.example>",
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="mix"`,
		"",
		"--mix",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Body of " + subject,
		"--mix",
		"Content-Type: image/png",
		`Content-Disposition: attachment; filename="` + localCopyAttachmentName + `"`,
		"Content-Transfer-Encoding: base64",
		"",
		png,
		"--mix--",
		"",
	}, "\r\n"))
}

// localCopyRawLarge is a plain message whose body is random base64, so its
// compressed blob is about as large as the body.
func localCopyRawLarge(t *testing.T, subject string, date time.Time, bodyBytes int) []byte {
	t.Helper()
	noise := make([]byte, bodyBytes*3/4)
	if _, err := rand.Read(noise); err != nil {
		t.Fatal(err)
	}
	enc := base64.StdEncoding.EncodeToString(noise)
	var lines []string
	for len(enc) > 76 {
		lines = append(lines, enc[:76])
		enc = enc[76:]
	}
	lines = append(lines, enc)
	return []byte(strings.Join([]string{
		"From: Samira <samira@studio.example>",
		"To: alice@example.test",
		"Subject: " + subject,
		"Date: " + date.Format(time.RFC1123Z),
		"Message-ID: <" + strings.ReplaceAll(strings.ToLower(subject), " ", "-") + "@studio.example>",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=us-ascii",
		"",
		strings.Join(lines, "\r\n"),
		"",
	}, "\r\n"))
}

func deliverRaw(t *testing.T, acct *fakemail.Account, mailbox string, raw []byte, date time.Time) imap.UID {
	t.Helper()
	uid, err := acct.Deliver(mailbox, raw, fakemail.WithInternalDate(date))
	if err != nil {
		t.Fatalf("deliver to %s: %v", mailbox, err)
	}
	return uid
}

func createLocalCopyAccount(t *testing.T, f isolationFixture) mail.MailAccountResource {
	t.Helper()
	return createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Local copy",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "folders-pw",
	})
}

// assertNotSeen checks the server still has the message unread: fetching a
// body must never set \Seen.
func assertNotSeen(t *testing.T, acct *fakemail.Account, mailbox string, uid imap.UID) {
	t.Helper()
	flags, err := acct.MessageFlags(mailbox, uid)
	if err != nil {
		t.Fatalf("MessageFlags %s/%d: %v", mailbox, uid, err)
	}
	if slices.Contains(flags, imap.FlagSeen) {
		t.Fatalf("%s/%d flags = %v, want no \\Seen", mailbox, uid, flags)
	}
}

type localCopyRow struct {
	bodyFetched bool
	sha         string
}

func localCopyMessageRow(t *testing.T, f isolationFixture, messageID string) localCopyRow {
	t.Helper()
	var r localCopyRow
	var fetched int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT body_fetched, raw_blob_sha256 FROM mail_messages WHERE id = ?`, messageID).Scan(&fetched, &r.sha); err != nil {
		t.Fatalf("read message %s: %v", messageID, err)
	}
	r.bodyFetched = fetched == 1
	return r
}

// localCopyBlobs lists the Workspace's blob rows: digest to pinned.
func localCopyBlobs(t *testing.T, f isolationFixture, workspaceID string) map[string]bool {
	t.Helper()
	rows, err := f.ti.DB.Reader().QueryContext(t.Context(),
		`SELECT sha256, pinned FROM mail_blobs WHERE workspace_id = ?`, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]bool{}
	for rows.Next() {
		var sha string
		var pinned int64
		if err := rows.Scan(&sha, &pinned); err != nil {
			t.Fatal(err)
		}
		out[sha] = pinned == 1
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func unpinnedBlobBytes(t *testing.T, f isolationFixture, workspaceID string) int64 {
	t.Helper()
	var n int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COALESCE(SUM(compressed_bytes), 0) FROM mail_blobs WHERE workspace_id = ? AND pinned = 0`, workspaceID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func getMailMessageDetailHTTP(t *testing.T, f isolationFixture, messageID string) mail.MailMessageDetail {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+messageID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var out mail.MailMessageDetail
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode message detail: %v", err)
	}
	return out
}

// Mail inside the window arrives with its body, without being marked read;
// older mail keeps only its headers until it is opened, and its attachment
// then downloads with Range support. A message filed in two folders is
// stored once.
func TestMailLocalCopyPrefetchAndOnDemandHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	recentRaw := localCopyRawWithAttachment(t, "Recent trail notes", localCopyRecent)
	uidRecent := deliverRaw(t, fakeAcct, "INBOX", recentRaw, localCopyRecent)
	uidRecentArchive := deliverRaw(t, fakeAcct, "Archive", recentRaw, localCopyRecent)
	uidOld := deliverRaw(t, fakeAcct, "INBOX", localCopyRawWithAttachment(t, "Old trail notes", localCopyOld), localCopyOld)
	olderRaw := localCopyRawWithAttachment(t, "Older trail notes", localCopyOld)
	uidOlder := deliverRaw(t, fakeAcct, "INBOX", olderRaw, localCopyOld)

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	if acct.LocalCopyWindow != mail.LocalCopyWindow90Days {
		t.Fatalf("local_copy_window = %q, want the 90d default", acct.LocalCopyWindow)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inbox := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
	archive := subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID)
	recent, recentCopy, old := inbox["Recent trail notes"], archive["Recent trail notes"], inbox["Old trail notes"]
	older := inbox["Older trail notes"]
	if recent.ID == "" || recentCopy.ID == "" || old.ID == "" || older.ID == "" {
		t.Fatalf("inbox = %v archive = %v, want both messages listed", inbox, archive)
	}

	recentRow, copyRow, oldRow := localCopyMessageRow(t, f, recent.ID), localCopyMessageRow(t, f, recentCopy.ID), localCopyMessageRow(t, f, old.ID)
	if !recentRow.bodyFetched || !copyRow.bodyFetched {
		t.Fatalf("recent body_fetched = %v / %v, want both prefetched", recentRow.bodyFetched, copyRow.bodyFetched)
	}
	if oldRow.bodyFetched || oldRow.sha != "" {
		t.Fatalf("old message = %+v, want headers only", oldRow)
	}
	if recentRow.sha != copyRow.sha {
		t.Fatalf("same message in two folders has digests %s and %s", recentRow.sha, copyRow.sha)
	}
	if blobs := localCopyBlobs(t, f, wsID); len(blobs) != 1 || !mapHasKey(blobs, recentRow.sha) {
		t.Fatalf("blobs = %v, want only %s", blobs, recentRow.sha)
	}
	// Headers-only mail still lists its attachment.
	if !old.HasAttachments {
		t.Fatalf("old message summary = %+v, want has_attachments", old)
	}
	for _, m := range []struct {
		box string
		uid imap.UID
	}{{"INBOX", uidRecent}, {"Archive", uidRecentArchive}, {"INBOX", uidOld}, {"INBOX", uidOlder}} {
		assertNotSeen(t, fakeAcct, m.box, m.uid)
	}

	// Asking for an attachment of old mail first downloads the message.
	logo := htmlMailLogoPNG(t)
	olderParsed, err := mail.ParseMIME(olderRaw)
	if err != nil || len(olderParsed.Attachments) != 1 {
		t.Fatalf("ParseMIME: %v %+v, want one attachment", err, olderParsed.Attachments)
	}
	if row := localCopyMessageRow(t, f, older.ID); row.bodyFetched {
		t.Fatalf("older message = %+v, want headers only before its part is asked for", row)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet,
		mailMessagesPath+"/"+older.ID+"/parts/"+olderParsed.Attachments[0].PartID, nil, f.aliceCookie, nil)
	if resp.StatusCode != http.StatusOK || !bytes.Equal(body, logo) {
		t.Fatalf("GET part of headers-only mail: %d, %d bytes, want 200 and the PNG", resp.StatusCode, len(body))
	}
	if row := localCopyMessageRow(t, f, older.ID); !row.bodyFetched || row.sha == "" {
		t.Fatalf("older message after its part = %+v, want its body stored", row)
	}
	assertNotSeen(t, fakeAcct, "INBOX", uidOlder)

	// Opening old mail downloads it, still without marking it read.
	detail := getMailMessageDetailHTTP(t, f, old.ID)
	if !detail.BodyFetched || !strings.Contains(detail.TextBody, "Body of Old trail notes") {
		t.Fatalf("old detail body_fetched=%v text=%q, want the downloaded body", detail.BodyFetched, detail.TextBody)
	}
	assertNotSeen(t, fakeAcct, "INBOX", uidOld)
	if row := localCopyMessageRow(t, f, old.ID); !row.bodyFetched || row.sha == "" {
		t.Fatalf("old message after open = %+v, want its body stored", row)
	}
	var partID string
	for _, a := range detail.Attachments {
		if a.Filename == localCopyAttachmentName {
			partID = a.PartID
		}
	}
	if partID == "" {
		t.Fatalf("attachments = %+v, want %q", detail.Attachments, localCopyAttachmentName)
	}

	partPath := mailMessagesPath + "/" + old.ID + "/parts/" + partID
	resp, body = doJSONReq(t, f.ti, http.MethodGet, partPath, nil, f.aliceCookie, nil)
	if resp.StatusCode != http.StatusOK || !bytes.Equal(body, logo) {
		t.Fatalf("GET part: %d, %d bytes, want 200 and the PNG", resp.StatusCode, len(body))
	}
	if cd := resp.Header.Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment") || !strings.Contains(cd, "trail map.png") {
		t.Fatalf("Content-Disposition = %q, want an attachment named %q", cd, localCopyAttachmentName)
	}
	if resp.Header.Get("Content-Type") != "image/png" || resp.Header.Get("X-Content-Type-Options") != "nosniff" ||
		resp.Header.Get("Accept-Ranges") != "bytes" || resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("part headers = %v", resp.Header)
	}
	etag := resp.Header.Get("ETag")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, partPath+"?disposition=inline", nil, f.aliceCookie, nil)
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Disposition") != "inline" || resp.Header.Get("Content-Type") != "image/png" {
		t.Fatalf("inline part: %d %v", resp.StatusCode, resp.Header)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, partPath, nil, f.aliceCookie, map[string]string{"Range": "bytes=0-3", "If-Range": etag})
	if resp.StatusCode != http.StatusPartialContent || !bytes.Equal(body, logo[:4]) ||
		resp.Header.Get("Content-Range") != "bytes 0-3/"+strconv.Itoa(len(logo)) {
		t.Fatalf("Range 0-3: %d %q Content-Range %q", resp.StatusCode, body, resp.Header.Get("Content-Range"))
	}
	resp, _ = doJSONReq(t, f.ti, http.MethodGet, partPath, nil, f.aliceCookie, map[string]string{"If-None-Match": etag})
	if resp.StatusCode != http.StatusNotModified {
		t.Fatalf("If-None-Match: %d, want 304", resp.StatusCode)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, partPath, nil, f.aliceCookie, map[string]string{"Range": "bytes=100000-"})
	assertAccountStatus(t, resp, body, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, partPath+"?disposition=open", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	for _, missing := range []string{"99", "0", "abc"} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+old.ID+"/parts/"+missing, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	// A Share Link unlock cookie is not a session.
	shareCookie := &http.Cookie{Name: "outpost_share_unlock", Value: "not-a-session"}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, partPath, nil, shareCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
}

// The blobs of one Workspace stay under the configured cache limit by
// evicting the least recently used. An evicted body downloads again when it
// is opened, and a pinned blob is never evicted.
func TestMailLocalCopyEvictionHTTP(t *testing.T) {
	t.Parallel()
	const bodyBytes = 8000
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	subjects := []string{"Cache one", "Cache two", "Cache three"}
	uids := map[string]imap.UID{}
	raws := map[string][]byte{}
	for _, s := range subjects {
		raws[s] = localCopyRawLarge(t, s, localCopyRecent, bodyBytes)
		uids[s] = deliverRaw(t, fakeAcct, "INBOX", raws[s], localCopyRecent)
	}

	// Room for two of the bodies, not three.
	f := newSingleUserFixture(t,
		testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")),
		testutil.WithEnv(map[string]string{"OUTPOST_MAIL_CACHE_LIMIT_BYTES": strconv.Itoa(bodyBytes * 5 / 2)}),
	)
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	limit := int64(bodyBytes * 5 / 2)

	inboxID := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)["INBOX"].ID
	inbox := subjectsInFolder(t, f, f.aliceCookie, inboxID)
	blobs := localCopyBlobs(t, f, wsID)
	if used := unpinnedBlobBytes(t, f, wsID); used > limit || len(blobs) != 2 {
		t.Fatalf("after sync: %d blobs, %d bytes, want 2 blobs within %d", len(blobs), used, limit)
	}
	var evicted, kept []string
	for _, s := range subjects {
		row := localCopyMessageRow(t, f, inbox[s].ID)
		if mapHasKey(blobs, row.sha) {
			kept = append(kept, s)
		} else {
			evicted = append(evicted, s)
		}
	}
	if len(evicted) != 1 {
		t.Fatalf("evicted = %v, want one message", evicted)
	}

	// Pin one kept blob, as POP3 mail does, so it is the oldest but stays.
	pinnedSubject := kept[0]
	pinnedSHA := localCopyMessageRow(t, f, inbox[pinnedSubject].ID).sha
	if err := f.ti.Instance.Mail().PinBlob(t.Context(), wsID, pinnedSHA, true); err != nil {
		t.Fatalf("PinBlob: %v", err)
	}

	bs, err := f.ti.Instance.Mail().BlobStore()
	if err != nil {
		t.Fatal(err)
	}
	evictedSHA := localCopyMessageRow(t, f, inbox[evicted[0]].ID).sha
	if evictedSHA == "" || bs.Has(wsID, evictedSHA) {
		t.Fatalf("evicted message digest %q: file present=%v, want a digest with no file", evictedSHA, bs.Has(wsID, evictedSHA))
	}

	// Reading the evicted message's source downloads it again.
	f.ti.Clock.Advance(time.Minute)
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+inbox[evicted[0]].ID+"/source", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if src := decodeIsolation[mail.MailMessageSourceResource](t, body); src.Raw != string(raws[evicted[0]]) {
		t.Fatalf("source of evicted message: %d bytes, want the %d bytes delivered", len(src.Raw), len(raws[evicted[0]]))
	}
	if !bs.Has(wsID, evictedSHA) || !mapHasKey(localCopyBlobs(t, f, wsID), evictedSHA) {
		t.Fatalf("evicted blob %s not stored again after it was read", evictedSHA)
	}
	assertNotSeen(t, fakeAcct, "INBOX", uids[evicted[0]])

	// More mail arrives; the cache trims to the limit and the pinned blob,
	// though least recently used, survives.
	f.ti.Clock.Advance(time.Minute)
	for _, s := range []string{"Cache four", "Cache five"} {
		uids[s] = deliverRaw(t, fakeAcct, "INBOX", localCopyRawLarge(t, s, localCopyRecent, bodyBytes), localCopyRecent)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	blobs = localCopyBlobs(t, f, wsID)
	if pinned, ok := blobs[pinnedSHA]; !ok || !pinned {
		t.Fatalf("pinned blob %s: present=%v pinned=%v, want kept", pinnedSHA, ok, pinned)
	}
	if used := unpinnedBlobBytes(t, f, wsID); used > limit {
		t.Fatalf("unpinned bytes %d, want within %d", used, limit)
	}
	if !bs.Has(wsID, pinnedSHA) {
		t.Fatalf("pinned blob file %s was removed", pinnedSHA)
	}
	detail := getMailMessageDetailHTTP(t, f, inbox[pinnedSubject].ID)
	if !detail.BodyFetched || len(detail.TextBody) < bodyBytes/2 {
		t.Fatalf("pinned message: body_fetched=%v, %d text bytes", detail.BodyFetched, len(detail.TextBody))
	}
	for _, uid := range uids {
		assertNotSeen(t, fakeAcct, "INBOX", uid)
	}
}

// Changing the window in Settings starts a sync; widening it downloads the
// bodies it now covers, and narrowing it frees them a day after they were
// last opened.
func TestMailLocalCopyWindowChangeHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	// 56 days before the FakeClock: outside 30 days, inside 90.
	sixWeeks := time.Date(2026, 10, 1, 9, 0, 0, 0, time.UTC)
	uid := deliverRaw(t, fakeAcct, "INBOX", localCopyRawWithAttachment(t, "October notes", sixWeeks), sixWeeks)

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)

	setWindow := func(window string) {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID,
			map[string]any{"local_copy_window": window}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var got mail.MailAccountResource
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatal(err)
		}
		if got.LocalCopyWindow != window {
			t.Fatalf("local_copy_window = %q, want %q", got.LocalCopyWindow, window)
		}
		stream.collectUntilJob(t, mail.KindSyncAccount, "succeeded")
	}

	setWindow(mail.LocalCopyWindow30Days)
	inboxID := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)["INBOX"].ID
	msg := subjectsInFolder(t, f, f.aliceCookie, inboxID)["October notes"]
	if msg.ID == "" {
		t.Fatal("October notes not synced")
	}
	if row := localCopyMessageRow(t, f, msg.ID); row.bodyFetched {
		t.Fatalf("with a 30-day window the October message = %+v, want headers only", row)
	}

	setWindow(mail.LocalCopyWindow90Days)
	// The sync that just reported may be one that started before the window
	// changed, so wait for the sync that downloads the body. The test's
	// deadline ends the wait when none does.
	for {
		row := localCopyMessageRow(t, f, msg.ID)
		if row.bodyFetched && row.sha != "" {
			break
		}
		stream.collectUntilJob(t, mail.KindSyncAccount, "succeeded")
	}
	assertNotSeen(t, fakeAcct, "INBOX", uid)
	sha := localCopyMessageRow(t, f, msg.ID).sha
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	bs, err := f.ti.Instance.Mail().BlobStore()
	if err != nil {
		t.Fatal(err)
	}

	// Narrowing again keeps a body downloaded moments ago...
	setWindow(mail.LocalCopyWindow30Days)
	if !mapHasKey(localCopyBlobs(t, f, wsID), sha) || !bs.Has(wsID, sha) {
		t.Fatalf("blob %s removed right after the window narrowed, want it kept for a day", sha)
	}
	// ...and a day later the next sync removes it.
	f.ti.Clock.Advance(25 * time.Hour)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if mapHasKey(localCopyBlobs(t, f, wsID), sha) || bs.Has(wsID, sha) {
		t.Fatalf("blob %s still stored a day after the window narrowed", sha)
	}
	if detail := getMailMessageDetailHTTP(t, f, msg.ID); !strings.Contains(detail.TextBody, "Body of October notes") {
		t.Fatalf("October notes text = %q, want it kept after its body was removed", detail.TextBody)
	}

	resp, body := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID,
		map[string]any{"local_copy_window": "2w"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
}

func mapHasKey[V any](m map[string]V, k string) bool {
	_, ok := m[k]
	return ok
}
