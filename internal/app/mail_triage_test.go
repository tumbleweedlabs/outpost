package app_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailActionsPath = "/api/v1/mail/messages/actions"

// actOnMailHTTP posts a triage action and returns the IDs it changed.
func actOnMailHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, body map[string]any) []string {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, body, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var out mail.MailMessageActionResult
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out.MessageIDs
}

// serverSubjects lists the subjects the fake server holds in a mailbox.
func serverSubjects(t *testing.T, acct *fakemail.Account, mailbox string) []string {
	t.Helper()
	msgs, err := acct.Messages(mailbox)
	if err != nil {
		t.Fatalf("server messages in %s: %v", mailbox, err)
	}
	out := make([]string, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, m.Subject)
	}
	slices.Sort(out)
	return out
}

// serverMessage finds one message on the fake server by subject.
func serverMessage(t *testing.T, acct *fakemail.Account, mailbox, subject string) (fakemail.StoredMessage, bool) {
	t.Helper()
	msgs, err := acct.Messages(mailbox)
	if err != nil {
		t.Fatalf("server messages in %s: %v", mailbox, err)
	}
	for _, m := range msgs {
		if m.Subject == subject {
			return m, true
		}
	}
	return fakemail.StoredMessage{}, false
}

// triageAccount is a synced Mail Account on a fake server, ready for actions.
type triageAccount struct {
	f       isolationFixture
	stream  *mailSSEStream
	fake    *fakemail.Server
	server  *fakemail.Account
	acct    mail.MailAccountResource
	folders map[string]mail.MailFolderResource
}

