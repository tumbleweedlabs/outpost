package calendar_test

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func seedCalendarTestMailMessage(t *testing.T, store *db.Store, workspaceID, accountID, folderName, folderRole string, uid int64, msgIDHeader, subject, fromName, fromAddr string, sentAt time.Time) string {
	t.Helper()
	ts := db.FormatTime(sentAt.UTC())
	msgID := id.MustNew(id.PrefixMessage)
	folderID := id.MustNew(id.PrefixMailFolder)
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: accountID, WorkspaceID: workspaceID, Name: "Mail", Email: "owner@example.test",
			Color: "#3b82f6", Provider: "custom", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "owner@example.test",
			SmtpHost: "", SmtpPort: 0, SmtpSecurity: "", SmtpUsername: "",
			CredentialCipher: "sealed", State: "ready", CreatedAt: ts, UpdatedAt: ts,
		}); err != nil && !strings.Contains(err.Error(), "UNIQUE") {
			return err
		}
		folder, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderID,
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
			ImapName:      folderName,
			DisplayName:   folderName,
			Role:          folderRole,
			Delimiter:     "/",
			Uidvalidity:   1,
			CreatedAt:     ts,
			UpdatedAt:     ts,
		})
		if err != nil {
			return err
		}
		_, err = q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID:                msgID,
			WorkspaceID:       workspaceID,
			MailAccountID:     accountID,
			FolderID:          folder.ID,
			Uidvalidity:       1,
			Uid:               uid,
			ThreadID:          id.MustNew(id.PrefixThread),
			MessageIDHeader:   msgIDHeader,
			ReferencesJson:    "[]",
			Subject:           subject,
			FromName:          fromName,
			FromAddress:       fromAddr,
			FromJson:          "[]",
			ToJson:            "[]",
			CcJson:            "[]",
			BccJson:           "[]",
			ReplyToJson:       "[]",
			SentAt:            ts,
			ReceivedAt:        ts,
			FlagsJson:         "[]",
			BodyStructureJson: "{}",
			AttachmentsJson:   "[]",
			CreatedAt:         ts,
			UpdatedAt:         ts,
		})
		return err
	}); err != nil {
		t.Fatalf("seedCalendarTestMailMessage: %v", err)
	}
	return msgID
}

// TestCalendarLinkedEmailPrivacyBoundary verifies that private Linked Email
// metadata never leaks into stored iCalendar VEVENT text, single-event or
// whole-calendar exports, provider outbox payloads, or outgoing invitation
// emails — and that link-only edits never trigger external provider pushes.
func TestCalendarLinkedEmailPrivacyBoundary(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()

	cal := h.createCalendar(t, "Work", false, false)
	acctID := id.MustNew(id.PrefixMailAccount)
	const (
		secretSubject = "PRIVATE-BOARD-OFFER-9921"
		secretSender  = "secret-counsel@private.example"
		secretName    = "Confidential Counsel"
		secretMsgHdr  = "private-thread-9921@private.example"
	)
	msgID := seedCalendarTestMailMessage(
		t, h.store, h.principal.WorkspaceID, acctID,
		"INBOX", "inbox", 1,
		secretMsgHdr, secretSubject, secretName, secretSender,
		time.Date(2027, 3, 14, 8, 0, 0, 0, time.UTC),
	)

	h.mailer.sender = calendar.InvitationSender{
		IdentityID: "sid_01",
		AccountID:  acctID,
		From:       calendar.Party{Address: "owner@example.test", Name: "Owner"},
	}

	summary := "Team sync"
	start := "2027-03-16T09:00:00"
	end := "2027-03-16T10:00:00"
	tz := "UTC"
	var created calendar.EventDetail
	if err := h.store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		var err error
		created, err = h.svc.CreateEventWithLinkTx(
			txCtx, q,
			calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{
				SendFrom: "sid_01",
				SendTo:   []string{"guest@external.example"},
			}),
			h.principal.WorkspaceID, cal.ID, "",
			calendar.Fields{
				Summary:   &summary,
				Start:     &start,
				End:       &end,
				Timezone:  &tz,
				Attendees: []string{"guest@external.example"},
			},
			msgID,
		)
		return err
	}); err != nil {
		t.Fatalf("CreateEventWithLinkTx: %v", err)
	}
	if created.LinkedEmail == nil || created.LinkedEmail.MessageID != msgID || created.LinkedEmail.Status != calendar.LinkedEmailStatusLive {
		t.Fatalf("created.LinkedEmail = %+v, want live link to %s", created.LinkedEmail, msgID)
	}

	// Collect every serialized external surface: stored VEVENT, single export,
	// whole-calendar export, and outgoing organizer invitation iMIP calendar.
	exportedEvent, err := h.svc.ExportEvent(ctx, h.principal.WorkspaceID, created.Row.ID)
	if err != nil {
		t.Fatalf("ExportEvent: %v", err)
	}
	exportedCal, err := h.svc.ExportCalendar(ctx, h.principal.WorkspaceID, cal.ID)
	if err != nil {
		t.Fatalf("ExportCalendar: %v", err)
	}
	h.mailer.mu.Lock()
	orgMsgs := append([]calendar.OrganizerMessage(nil), h.mailer.orgMsgs...)
	h.mailer.mu.Unlock()
	if len(orgMsgs) != 1 {
		t.Fatalf("expected 1 outgoing organizer invitation, got %d", len(orgMsgs))
	}

	surfaces := map[string]string{
		"stored_ical":     created.Row.Ical,
		"export_event":    exportedEvent,
		"export_calendar": exportedCal,
		"imip_invite":     string(orgMsgs[0].Calendar),
		"imip_subject":    orgMsgs[0].Subject,
		"imip_intro":      orgMsgs[0].Intro,
	}
	forbidden := []string{
		msgID,
		secretSubject,
		secretSender,
		secretName,
		secretMsgHdr,
		"linked_email",
		"X-OUTPOST-LINKED-EMAIL",
	}
	for surfaceName, content := range surfaces {
		for _, needle := range forbidden {
			if strings.Contains(content, needle) {
				t.Errorf("privacy leak: %s contains %q:\n%s", surfaceName, needle, content)
			}
		}
	}

	// Removing ONLY the private linked email must bump ETag and clear the link
	// without touching stored iCalendar, pushing to providers, or emailing guests.
	h.outbox.reset()
	h.mailer.mu.Lock()
	h.mailer.orgMsgs = nil
	h.mailer.mu.Unlock()

	cleared, err := h.svc.EditEventWithLink(
		ctx, h.principal,
		calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
		created.Row.ID,
		calendar.CollectionETag(created.Row.ID, created.Row.Version),
		calendar.EventScope{},
		calendar.Fields{},
		nil,
		calendar.LinkedEmailPatch{Set: true, MessageID: ""},
	)
	if err != nil {
		t.Fatalf("EditEventWithLink(clear): %v", err)
	}
	if cleared.LinkedEmail != nil {
		t.Fatalf("expected LinkedEmail nil after clear, got %+v", cleared.LinkedEmail)
	}
	if cleared.Row.Version != created.Row.Version+1 {
		t.Fatalf("version = %d, want %d", cleared.Row.Version, created.Row.Version+1)
	}
	if cleared.Row.Ical != created.Row.Ical {
		t.Fatalf("link-only edit unexpectedly mutated stored iCalendar")
	}
	if calls := h.outbox.snapshot(); len(calls) != 0 {
		t.Fatalf("link-only edit unexpectedly pushed to provider outbox: %+v", calls)
	}
	h.mailer.mu.Lock()
	orgCount := len(h.mailer.orgMsgs)
	h.mailer.mu.Unlock()
	if orgCount != 0 {
		t.Fatalf("link-only edit unexpectedly queued %d organizer emails", orgCount)
	}
}

