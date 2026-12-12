package mail

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

// threadFixture is a store with one Workspace and the Mail Accounts and
// folders a test adds, for exercising threading without an IMAP server.
type threadFixture struct {
	t     *testing.T
	svc   *Service
	store *db.Store
	ws    string
	uid   int64
	at    time.Time
}

func newThreadFixture(t *testing.T) *threadFixture {
	t.Helper()
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})
	clk := clock.NewFake(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC))
	svc, err := NewService(Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	f := &threadFixture{t: t, svc: svc, store: store, at: time.Date(2026, 11, 1, 9, 0, 0, 0, time.UTC)}
	f.ws = f.workspace()
	return f
}

func (f *threadFixture) exec(query string, args ...any) {
	f.t.Helper()
	if _, err := f.store.Writer().ExecContext(f.t.Context(), query, args...); err != nil {
		f.t.Fatalf("%s: %v", query, err)
	}
}

func (f *threadFixture) workspace() string {
	f.t.Helper()
	userID := id.MustNew(id.PrefixUser)
	ws := "wks_" + strings.TrimPrefix(userID, "usr_")
	name := strings.TrimPrefix(userID, "usr_")
	err := f.store.WriteTx(f.t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: name + "@example.test", Username: "u" + name, DisplayName: "U", StorageSlug: name,
			Status: "active", CreatedAt: "2026-11-01T00:00:00Z", UpdatedAt: "2026-11-01T00:00:00Z",
		}); err != nil {
			return err
		}
		_, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: ws, UserID: userID, CreatedAt: "2026-11-01T00:00:00Z"})
		return err
	})
	if err != nil {
		f.t.Fatal(err)
	}
	return ws
}

func (f *threadFixture) account(ws string) string {
	acct := id.MustNew(id.PrefixMailAccount)
	f.exec(`INSERT INTO mail_accounts (id, workspace_id, name, email, imap_host, imap_port, imap_security, imap_username, created_at, updated_at)
		VALUES (?, ?, 'A', 'a@example.test', 'imap.example.test', 993, 'tls', 'a', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`, acct, ws)
	return acct
}

func (f *threadFixture) folder(ws, acct, name, role string) string {
	folder := id.MustNew(id.PrefixMailFolder)
	f.exec(`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, role, detected_role, uidvalidity, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 1, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`, folder, ws, acct, name, name, role, role)
	return folder
}

type seedMsg struct {
	messageID, inReplyTo string
	references           []string
	subject              string
	read                 bool
}

// insert stores messages the way a sync batch does, one minute apart, and
// returns their msg_ IDs. It does not thread them.
func (f *threadFixture) insert(ws, acct, folder string, msgs ...seedMsg) []string {
	f.t.Helper()
	ids := make([]string, len(msgs))
	tx, err := f.store.Writer().BeginTx(f.t.Context(), nil)
	if err != nil {
		f.t.Fatalf("begin insert tx: %v", err)
	}
	stmt, err := tx.PrepareContext(f.t.Context(), `INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		message_id_header, in_reply_to, references_json, subject, from_name, from_address, received_at, is_read, created_at, updated_at)
		VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'Sam', 'sam@example.test', ?, ?, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`)
	if err != nil {
		_ = tx.Rollback()
		f.t.Fatalf("prepare insert: %v", err)
	}
	for i, m := range msgs {
		f.uid++
		f.at = f.at.Add(time.Minute)
		ids[i] = id.MustNew(id.PrefixMessage)
		refs, _ := json.Marshal(append([]string{}, m.references...))
		read := 0
		if m.read {
			read = 1
		}
		subject := m.subject
		if subject == "" {
			subject = m.messageID
		}
		if _, err := stmt.ExecContext(f.t.Context(),
			ids[i], ws, acct, folder, f.uid, m.messageID, m.inReplyTo, string(refs), subject, db.FormatTime(f.at), read,
		); err != nil {
			_ = stmt.Close()
			_ = tx.Rollback()
			f.t.Fatalf("insert message %d: %v", i, err)
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		f.t.Fatalf("commit insert tx: %v", err)
	}
	return ids
}

// sync stores messages and threads them as one sync batch.
func (f *threadFixture) sync(ws, acct, folder string, msgs ...seedMsg) []string {
	f.t.Helper()
	ids := f.insert(ws, acct, folder, msgs...)
	err := f.store.WriteTx(f.t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return f.svc.threadMessagesTx(ctx, q, ws, acct, ids)
	})
	if err != nil {
		f.t.Fatalf("threadMessagesTx: %v", err)
	}
	return ids
}