func newTriageAccount(t *testing.T, opts fakemail.Options, seed func(*fakemail.Account), extra ...testutil.Option) triageAccount {
	t.Helper()
	fake, server := seedFolderAccount(t, opts)
	if seed != nil {
		seed(server)
	}
	f := newIsolationFixture(t, append([]testutil.Option{testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test"))}, extra...)...)
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Triage",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "folders-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	return triageAccount{
		f: f, stream: stream, fake: fake, server: server, acct: acct,
		folders: listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID),
	}
}

func (a triageAccount) local(t *testing.T, folder string) map[string]mail.MailMessageSummary {
	t.Helper()
	return subjectsInFolder(t, a.f, a.f.aliceCookie, a.folders[folder].ID)
}

func (a triageAccount) act(t *testing.T, body map[string]any) []string {
	t.Helper()
	return actOnMailHTTP(t, a.f, a.f.aliceCookie, body)
}

// TestMailTriageActionsHTTP runs each action through the API and checks it
// takes effect in Outpost at once and on the server once its job runs.
func TestMailTriageActionsHTTP(t *testing.T) {
	t.Parallel()

	t.Run("archive", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Archive me")
			deliverSubject(t, s, "INBOX", "Keep me")
		})
		msg := a.local(t, "INBOX")["Archive me"]
		got := a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}, "folder_id": a.folders["INBOX"].ID})
		if !slices.Equal(got, []string{msg.ID}) {
			t.Fatalf("changed = %v, want [%s]", got, msg.ID)
		}
		// Outpost shows the move before the server has it.
		if _, ok := a.local(t, "INBOX")["Archive me"]; ok {
			t.Fatal("archived message still in the local Inbox")
		}
		if moved, ok := a.local(t, "Archive")["Archive me"]; !ok || moved.ID != msg.ID {
			t.Fatalf("local Archive = %v, want %s under the same ID", a.local(t, "Archive"), msg.ID)
		}

		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Keep me"}) {
			t.Fatalf("server INBOX = %v, want [Keep me]", got)
		}
		if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Archive me"}) {
			t.Fatalf("server Archive = %v, want [Archive me]", got)
		}
		// A sync afterwards keeps one copy under the same ID.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
		archived := a.local(t, "Archive")
		if len(archived) != 1 || archived["Archive me"].ID != msg.ID {
			t.Fatalf("local Archive after sync = %v, want one copy with ID %s", archived, msg.ID)
		}
		if folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID); folders["Archive"].TotalCount != 1 || folders["INBOX"].TotalCount != 1 {
			t.Fatalf("counts Archive=%d INBOX=%d, want 1 and 1", folders["Archive"].TotalCount, folders["INBOX"].TotalCount)
		}
	})

	t.Run("spam, not spam, trash and delete for good", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Odd offer")
		})
		msg := a.local(t, "INBOX")["Odd offer"]

		// Deleting for good is only for Trash and Spam.
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailActionsPath, map[string]any{
			"action": "delete", "message_ids": []string{msg.ID},
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "mail_action_not_allowed")

		steps := []struct {
			action, from, to string
		}{
			{"spam", "INBOX", "Junk"},
			{"not_spam", "Junk", "INBOX"},
			{"trash", "INBOX", "Trash"},
		}
		for _, step := range steps {
			a.act(t, map[string]any{"action": step.action, "message_ids": []string{msg.ID}})
			if got, ok := a.local(t, step.to)["Odd offer"]; !ok || got.ID != msg.ID {
				t.Fatalf("%s: local %s = %v, want the message under ID %s", step.action, step.to, a.local(t, step.to), msg.ID)
			}
			a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
			if got := serverSubjects(t, a.server, step.from); len(got) != 0 {
				t.Fatalf("%s: server %s = %v, want empty", step.action, step.from, got)
			}
			if got := serverSubjects(t, a.server, step.to); !slices.Equal(got, []string{"Odd offer"}) {
				t.Fatalf("%s: server %s = %v, want [Odd offer]", step.action, step.to, got)
			}
		}

		a.act(t, map[string]any{"action": "delete", "message_ids": []string{msg.ID}, "folder_id": a.folders["Trash"].ID})
		if got := a.local(t, "Trash"); len(got) != 0 {
			t.Fatalf("local Trash after delete = %v, want empty", got)
		}
		a.stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")
		if got := serverSubjects(t, a.server, "Trash"); len(got) != 0 {
			t.Fatalf("server Trash after delete = %v, want empty", got)
		}
	})

	t.Run("mark and flag", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Mark me")
		})
		msg := a.local(t, "INBOX")["Mark me"]
		steps := []struct {
			action          string
			read, flagged   bool
			wantServerFlags []imap.Flag
		}{
			{"mark_read", true, false, []imap.Flag{imap.FlagSeen}},
			{"flag", true, true, []imap.Flag{imap.FlagFlagged, imap.FlagSeen}},
			{"mark_unread", false, true, []imap.Flag{imap.FlagFlagged}},
			{"unflag", false, false, nil},
		}
		for _, step := range steps {
			a.act(t, map[string]any{"action": step.action, "message_ids": []string{msg.ID}})
			got := a.local(t, "INBOX")["Mark me"]
			if got.IsRead != step.read || got.IsFlagged != step.flagged {
				t.Fatalf("%s: local read=%v flagged=%v, want %v %v", step.action, got.IsRead, got.IsFlagged, step.read, step.flagged)
			}
			a.stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")
			stored, _ := serverMessage(t, a.server, "INBOX", "Mark me")
			if flags := sortedFlags(stored.Flags); !slices.Equal(flags, step.wantServerFlags) {
				t.Fatalf("%s: server flags = %v, want %v", step.action, flags, step.wantServerFlags)
			}
		}
	})

	t.Run("a conversation moves only the copies in the folder shown", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Ridge trip")
			deliverReply(t, s, "INBOX", "Re: Ridge trip", "Ridge trip")
			deliverReply(t, s, "Sent", "Re: Re: Ridge trip", "Ridge trip")
			deliverSubject(t, s, "INBOX", "Unrelated")
		})
		thread := a.local(t, "INBOX")["Ridge trip"].ThreadID
		got := a.act(t, map[string]any{"action": "archive", "conversation_ids": []string{thread}, "folder_id": a.folders["INBOX"].ID})
		if len(got) != 2 {
			t.Fatalf("changed %d messages, want the 2 in the Inbox", len(got))
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Unrelated"}) {
			t.Fatalf("server INBOX = %v, want [Unrelated]", got)
		}
		if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Re: Ridge trip", "Ridge trip"}) {
			t.Fatalf("server Archive = %v, want both Inbox messages", got)
		}
		if got := serverSubjects(t, a.server, "Sent"); !slices.Equal(got, []string{"Re: Re: Ridge trip"}) {
			t.Fatalf("server Sent = %v, want the sent reply left alone", got)
		}
	})

	t.Run("move to a chosen folder and reject cross-account move", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Project brief")
		})
		// Second Mail Account on the same fake server.
		otherServer, err := a.fake.AddAccount("other@example.test", "other-pw")
		if err != nil {
			t.Fatal(err)
		}
		if err := otherServer.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
			t.Fatal(err)
		}
		otherAcct := createMailAccountHTTP(t, a.f, a.f.aliceCookie, map[string]any{
			"name":          "Work",
			"email":         "other@example.test",
			"imap_host":     "imap.example.test",
			"imap_port":     993,
			"imap_security": "tls",
			"imap_username": "other@example.test",
			"imap_password": "other-pw",
		})
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, otherAcct.ID, "succeeded")
		otherFolders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, otherAcct.ID)

		msg := a.local(t, "INBOX")["Project brief"]
		// Moving into another Mail Account's folder is refused.
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailActionsPath, map[string]any{
			"action":                "move",
			"message_ids":           []string{msg.ID},
			"destination_folder_id": otherFolders["Archive"].ID,
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "mail_action_not_allowed")

		// Moving into a folder in the same Mail Account works locally and on the server.
		a.act(t, map[string]any{
			"action":                "move",
			"message_ids":           []string{msg.ID},
			"destination_folder_id": a.folders["Projects"].ID,
		})
		if _, ok := a.local(t, "Projects")["Project brief"]; !ok {
			t.Fatalf("local Projects = %v, want Project brief", a.local(t, "Projects"))
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := serverSubjects(t, a.server, "Projects"); !slices.Equal(got, []string{"Project brief"}) {
			t.Fatalf("server Projects = %v, want [Project brief]", got)
		}
	})

	t.Run("bulk archive across accounts in All Inboxes", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Personal note")
		})
		workServer, err := a.fake.AddAccount("work@example.test", "work-pw")
		if err != nil {
			t.Fatal(err)
		}
		if err := workServer.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
			t.Fatal(err)
		}
		deliverSubject(t, workServer, "INBOX", "Work memo")
		workAcct := createMailAccountHTTP(t, a.f, a.f.aliceCookie, map[string]any{
			"name":          "Work",
			"email":         "work@example.test",
			"imap_host":     "imap.example.test",
			"imap_port":     993,
			"imap_security": "tls",
			"imap_username": "work@example.test",
			"imap_password": "work-pw",
		})
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, workAcct.ID, "succeeded")
		workFolders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, workAcct.ID)

		m1 := a.local(t, "INBOX")["Personal note"]
		m2 := subjectsInFolder(t, a.f, a.f.aliceCookie, workFolders["INBOX"].ID)["Work memo"]
		got := a.act(t, map[string]any{
			"action":           "archive",
			"conversation_ids": []string{m1.ThreadID, m2.ThreadID},
			"view":             "all_inboxes",
		})
		if len(got) != 2 {
			t.Fatalf("changed %d messages, want 2", len(got))
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if s := serverSubjects(t, a.server, "Archive"); !slices.Equal(s, []string{"Personal note"}) {
			t.Fatalf("personal server Archive = %v, want [Personal note]", s)
		}
		if s := serverSubjects(t, workServer, "Archive"); !slices.Equal(s, []string{"Work memo"}) {
			t.Fatalf("work server Archive = %v, want [Work memo]", s)
		}
	})
}

