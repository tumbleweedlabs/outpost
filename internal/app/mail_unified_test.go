package app_test

import (
	"fmt"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// TestMailUnifiedViewsHTTP syncs two Mail Accounts from a real IMAP server
// and reads them back through the unified views: All Inboxes, Flagged,
// Drafts, Sent and All Mail, as flat messages and as conversations. It pages
// across both accounts while new mail arrives, then leaves one account out
// of All Inboxes.
func TestMailUnifiedViewsHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	base := time.Date(2026, 11, 30, 8, 0, 0, 0, time.UTC)
	type imapAccount struct{ *fakemail.Account }
	newIMAP := func(user string) imapAccount {
		t.Helper()
		acct, err := fake.AddAccount(user, "unified-pw")
		if err != nil {
			t.Fatalf("AddAccount %s: %v", user, err)
		}
		for name, use := range map[string]imap.MailboxAttr{
			"Drafts": imap.MailboxAttrDrafts, "Sent": imap.MailboxAttrSent,
			"Trash": imap.MailboxAttrTrash, "Junk": imap.MailboxAttrJunk,
		} {
			if err := acct.CreateMailbox(name, use); err != nil {
				t.Fatalf("CreateMailbox %s: %v", name, err)
			}
		}
		return imapAccount{acct}
	}
	deliver := func(acct imapAccount, mailbox string, minutes int, subject string, flags ...imap.Flag) {
		t.Helper()
		if _, err := acct.DeliverMessage(mailbox, fakemail.SeedMessage{
			From: "sender@example.test", To: []string{acct.Username()}, Subject: subject, Body: subject + " body",
			Date:    base.Add(time.Duration(minutes) * time.Minute),
			Headers: map[string]string{"Message-ID": "<" + subject + "@example.test>"},
			Flags:   flags,
		}); err != nil {
			t.Fatalf("DeliverMessage %q: %v", subject, err)
		}
	}

	// Two accounts whose mail interleaves by time, so every unified list
	// alternates between them.
	work, home := newIMAP("work@example.test"), newIMAP("home@example.test")
	deliver(work, "INBOX", 0, "work-in-00")
	deliver(home, "INBOX", 10, "home-in-10")
	deliver(work, "INBOX", 20, "work-in-20", imap.FlagFlagged)
	deliver(home, "INBOX", 30, "home-in-30")
	deliver(work, "INBOX", 40, "work-in-40")
	deliver(home, "INBOX", 50, "home-in-50")
	deliver(work, "Drafts", 5, "work-draft-05", imap.FlagDraft)
	deliver(home, "Drafts", 15, "home-draft-15", imap.FlagDraft)
	deliver(work, "Sent", 25, "work-sent-25", imap.FlagSeen)
	deliver(home, "Sent", 55, "home-sent-55", imap.FlagSeen, imap.FlagFlagged)
	deliver(home, "Trash", 60, "home-trash-60", imap.FlagFlagged)
	deliver(work, "Junk", 70, "work-junk-70", imap.FlagFlagged)

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	connect := func(name string, acct imapAccount) mail.MailAccountResource {
		t.Helper()
		res := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
			"name": name, "email": acct.Username(),
			"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
			"imap_username": acct.Username(), "imap_password": "unified-pw",
		})
		if !res.IncludeInAllInboxes {
			t.Fatalf("new account %s has include_in_all_inboxes=false, want true", name)
		}
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, res.ID, "succeeded")
		return res
	}
	workAcct, homeAcct := connect("Work", work), connect("Home", home)
	accountOf := map[string]string{"work": workAcct.ID, "home": homeAcct.ID}

	// subjects lists a view's subjects, checking each row names the account
	// it came from.
	subjectsOf := func(view, query string) (flat, convs []string) {
		t.Helper()
		q := "view=" + view + "&limit=50" + query
		for _, m := range listMailMessagesHTTP(t, f, f.aliceCookie, q).Items {
			if want := accountOf[m.Subject[:4]]; m.AccountID != want {
				t.Fatalf("%s message %q has account %q, want %q", view, m.Subject, m.AccountID, want)
			}
			flat = append(flat, m.Subject)
		}
		for _, c := range listMailConversationsHTTP(t, f, f.aliceCookie, q).Items {
			if want := accountOf[c.Subject[:4]]; c.AccountID != want {
				t.Fatalf("%s conversation %q has account %q, want %q", view, c.Subject, c.AccountID, want)
			}
			convs = append(convs, c.Subject)
		}
		return flat, convs
	}
	expectView := func(view, query string, want ...string) {
		t.Helper()
		flat, convs := subjectsOf(view, query)
		if !slices.Equal(flat, want) {
			t.Fatalf("%s%s messages = %v, want %v", view, query, flat, want)
		}
		if !slices.Equal(convs, want) {
			t.Fatalf("%s%s conversations = %v, want %v", view, query, convs, want)
		}
	}

	inboxes := []string{"home-in-50", "work-in-40", "home-in-30", "work-in-20", "home-in-10", "work-in-00"}
	expectView(mail.ViewAllInboxes, "", inboxes...)
	expectView(mail.ViewDrafts, "", "home-draft-15", "work-draft-05")
	expectView(mail.ViewSent, "", "home-sent-55", "work-sent-25")
	// Flagged and All Mail leave out Trash and Spam.
	expectView(mail.ViewFlagged, "", "home-sent-55", "work-in-20")
	expectView(mail.ViewAllMail, "",
		"home-sent-55", "home-in-50", "work-in-40", "home-in-30", "work-sent-25",
		"work-in-20", "home-draft-15", "home-in-10", "work-draft-05", "work-in-00")
	// A view narrowed to one account lists only that account.
	expectView(mail.ViewSent, "&account_id="+workAcct.ID, "work-sent-25")

	// Page through All Inboxes two rows at a time. Mail arriving in both
	// accounts mid-scroll lands above the cursor, so the pages after it
	// neither repeat nor skip a row.
	pageAll := func(tag string, arrive [2]int, path func(query string) ([]string, *string, bool)) []string {
		t.Helper()
		var got []string
		cursor := ""
		for page := 0; ; page++ {
			subjects, next, more := path("view=all_inboxes&limit=2" + cursor)
			got = append(got, subjects...)
			if page == 0 {
				deliver(work, "INBOX", arrive[0], fmt.Sprintf("work-in-%d-%s", arrive[0], tag))
				deliver(home, "INBOX", arrive[1], fmt.Sprintf("home-in-%d-%s", arrive[1], tag))
				triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, workAcct.ID, "succeeded")
				triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, homeAcct.ID, "succeeded")
			}
			if !more {
				return got
			}
			if next == nil || page > 10 {
				t.Fatalf("page %d has has_more without a usable cursor", page)
			}
			cursor = "&cursor=" + *next
		}
	}
	// Page 1 ends at work-in-40: work-in-90-a lands above it, home-in-35-a below.
	flatPages := pageAll("a", [2]int{90, 35}, func(q string) ([]string, *string, bool) {
		p := listMailMessagesHTTP(t, f, f.aliceCookie, q)
		var s []string
		for _, m := range p.Items {
			s = append(s, m.Subject)
		}
		return s, p.NextCursor, p.HasMore
	})
	wantFlat := []string{"home-in-50", "work-in-40", "home-in-35-a", "home-in-30", "work-in-20", "home-in-10", "work-in-00"}
	if !slices.Equal(flatPages, wantFlat) {
		t.Fatalf("paged All Inboxes messages = %v, want %v", flatPages, wantFlat)
	}
	// Page 1 ends at home-in-50: work-in-95-b lands above it, home-in-45-b below.
	convPages := pageAll("b", [2]int{95, 45}, func(q string) ([]string, *string, bool) {
		p := listMailConversationsHTTP(t, f, f.aliceCookie, q)
		var s []string
		for _, c := range p.Items {
			s = append(s, c.Subject)
		}
		return s, p.NextCursor, p.HasMore
	})
	wantConvs := []string{"work-in-90-a", "home-in-50", "home-in-45-b", "work-in-40", "home-in-35-a",
		"home-in-30", "work-in-20", "home-in-10", "work-in-00"}
	if !slices.Equal(convPages, wantConvs) {
		t.Fatalf("paged All Inboxes conversations = %v, want %v", convPages, wantConvs)
	}

	// Leave Home out of All Inboxes. Its mail leaves All Inboxes and stays in
	// Flagged, Sent and All Mail, and in its own inbox.
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = homeAcct.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+homeAcct.ID,
		map[string]any{"include_in_all_inboxes": false}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if updated := decodeIsolation[mail.MailAccountResource](t, body); updated.IncludeInAllInboxes || updated.Name != "Home" {
		t.Fatalf("PATCH include_in_all_inboxes=false returned %+v", updated)
	}
	expectView(mail.ViewAllInboxes, "", "work-in-95-b", "work-in-90-a", "work-in-40", "work-in-20", "work-in-00")
	expectView(mail.ViewFlagged, "", "home-sent-55", "work-in-20")
	expectView(mail.ViewSent, "", "home-sent-55", "work-sent-25")
	if flat, _ := subjectsOf(mail.ViewAllMail, ""); !slices.Contains(flat, "home-in-50") {
		t.Fatalf("All Mail lost Home's mail after leaving All Inboxes: %v", flat)
	}
	expectView(mail.ViewAllInboxes, "&account_id="+homeAcct.ID,
		"home-in-50", "home-in-45-b", "home-in-35-a", "home-in-30", "home-in-10")
	if inbox := listMailFoldersHTTP(t, f, f.aliceCookie, homeAcct.ID)["INBOX"]; inbox.UnreadCount != 5 {
		t.Fatalf("Home's inbox folder unread count = %d after leaving All Inboxes, want 5", inbox.UnreadCount)
	}
}
