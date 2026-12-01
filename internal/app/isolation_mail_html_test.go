package app_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const htmlMailLogoCID = "logo@example.test"

// Cross-Workspace isolation cases for the sanitized HTML body and the inline
// images it references.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailMessagesPath + "/{id}/html"}: {
			target:  htmlMailMessageIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, mailMessagesPath + "/{id}/inline"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := htmlMailMessageIsolationTarget(t, f)
				target.query = url.Values{"cid": {htmlMailLogoCID}}
				return target
			},
			allowed: http.StatusOK,
		},
	})
}

func htmlMailMessageIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	return isolationTarget{id: seedAliceHTMLMailMessage(t, f)}
}

func htmlMailLogoPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 3, 2))
	img.Set(1, 1, color.RGBA{G: 180, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// htmlMailRaw is a newsletter-style message: an HTML body with a script, an
// event handler, a remote tracking pixel and a cid: logo, plus the inline
// logo itself and an inline SVG that must never be served.
func htmlMailRaw(t *testing.T) []byte {
	t.Helper()
	return []byte(strings.Join([]string{
		"From: Samira <samira@example.test>",
		"To: alice@example.test",
		"Subject: Trail newsletter",
		"Date: Mon, 30 Nov 2026 12:00:00 +0000",
		"Message-ID: <html-alice@example.test>",
		"MIME-Version: 1.0",
		`Content-Type: multipart/related; boundary="rel"`,
		"",
		"--rel",
		`Content-Type: multipart/alternative; boundary="alt"`,
		"",
		"--alt",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Plain trail newsletter.",
		"--alt",
		"Content-Type: text/html; charset=utf-8",
		"",
		`<html><head><style>p{color:#123456}</style></head><body>` +
			`<p onclick="alert(1)">Trail <b>news</b></p><script>alert('xss')</script>` +
			`<img src="cid:` + htmlMailLogoCID + `" alt="Logo"><img src="https://tracker.example/pixel.gif" alt="">` +
			`<a href="https://example.com/trail">Read more</a></body></html>`,
		"--alt--",
		"--rel",
		"Content-Type: image/png",
		"Content-ID: <" + htmlMailLogoCID + ">",
		`Content-Disposition: inline; filename="logo.png"`,
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(htmlMailLogoPNG(t)),
		"--rel",
		"Content-Type: image/svg+xml",
		"Content-ID: <vector@example.test>",
		"Content-Disposition: inline",
		"",
		`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`,
		"--rel--",
		"",
	}, "\r\n"))
}

// seedAliceHTMLMailMessage stores htmlMailRaw as a synced message in
// Alice's Workspace and returns its ID.
func seedAliceHTMLMailMessage(t *testing.T, f isolationFixture) string {
	t.Helper()
	return seedAliceRawMailMessage(t, f, htmlMailRaw(t), "Trail newsletter", true)
}

func seedAliceRawMailMessage(t *testing.T, f isolationFixture, raw []byte, subject string, hasHTML bool) string {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Inbox",
		"email":         "alice@example.test",
		"color":         "#3b82f6",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-isolation-password",
	})
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)

	bs, err := f.ti.Instance.Mail().BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	blobMeta, err := bs.Put(wsID, raw)
	if err != nil {
		t.Fatalf("BlobStore.Put: %v", err)
	}

	folderID := id.MustNew(id.PrefixMailFolder)
	messageID := id.MustNew(id.PrefixMessage)
	nowStr := db.FormatTime(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC))
	var hasHTMLFlag int64
	if hasHTML {
		hasHTMLFlag = 1
	}

	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: folderID, WorkspaceID: wsID, MailAccountID: acct.ID,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			Uidvalidity: 1, LastSyncedUid: 1, UnreadCount: 1, TotalCount: 1,
			LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
			WorkspaceID: wsID, Sha256: blobMeta.SHA256, RawBytes: blobMeta.RawBytes,
			CompressedBytes: blobMeta.CompressedBytes, LastAccessedAt: nowStr, CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID: messageID, WorkspaceID: wsID, MailAccountID: acct.ID, FolderID: folderID,
			Uidvalidity: 1, Uid: 1, MessageIDHeader: "html-alice@example.test", ReferencesJson: "[]",
			Subject: subject, FromName: "Samira", FromAddress: "samira@example.test",
			FromJson: `[{"name":"Samira","address":"samira@example.test"}]`,
			ToJson:   `[{"address":"alice@example.test"}]`, CcJson: "[]", BccJson: "[]", ReplyToJson: "[]",
			SentAt: "2026-11-30T12:00:00Z", ReceivedAt: nowStr, SizeBytes: int64(len(raw)),
			FlagsJson: "[]", BodyStructureJson: "{}", AttachmentsJson: "[]",
			HasHtml: hasHTMLFlag, RawBlobSha256: blobMeta.SHA256, BodyFetched: 1,
			CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed alice mail message: %v", err)
	}
	return messageID
}