// TestMailTriageMoveFallbackHTTP moves mail on servers without MOVE, and
// without UIDPLUS too, and checks no mail is lost or removed by mistake.
func TestMailTriageMoveFallbackHTTP(t *testing.T) {
	t.Parallel()
	for name, opts := range map[string]fakemail.Options{
		"without MOVE":            {DisableMove: true},
		"without MOVE or UIDPLUS": {DisableMove: true, DisableUIDPlus: true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			a := newTriageAccount(t, opts, func(s *fakemail.Account) {
				deliverSubject(t, s, "INBOX", "Archive me")
				deliverSubject(t, s, "INBOX", "Keep me")
				// Another client marked this one \Deleted and has not expunged it.
				deliverSubject(t, s, "INBOX", "Pending delete", imap.FlagDeleted)
			})
			msg := a.local(t, "INBOX")["Archive me"]
			a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
			a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

			if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Keep me", "Pending delete"}) {
				t.Fatalf("server INBOX = %v, want [Keep me Pending delete]", got)
			}
			pending, _ := serverMessage(t, a.server, "INBOX", "Pending delete")
			if !slices.Contains(pending.Flags, imap.FlagDeleted) {
				t.Fatalf("other client's message lost its \\Deleted mark: %v", pending.Flags)
			}
			if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Archive me"}) {
				t.Fatalf("server Archive = %v, want [Archive me]", got)
			}
			triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
			if got := a.local(t, "Archive"); len(got) != 1 || got["Archive me"].ID != msg.ID {
				t.Fatalf("local Archive after sync = %v, want one copy with ID %s", got, msg.ID)
			}
			if _, ok := a.local(t, "INBOX")["Archive me"]; ok {
				t.Fatal("archived message came back to the local Inbox")
			}
		})
	}
}

