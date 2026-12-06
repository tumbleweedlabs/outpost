package app_test

import (
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// TestMailPinOrderingAndPaginationHTTP verifies pinned-first ordering (newest
// pin first, before paging, with stable tie-breakers) in Account Inbox and
// All Inboxes across messages and conversations, non-Inbox folders showing the
// pin without re-sorting, sort=newest ignoring pins even when pinned mail fills
// page 1, and cursor validation across sort modes.
func TestMailPinOrderingAndPaginationHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	base := time.Date(2026, 11, 30, 8, 0, 0, 0, time.UTC)
	newIMAP := func(user string) *fakemail.Account {
		t.Helper()
		acct, err := fake.AddAccount(user, "pin-pw")
		if err != nil {
			t.Fatalf("AddAccount %s: %v", user, err)
		}
		for name, use := range map[string]imap.MailboxAttr{
			"Archive": imap.MailboxAttrArchive,
			"Sent":    imap.MailboxAttrSent,
			"Trash":   imap.MailboxAttrTrash,
			"Junk":    imap.MailboxAttrJunk,
		} {
			if err := acct.CreateMailbox(name, use); err != nil {
				t.Fatalf("CreateMailbox %s: %v", name, err)
			}
		}
		return acct
	}
	deliver := func(acct *fakemail.Account, mailbox string, minutes int, subject string) {
		t.Helper()
		if _, err := acct.DeliverMessage(mailbox, fakemail.SeedMessage{
			From:    "sender@example.test",
			To:      []string{acct.Username()},
			Subject: subject,
			Body:    subject + " body",
			Date:    base.Add(time.Duration(minutes) * time.Minute),
			Headers: map[string]string{"Message-ID": "<" + subject + "@example.test>"},
		}); err != nil {
			t.Fatalf("DeliverMessage %q: %v", subject, err)
		}
	}

	work, home := newIMAP("work@example.test"), newIMAP("home@example.test")
	// Chronological order (newest first): home-50, work-40, home-30, work-20, home-10, work-00.
	deliver(work, "INBOX", 0, "work-00")
	deliver(home, "INBOX", 10, "home-10")
	deliver(work, "INBOX", 20, "work-20")
	deliver(home, "INBOX", 30, "home-30")
	deliver(work, "INBOX", 40, "work-40")
	deliver(home, "INBOX", 50, "home-50")
	// Archive messages: oldest pinned must stay in chronological position.
	deliver(work, "Archive", 5, "arch-05")
	deliver(work, "Archive", 25, "arch-25")
	deliver(work, "Archive", 45, "arch-45")

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	connect := func(name string, acct *fakemail.Account) mail.MailAccountResource {
		t.Helper()
		res := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
			"name": name, "email": acct.Username(),
			"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
			"imap_username": acct.Username(), "imap_password": "pin-pw",
		})
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, res.ID, "succeeded")
		return res
	}
	workAcct, homeAcct := connect("Work", work), connect("Home", home)
	workFolders := listMailFoldersHTTP(t, f, f.aliceCookie, workAcct.ID)
	homeFolders := listMailFoldersHTTP(t, f, f.aliceCookie, homeAcct.ID)

	workInbox := subjectsInFolder(t, f, f.aliceCookie, workFolders["INBOX"].ID)
	homeInbox := subjectsInFolder(t, f, f.aliceCookie, homeFolders["INBOX"].ID)
	workArchive := subjectsInFolder(t, f, f.aliceCookie, workFolders["Archive"].ID)

	// Pin three Inbox messages at distinct timestamps:
	//   t1: work-00 (oldest work)
	//   t2: home-10 (oldest home)
	//   t3: work-20 (middle work) -> newest pin!
	f.ti.Clock.Advance(time.Second)
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "pin", "message_ids": []string{workInbox["work-00"].ID}})
	f.ti.Clock.Advance(time.Second)
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "pin", "message_ids": []string{homeInbox["home-10"].ID}})
	f.ti.Clock.Advance(time.Second)
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "pin", "message_ids": []string{workInbox["work-20"].ID}})

	// Helper to collect every subject across pages of size `limit`.
	collectPages := func(kind, baseQuery string, limit int) []string {
		t.Helper()
		var out []string
		cursor := ""
		for pageNum := 0; pageNum < 20; pageNum++ {
			q := fmt.Sprintf("%s&limit=%d", baseQuery, limit)
			if cursor != "" {
				q += "&cursor=" + url.QueryEscape(cursor)
			}
			if kind == "messages" {
				p := listMailMessagesHTTP(t, f, f.aliceCookie, q)
				for _, m := range p.Items {
					out = append(out, m.Subject)
				}
				if !p.HasMore {
					if p.NextCursor != nil {
						t.Fatalf("messages page %d: has_more=false but next_cursor=%q", pageNum, *p.NextCursor)
					}
					return out
				}
				if p.NextCursor == nil {
					t.Fatalf("messages page %d: has_more=true with nil next_cursor", pageNum)
				}
				cursor = *p.NextCursor
			} else {
				p := listMailConversationsHTTP(t, f, f.aliceCookie, q)
				for _, c := range p.Items {
					out = append(out, c.Subject)
				}
				if !p.HasMore {
					if p.NextCursor != nil {
						t.Fatalf("conversations page %d: has_more=false but next_cursor=%q", pageNum, *p.NextCursor)
					}
					return out
				}
				if p.NextCursor == nil {
					t.Fatalf("conversations page %d: has_more=true with nil next_cursor", pageNum)
				}
				cursor = *p.NextCursor
			}
		}
		t.Fatalf("exceeded page cap for %s %s", kind, baseQuery)
		return nil
	}

	// 1. Account Inbox (Work): pinned newest-pin-first (work-20, work-00), then unpinned (work-40).
	// Page size 1 and 2 test paging right across the pinned -> unpinned boundary.
	wantWorkInbox := []string{"work-20", "work-00", "work-40"}
	for _, limit := range []int{1, 2, 10} {
		for _, kind := range []string{"messages", "conversations"} {
			if got := collectPages(kind, "folder_id="+workFolders["INBOX"].ID, limit); !slices.Equal(got, wantWorkInbox) {
				t.Fatalf("work inbox %s limit=%d = %v, want %v", kind, limit, got, wantWorkInbox)
			}
		}
	}

	// 2. All Inboxes: pinned merged newest-pin-first across accounts (work-20, home-10, work-00),
	// then unpinned newest-first (home-50, work-40, home-30).
	wantAllInboxes := []string{"work-20", "home-10", "work-00", "home-50", "work-40", "home-30"}
	for _, limit := range []int{1, 2, 3, 10} {
		for _, kind := range []string{"messages", "conversations"} {
			if got := collectPages(kind, "view=all_inboxes", limit); !slices.Equal(got, wantAllInboxes) {
				t.Fatalf("all_inboxes %s limit=%d = %v, want %v", kind, limit, got, wantAllInboxes)
			}
		}
	}

	// 3. Archive (non-Inbox folder): pinning arch-05 shows is_pinned=true WITHOUT moving it to top.
	f.ti.Clock.Advance(time.Second)
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "pin", "message_ids": []string{workArchive["arch-05"].ID}})
	wantArchive := []string{"arch-45", "arch-25", "arch-05"}
	for _, kind := range []string{"messages", "conversations"} {
		if got := collectPages(kind, "folder_id="+workFolders["Archive"].ID, 2); !slices.Equal(got, wantArchive) {
			t.Fatalf("archive %s = %v, want %v (pinned item must not float to top)", kind, got, wantArchive)
		}
	}
	archPage := listMailMessagesHTTP(t, f, f.aliceCookie, "folder_id="+workFolders["Archive"].ID)
	if !archPage.Items[2].IsPinned || archPage.Items[2].PinnedAt == "" {
		t.Fatalf("arch-05 in Archive = %+v, want is_pinned=true", archPage.Items[2])
	}
	archConvPage := listMailConversationsHTTP(t, f, f.aliceCookie, "folder_id="+workFolders["Archive"].ID)
	if !archConvPage.Items[2].IsPinned || archConvPage.Items[2].PinnedAt == "" {
		t.Fatalf("arch-05 conversation in Archive = %+v, want is_pinned=true", archConvPage.Items[2])
	}

	// 4. All Mail (non-Inbox unified view): shows is_pinned without moving pinned items to the top.
	allMailMsgs := listMailMessagesHTTP(t, f, f.aliceCookie, "view=all_mail&limit=20").Items
	if allMailMsgs[0].Subject != "home-50" || allMailMsgs[0].IsPinned {
		t.Fatalf("all_mail first item = %q (pinned=%v), want newest unpinned home-50", allMailMsgs[0].Subject, allMailMsgs[0].IsPinned)
	}

	// 5. sort=newest ignores pins even when pinned mail fills the first page of All Inboxes.
	// Deliver 20 older messages into Home Inbox, pin them all (so 23 pinned items > limit=20),
	// then deliver one brand-new unpinned message.
	for i := 0; i < 20; i++ {
		deliver(home, "INBOX", -100+i, fmt.Sprintf("old-pin-%02d", i))
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, homeAcct.ID, "succeeded")
	homeAll := subjectsInFolder(t, f, f.aliceCookie, homeFolders["INBOX"].ID)
	var bulkPinIDs []string
	for i := 0; i < 20; i++ {
		bulkPinIDs = append(bulkPinIDs, homeAll[fmt.Sprintf("old-pin-%02d", i)].ID)
	}
	f.ti.Clock.Advance(time.Second)
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "pin", "message_ids": bulkPinIDs})

	// Deliver a fresh unpinned message newer than everything else.
	deliver(home, "INBOX", 120, "brand-new-arrival")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, homeAcct.ID, "succeeded")

	// Default All Inboxes page 1 (limit=20) is completely full of pinned messages.
	defaultPage := listMailMessagesHTTP(t, f, f.aliceCookie, "view=all_inboxes&limit=20")
	if len(defaultPage.Items) != 20 {
		t.Fatalf("defaultPage len = %d, want 20", len(defaultPage.Items))
	}
	for _, m := range defaultPage.Items {
		if !m.IsPinned {
			t.Fatalf("defaultPage item %q is not pinned; expected 20 pinned items to fill page 1", m.Subject)
		}
	}
	// sort=newest puts brand-new-arrival right at index 0!
	newestPage := listMailMessagesHTTP(t, f, f.aliceCookie, "view=all_inboxes&limit=20&sort=newest")
	if len(newestPage.Items) != 20 || newestPage.Items[0].Subject != "brand-new-arrival" {
		t.Fatalf("sort=newest page[0] = %+v, want brand-new-arrival", newestPage.Items[0])
	}

	// 6. Cursor mode mismatch returns 422.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"?view=all_inboxes&sort=newest&limit=2&cursor="+url.QueryEscape(*defaultPage.NextCursor), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"?view=all_inboxes&limit=2&cursor="+url.QueryEscape(*newestPage.NextCursor), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
}

