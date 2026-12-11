package mail_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type stubCalendarInviteCreator struct {
	mu    sync.Mutex
	fn    func(ctx context.Context, in mail.CreateInviteEventInput) (mail.CreateInviteEventResult, error)
	calls []mail.CreateInviteEventInput
}

func (s *stubCalendarInviteCreator) CreateInviteEvent(ctx context.Context, in mail.CreateInviteEventInput) (mail.CreateInviteEventResult, error) {
	s.mu.Lock()
	s.calls = append(s.calls, in)
	fn := s.fn
	s.mu.Unlock()
	if fn != nil {
		return fn(ctx, in)
	}
	return mail.CreateInviteEventResult{EventID: id.MustNew(id.PrefixEvent)}, nil
}

func (s *stubCalendarInviteCreator) callCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.calls)
}

func (s *stubCalendarInviteCreator) lastCall() mail.CreateInviteEventInput {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls[len(s.calls)-1]
}

type outboxInviteHarness struct {
	svc         *mail.Service
	store       *db.Store
	jobs        *jobs.Manager
	clk         *clock.FakeClock
	fake        *fakemail.Server
	creator     *stubCalendarInviteCreator
	workspaceID string
	userID      string
	accountID   string
	calendarID  string
	evMu        sync.Mutex
	events      []jobs.Job
	evCursor    int
	evSignal    chan struct{}
}