// waitJobRetry waits until a job of kind failed an attempt and is queued to
// run again, and returns its ID.
func (s *mailSSEStream) waitJobRetry(t *testing.T, kind string) string {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for a %s retry: %v", kind, t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error waiting for a %s retry: %v", kind, err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed before a %s retry", kind)
			}
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var ev sse.JobUpdatedEvent
			if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil || ev.Kind != kind {
				continue
			}
			switch {
			case ev.Status == "queued" && ev.LastError != nil:
				return ev.JobID
			case ev.Status == "succeeded" || ev.Status == "failed" || ev.Status == "cancelled":
				t.Fatalf("job %s finished %s before it retried", ev.JobID, ev.Status)
			}
		}
	}
}

// TestMailTriageMoveRetryKeepsOriginal retries a move on a server without
// MOVE after the destination gained a different message with the same
// Message-ID. The retry must copy the original, not take that message for
// its own earlier copy and expunge the only one.
func TestMailTriageMoveRetryKeepsOriginal(t *testing.T) {
	t.Parallel()
	a := newTriageAccount(t, fakemail.Options{DisableMove: true}, func(s *fakemail.Account) {
		deliverSubject(t, s, "INBOX", "Keep safe")
	}, testutil.WithJobBaseBackoff(time.Hour))
	msg := a.local(t, "INBOX")["Keep safe"]

	// The destination is gone on the server, so the first attempt fails.
	if err := a.server.DeleteMailbox("Archive"); err != nil {
		t.Fatal(err)
	}
	a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
	jobID := a.stream.waitJobRetry(t, mail.KindMoveMessages)

	// It comes back holding other mail that shares the Message-ID.
	if err := a.server.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatal(err)
	}
	if _, err := a.server.DeliverMessage("Archive", fakemail.SeedMessage{
		From:    "Mallory <mallory@elsewhere.example>",
		To:      []string{"alice@example.test"},
		Subject: "Impostor",
		Body:    "Not the original",
		Date:    time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC),
		Headers: map[string]string{"Message-ID": "<keep-safe@studio.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE jobs SET run_at = ? WHERE id = ? AND status = 'queued'`,
		db.FormatTime(a.f.ti.Clock.Now().UTC()), jobID); err != nil {
		t.Fatal(err)
	}
	a.f.ti.Jobs.Wake()
	a.stream.waitJob(t, jobID, mail.KindMoveMessages, "succeeded")

	if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Impostor", "Keep safe"}) {
		t.Fatalf("server Archive = %v, want [Impostor Keep safe]", got)
	}
	if got := serverSubjects(t, a.server, "INBOX"); len(got) != 0 {
		t.Fatalf("server INBOX = %v, want it empty", got)
	}
}