// TestCalendarEventEmailLinksMigrationUpgrade verifies upgrading an existing
// database from right before the calendar_event_email_links migration keeps
// existing Calendar events intact and enables private email links.
func TestCalendarEventEmailLinksMigrationUpgrade(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	previous := testutil.MigrationsBefore(t, "calendar_event_email_links")

	older, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir, MigrationsFS: previous})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate pre-migration db: %v", err)
	}
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	calID := id.MustNew(id.PrefixCalendar)
	evtID := id.MustNew(id.PrefixEvent)
	now := db.FormatTime(time.Date(2027, 3, 14, 9, 0, 0, 0, time.UTC))
	if err := older.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:           userID,
			Email:        "upgrade@example.test",
			Username:     "upgrade",
			DisplayName:  "Upgrade",
			PasswordHash: sql.NullString{String: "hash", Valid: true},
			IsAdmin:      1,
			Status:       "active",
			StorageSlug:  "upgrade",
			CreatedAt:    now,
			UpdatedAt:    now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID:          calID,
			WorkspaceID: wsID,
			Slug:        "personal",
			Name:        "Personal",
			Color:       "#3b82f6",
		}); err != nil {
			return err
		}
		payload, err := calendar.Create("", evtID, calendar.Fields{
			Summary: ptr("Existing meeting"),
			Start:   ptr("2027-03-16T09:00:00"),
			End:     ptr("2027-03-16T10:00:00"),
		}, time.Date(2027, 3, 14, 9, 0, 0, 0, time.UTC))
		if err != nil {
			return err
		}
		_, err = q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID:            evtID,
			WorkspaceID:   wsID,
			CalendarID:    calID,
			Uid:           payload.UID,
			Ical:          payload.Raw,
			Summary:       payload.Summary,
			StartsAt:      payload.Start,
			EndsAt:        payload.End,
			EditableStart: payload.EditableStart,
		})
		return err
	}); err != nil {
		t.Fatalf("seed pre-migration db: %v", err)
	}
	if err := older.Close(); err != nil {
		t.Fatalf("close pre-migration db: %v", err)
	}

	upgraded, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	defer upgraded.Close()
	if err := upgraded.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	// Existing event survives untouched with no linked email.
	gotEvt, err := upgraded.Queries().GetCalendarEvent(t.Context(), sqlcgen.GetCalendarEventParams{
		WorkspaceID: wsID,
		ID:          evtID,
	})
	if err != nil || gotEvt.Summary != "Existing meeting" {
		t.Fatalf("GetCalendarEvent after upgrade = (%+v, %v)", gotEvt, err)
	}

	// New calendar_event_email_links row can be inserted and cascades on event delete.
	if err := upgraded.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
			EventID:         evtID,
			WorkspaceID:     wsID,
			MessageID:       id.MustNew(id.PrefixMessage),
			MailAccountID:   id.MustNew(id.PrefixMailAccount),
			MessageIDHeader: "upgrade@example.test",
			Subject:         "Upgrade thread",
			Sender:          "Alice",
			SentAt:          now,
			CreatedAt:       now,
			UpdatedAt:       now,
		}); err != nil {
			return err
		}
		return q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{
			WorkspaceID: wsID,
			ID:          evtID,
		})
	}); err != nil {
		t.Fatalf("write/delete calendar_event_email_links after upgrade: %v", err)
	}
	var remaining int
	if err := upgraded.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM calendar_event_email_links WHERE event_id = ?`, evtID).Scan(&remaining); err != nil {
		t.Fatalf("count remaining links: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("expected cascade delete of calendar_event_email_links, got %d rows", remaining)
	}
}

func ptr(s string) *string { return &s }