// TestMailPinConversationSemanticsHTTP verifies conversation pin/unpin rules:
// pinning pins the newest message in scope (not a newer Sent reply), a new
// reply keeps the conversation pinned at the top of Inbox, unpinning clears
// every message in the conversation, Pin is independent of Flag, and Pin never
// sends IMAP flags or enqueues a store_flags job.
func TestMailPinConversationSemanticsHTTP(t *testing.T) {
	t.Parallel()

	base := time.Date(2026, 11, 30, 8, 0, 0, 0, time.UTC)
	a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
		// Conversation T: m1 in INBOX (08:00), m2 in INBOX (08:10), m3 in Sent (08:20).
		if _, err := s.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "bob@example.test", To: []string{"alice@example.test"}, Subject: "Project kickoff",
			Body: "Initial note", Date: base,
			Headers: map[string]string{"Message-ID": "<kickoff-1@example.test>"},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "bob@example.test", To: []string{"alice@example.test"}, Subject: "Re: Project kickoff",
			Body: "Second note", Date: base.Add(10 * time.Minute),
			Headers: map[string]string{
				"Message-ID": "<kickoff-2@example.test>",
				"In-Reply-To": "<kickoff-1@example.test>",
				"References": "<kickoff-1@example.test>",
			},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.DeliverMessage("Sent", fakemail.SeedMessage{
			From: "alice@example.test", To: []string{"bob@example.test"}, Subject: "Re: Project kickoff",
			Body: "Sent reply", Date: base.Add(20 * time.Minute), Flags: []imap.Flag{imap.FlagSeen},
			Headers: map[string]string{
				"Message-ID": "<kickoff-3@example.test>",
				"In-Reply-To": "<kickoff-2@example.test>",
				"References": "<kickoff-1@example.test> <kickoff-2@example.test>",
			},
		}); err != nil {
			t.Fatal(err)
		}
		// Another newer conversation in INBOX (08:30) that should sit below kickoff once kickoff is pinned.
		if _, err := s.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "carol@example.test", To: []string{"alice@example.test"}, Subject: "Newer unrelated",
			Body: "Unrelated", Date: base.Add(30 * time.Minute),
			Headers: map[string]string{"Message-ID": "<unrelated@example.test>"},
		}); err != nil {
			t.Fatal(err)
		}
	})

	inboxID := a.folders["INBOX"].ID
	inboxConvs := listMailConversationsHTTP(t, a.f, a.f.aliceCookie, "folder_id="+inboxID).Items
	if len(inboxConvs) != 2 || inboxConvs[0].Subject != "Newer unrelated" || inboxConvs[1].Subject != "Project kickoff" {
		t.Fatalf("initial inbox convs = %+v", inboxConvs)
	}
	kickoffThreadID := inboxConvs[1].ID

	// Pin conversation from INBOX: must pin kickoff-2 (newest in INBOX), NOT kickoff-3 (Sent).
	a.f.ti.Clock.Advance(time.Second)
	changed := a.act(t, map[string]any{
		"action":           "pin",
		"conversation_ids": []string{kickoffThreadID},
		"folder_id":        inboxID,
	})
	if len(changed) != 1 {
		t.Fatalf("pin conversation changed %v, want 1 message", changed)
	}

	// Verify no store_flags job was queued and IMAP server flags are untouched.
	var flagJobs int
	if err := a.f.ti.DB.Reader().QueryRow(
		`SELECT count(*) FROM jobs WHERE kind = ?`, mail.KindStoreFlags,
	).Scan(&flagJobs); err != nil {
		t.Fatal(err)
	}
	if flagJobs != 0 {
		t.Fatalf("pin enqueued %d store_flags jobs, want 0", flagJobs)
	}
	srvMsg, ok := serverMessage(t, a.server, "INBOX", "Re: Project kickoff")
	if !ok {
		t.Fatal("missing kickoff-2 on server")
	}
	if slices.Contains(srvMsg.Flags, imap.FlagFlagged) {
		t.Fatalf("pin set \\Flagged on IMAP server: %v", srvMsg.Flags)
	}

	// Check conversation detail: only kickoff-2 is pinned, kickoff-3 (Sent) and kickoff-1 are not.
	resp, raw := doJSONReq(t, a.f.ti, http.MethodGet, "/api/v1/mail/conversations/"+kickoffThreadID, nil, a.f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	conv := decodeIsolation[mail.MailConversation](t, raw)
	var pinnedSubjects []string
	var pinnedAt string
	for _, m := range conv.Messages {
		if m.IsPinned {
			pinnedSubjects = append(pinnedSubjects, m.Snippet)
			pinnedAt = m.PinnedAt
		}
		if m.IsFlagged {
			t.Fatalf("pin set is_flagged on %+v", m)
		}
	}
	if !slices.Equal(pinnedSubjects, []string{"Second note"}) || pinnedAt == "" {
		t.Fatalf("pinned messages in conversation = %v (pinnedAt=%q), want [Second note]", pinnedSubjects, pinnedAt)
	}

	// Inbox now puts Project kickoff FIRST above Newer unrelated.
	inboxConvs = listMailConversationsHTTP(t, a.f, a.f.aliceCookie, "folder_id="+inboxID).Items
	if inboxConvs[0].ID != kickoffThreadID || !inboxConvs[0].IsPinned || inboxConvs[0].PinnedAt != pinnedAt {
		t.Fatalf("pinned inbox conv[0] = %+v, want kickoff pinned at %q", inboxConvs[0], pinnedAt)
	}

	// Pinning an already-pinned conversation is a no-op (keeps original pinned_at).
	a.f.ti.Clock.Advance(time.Minute)
	if again := a.act(t, map[string]any{
		"action":           "pin",
		"conversation_ids": []string{kickoffThreadID},
		"folder_id":        inboxID,
	}); len(again) != 0 {
		t.Fatalf("re-pinning already-pinned conversation changed %v, want empty", again)
	}

	// A new reply arrives in INBOX: conversation stays pinned at the top with the new reply as head!
	if _, err := a.server.DeliverMessage("INBOX", fakemail.SeedMessage{
		From: "bob@example.test", To: []string{"alice@example.test"}, Subject: "Re: Project kickoff",
		Body: "Third note fresh reply", Date: base.Add(40 * time.Minute),
		Headers: map[string]string{
			"Message-ID": "<kickoff-4@example.test>",
			"In-Reply-To": "<kickoff-3@example.test>",
			"References": "<kickoff-1@example.test> <kickoff-2@example.test> <kickoff-3@example.test>",
		},
	}); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

	inboxConvs = listMailConversationsHTTP(t, a.f, a.f.aliceCookie, "folder_id="+inboxID).Items
	if inboxConvs[0].ID != kickoffThreadID || !inboxConvs[0].IsPinned || inboxConvs[0].PinnedAt != pinnedAt || inboxConvs[0].Snippet != "Third note fresh reply" {
		t.Fatalf("after new reply conv[0] = %+v, want kickoff still pinned at %q with new snippet", inboxConvs[0], pinnedAt)
	}

	// Flagging and unpinning are independent: flag kickoff, then unpin kickoff -> stays flagged, not pinned.
	a.act(t, map[string]any{"action": "flag", "conversation_ids": []string{kickoffThreadID}, "folder_id": inboxID})
	// Also explicitly pin kickoff-1 so conversation has multiple pinned messages before unpinning.
	inboxMsgs := a.local(t, "INBOX")
	a.act(t, map[string]any{"action": "pin", "message_ids": []string{inboxMsgs["Project kickoff"].ID}})

	unpinned := a.act(t, map[string]any{
		"action":           "unpin",
		"conversation_ids": []string{kickoffThreadID},
		"folder_id":        inboxID,
	})
	if len(unpinned) != 2 {
		t.Fatalf("unpin conversation cleared %d messages (%v), want 2", len(unpinned), unpinned)
	}
	inboxConvs = listMailConversationsHTTP(t, a.f, a.f.aliceCookie, "folder_id="+inboxID).Items
	if inboxConvs[0].ID != kickoffThreadID || inboxConvs[0].IsPinned || !inboxConvs[0].IsFlagged {
		t.Fatalf("after unpin conv[0] = %+v, want kickoff newest (by reply time), is_pinned=false, is_flagged=true", inboxConvs[0])
	}
}