// TestMailTriageServerWinsHTTP changes mail on the server, as another device
// would, before Outpost's queued change reaches it.
func TestMailTriageServerWinsHTTP(t *testing.T) {
	t.Parallel()

	t.Run("another device moved the message first", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Filed elsewhere")
		})
		stored, _ := serverMessage(t, a.server, "INBOX", "Filed elsewhere")
		if _, err := a.server.Move("INBOX", "Projects", stored.UID); err != nil {
			t.Fatal(err)
		}
		msg := a.local(t, "INBOX")["Filed elsewhere"]
		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

		if got := serverSubjects(t, a.server, "Archive"); len(got) != 0 {
			t.Fatalf("server Archive = %v, want empty", got)
		}
		if _, ok := a.local(t, "Projects")["Filed elsewhere"]; !ok {
			t.Fatalf("local Projects = %v, want the message where the server has it", a.local(t, "Projects"))
		}
		if got := a.local(t, "Archive"); len(got) != 0 {
			t.Fatalf("local Archive = %v, want empty", got)
		}
	})

	t.Run("the folder's UIDs were reset", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Before the reset")
			deliverSubject(t, s, "INBOX", "Also before")
		})
		if err := a.server.ResetUIDValidity("INBOX"); err != nil {
			t.Fatal(err)
		}
		msg := a.local(t, "INBOX")["Before the reset"]
		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

		// The old UIDs no longer name these messages, so nothing moved.
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Also before", "Before the reset"}) {
			t.Fatalf("server INBOX = %v, want both messages untouched", got)
		}
		if got := serverSubjects(t, a.server, "Archive"); len(got) != 0 {
			t.Fatalf("server Archive = %v, want empty", got)
		}
		if got := a.local(t, "INBOX"); len(got) != 2 {
			t.Fatalf("local INBOX = %v, want both messages back", got)
		}
		if got := a.local(t, "Archive"); len(got) != 0 {
			t.Fatalf("local Archive = %v, want empty", got)
		}
	})

	for name, opts := range map[string]fakemail.Options{
		"a newer flag change on another device wins":                   {},
		"a newer flag change on another device wins without CONDSTORE": {DisableCondStore: true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			a := newTriageAccount(t, opts, func(s *fakemail.Account) {
				deliverSubject(t, s, "INBOX", "Busy thread")
			})
			stored, _ := serverMessage(t, a.server, "INBOX", "Busy thread")
			// Another device flags it after Outpost's last sync.
			if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
				t.Fatal(err)
			}
			msg := a.local(t, "INBOX")["Busy thread"]
			a.act(t, map[string]any{"action": "mark_read", "message_ids": []string{msg.ID}})
			a.stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")

			// With CONDSTORE the store was based on an older mod-sequence, so
			// the server refused it; without, Outpost saw the change before
			// storing. Either way Outpost took the server's state.
			stored, _ = serverMessage(t, a.server, "INBOX", "Busy thread")
			if flags := sortedFlags(stored.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagFlagged}) {
				t.Fatalf("server flags = %v, want [\\Flagged]", flags)
			}
			got := a.local(t, "INBOX")["Busy thread"]
			if got.IsRead || !got.IsFlagged {
				t.Fatalf("local read=%v flagged=%v, want the server's: unread and flagged", got.IsRead, got.IsFlagged)
			}
		})
	}

	t.Run("a phone marking unread beats a delayed mark read under CONDSTORE", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Read race")
		})
		stored, _ := serverMessage(t, a.server, "INBOX", "Read race")
		// Another device reads it, then marks it unread again: the flags return
		// to empty, while the server mod-sequence advances past Outpost's sync.
		if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
			t.Fatal(err)
		}
		if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsDel, imap.FlagSeen); err != nil {
			t.Fatal(err)
		}
		msg := a.local(t, "INBOX")["Read race"]
		// Test via PATCH /api/v1/mail/messages/{id} (the read-toggle endpoint).
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPatch, "/api/v1/mail/messages/"+msg.ID, map[string]any{
			"is_read": true,
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		a.stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")

		stored, _ = serverMessage(t, a.server, "INBOX", "Read race")
		if flags := sortedFlags(stored.Flags); len(flags) != 0 {
			t.Fatalf("server flags = %v, want empty (server's unread state must win)", flags)
		}
		got := a.local(t, "INBOX")["Read race"]
		if got.IsRead {
			t.Fatal("local message stayed read; want server's unread state after UNCHANGEDSINCE refusal")
		}
	})
}

// sortedFlags drops \Recent and sorts, for comparing flag lists.
func sortedFlags(flags []imap.Flag) []imap.Flag {
	var out []imap.Flag
	for _, f := range flags {
		if f != "\\Recent" {
			out = append(out, f)
		}
	}
	slices.Sort(out)
	return out
}

// deliverReply delivers a reply in the conversation started by subject.
func deliverReply(t *testing.T, acct *fakemail.Account, mailbox, subject, parentSubject string) {
	t.Helper()
	parent := "<" + strings.ReplaceAll(strings.ToLower(parentSubject), " ", "-") + "@studio.example>"
	if _, err := acct.DeliverMessage(mailbox, fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: subject,
		Body:    "Body of " + subject,
		Date:    time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC),
		Headers: map[string]string{
			"Message-ID":  "<" + strings.ReplaceAll(strings.ToLower(subject), " ", "-") + "@studio.example>",
			"In-Reply-To": parent,
			"References":  parent,
		},
	}); err != nil {
		t.Fatalf("deliver %q to %s: %v", subject, mailbox, err)
	}
}
