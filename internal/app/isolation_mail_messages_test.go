package app_test

import (
	"bytes"
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

const (
	mailFoldersPath  = "/api/v1/mail/folders"
	mailMessagesPath = "/api/v1/mail/messages"
)

// Cross-Workspace isolation cases for Mail sync, folder, message, and source endpoints.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailAccountsPath + "/{id}/sync"}: {
			target:  mailAccountIsolationTarget,
			allowed: http.StatusAccepted,
		},
		{http.MethodGet, mailMessagesPath}: {
			target:  mailFolderIsolationTarget,
			queryID: "folder_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, mailMessagesPath + "/{id}"}: {
			target:  mailMessageIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPatch, mailMessagesPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailMessageIsolationTarget(t, f)
				target.payload = map[string]any{"is_read": true}
				return target
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, mailMessagesPath + "/{id}/source"}: {
			target:  mailMessageIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, mailMessagesPath + "/{id}/calendar-suggestion"}: {
			target:  mailMessageIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func seedAliceMailMessageForIsolation(t *testing.T, f isolationFixture) (accountID, folderID, messageID string) {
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
	raw := []byte("From: Samira <samira@example.test>\r\nTo: alice@example.test\r\nSubject: Private Alice Note\r\nDate: Mon, 30 Nov 2026 12:00:00 +0000\r\nMessage-ID: <iso-alice@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nConfidential Alice mail body.\r\n")

	bs, err := f.ti.Instance.Mail().BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	blobMeta, err := bs.Put(wsID, raw)
	if err != nil {
		t.Fatalf("BlobStore.Put: %v", err)
	}

	folderID = id.MustNew(id.PrefixMailFolder)
	messageID = id.MustNew(id.PrefixMessage)
	nowStr := db.FormatTime(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC))

	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderID,
			WorkspaceID:   wsID,
			MailAccountID: acct.ID,
			ImapName:      "INBOX",
			DisplayName:   "Inbox",
			Delimiter:     "/",
			Role:          "inbox",
			Uidvalidity:   1,
			LastSyncedUid: 1,
			UnreadCount:   1,
			TotalCount:    1,
			LastSyncedAt:  nowStr,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
			WorkspaceID:     wsID,
			Sha256:          blobMeta.SHA256,
			RawBytes:        blobMeta.RawBytes,
			CompressedBytes: blobMeta.CompressedBytes,
			Pinned:          0,
			LastAccessedAt:  nowStr,
			CreatedAt:       nowStr,
		}); err != nil {
			return err
		}
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID:                messageID,
			WorkspaceID:       wsID,
			MailAccountID:     acct.ID,
			FolderID:          folderID,
			Uidvalidity:       1,
			Uid:               1,
			MessageIDHeader:   "iso-alice@example.test",
			ReferencesJson:    "[]",
			Subject:           "Private Alice Note",
			FromName:          "Samira",
			FromAddress:       "samira@example.test",
			FromJson:          `[{"name":"Samira","address":"samira@example.test"}]`,
			ToJson:            `[{"address":"alice@example.test"}]`,
			CcJson:            "[]",
			BccJson:           "[]",
			ReplyToJson:       "[]",
			SentAt:            "2026-11-30T12:00:00Z",
			ReceivedAt:        nowStr,
			SizeBytes:         int64(len(raw)),
			FlagsJson:         "[]",
			IsRead:            0,
			BodyStructureJson: "{}",
			AttachmentsJson:   "[]",
			Snippet:           "Confidential Alice mail body.",
			TextBody:          "Confidential Alice mail body.",
			RawBlobSha256:     blobMeta.SHA256,
			BodyFetched:       1,
			CreatedAt:         nowStr,
			UpdatedAt:         nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed alice mail message: %v", err)
	}
	return acct.ID, folderID, messageID
}

func mailFolderIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	_, folderID, _ := seedAliceMailMessageForIsolation(t, f)
	return isolationTarget{id: folderID}
}

func mailMessageIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	_, _, msgID := seedAliceMailMessageForIsolation(t, f)
	return isolationTarget{
		id: msgID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			got := decodeIsolation[mail.MailMessageDetail](t, body)
			if got.IsRead {
				t.Fatalf("cross-Workspace call mutated Alice's message read state: %+v", got)
			}
		},
	}
}

func TestMailMessagesAndFoldersListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceAcctID, aliceFolderID, aliceMsgID := seedAliceMailMessageForIsolation(t, f)

	// Bob and Admin never see Alice's folders or messages in list endpoints.
	for name, cookie := range map[string]*http.Cookie{
		"bob":   f.bobCookie,
		"admin": f.adminCookie,
	} {
		t.Run(name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath, nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if bytes.Contains(body, []byte(aliceFolderID)) || bytes.Contains(body, []byte(aliceAcctID)) {
				t.Fatalf("%s folders leaked Alice's data: %s", name, string(body))
			}

			resp, body = doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath+"?account_id="+aliceAcctID, nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

			resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath, nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if bytes.Contains(body, []byte(aliceMsgID)) || bytes.Contains(body, []byte("Private Alice Note")) {
				t.Fatalf("%s messages leaked Alice's mail: %s", name, string(body))
			}

			resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"?account_id="+aliceAcctID, nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		})
	}
}
