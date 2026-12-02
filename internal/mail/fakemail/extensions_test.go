package fakemail_test

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

// rawIMAP speaks IMAP as plain text, for extensions go-imap's client lacks.
type rawIMAP struct {
	t    *testing.T
	conn net.Conn
	r    *bufio.Reader
	n    int
}

func dialRaw(t *testing.T, addr, user, pass string) *rawIMAP {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	c := &rawIMAP{t: t, conn: conn, r: bufio.NewReader(conn)}
	if _, err := c.r.ReadString('\n'); err != nil {
		t.Fatalf("greeting: %v", err)
	}
	c.ok(fmt.Sprintf("LOGIN %q %q", user, pass))
	return c
}

// cmd sends one command and returns its untagged lines and tagged status line.
func (c *rawIMAP) cmd(line string) (untagged []string, status string) {
	c.t.Helper()
	c.n++
	tag := fmt.Sprintf("t%d", c.n)
	if _, err := fmt.Fprintf(c.conn, "%s %s\r\n", tag, line); err != nil {
		c.t.Fatalf("write %q: %v", line, err)
	}
	for {
		l, err := c.r.ReadString('\n')
		if err != nil {
			c.t.Fatalf("read reply to %q: %v", line, err)
		}
		l = strings.TrimRight(l, "\r\n")
		if strings.HasPrefix(l, tag+" ") {
			return untagged, strings.TrimPrefix(l, tag+" ")
		}
		untagged = append(untagged, l)
	}
}

func (c *rawIMAP) ok(line string) []string {
	c.t.Helper()
	untagged, status := c.cmd(line)
	if !strings.HasPrefix(status, "OK") {
		c.t.Fatalf("%q: %s", line, status)
	}
	return untagged
}

func matching(lines []string, substr string) []string {
	var out []string
	for _, l := range lines {
		if strings.Contains(l, substr) {
			out = append(out, l)
		}
	}
	return out
}

func startExtServer(t *testing.T, opts fakemail.Options) (*fakemail.Server, *fakemail.Account) {
	t.Helper()
	opts.EnablePlain = true
	srv, err := fakemail.Start(opts)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	acct, err := srv.AddAccount("carol@example.test", "pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	if err := acct.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatalf("CreateMailbox: %v", err)
	}
	return srv, acct
}

func deliver(t *testing.T, acct *fakemail.Account, mailbox, subject string) imap.UID {
	t.Helper()
	uid, err := acct.DeliverMessage(mailbox, fakemail.SeedMessage{Subject: subject, Body: subject})
	if err != nil {
		t.Fatalf("DeliverMessage: %v", err)
	}
	return uid
}

func capsOf(t *testing.T, c *rawIMAP) []string {
	t.Helper()
	lines := matching(c.ok("CAPABILITY"), "* CAPABILITY ")
	if len(lines) != 1 {
		t.Fatalf("CAPABILITY lines = %q", lines)
	}
	return strings.Fields(strings.TrimPrefix(lines[0], "* CAPABILITY "))
}

func TestFakeIMAPCondStoreWithGoIMAPClient(t *testing.T) {
	t.Parallel()
	srv, acct := startExtServer(t, fakemail.Options{})
	uid1 := deliver(t, acct, "INBOX", "one")
	deliver(t, acct, "INBOX", "two")

	conn, err := net.Dial("tcp", srv.PlainAddr())
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	client := imapclient.New(conn, nil)
	t.Cleanup(func() { _ = client.Close() })
	if err := client.Login("carol@example.test", "pw").Wait(); err != nil {
		t.Fatalf("Login: %v", err)
	}
	if !client.Caps().Has(imap.CapCondStore) || !client.Caps().Has(imap.CapQResync) {
		t.Fatalf("caps = %v, want CONDSTORE and QRESYNC", client.Caps())
	}
	sel, err := client.Select("INBOX", &imap.SelectOptions{CondStore: true}).Wait()
	if err != nil {
		t.Fatalf("Select: %v", err)
	}
	if sel.HighestModSeq == 0 {
		t.Fatal("SELECT (CONDSTORE) gave no HIGHESTMODSEQ")
	}
	before := sel.HighestModSeq

	unchanged, err := client.Fetch(allUIDs(), &imap.FetchOptions{UID: true, Flags: true, ModSeq: true, ChangedSince: before}).Collect()
	if err != nil {
		t.Fatalf("Fetch CHANGEDSINCE: %v", err)
	}
	if len(unchanged) != 0 {
		t.Fatalf("CHANGEDSINCE %d returned %d messages, want 0", before, len(unchanged))
	}

	if err := acct.SetFlags("INBOX", []imap.UID{uid1}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
		t.Fatalf("SetFlags: %v", err)
	}
	status, err := client.Status("INBOX", &imap.StatusOptions{HighestModSeq: true}).Wait()
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if status.HighestModSeq <= before {
		t.Fatalf("HIGHESTMODSEQ after a flag change = %d, want > %d", status.HighestModSeq, before)
	}
	changed, err := client.Fetch(allUIDs(), &imap.FetchOptions{UID: true, Flags: true, ModSeq: true, ChangedSince: before}).Collect()
	if err != nil {
		t.Fatalf("Fetch CHANGEDSINCE: %v", err)
	}
	if len(changed) != 1 || changed[0].UID != uid1 || changed[0].ModSeq <= before || !slices.Contains(changed[0].Flags, imap.FlagSeen) {
		t.Fatalf("CHANGEDSINCE returned %+v, want only uid %d with \\Seen and a newer MODSEQ", changed, uid1)
	}
}