// TestMailPinUnpinsOnMoveDeleteAndSyncHTTP verifies that moving or deleting
// pinned mail clears its pin across every Outpost triage move/delete path,
// POP3 local moves/deletes, and moves/expunges performed by another IMAP app
// and synced into Outpost.
func TestMailPinUnpinsOnMoveDeleteAndSyncHTTP(t *testing.T) {
	t.Parallel()

	t.Run("outpost triage moves and external IMAP sync", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			for _, subj := range []string{
				"Pin archive",
				"Pin move",
				"Pin spam",
				"Pin trash",
				"Pin snooze",
				"Pin ext move",
				"Pin ext expunge",
			} {
				deliverSubject(t, s, "INBOX", subj)
			}
		})

		inbox := a.local(t, "INBOX")
		var allIDs []string
		for _, m := range inbox {
			allIDs = append(allIDs, m.ID)
		}
		a.act(t, map[string]any{"action": "pin", "message_ids": allIDs})

		// 1. Archive unpins.
		a.act(t, map[string]any{"action": "archive", "message_ids": []string{inbox["Pin archive"].ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := a.local(t, "Archive")["Pin archive"]; got.IsPinned || got.PinnedAt != "" {
			t.Fatalf("archived message still pinned: %+v", got)
		}

		// 2. Move to custom folder unpins.
		a.act(t, map[string]any{
			"action":                "move",
			"message_ids":           []string{inbox["Pin move"].ID},
			"destination_folder_id": a.folders["Projects"].ID,
		})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := a.local(t, "Projects")["Pin move"]; got.IsPinned || got.PinnedAt != "" {
			t.Fatalf("moved message still pinned: %+v", got)
		}

		// 3. Spam unpins.
		a.act(t, map[string]any{"action": "spam", "message_ids": []string{inbox["Pin spam"].ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := a.local(t, "Junk")["Pin spam"]; got.IsPinned || got.PinnedAt != "" {
			t.Fatalf("spam message still pinned: %+v", got)
		}

		// 4. Trash unpins; pinning inside Trash then permanent delete removes it.
		trashID := inbox["Pin trash"].ID
		a.act(t, map[string]any{"action": "trash", "message_ids": []string{trashID}})
		if got := a.local(t, "Trash")["Pin trash"]; got.IsPinned || got.PinnedAt != "" {
			t.Fatalf("trashed message still pinned: %+v", got)
		}
		// Wait for move to settle before permanent delete, pin in Trash, then delete forever.
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		a.act(t, map[string]any{"action": "pin", "message_ids": []string{trashID}})
		if got := a.local(t, "Trash")["Pin trash"]; !got.IsPinned {
			t.Fatalf("expected Pin trash to be pinned in Trash: %+v", got)
		}
		a.act(t, map[string]any{"action": "delete", "message_ids": []string{trashID}})
		a.stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")
		if _, ok := a.local(t, "Trash")["Pin trash"]; ok {
			t.Fatal("deleted message still in Trash")
		}

		// 5. Snooze unpins.
		wakeAt := a.f.ti.Clock.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, "/api/v1/mail/snoozes", map[string]any{
			"message_ids": []string{inbox["Pin snooze"].ID},
			"wake_at":     wakeAt,
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		snoozed := listMailMessagesHTTP(t, a.f, a.f.aliceCookie, "view=snoozed").Items
		if len(snoozed) != 1 || snoozed[0].IsPinned || snoozed[0].PinnedAt != "" {
			t.Fatalf("snoozed message still pinned: %+v", snoozed)
		}

		// 6. External IMAP client moves "Pin ext move" to Archive and expunges "Pin ext expunge".
		extMoveSrv, ok := serverMessage(t, a.server, "INBOX", "Pin ext move")
		if !ok {
			t.Fatal("missing Pin ext move on server")
		}
		extExpungeSrv, ok := serverMessage(t, a.server, "INBOX", "Pin ext expunge")
		if !ok {
			t.Fatal("missing Pin ext expunge on server")
		}
		if _, err := a.server.DeliverMessage("Archive", fakemail.SeedMessage{
			From: "sender@example.test", To: []string{"alice@example.test"},
			Subject: "Pin ext move", Body: "Moved by another client",
			Headers: map[string]string{"Message-ID": "<ext-move-copy@example.test>"},
		}); err != nil {
			t.Fatal(err)
		}
		if err := a.server.SetFlags("INBOX", []imap.UID{extMoveSrv.UID, extExpungeSrv.UID}, imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
			t.Fatal(err)
		}
		if err := a.server.Expunge("INBOX", extMoveSrv.UID, extExpungeSrv.UID); err != nil {
			t.Fatal(err)
		}
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

		inboxAfter := a.local(t, "INBOX")
		if _, still := inboxAfter["Pin ext move"]; still {
			t.Fatal("externally moved message still in INBOX")
		}
		if _, still := inboxAfter["Pin ext expunge"]; still {
			t.Fatal("externally expunged message still in INBOX")
		}
		if movedCopy := a.local(t, "Archive")["Pin ext move"]; movedCopy.ID == "" || movedCopy.IsPinned || movedCopy.PinnedAt != "" {
			t.Fatalf("externally moved copy in Archive = %+v, want unpinned", movedCopy)
		}
	})

	t.Run("pop3 local move and delete unpin without dialing server", func(t *testing.T) {
		t.Parallel()
		fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"pop.example.test"}})
		if err != nil {
			t.Fatalf("fakemail.Start: %v", err)
		}
		t.Cleanup(func() { _ = fake.Close() })
		box, err := fake.AddAccount("alice@example.test", "pop3-pw")
		if err != nil {
			t.Fatal(err)
		}
		box.DeliverPOP3Message(fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "POP3 pin me", Body: "Body",
		})
		f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "pop.example.test")))
		stream := openMailSSE(t, f, f.aliceCookie)
		acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
			"provider": "pop3", "name": "POP3", "email": "alice@example.test",
			"imap_host": "pop.example.test", "imap_port": 995, "imap_security": "tls",
			"imap_username": "alice@example.test", "imap_password": "pop3-pw",
		})
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
		folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
		inbox := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
		msgID := inbox["POP3 pin me"].ID

		logBefore := len(fake.POP3Log())
		actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "pin", "message_ids": []string{msgID}})
		if len(fake.POP3Log()) != logBefore {
			t.Fatalf("pin dialed POP3 server: %v", fake.POP3Log()[logBefore:])
		}
		if got := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)["POP3 pin me"]; !got.IsPinned {
			t.Fatalf("expected POP3 message to be pinned: %+v", got)
		}
		actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "archive", "message_ids": []string{msgID}})
		if got := subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID)["POP3 pin me"]; got.IsPinned || got.PinnedAt != "" {
			t.Fatalf("archived POP3 message still pinned: %+v", got)
		}
	})

	t.Run("same-folder UIDVALIDITY reset preserves pin", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Keep pin across reset")
		})
		before := a.local(t, "INBOX")["Keep pin across reset"]
		a.act(t, map[string]any{"action": "pin", "message_ids": []string{before.ID}})
		pinned := a.local(t, "INBOX")["Keep pin across reset"]
		if !pinned.IsPinned || pinned.PinnedAt == "" {
			t.Fatalf("expected pinned message before UIDVALIDITY reset, got %+v", pinned)
		}
		if err := a.server.ResetUIDValidity("INBOX"); err != nil {
			t.Fatalf("ResetUIDValidity: %v", err)
		}
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
		after := a.local(t, "INBOX")["Keep pin across reset"]
		if after.ID != before.ID || !after.IsPinned || after.PinnedAt != pinned.PinnedAt {
			t.Fatalf("after UIDVALIDITY reset = %+v, want same ID %s pinned at %q", after, before.ID, pinned.PinnedAt)
		}
	})
}