func (f *threadFixture) thread(msgID string) string {
	f.t.Helper()
	var th string
	if err := f.store.Reader().QueryRowContext(f.t.Context(), `SELECT thread_id FROM mail_messages WHERE id = ?`, msgID).Scan(&th); err != nil {
		f.t.Fatal(err)
	}
	if !id.IsValid(id.PrefixThread, th) {
		f.t.Fatalf("message %s has thread ID %q, want a thr_ ID", msgID, th)
	}
	return th
}

func (f *threadFixture) sameThread(ids ...string) string {
	f.t.Helper()
	want := f.thread(ids[0])
	for _, m := range ids[1:] {
		if got := f.thread(m); got != want {
			f.t.Fatalf("message %s is in %s, want %s", m, got, want)
		}
	}
	return want
}

func TestThreadingJoinsRepliesAcrossBatchesAndKeepsTheID(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")

	a := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<a@x>"})[0]
	first := f.thread(a)
	// C replies to B, which has not arrived yet.
	c := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<c@x>", inReplyTo: "<b@x>", references: []string{"<a@x>", "<b@x>"}})[0]
	if f.sameThread(a, c) != first {
		t.Fatal("the conversation changed its ID when a reply joined")
	}
	b := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<b@x>", inReplyTo: "<a@x>", references: []string{"<a@x>"}})[0]
	if f.sameThread(a, b, c) != first {
		t.Fatal("the conversation changed its ID when the missing parent arrived")
	}
	other := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<z@x>"})[0]
	if f.thread(other) == first {
		t.Fatal("an unrelated message joined the conversation")
	}
}

func TestThreadingLateParentMergesTwoConversations(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")

	// Two replies to a parent nobody has stored share one conversation.
	r := f.sync(f.ws, acct, inbox,
		seedMsg{messageID: "<r1@x>", inReplyTo: "<p@x>"},
		seedMsg{messageID: "<r2@x>", inReplyTo: "<p@x>"},
	)
	th := f.sameThread(r...)
	// A message that names two separate conversations joins them; the bigger
	// one keeps its ID.
	solo := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<s@x>"})[0]
	j := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<j@x>", references: []string{"<s@x>", "<p@x>"}})[0]
	if got := f.sameThread(r[0], r[1], solo, j); got != th {
		t.Fatalf("merged conversation is %s, want the bigger one's ID %s", got, th)
	}
}

func TestThreadingDuplicateCopiesAndSentReplies(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")
	all := f.folder(f.ws, acct, "[Gmail]/All Mail", "archive")
	sent := f.folder(f.ws, acct, "[Gmail]/Sent Mail", "sent")

	q := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<q@x>"})[0]
	qCopy := f.sync(f.ws, acct, all, seedMsg{messageID: "<q@x>"})[0]
	reply := f.sync(f.ws, acct, sent, seedMsg{messageID: "<me@x>", inReplyTo: "<q@x>", references: []string{"<q@x>"}})[0]
	replyCopy := f.sync(f.ws, acct, all, seedMsg{messageID: "<me@x>", inReplyTo: "<q@x>", references: []string{"<q@x>"}})[0]
	f.sameThread(q, qCopy, reply, replyCopy)
}

func TestThreadingStaysInsideOneMailAccount(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct1 := f.account(f.ws)
	acct2 := f.account(f.ws)
	inbox1 := f.folder(f.ws, acct1, "INBOX", "inbox")
	inbox2 := f.folder(f.ws, acct2, "INBOX", "inbox")
	otherWS := f.workspace()
	acct3 := f.account(otherWS)
	inbox3 := f.folder(otherWS, acct3, "INBOX", "inbox")

	m1 := f.sync(f.ws, acct1, inbox1, seedMsg{messageID: "<a@x>"})[0]
	m2 := f.sync(f.ws, acct2, inbox2, seedMsg{messageID: "<b@x>", inReplyTo: "<a@x>", references: []string{"<a@x>"}})[0]
	m3 := f.sync(otherWS, acct3, inbox3, seedMsg{messageID: "<a@x>"})[0]
	m4 := f.sync(otherWS, acct3, inbox3, seedMsg{messageID: "<c@x>", inReplyTo: "<a@x>"})[0]
	th1, th2, th3 := f.thread(m1), f.thread(m2), f.sameThread(m3, m4)
	if th1 == th2 || th1 == th3 || th2 == th3 {
		t.Fatalf("conversations crossed Mail Accounts or Workspaces: %s %s %s", th1, th2, th3)
	}
}