func TestFakeIMAPQResyncReportsVanished(t *testing.T) {
	t.Parallel()
	srv, acct := startExtServer(t, fakemail.Options{})
	deliver(t, acct, "INBOX", "keep")
	gone := deliver(t, acct, "INBOX", "gone")

	c := dialRaw(t, srv.PlainAddr(), "carol@example.test", "pw")
	if enabled := matching(c.ok("ENABLE QRESYNC"), "* ENABLED"); len(enabled) != 1 || !strings.Contains(enabled[0], "QRESYNC") {
		t.Fatalf("ENABLE QRESYNC reply = %q", enabled)
	}
	var since uint64
	for _, l := range c.ok("SELECT INBOX (CONDSTORE)") {
		_, _ = fmt.Sscanf(l, "* OK [HIGHESTMODSEQ %d]", &since)
	}
	if since == 0 {
		t.Fatal("no HIGHESTMODSEQ on SELECT")
	}

	if err := acct.SetFlags("INBOX", []imap.UID{gone}, imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
		t.Fatalf("SetFlags: %v", err)
	}
	if err := acct.Expunge("INBOX", gone); err != nil {
		t.Fatalf("Expunge: %v", err)
	}
	// Like a real server, "*" is the highest UID still there, so the expunged
	// newest message is outside 1:* and only an explicit range reports it.
	want := fmt.Sprintf("* VANISHED (EARLIER) %d", gone)
	if lines := c.ok(fmt.Sprintf("UID FETCH 1:* (FLAGS) (CHANGEDSINCE %d VANISHED)", since)); slices.Contains(lines, want) {
		t.Fatalf("UID FETCH 1:* lines = %q, want no VANISHED for UID %d above *", lines, gone)
	}
	lines := c.ok(fmt.Sprintf("UID FETCH 1:%d (FLAGS) (CHANGEDSINCE %d VANISHED)", gone, since))
	if !slices.Contains(lines, want) {
		t.Fatalf("UID FETCH VANISHED lines = %q, want %q", lines, want)
	}
	if fetches := matching(lines, " FETCH (UID 1 "); len(fetches) != 0 {
		t.Fatalf("unchanged message came back: %q", fetches)
	}
}

func TestFakeIMAPListStatusAndSpecialUse(t *testing.T) {
	t.Parallel()
	srv, acct := startExtServer(t, fakemail.Options{})
	deliver(t, acct, "Sent", "sent one")

	c := dialRaw(t, srv.PlainAddr(), "carol@example.test", "pw")
	lines := c.ok(`LIST "" "*" RETURN (SPECIAL-USE STATUS (MESSAGES UIDVALIDITY HIGHESTMODSEQ))`)
	if got := matching(lines, `* LIST (\Sent) "/" "Sent"`); len(got) != 1 {
		t.Fatalf("LIST lines = %q, want Sent with \\Sent", lines)
	}
	status := matching(lines, `* STATUS "Sent" `)
	if len(status) != 1 || !strings.Contains(status[0], "MESSAGES 1") || !strings.Contains(status[0], "HIGHESTMODSEQ ") {
		t.Fatalf("STATUS lines = %q, want MESSAGES 1 and HIGHESTMODSEQ", lines)
	}
}