func newOutboxInviteHarness(t *testing.T, fn func(context.Context, mail.CreateInviteEventInput) (mail.CreateInviteEventResult, error)) *outboxInviteHarness {
	t.Helper()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test", "smtp.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(t.Context()); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}
	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	calID := id.MustNew(id.PrefixCalendar)
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		if err := crypt.EnsureUserDEKTx(ctx, q, userID); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: workspaceID, Slug: "calendar", Name: "Calendar", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		// Zero Undo Send delay so tests run deterministically unless overridden.
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: workspaceID,
			Document:    `{"mail_undo_send_seconds":0}`,
			Revision:    1,
			UpdatedAt:   now,
		})
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}

	h := &outboxInviteHarness{
		store:       store,
		clk:         clk,
		fake:        fake,
		workspaceID: workspaceID,
		userID:      userID,
		calendarID:  calID,
		evSignal:    make(chan struct{}, 1),
	}
	mgr, err := jobs.NewManager(jobs.Options{
		Store:       store,
		Clock:       clk,
		BaseBackoff: 10 * time.Millisecond,
		MaxBackoff:  50 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		if j.Kind == mail.KindSendMessage {
			h.evMu.Lock()
			h.events = append(h.events, j)
			h.evMu.Unlock()
			select {
			case h.evSignal <- struct{}{}:
			default:
			}
		}
	})

	creator := &stubCalendarInviteCreator{fn: fn}
	syncSvc := wsync.NewService(store, clk)
	svc, err := mail.NewService(mail.Options{
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            syncSvc,
		Jobs:            mgr,
		ProviderNetwork: fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test"),
		CalendarInvites: creator,
	})
	if err != nil {
		t.Fatalf("mail.NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	savesSent := true
	acct, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:          "Work",
		Email:         "alice@example.test",
		IMAPHost:      "imap.example.test",
		IMAPPort:      993,
		IMAPSecurity:  mail.SecurityTLS,
		IMAPUsername:  "alice@example.test",
		IMAPPassword:  "pw",
		SMTPHost:      "smtp.example.test",
		SMTPPort:      587,
		SMTPSecurity:  mail.SecurityStartTLS,
		SavesSentMail: &savesSent,
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	h.svc = svc
	h.jobs = mgr
	h.creator = creator
	h.accountID = acct.ID
	return h
}

func (h *outboxInviteHarness) nextSendJobEvent(t *testing.T) jobs.Job {
	t.Helper()
	for {
		h.evMu.Lock()
		if h.evCursor < len(h.events) {
			ev := h.events[h.evCursor]
			h.evCursor++
			h.evMu.Unlock()
			return ev
		}
		h.evMu.Unlock()
		select {
		case <-t.Context().Done():
			t.Fatal("context ended waiting for send job event")
		case <-h.evSignal:
		}
	}
}

func (h *outboxInviteHarness) waitSendJobStatus(t *testing.T, want jobs.Status) {
	t.Helper()
	for {
		ev := h.nextSendJobEvent(t)
		if ev.Status == want {
			return
		}
		if ev.Status == jobs.StatusFailed && want != jobs.StatusFailed {
			t.Fatalf("send job unexpectedly failed: %+v", ev)
		}
	}
}

func TestOutboxCalendarEventRetryAfterSMTPAcceptDoesNotResendEmail(t *testing.T) {
	t.Parallel()
	var attempts atomic.Int32
	h := newOutboxInviteHarness(t, func(_ context.Context, _ mail.CreateInviteEventInput) (mail.CreateInviteEventResult, error) {
		if attempts.Add(1) == 1 {
			return mail.CreateInviteEventResult{}, errors.New("transient calendar write error")
		}
		return mail.CreateInviteEventResult{EventID: id.MustNew(id.PrefixEvent)}, nil
	})

	draft, err := h.svc.CreateDraft(t.Context(), h.workspaceID, h.userID, mail.DraftParams{
		AccountID: h.accountID,
		To:        []mail.MailAddress{{Name: "Bob", Address: "bob@example.org"}},
		Subject:   "Retry Sync",
		BodyHTML:  `<p>Discuss retries.</p><div data-signature=""><p>Alice</p></div>`,
		CalendarInvite: &mail.MailDraftCalendarInvite{
			CalendarID: h.calendarID,
			Start:      "2026-12-20T14:00:00",
			End:        "2026-12-20T15:00:00",
			Timezone:   "UTC",
		},
	})
	if err != nil {
		t.Fatalf("CreateDraft: %v", err)
	}
	outbox, created, err := h.svc.SendDraft(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, "")
	if err != nil || !created {
		t.Fatalf("SendDraft = %+v, created=%v, err=%v", outbox, created, err)
	}
	if outbox.CalendarEventState != mail.CalendarEventStatePending {
		t.Fatalf("queued CalendarEventState = %q, want pending", outbox.CalendarEventState)
	}

	// First attempt: SMTP succeeds and commits smtp_accepted_at, then calendar creator fails.
	// Wait until the job requeues for retry, then advance the fake clock past backoff.
	for {
		ev := h.nextSendJobEvent(t)
		if ev.Status == jobs.StatusQueued && ev.Attempts >= 1 {
			break
		}
		if ev.Status == jobs.StatusSucceeded || ev.Status == jobs.StatusFailed {
			t.Fatalf("unexpected status on first attempt: %+v", ev)
		}
	}
	mid, err := h.svc.GetOutbox(t.Context(), h.workspaceID, outbox.ID)
	if err != nil {
		t.Fatalf("GetOutbox mid-retry: %v", err)
	}
	if mid.SMTPAcceptedAt == "" {
		t.Fatal("smtp_accepted_at was rolled back on calendar write error")
	}
	if mid.CalendarEventState != mail.CalendarEventStatePending {
		t.Fatalf("mid CalendarEventState = %q, want pending", mid.CalendarEventState)
	}

	// Advance fake clock so the retry runs immediately.
	h.clk.Advance(time.Hour)
	h.waitSendJobStatus(t, jobs.StatusSucceeded)

	if got := len(h.fake.SMTPMessages()); got != 1 {
		t.Fatalf("SMTP received %d messages across retry, want exactly 1", got)
	}
	if got := h.creator.callCount(); got != 2 {
		t.Fatalf("calendar creator called %d times, want 2", got)
	}
	final, err := h.svc.GetOutbox(t.Context(), h.workspaceID, outbox.ID)
	if err != nil {
		t.Fatalf("GetOutbox final: %v", err)
	}
	if final.Status != mail.OutboxSent || final.CalendarEventState != mail.CalendarEventStateCreated {
		t.Fatalf("final outbox = %+v, want sent + created", final)
	}
	call := h.creator.lastCall()
	if call.CalendarID != h.calendarID || call.MessageIDHeader != outbox.MessageID || call.UserID != h.userID {
		t.Fatalf("creator input = %+v", call)
	}
	if _, err := calendar.Inspect(call.RawICal); err != nil {
		t.Fatalf("creator RawICal invalid: %v", err)
	}
}

func TestOutboxCalendarEventSkippedAndUndoRestoresInvite(t *testing.T) {
	t.Parallel()

	t.Run("skipped state surfaces on outbox resource when no writable calendar remains", func(t *testing.T) {
		h := newOutboxInviteHarness(t, func(_ context.Context, _ mail.CreateInviteEventInput) (mail.CreateInviteEventResult, error) {
			return mail.CreateInviteEventResult{Skipped: true}, nil
		})
		draft, err := h.svc.CreateDraft(t.Context(), h.workspaceID, h.userID, mail.DraftParams{
			AccountID: h.accountID,
			To:        []mail.MailAddress{{Address: "bob@example.org"}},
			Subject:   "Skipped Event",
			BodyHTML:  "<p>Hi</p>",
			CalendarInvite: &mail.MailDraftCalendarInvite{
				CalendarID: h.calendarID,
				Start:      "2026-12-20T14:00:00",
				End:        "2026-12-20T15:00:00",
				Timezone:   "UTC",
			},
		})
		if err != nil {
			t.Fatalf("CreateDraft: %v", err)
		}
		outbox, _, err := h.svc.SendDraft(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, "")
		if err != nil {
			t.Fatalf("SendDraft: %v", err)
		}
		h.waitSendJobStatus(t, jobs.StatusSucceeded)
		got, err := h.svc.GetOutbox(t.Context(), h.workspaceID, outbox.ID)
		if err != nil {
			t.Fatalf("GetOutbox: %v", err)
		}
		if got.Status != mail.OutboxSent || got.CalendarEventState != mail.CalendarEventStateSkipped {
			t.Fatalf("got outbox = %+v, want sent + skipped", got)
		}
	})

	t.Run("permanent calendar error marks event skipped without failing the delivered email", func(t *testing.T) {
		h := newOutboxInviteHarness(t, func(_ context.Context, _ mail.CreateInviteEventInput) (mail.CreateInviteEventResult, error) {
			return mail.CreateInviteEventResult{}, httpx.NewProblem(422, "invalid_calendar_event", "corrupt calendar payload")
		})
		draft, err := h.svc.CreateDraft(t.Context(), h.workspaceID, h.userID, mail.DraftParams{
			AccountID: h.accountID,
			To:        []mail.MailAddress{{Address: "bob@example.org"}},
			Subject:   "Permanent Calendar Error",
			BodyHTML:  "<p>Hi</p>",
			CalendarInvite: &mail.MailDraftCalendarInvite{
				CalendarID: h.calendarID,
				Start:      "2026-12-20T14:00:00",
				End:        "2026-12-20T15:00:00",
				Timezone:   "UTC",
			},
		})
		if err != nil {
			t.Fatalf("CreateDraft: %v", err)
		}
		outbox, _, err := h.svc.SendDraft(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, "")
		if err != nil {
			t.Fatalf("SendDraft: %v", err)
		}
		h.waitSendJobStatus(t, jobs.StatusSucceeded)
		if got := len(h.fake.SMTPMessages()); got != 1 {
			t.Fatalf("SMTP received %d messages, want 1", got)
		}
		if got := h.creator.callCount(); got != 1 {
			t.Fatalf("creator called %d times on permanent error, want 1", got)
		}
		got, err := h.svc.GetOutbox(t.Context(), h.workspaceID, outbox.ID)
		if err != nil {
			t.Fatalf("GetOutbox: %v", err)
		}
		if got.Status != mail.OutboxSent || got.CalendarEventState != mail.CalendarEventStateSkipped || got.LastError == "" {
			t.Fatalf("got outbox = %+v, want sent + skipped with error note", got)
		}
	})

	t.Run("UndoSend restores full calendar_invite and never creates a Calendar event", func(t *testing.T) {
		h := newOutboxInviteHarness(t, nil)
		// Set a 15s Undo Send delay so the message stays queued.
		now := db.FormatTime(h.clk.Now())
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
				WorkspaceID: h.workspaceID,
				Document:    `{"mail_undo_send_seconds":15}`,
				Revision:    2,
				UpdatedAt:   now,
			})
		}); err != nil {
			t.Fatal(err)
		}
		wantInvite := &mail.MailDraftCalendarInvite{
			CalendarID:    h.calendarID,
			Start:         "2026-12-22T09:00:00",
			End:           "2026-12-22T10:30:00",
			Timezone:      "America/New_York",
			Location:      "Studio B",
			ConferenceURL: "https://meet.example.test/undo-test",
			Recurrence:    &calendar.RecurrenceRule{Frequency: "weekly", Interval: 2, Count: 5},
		}
		draft, err := h.svc.CreateDraft(t.Context(), h.workspaceID, h.userID, mail.DraftParams{
			AccountID:      h.accountID,
			To:             []mail.MailAddress{{Address: "bob@example.org"}},
			Cc:             []mail.MailAddress{{Address: "carol@example.org"}},
			Subject:        "Undo Invite",
			BodyHTML:       "<p>Agenda</p>",
			CalendarInvite: wantInvite,
		})
		if err != nil {
			t.Fatalf("CreateDraft: %v", err)
		}
		outbox, _, err := h.svc.SendDraft(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, "")
		if err != nil {
			t.Fatalf("SendDraft: %v", err)
		}
		restored, err := h.svc.UndoSend(t.Context(), h.workspaceID, h.userID, outbox.ID)
		if err != nil {
			t.Fatalf("UndoSend: %v", err)
		}
		if restored.CalendarInvite == nil {
			t.Fatal("UndoSend dropped calendar_invite")
		}
		got := restored.CalendarInvite
		if got.CalendarID != wantInvite.CalendarID || got.Start != wantInvite.Start || got.End != wantInvite.End ||
			got.Timezone != wantInvite.Timezone || got.Location != wantInvite.Location ||
			got.ConferenceURL != wantInvite.ConferenceURL || got.Recurrence == nil ||
			got.Recurrence.Frequency != "weekly" || got.Recurrence.Interval != 2 || got.Recurrence.Count != 5 {
			t.Fatalf("restored calendar_invite = %+v, want %+v", got, wantInvite)
		}
		if h.creator.callCount() != 0 || len(h.fake.SMTPMessages()) != 0 {
			t.Fatalf("UndoSend leaked creator calls=%d smtp=%d", h.creator.callCount(), len(h.fake.SMTPMessages()))
		}
	})
}