func TestThreadingBackfillGroupsMailSyncedBeforeConversations(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")
	ids := f.insert(f.ws, acct, inbox,
		seedMsg{messageID: "<a@x>"},
		seedMsg{messageID: "<b@x>", inReplyTo: "<a@x>", references: []string{"<a@x>"}},
		seedMsg{messageID: "<c@x>"},
	)
	// What the mail_conversations migration does to mail already stored.
	f.exec(`UPDATE mail_messages SET thread_id = 'thr_' || substr(id, 5) WHERE thread_id = ''`)
	f.exec(`INSERT INTO mail_thread_backfill (mail_account_id, workspace_id) VALUES (?, ?)`, acct, f.ws)
	provisionalA, provisionalC := f.thread(ids[0]), f.thread(ids[2])

	if err := f.svc.rethreadAccount(t.Context(), f.ws, acct); err != nil {
		t.Fatal(err)
	}
	if got := f.sameThread(ids[0], ids[1]); got != provisionalA {
		t.Fatalf("conversation is %s, want the oldest message's ID %s", got, provisionalA)
	}
	if f.thread(ids[2]) != provisionalC {
		t.Fatal("an unrelated message lost its ID")
	}
	var left int
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM mail_thread_backfill`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("backfill rows left = %d, %v", left, err)
	}
	// New mail after the backfill finds the stored message's references.
	d := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<d@x>", inReplyTo: "<b@x>"})[0]
	f.sameThread(ids[0], d)
	// A second run is a no-op.
	if err := f.svc.rethreadAccount(t.Context(), f.ws, acct); err != nil {
		t.Fatal(err)
	}
}

func TestThreadingHugeConversationOnlyGrows(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")
	msgs := make([]seedMsg, maxRethreadMessages+1)
	for i := range msgs {
		msgs[i] = seedMsg{messageID: fmt.Sprintf("<m%d@x>", i), inReplyTo: "<root@x>"}
	}
	ids := f.sync(f.ws, acct, inbox, msgs...)
	th := f.thread(ids[0])
	late := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<late@x>", inReplyTo: "<root@x>"})[0]
	if f.sameThread(ids[0], ids[len(ids)-1], late) != th {
		t.Fatal("the huge conversation changed its ID")
	}
}

func TestThreadingMergedConversationIDStillOpens(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")
	x := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<x@x>"})[0]
	y := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<y@x>", inReplyTo: "<p@x>"})[0]
	thrX, thrY := f.thread(x), f.thread(y)
	// p replies to x and is y's parent, so the two conversations merge and
	// the older one keeps its ID.
	p := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<p@x>", inReplyTo: "<x@x>"})[0]
	if f.sameThread(x, y, p) != thrX {
		t.Fatal("the merged conversation did not keep the oldest ID")
	}
	conv, err := f.svc.GetConversation(t.Context(), f.ws, thrY, false)
	if err != nil {
		t.Fatalf("old ID %s: %v", thrY, err)
	}
	if conv.ID != thrX || len(conv.Messages) != 3 {
		t.Fatalf("old ID opened %s with %d messages, want %s with 3", conv.ID, len(conv.Messages), thrX)
	}

	// A bigger conversation absorbs that one; both retired IDs open it.
	rs := f.sync(f.ws, acct, inbox,
		seedMsg{messageID: "<r@x>"},
		seedMsg{messageID: "<r2@x>", inReplyTo: "<r@x>"},
		seedMsg{messageID: "<r3@x>", inReplyTo: "<r@x>"},
		seedMsg{messageID: "<r4@x>", inReplyTo: "<r@x>"},
	)
	thrR := f.sameThread(rs...)
	l := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<l@x>", references: []string{"<x@x>", "<r@x>"}})[0]
	if f.sameThread(append(rs, x, y, p, l)...) != thrR {
		t.Fatal("the bigger conversation did not keep its ID")
	}
	for _, old := range []string{thrX, thrY} {
		conv, err := f.svc.GetConversation(t.Context(), f.ws, old, false)
		if err != nil || conv.ID != thrR || len(conv.Messages) != 8 {
			t.Fatalf("old ID %s opened %s with %d messages (%v), want %s with 8", old, conv.ID, len(conv.Messages), err, thrR)
		}
	}
	// Another Workspace cannot open it through the alias.
	if _, err := f.svc.GetConversation(t.Context(), f.workspace(), thrY, false); err != ErrConversationNotFound {
		t.Fatalf("other Workspace: err = %v, want not found", err)
	}
}

func TestThreadingRepliesJoinAConversationTooBigToRegroup(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")
	msgs := make([]seedMsg, maxRethreadMessages+1)
	for i := range msgs {
		msgs[i] = seedMsg{messageID: fmt.Sprintf("<c%d@x>", i)}
		if i > 0 {
			msgs[i].inReplyTo = fmt.Sprintf("<c%d@x>", i-1)
		}
	}
	ids := f.sync(f.ws, acct, inbox, msgs...)
	th := f.sameThread(ids[0], ids[len(ids)-1])
	// One batch: replies to two distant messages, and a reply to one of them.
	late := f.sync(f.ws, acct, inbox,
		seedMsg{messageID: "<early-reply@x>", inReplyTo: "<c5@x>"},
		seedMsg{messageID: "<late-reply@x>", inReplyTo: "<c1990@x>"},
		seedMsg{messageID: "<reply-reply@x>", inReplyTo: "<early-reply@x>"},
	)
	if f.sameThread(append(late, ids[0])...) != th {
		t.Fatal("replies left the huge conversation")
	}
	// Unrelated mail in the same state still starts its own conversation.
	other := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<alone@x>"})[0]
	if f.thread(other) == th {
		t.Fatal("unrelated mail joined the huge conversation")
	}
}

func TestConversationsFlaggedLeavesOutTrashOnlyMessages(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")
	trash := f.folder(f.ws, acct, "Trash", "trash")
	kept := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<kept@x>"})[0]
	binned := f.sync(f.ws, acct, trash, seedMsg{messageID: "<binned@x>"})[0]
	f.exec(`UPDATE mail_messages SET is_flagged = 1 WHERE id IN (?, ?)`, kept, binned)

	page, err := f.svc.ListConversations(t.Context(), f.ws, ListConversationsParams{View: "flagged"})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || page.Items[0].ID != f.thread(kept) {
		t.Fatalf("Flagged lists %+v, want only %s", page.Items, f.thread(kept))
	}
}

func TestConversationOrdersMessagesByTheCopyItShows(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")
	archive := f.folder(f.ws, acct, "Archive", "archive")
	a := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<a@x>"})[0]
	b := f.sync(f.ws, acct, inbox, seedMsg{messageID: "<b@x>", inReplyTo: "<a@x>"})[0]
	// A later copy of a in Archive: the reader still shows the Inbox copy.
	f.sync(f.ws, acct, archive, seedMsg{messageID: "<a@x>"})
	conv, err := f.svc.GetConversation(t.Context(), f.ws, f.sameThread(a, b), false)
	if err != nil {
		t.Fatal(err)
	}
	if len(conv.Messages) != 2 || conv.Messages[0].ID != b || conv.Messages[1].ID != a {
		t.Fatalf("reader order = %v, want [%s %s]", []string{conv.Messages[0].ID, conv.Messages[len(conv.Messages)-1].ID}, b, a)
	}
}

func TestThreadingBackfillJobRunsWithoutASync(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	mgr, err := jobs.NewManager(jobs.Options{Store: f.store})
	if err != nil {
		t.Fatal(err)
	}
	f.svc.jobs = mgr
	if err := f.svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	countJobs := func() int {
		var n int
		if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM jobs WHERE kind = ?`, KindThreadBackfill).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if err := f.svc.Start(t.Context()); err != nil || countJobs() != 0 {
		t.Fatalf("nothing to backfill: err %v, jobs %d", err, countJobs())
	}

	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")
	ids := f.insert(f.ws, acct, inbox,
		seedMsg{messageID: "<a@x>"},
		seedMsg{messageID: "<b@x>", inReplyTo: "<a@x>"},
	)
	f.exec(`UPDATE mail_messages SET thread_id = 'thr_' || substr(id, 5) WHERE thread_id = ''`)
	f.exec(`INSERT INTO mail_thread_backfill (mail_account_id, workspace_id) VALUES (?, ?)`, acct, f.ws)
	for range 2 { // queued once, however many times the Instance starts
		if err := f.svc.Start(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if n := countJobs(); n != 1 {
		t.Fatalf("backfill jobs queued = %d, want 1", n)
	}
	if err := f.svc.runThreadBackfillJob(t.Context(), jobs.RunContext{}); err != nil {
		t.Fatal(err)
	}
	f.sameThread(ids...)
	var left int
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM mail_thread_backfill`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("backfill rows left = %d, %v", left, err)
	}
}