func TestFakeIMAPExtensionSwitches(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		opts    fakemail.Options
		absent  []string
		present []string
	}{
		{"all on", fakemail.Options{}, nil, []string{"CONDSTORE", "QRESYNC", "LIST-STATUS", "SPECIAL-USE"}},
		{"no QRESYNC", fakemail.Options{DisableQResync: true}, []string{"QRESYNC"}, []string{"CONDSTORE"}},
		{"no CONDSTORE", fakemail.Options{DisableCondStore: true}, []string{"CONDSTORE", "QRESYNC"}, []string{"LIST-STATUS"}},
		{"no LIST-STATUS", fakemail.Options{DisableListStatus: true}, []string{"LIST-STATUS", "IMAP4rev2"}, []string{"SPECIAL-USE"}},
		{"no SPECIAL-USE", fakemail.Options{DisableSpecialUse: true}, []string{"SPECIAL-USE"}, []string{"CONDSTORE"}},
		{"no MOVE", fakemail.Options{DisableMove: true}, []string{"MOVE", "IMAP4rev2"}, []string{"UIDPLUS"}},
		{"no UIDPLUS", fakemail.Options{DisableUIDPlus: true}, []string{"UIDPLUS", "IMAP4rev2"}, []string{"MOVE"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, _ := startExtServer(t, tc.opts)
			c := dialRaw(t, srv.PlainAddr(), "carol@example.test", "pw")
			caps := capsOf(t, c)
			for _, want := range tc.present {
				if !slices.Contains(caps, want) {
					t.Errorf("caps %q lack %s", caps, want)
				}
			}
			for _, unwanted := range tc.absent {
				if slices.Contains(caps, unwanted) {
					t.Errorf("caps %q still have %s", caps, unwanted)
				}
			}
			if tc.opts.DisableSpecialUse {
				if got := matching(c.ok(`LIST "" "*"`), `\Sent`); len(got) != 0 {
					t.Errorf("LIST still shows special use: %q", got)
				}
			}
			if tc.opts.DisableCondStore {
				for _, l := range c.ok("SELECT INBOX") {
					if strings.Contains(l, "HIGHESTMODSEQ") {
						t.Errorf("SELECT shows %q with CONDSTORE off", l)
					}
				}
			}
		})
	}
}

func TestFakeIMAPMoveAndUIDValidityReset(t *testing.T) {
	t.Parallel()
	srv, acct := startExtServer(t, fakemail.Options{})
	if err := acct.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatalf("CreateMailbox: %v", err)
	}
	uid := deliver(t, acct, "INBOX", "move me")
	if err := acct.SetFlags("INBOX", []imap.UID{uid}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
		t.Fatalf("SetFlags: %v", err)
	}
	moved, err := acct.Move("INBOX", "Archive", uid)
	if err != nil {
		t.Fatalf("Move: %v", err)
	}
	if flags, err := acct.MessageFlags("Archive", moved); err != nil || !slices.Contains(flags, imap.FlagFlagged) {
		t.Fatalf("moved flags = %v, %v; want \\Flagged", flags, err)
	}
	if _, err := acct.MessageFlags("INBOX", uid); err == nil {
		t.Fatal("message still in INBOX after Move")
	}

	conn, err := net.Dial("tcp", srv.PlainAddr())
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	client := imapclient.New(conn, nil)
	t.Cleanup(func() { _ = client.Close() })
	if err := client.Login("carol@example.test", "pw").Wait(); err != nil {
		t.Fatalf("Login: %v", err)
	}
	before, err := client.Status("Archive", &imap.StatusOptions{UIDValidity: true, NumMessages: true}).Wait()
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if err := acct.ResetUIDValidity("Archive"); err != nil {
		t.Fatalf("ResetUIDValidity: %v", err)
	}
	after, err := client.Status("Archive", &imap.StatusOptions{UIDValidity: true, NumMessages: true}).Wait()
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if after.UIDValidity == before.UIDValidity || *after.NumMessages != *before.NumMessages {
		t.Fatalf("after reset: uidvalidity %d -> %d, messages %d -> %d", before.UIDValidity, after.UIDValidity, *before.NumMessages, *after.NumMessages)
	}
	if flags, err := acct.MessageFlags("Archive", 1); err != nil || !slices.Contains(flags, imap.FlagFlagged) {
		t.Fatalf("flags after reset = %v, %v; want \\Flagged kept", flags, err)
	}
}