// TestMailPinMigrationUpgradeHTTP verifies upgrading a database created before
// the mail_pin migration preserves existing messages as unpinned and supports
// pinning and pinned-first sorting right after upgrade.
func TestMailPinMigrationUpgradeHTTP(t *testing.T) {
	t.Parallel()

	fake, server := seedFolderAccount(t, fakemail.Options{})
	deliverSubject(t, server, "INBOX", "Older message")
	deliverSubject(t, server, "INBOX", "Newer message")

	dir := t.TempDir()
	network := testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test"))
	before := testutil.NewTestInstance(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "mail_pin")), network)
	_, cookie := setupAdminHTTP(t, before, "pin-upgrade@example.test", "pin-upgrade", isolationPassword)
	fBefore := isolationFixture{ti: before, aliceCookie: cookie}
	stream := openMailSSE(t, fBefore, cookie)
	acct := createMailAccountHTTP(t, fBefore, cookie, map[string]any{
		"name": "Upgrade", "email": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "folders-pw",
	})
	triggerMailSyncAndWaitSSE(t, fBefore, stream, cookie, acct.ID, "succeeded")
	if err := before.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	after := testutil.NewTestInstance(t, testutil.WithDataDir(dir), network)
	fAfter := isolationFixture{ti: after, aliceCookie: cookie}
	folders := listMailFoldersHTTP(t, fAfter, cookie, acct.ID)
	msgs := listMailMessagesHTTP(t, fAfter, cookie, "folder_id="+folders["INBOX"].ID).Items
	if len(msgs) != 2 {
		t.Fatalf("after upgrade got %d messages, want 2", len(msgs))
	}
	for _, m := range msgs {
		if m.IsPinned || m.PinnedAt != "" {
			t.Fatalf("pre-upgrade message unexpectedly pinned: %+v", m)
		}
	}
	older := msgs[1]
	actOnMailHTTP(t, fAfter, cookie, map[string]any{"action": "pin", "message_ids": []string{older.ID}})
	reordered := listMailMessagesHTTP(t, fAfter, cookie, "folder_id="+folders["INBOX"].ID).Items
	if reordered[0].ID != older.ID || !reordered[0].IsPinned {
		t.Fatalf("after pinning older message got %+v, want %s first", reordered, older.ID)
	}
}
