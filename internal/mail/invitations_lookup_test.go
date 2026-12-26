package mail

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func TestFindCalendarInvitationsForEvent(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 4, 10, 9, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)
	ctx := t.Context()

	seedAcct := func(email string) string {
		acctID := id.MustNew(id.PrefixMailAccount)
		nowStr := db.FormatTime(now)
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
				ID: acctID, WorkspaceID: h.wsID, Name: email, Email: email,
				Color: "#3b82f6", Provider: "custom", Protocol: "imap", AuthKind: "password",
				ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: email,
				CredentialCipher: "enc", State: "ready", CreatedAt: nowStr, UpdatedAt: nowStr,
			})
			return err
		}); err != nil {
			t.Fatalf("CreateMailAccount: %v", err)
		}
		return acctID
	}

	seedFolder := func(acctID, name, role string) string {
		folderID := id.MustNew(id.PrefixMailFolder)
		nowStr := db.FormatTime(now)
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
				ID: folderID, WorkspaceID: h.wsID, MailAccountID: acctID,
				ImapName: name, DisplayName: name, Delimiter: "/", Role: role,
				Uidvalidity: 1, CreatedAt: nowStr, UpdatedAt: nowStr,
			})
			return err
		}); err != nil {
			t.Fatalf("UpsertMailFolder: %v", err)
		}
		return folderID
	}

	bs, err := h.svc.BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}

	var nextUID int64 = 1
	seedInviteMsg := func(acctID, folderID, from, msgIDHdr, method, uid, seq, summary string, isDraft, senderVerified int64) string {
		ics := strings.Join([]string{
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Test//EN",
			"METHOD:" + method,
			"BEGIN:VEVENT",
			"UID:" + uid,
			"DTSTAMP:20270405T120000Z",
			"SEQUENCE:" + seq,
			"DTSTART:20270415T100000Z",
			"DTEND:20270415T110000Z",
			"SUMMARY:" + summary,
			"ORGANIZER;CN=Ada:mailto:ada@example.org",
			"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		}, "\r\n")
		raw := "From: " + from + "\r\n" +
			"To: alice@example.test\r\n" +
			"Subject: " + summary + "\r\n" +
			"Message-ID: " + msgIDHdr + "\r\n" +
			"MIME-Version: 1.0\r\n" +
			"Content-Type: text/calendar; charset=utf-8; method=" + method + "\r\n\r\n" +
			ics
		meta, err := bs.Put(h.wsID, []byte(raw))
		if err != nil {
			t.Fatalf("BlobStore.Put: %v", err)
		}
		msgID := id.MustNew(id.PrefixMessage)
		nowStr := db.FormatTime(now)
		curUID := nextUID
		nextUID++
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
				WorkspaceID: h.wsID, Sha256: meta.SHA256, RawBytes: meta.RawBytes, CompressedBytes: meta.CompressedBytes,
				LastAccessedAt: nowStr, CreatedAt: nowStr,
			}); err != nil {
				return err
			}
			_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
				ID: msgID, WorkspaceID: h.wsID, MailAccountID: acctID, FolderID: folderID,
				Uidvalidity: 1, Uid: curUID, ThreadID: id.MustNew(id.PrefixThread),
				MessageIDHeader: msgIDHdr, ReferencesJson: "[]", Subject: summary,
				FromName: "Ada", FromAddress: from, FromJson: "[]", ToJson: "[]",
				CcJson: "[]", BccJson: "[]", ReplyToJson: "[]",
				SentAt: nowStr, ReceivedAt: nowStr, SizeBytes: meta.RawBytes,
				FlagsJson: "[]", IsDraft: isDraft, AttachmentsJson: "[]",
				BodyStructureJson:  `{"type":"text","subtype":"calendar","params":{"method":"` + method + `"}}`,
				RawBlobSha256:      meta.SHA256,
				BodyFetched:        1,
				AuthSenderVerified: senderVerified,
				HasCalendarInvite:  1,
				CreatedAt:          nowStr, UpdatedAt: nowStr,
			})
			return err
		}); err != nil {
			t.Fatalf("UpsertMailMessage: %v", err)
		}
		return msgID
	}

	acctA := seedAcct("alice@example.test")
	acctB := seedAcct("alice-other@example.test")
	inboxA := seedFolder(acctA, "INBOX", RoleInbox)
	archiveA := seedFolder(acctA, "Archive", RoleArchive)
	spamA := seedFolder(acctA, "Spam", RoleSpam)
	trashA := seedFolder(acctA, "Trash", RoleTrash)
	sentA := seedFolder(acctA, "Sent", RoleSent)
	inboxB := seedFolder(acctB, "INBOX", RoleInbox)

	targetUID := "lookup-target@example.org"
	// Matching verified messages: Inbox REQUEST, Archive CANCEL, AND Mail Trash CANCEL on acctA.
	reqID := seedInviteMsg(acctA, inboxA, "Ada@Example.Org", "<req1@example.org>", "REQUEST", targetUID, "1", "Updated Sync", 0, 1)
	canID := seedInviteMsg(acctA, archiveA, "ada@example.org", "<can1@example.org>", "CANCEL", targetUID, "2", "Canceled Sync", 0, 1)
	trashCanID := seedInviteMsg(acctA, trashA, "ada@example.org", "<trash-can@example.org>", "CANCEL", targetUID, "3", "Trashed Cancel", 0, 1)

	// Non-matching / untrusted messages that MUST be excluded:
	seedInviteMsg(acctA, inboxA, "ada@example.org", "<unverified@example.org>", "CANCEL", targetUID, "99", "Forged Unverified Cancel", 0, 0)
	seedInviteMsg(acctA, spamA, "ada@example.org", "<spam@example.org>", "CANCEL", targetUID, "9", "Spam Cancel", 0, 1)
	seedInviteMsg(acctA, sentA, "ada@example.org", "<sent@example.org>", "REQUEST", targetUID, "9", "Sent Copy", 0, 1)
	seedInviteMsg(acctA, inboxA, "ada@example.org", "<draft@example.org>", "CANCEL", targetUID, "9", "Draft Cancel", 1, 1)
	seedInviteMsg(acctA, inboxA, "ada@example.org", "<other-uid@example.org>", "REQUEST", "different-uid@example.org", "5", "Other Event", 0, 1)
	seedInviteMsg(acctA, inboxA, "mallory@evil.test", "<spoof@evil.test>", "CANCEL", targetUID, "99", "Spoofed Cancel", 0, 1)
	seedInviteMsg(acctB, inboxB, "ada@example.org", "<acctB@example.org>", "CANCEL", targetUID, "50", "Other Account Cancel", 0, 1)

	got, err := h.svc.FindCalendarInvitationsForEvent(ctx, h.wsID, acctA, "ada@example.org", targetUID)
	if err != nil {
		t.Fatalf("FindCalendarInvitationsForEvent: %v", err)
	}
	if got.Incomplete || len(got.Candidates) != 3 {
		t.Fatalf("got (incomplete=%v, count=%d), want (false, 3): %+v", got.Incomplete, len(got.Candidates), got.Candidates)
	}
	byID := map[string]calendar.MailInvitationCandidate{}
	for _, c := range got.Candidates {
		byID[c.MessageID] = c
	}
	if c, ok := byID[reqID]; !ok || !c.SenderVerified || c.Invitation.Method != calendar.MethodRequest || c.Invitation.Sequence != 1 || c.AccountID != acctA {
		t.Fatalf("missing or wrong REQUEST candidate: %+v", byID)
	}
	if c, ok := byID[canID]; !ok || !c.SenderVerified || c.Invitation.Method != calendar.MethodCancel || c.Invitation.Sequence != 2 || c.AccountID != acctA {
		t.Fatalf("missing or wrong Archive CANCEL candidate: %+v", byID)
	}
	if c, ok := byID[trashCanID]; !ok || !c.SenderVerified || c.Invitation.Method != calendar.MethodCancel || c.Invitation.Sequence != 3 || c.AccountID != acctA {
		t.Fatalf("missing or wrong Mail Trash CANCEL candidate: %+v", byID)
	}

	// Missing blob marks Incomplete=true while still returning other readable candidates.
	corruptMsgID := id.MustNew(id.PrefixMessage)
	nowStr := db.FormatTime(now)
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID: corruptMsgID, WorkspaceID: h.wsID, MailAccountID: acctA, FolderID: inboxA,
			Uidvalidity: 1, Uid: nextUID, ThreadID: id.MustNew(id.PrefixThread),
			MessageIDHeader: "<missing-blob@example.org>", ReferencesJson: "[]", Subject: "Missing Blob",
			FromName: "Ada", FromAddress: "ada@example.org", FromJson: "[]", ToJson: "[]",
			CcJson: "[]", BccJson: "[]", ReplyToJson: "[]",
			SentAt: nowStr, ReceivedAt: nowStr, SizeBytes: 128,
			FlagsJson: "[]", IsDraft: 0, AttachmentsJson: "[]",
			BodyStructureJson:  `{"type":"text","subtype":"calendar","params":{"method":"REQUEST"}}`,
			RawBlobSha256:      strings.Repeat("a", 64),
			BodyFetched:        1,
			AuthSenderVerified: 1,
			HasCalendarInvite:  1,
			CreatedAt:          nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed corrupt blob message: %v", err)
	}
	gotInc, err := h.svc.FindCalendarInvitationsForEvent(ctx, h.wsID, acctA, "ada@example.org", targetUID)
	if err != nil {
		t.Fatalf("FindCalendarInvitationsForEvent(incomplete): %v", err)
	}
	if !gotInc.Incomplete || len(gotInc.Candidates) != 3 {
		t.Fatalf("incomplete lookup = (incomplete=%v, count=%d), want (true, 3)", gotInc.Incomplete, len(gotInc.Candidates))
	}
}