func TestFakeIMAPMoveAndUIDPlusSwitches(t *testing.T) {
	t.Parallel()
	srv, acct := startExtServer(t, fakemail.Options{DisableMove: true, DisableUIDPlus: true})
	if err := acct.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatalf("CreateMailbox: %v", err)
	}
	uid := deliver(t, acct, "INBOX", "copy me")
	c := dialRaw(t, srv.PlainAddr(), "carol@example.test", "pw")
	c.ok("SELECT INBOX")
	if _, status := c.cmd(fmt.Sprintf("UID MOVE %d Archive", uid)); !strings.HasPrefix(status, "BAD") {
		t.Errorf("UID MOVE = %q, want BAD", status)
	}
	untagged, status := c.cmd(fmt.Sprintf("UID COPY %d Archive", uid))
	if !strings.HasPrefix(status, "OK") || strings.Contains(status, "COPYUID") || len(matching(untagged, "COPYUID")) > 0 {
		t.Errorf("UID COPY = %q %q, want OK without COPYUID", untagged, status)
	}
	if _, status := c.cmd(fmt.Sprintf("UID EXPUNGE %d", uid)); !strings.HasPrefix(status, "BAD") {
		t.Errorf("UID EXPUNGE = %q, want BAD", status)
	}
}

func TestFakeIMAPConditionalStore(t *testing.T) {
	t.Parallel()
	srv, acct := startExtServer(t, fakemail.Options{})
	kept := deliver(t, acct, "INBOX", "kept")
	changed := deliver(t, acct, "INBOX", "changed")
	c := dialRaw(t, srv.PlainAddr(), "carol@example.test", "pw")
	var base string
	for _, l := range c.ok("SELECT INBOX (CONDSTORE)") {
		if _, after, ok := strings.Cut(l, "[HIGHESTMODSEQ "); ok {
			base, _, _ = strings.Cut(after, "]")
		}
	}
	if base == "" {
		t.Fatal("SELECT gave no HIGHESTMODSEQ")
	}
	// Another device flags one message after the client's snapshot.
	if err := acct.SetFlags("INBOX", []imap.UID{changed}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
		t.Fatalf("SetFlags: %v", err)
	}

	_, status := c.cmd(fmt.Sprintf("UID STORE %d (UNCHANGEDSINCE %s) +FLAGS.SILENT (\\Seen)", changed, base))
	if want := fmt.Sprintf("OK [MODIFIED %d]", changed); !strings.HasPrefix(status, want) {
		t.Fatalf("conditional STORE of a changed message = %q, want %q", status, want)
	}
	if flags, _ := acct.MessageFlags("INBOX", changed); slices.Contains(flags, imap.FlagSeen) {
		t.Fatalf("refused STORE still set \\Seen: %v", flags)
	}

	_, status = c.cmd(fmt.Sprintf("UID STORE %d,%d (UNCHANGEDSINCE %s) +FLAGS.SILENT (\\Seen)", kept, changed, base))
	if want := fmt.Sprintf("OK [MODIFIED %d]", changed); !strings.HasPrefix(status, want) {
		t.Fatalf("partly refused STORE = %q, want %q", status, want)
	}
	if flags, _ := acct.MessageFlags("INBOX", kept); !slices.Contains(flags, imap.FlagSeen) {
		t.Fatalf("unchanged message flags = %v, want \\Seen", flags)
	}
	if flags, _ := acct.MessageFlags("INBOX", changed); slices.Contains(flags, imap.FlagSeen) {
		t.Fatalf("changed message flags = %v, want no \\Seen", flags)
	}
}

func TestDisableUIDPlusAndDropAfterAppend(t *testing.T) {
	t.Parallel()
	srv, acct := startExtServer(t, fakemail.Options{DisableUIDPlus: true})
	if err := acct.CreateMailbox("Drafts", imap.MailboxAttrDrafts); err != nil {
		t.Fatalf("CreateMailbox Drafts: %v", err)
	}

	conn, err := net.Dial("tcp", srv.PlainAddr())
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	client := imapclient.New(conn, nil)
	t.Cleanup(func() { _ = client.Close() })
	if err := client.Login("carol@example.test", "pw").Wait(); err != nil {
		t.Fatalf("Login: %v", err)
	}
	if client.Caps().Has(imap.CapUIDPlus) || client.Caps().Has(imap.CapIMAP4rev2) {
		t.Fatalf("caps = %v, want UIDPLUS and IMAP4rev2 absent", client.Caps())
	}

	raw := []byte("From: carol@example.test\r\nSubject: Draft 1\r\nMessage-ID: <d1@example.test>\r\n\r\nHello\r\n")
	cmd := client.Append("Drafts", int64(len(raw)), &imap.AppendOptions{Flags: []imap.Flag{imap.FlagDraft}})
	if _, err := cmd.Write(raw); err != nil {
		t.Fatalf("append write: %v", err)
	}
	if err := cmd.Close(); err != nil {
		t.Fatalf("append close: %v", err)
	}
	data, err := cmd.Wait()
	if err != nil {
		t.Fatalf("append wait: %v", err)
	}
	if data.UID != 0 || data.UIDValidity != 0 {
		t.Fatalf("append returned UIDPLUS data %+v when UIDPLUS is disabled", data)
	}

	// UID EXPUNGE is refused when UIDPLUS is off; plain EXPUNGE works.
	if _, err := client.Select("Drafts", nil).Wait(); err != nil {
		t.Fatalf("Select Drafts: %v", err)
	}
	var set imap.UIDSet
	set.AddNum(1)
	if err := client.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
		t.Fatalf("Store Deleted: %v", err)
	}
	if err := client.UIDExpunge(set).Close(); err == nil {
		t.Fatal("UID EXPUNGE succeeded with DisableUIDPlus")
	}
	if err := client.Expunge().Close(); err != nil {
		t.Fatalf("plain EXPUNGE failed: %v", err)
	}
	if msgs, err := acct.Messages("Drafts"); err != nil || len(msgs) != 0 {
		t.Fatalf("Drafts after plain EXPUNGE = %d (%v), want 0", len(msgs), err)
	}

	// DropAfterAppend stores the draft on the server, then drops the connection.
	srv.DropAfterAppend("Drafts")
	cmd2 := client.Append("Drafts", int64(len(raw)), &imap.AppendOptions{Flags: []imap.Flag{imap.FlagDraft}})
	_, _ = cmd2.Write(raw)
	_ = cmd2.Close()
	if _, err := cmd2.Wait(); err == nil {
		t.Fatal("APPEND succeeded despite DropAfterAppend")
	}
	if msgs, err := acct.Messages("Drafts"); err != nil || len(msgs) != 1 {
		t.Fatalf("Drafts after DropAfterAppend = %d (%v), want 1 stored message", len(msgs), err)
	}
}

func allUIDs() imap.UIDSet {
	var set imap.UIDSet
	set.AddRange(1, 0)
	return set
}

// A server that searches US-ASCII only refuses CHARSET UTF-8 with
// BADCHARSET but still answers plain searches; the default server searches
// non-ASCII text.
func TestFakeIMAPSearchCharsets(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		opts      fakemail.Options
		wantUTF8  bool
		wantCaps  bool
		wantMatch int
	}{
		{"UTF-8 search", fakemail.Options{}, true, true, 1},
		{"US-ASCII only", fakemail.Options{DisableUTF8Search: true}, false, false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, acct := startExtServer(t, tc.opts)
			uid, err := acct.DeliverMessage("INBOX", fakemail.SeedMessage{Subject: "Café trail", Body: "Meet at the café"})
			if err != nil {
				t.Fatal(err)
			}
			deliver(t, acct, "INBOX", "Other")

			conn, err := net.Dial("tcp", srv.PlainAddr())
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			client := imapclient.New(conn, nil)
			t.Cleanup(func() { _ = client.Close() })
			if err := client.Login("carol@example.test", "pw").Wait(); err != nil {
				t.Fatalf("Login: %v", err)
			}
			if got := client.Caps().Has(imap.CapIMAP4rev2); got != tc.wantCaps {
				t.Fatalf("IMAP4rev2 advertised = %v, want %v", got, tc.wantCaps)
			}
			if _, err := client.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
				t.Fatalf("Examine: %v", err)
			}
			ascii, err := client.UIDSearch(&imap.SearchCriteria{Text: []string{"trail"}}, nil).Wait()
			if err != nil {
				t.Fatalf("ASCII search: %v", err)
			}
			if got := ascii.AllUIDs(); len(got) != 1 || got[0] != uid {
				t.Fatalf("ASCII search = %v, want [%d]", got, uid)
			}
			utf8, err := client.UIDSearch(&imap.SearchCriteria{Text: []string{"café"}}, nil).Wait()
			if !tc.wantUTF8 {
				var imapErr *imap.Error
				if !errors.As(err, &imapErr) || imapErr.Code != imap.ResponseCodeBadCharset {
					t.Fatalf("UTF-8 search err = %v, want NO [BADCHARSET]", err)
				}
				// The connection still works after the refusal.
				if _, err := client.UIDSearch(&imap.SearchCriteria{Text: []string{"trail"}}, nil).Wait(); err != nil {
					t.Fatalf("search after BADCHARSET: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("UTF-8 search: %v", err)
			}
			if got := utf8.AllUIDs(); len(got) != tc.wantMatch || got[0] != uid {
				t.Fatalf("UTF-8 search = %v, want [%d]", got, uid)
			}
		})
	}
}
