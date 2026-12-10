package mail

import (
	"context"
	"encoding/json"
	"net"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

func TestFilingPrefsDefaultParityWithSettings(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", t.TempDir(), true)
	if err != nil {
		t.Fatalf("LoadKeyRingWithAutoGenerate: %v", err)
	}
	cryptoSvc, err := crypto.NewService(f.store, ring, clock.NewFake(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)))
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	settingsSvc, err := settings.NewService(settings.Options{
		Store:  f.store,
		Crypto: cryptoSvc,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error {
			return nil
		},
	})
	if err != nil {
		t.Fatalf("settings.NewService: %v", err)
	}
	gotSettings, err := settingsSvc.Preferences(t.Context(), f.ws)
	if err != nil {
		t.Fatalf("settings.Preferences: %v", err)
	}
	gotMail := defaultFilingMarkReadPrefs()

	if gotMail.MailMarkReadOnTrash != gotSettings.MailMarkReadOnTrash {
		t.Errorf("default MailMarkReadOnTrash = %v, settings = %v", gotMail.MailMarkReadOnTrash, gotSettings.MailMarkReadOnTrash)
	}
	if gotMail.MailMarkReadOnArchive != gotSettings.MailMarkReadOnArchive {
		t.Errorf("default MailMarkReadOnArchive = %v, settings = %v", gotMail.MailMarkReadOnArchive, gotSettings.MailMarkReadOnArchive)
	}
	if gotMail.MailMarkReadOnMove != gotSettings.MailMarkReadOnMove {
		t.Errorf("default MailMarkReadOnMove = %v, settings = %v", gotMail.MailMarkReadOnMove, gotSettings.MailMarkReadOnMove)
	}
	if !gotMail.MailMarkReadOnTrash || !gotMail.MailMarkReadOnArchive || gotMail.MailMarkReadOnMove {
		t.Errorf("defaultFilingMarkReadPrefs() = %+v, want (trash=true, archive=true, move=false)", gotMail)
	}

	// Missing user_preferences row yields defaults.
	txPrefs, err := filingMarkReadPrefsTx(t.Context(), f.store.Queries(), f.ws)
	if err != nil {
		t.Fatalf("filingMarkReadPrefsTx (no row): %v", err)
	}
	if txPrefs != gotMail {
		t.Errorf("filingMarkReadPrefsTx (no row) = %+v, want %+v", txPrefs, gotMail)
	}

	// Partial JSON keeps unspecified defaults intact and applies explicit overrides.
	if err := f.store.WriteQueries().SavePreferences(t.Context(), sqlcgen.SavePreferencesParams{
		WorkspaceID: f.ws,
		Document:    `{"mail_mark_read_on_archive":false,"mail_mark_read_on_move":true}`,
		Revision:    1,
		UpdatedAt:   "2026-12-09T12:00:00Z",
	}); err != nil {
		t.Fatalf("SavePreferences: %v", err)
	}
	txPrefs, err = filingMarkReadPrefsTx(t.Context(), f.store.Queries(), f.ws)
	if err != nil {
		t.Fatalf("filingMarkReadPrefsTx (partial): %v", err)
	}
	wantPartial := filingMarkReadPrefs{MailMarkReadOnTrash: true, MailMarkReadOnArchive: false, MailMarkReadOnMove: true}
	if txPrefs != wantPartial {
		t.Errorf("filingMarkReadPrefsTx (partial) = %+v, want %+v", txPrefs, wantPartial)
	}
}

func TestTriageFilingFlagChangesMatrix(t *testing.T) {
	t.Parallel()

	allFalse := filingMarkReadPrefs{MailMarkReadOnTrash: false, MailMarkReadOnArchive: false, MailMarkReadOnMove: false}
	allTrue := filingMarkReadPrefs{MailMarkReadOnTrash: true, MailMarkReadOnArchive: true, MailMarkReadOnMove: true}
	defaults := defaultFilingMarkReadPrefs()

	tests := []struct {
		name          string
		action        string
		destRole      string
		prefs         filingMarkReadPrefs
		wantMarkRead  bool
		wantClearFlag bool
	}{
		// Spam always marks read and clears flag regardless of prefs.
		{"ActionSpam with allFalse", ActionSpam, RoleSpam, allFalse, true, true},
		{"ActionMove to RoleSpam with allFalse", ActionMove, RoleSpam, allFalse, true, true},
		// Trash respects MailMarkReadOnTrash and always clears flag.
		{"ActionTrash with defaults", ActionTrash, RoleTrash, defaults, true, true},
		{"ActionTrash with allFalse", ActionTrash, RoleTrash, allFalse, false, true},
		{"ActionMove to RoleTrash with defaults", ActionMove, RoleTrash, defaults, true, true},
		{"ActionMove to RoleTrash with allFalse", ActionMove, RoleTrash, allFalse, false, true},
		// Archive respects MailMarkReadOnArchive and preserves flag.
		{"ActionArchive with defaults", ActionArchive, RoleArchive, defaults, true, false},
		{"ActionArchive with allFalse", ActionArchive, RoleArchive, allFalse, false, false},
		{"ActionMove to RoleArchive with defaults", ActionMove, RoleArchive, defaults, true, false},
		{"ActionMove to RoleArchive with allFalse", ActionMove, RoleArchive, allFalse, false, false},
		// Move to custom/non-special folder respects MailMarkReadOnMove and preserves flag.
		{"ActionMove to custom with defaults", ActionMove, "", defaults, false, false},
		{"ActionMove to custom with allTrue", ActionMove, "", allTrue, true, false},
		{"ActionMove to Sent with defaults", ActionMove, RoleSent, defaults, false, false},
		{"ActionMove to Sent with allTrue", ActionMove, RoleSent, allTrue, true, false},
		// NotSpam, Snooze, Unsnooze, and Move to Inbox never mark read or clear flag.
		{"ActionNotSpam with allTrue", ActionNotSpam, RoleInbox, allTrue, false, false},
		{"actionSnooze with allTrue", actionSnooze, RoleSnoozed, allTrue, false, false},
		{"actionUnsnooze with allTrue", actionUnsnooze, RoleInbox, allTrue, false, false},
		{"ActionMove to RoleInbox with allTrue", ActionMove, RoleInbox, allTrue, false, false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotRead, gotClear := filingFlagChanges(tc.action, tc.destRole, tc.prefs)
			if gotRead != tc.wantMarkRead || gotClear != tc.wantClearFlag {
				t.Errorf("filingFlagChanges(%q, %q, %+v) = (markRead=%v, clearFlag=%v), want (%v, %v)",
					tc.action, tc.destRole, tc.prefs, gotRead, gotClear, tc.wantMarkRead, tc.wantClearFlag)
			}
		})
	}
}

func TestTriageActOnMessagesRespectsFilingPrefs(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	var userID string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	acctID := f.account(f.ws)
	inboxID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	trashID := f.folder(f.ws, acctID, "Trash", RoleTrash)
	archiveID := f.folder(f.ws, acctID, "Archive", RoleArchive)
	spamID := f.folder(f.ws, acctID, "Junk", RoleSpam)
	customID := f.folder(f.ws, acctID, "Projects", "")

	savePrefs := func(doc string, rev int64) {
		t.Helper()
		if err := f.store.WriteQueries().SavePreferences(t.Context(), sqlcgen.SavePreferencesParams{
			WorkspaceID: f.ws,
			Document:    doc,
			Revision:    rev,
			UpdatedAt:   "2026-12-09T12:00:00Z",
		}); err != nil {
			t.Fatalf("SavePreferences: %v", err)
		}
	}

	seedUnreadFlagged := func(folderID, subject string) string {
		t.Helper()
		mid := f.insert(f.ws, acctID, folderID, seedMsg{subject: subject})[0]
		f.exec(`UPDATE mail_messages SET is_read = 0, is_flagged = 1, flags_json = '["\\Flagged"]' WHERE id = ?`, mid)
		return mid
	}

	getMsg := func(mid string) sqlcgen.MailMessage {
		t.Helper()
		row, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: mid})
		if err != nil {
			t.Fatalf("GetMailMessage(%s): %v", mid, err)
		}
		return row
	}

	// Default prefs: Trash=true, Archive=true, Move=false.
	mArch := seedUnreadFlagged(inboxID, "Default Archive")
	mTrash := seedUnreadFlagged(inboxID, "Default Trash")
	mMove := seedUnreadFlagged(inboxID, "Default Move")

	resArch, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionArchive, MessageIDs: []string{mArch}, FolderID: inboxID,
	})
	if err != nil {
		t.Fatalf("Archive default: %v", err)
	}
	if len(resArch.Moved) != 1 || !resArch.Moved[0].WasUnread || !resArch.Moved[0].WasFlagged {
		t.Fatalf("Archive default moved = %+v, want WasUnread=true WasFlagged=true", resArch.Moved)
	}
	if got := getMsg(mArch); got.FolderID != archiveID || got.IsRead != 1 || got.IsFlagged != 1 {
		t.Fatalf("Default Archive row = (folder=%s read=%d flagged=%d), want Archive/1/1", got.FolderID, got.IsRead, got.IsFlagged)
	}

	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionTrash, MessageIDs: []string{mTrash}, FolderID: inboxID,
	}); err != nil {
		t.Fatalf("Trash default: %v", err)
	}
	if got := getMsg(mTrash); got.FolderID != trashID || got.IsRead != 1 || got.IsFlagged != 0 {
		t.Fatalf("Default Trash row = (folder=%s read=%d flagged=%d), want Trash/1/0", got.FolderID, got.IsRead, got.IsFlagged)
	}

	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{mMove}, FolderID: inboxID, DestinationFolderID: customID,
	}); err != nil {
		t.Fatalf("Move default: %v", err)
	}
	if got := getMsg(mMove); got.FolderID != customID || got.IsRead != 0 || got.IsFlagged != 1 {
		t.Fatalf("Default Move row = (folder=%s read=%d flagged=%d), want Projects/0/1", got.FolderID, got.IsRead, got.IsFlagged)
	}

	// Inverted prefs: Trash=false, Archive=false, Move=true.
	savePrefs(`{"mail_mark_read_on_trash":false,"mail_mark_read_on_archive":false,"mail_mark_read_on_move":true}`, 1)

	mArch2 := seedUnreadFlagged(inboxID, "Keep Unread Archive")
	mTrash2 := seedUnreadFlagged(inboxID, "Keep Unread Trash")
	mMove2 := seedUnreadFlagged(inboxID, "Mark Read Move")
	mSpam := seedUnreadFlagged(inboxID, "Always Read Spam")
	mToInbox := seedUnreadFlagged(customID, "Move To Inbox")

	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionArchive, MessageIDs: []string{mArch2}, FolderID: inboxID,
	}); err != nil {
		t.Fatalf("Archive keep-unread: %v", err)
	}
	if got := getMsg(mArch2); got.FolderID != archiveID || got.IsRead != 0 || got.IsFlagged != 1 {
		t.Fatalf("Archive keep-unread row = (folder=%s read=%d flagged=%d), want Archive/0/1", got.FolderID, got.IsRead, got.IsFlagged)
	}

	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionTrash, MessageIDs: []string{mTrash2}, FolderID: inboxID,
	}); err != nil {
		t.Fatalf("Trash keep-unread: %v", err)
	}
	if got := getMsg(mTrash2); got.FolderID != trashID || got.IsRead != 0 || got.IsFlagged != 0 {
		t.Fatalf("Trash keep-unread row = (folder=%s read=%d flagged=%d), want Trash/0/0", got.FolderID, got.IsRead, got.IsFlagged)
	}

	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{mMove2}, FolderID: inboxID, DestinationFolderID: customID,
	}); err != nil {
		t.Fatalf("Move mark-read: %v", err)
	}
	if got := getMsg(mMove2); got.FolderID != customID || got.IsRead != 1 || got.IsFlagged != 1 {
		t.Fatalf("Move mark-read row = (folder=%s read=%d flagged=%d), want Projects/1/1", got.FolderID, got.IsRead, got.IsFlagged)
	}

	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionSpam, MessageIDs: []string{mSpam}, FolderID: inboxID,
	}); err != nil {
		t.Fatalf("Spam: %v", err)
	}
	if got := getMsg(mSpam); got.FolderID != spamID || got.IsRead != 1 || got.IsFlagged != 0 {
		t.Fatalf("Spam row = (folder=%s read=%d flagged=%d), want Junk/1/0", got.FolderID, got.IsRead, got.IsFlagged)
	}

	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{mToInbox}, FolderID: customID, DestinationFolderID: inboxID,
	}); err != nil {
		t.Fatalf("Move to Inbox: %v", err)
	}
	if got := getMsg(mToInbox); got.FolderID != inboxID || got.IsRead != 0 || got.IsFlagged != 1 {
		t.Fatalf("Move to Inbox row = (folder=%s read=%d flagged=%d), want INBOX/0/1", got.FolderID, got.IsRead, got.IsFlagged)
	}
}

type moveJobTestEnv struct {
	fake       *fakemail.Server
	serverAcct *fakemail.Account
	f          *threadFixture
	acctID     string
	inboxID    string
	archiveID  string
	trashID    string
	vInbox     int64
	mInbox     int64
}

func newMoveJobTestEnv(t *testing.T, opts fakemail.Options) *moveJobTestEnv {
	t.Helper()
	opts.DisableIdle = true
	fake, err := fakemail.Start(opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	serverAcct, err := fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatal(err)
	}
	if err := serverAcct.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatal(err)
	}
	if err := serverAcct.CreateMailbox("Trash", imap.MailboxAttrTrash); err != nil {
		t.Fatal(err)
	}

	f := newThreadFixture(t)
	host, portStr, err := net.SplitHostPort(fake.PlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatal(err)
	}
	ring, err := crypto.LoadKeyRing("", "", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	crypt, err := crypto.NewService(f.store, ring, f.svc.clock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(crypt.Close)
	f.svc.crypto = crypt

	var userID string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatal(err)
	}
	acctID := f.account(f.ws)
	cipher, err := f.svc.SealAccountCredentials(t.Context(), userID, acctID, AccountCredentials{IMAPPassword: "secret"})
	if err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE mail_accounts SET imap_host = ?, imap_port = ?, imap_security = ?, imap_username = ?, credential_cipher = ?, state = 'ready' WHERE id = ?`,
		host, port, SecurityLocalBridge, "alice@example.test", cipher, acctID)

	inboxID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	archiveID := f.folder(f.ws, acctID, "Archive", RoleArchive)
	trashID := f.folder(f.ws, acctID, "Trash", RoleTrash)

	return &moveJobTestEnv{
		fake:       fake,
		serverAcct: serverAcct,
		f:          f,
		acctID:     acctID,
		inboxID:    inboxID,
		archiveID:  archiveID,
		trashID:    trashID,
	}
}

func (e *moveJobTestEnv) selectInboxState(t *testing.T) (uidValidity int64, highestModSeq int64) {
	t.Helper()
	c, err := imapclient.DialInsecure(e.fake.PlainAddr(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if err := c.Login("alice@example.test", "secret").Wait(); err != nil {
		t.Fatal(err)
	}
	var opts *imap.SelectOptions
	if c.Caps().Has(imap.CapCondStore) {
		opts = &imap.SelectOptions{CondStore: true}
	}
	sel, err := c.Select("INBOX", opts).Wait()
	if err != nil {
		t.Fatal(err)
	}
	return int64(sel.UIDValidity), int64(sel.HighestModSeq)
}

func (e *moveJobTestEnv) mailboxFlags(t *testing.T, mailbox string) [][]imap.Flag {
	t.Helper()
	msgs, err := e.serverAcct.Messages(mailbox)
	if err != nil {
		t.Fatalf("Messages(%s): %v", mailbox, err)
	}
	out := make([][]imap.Flag, 0, len(msgs))
	for _, m := range msgs {
		fl := slices.Clone(m.Flags)
		slices.Sort(fl)
		out = append(out, fl)
	}
	return out
}

func TestMoveJobEmptyMessageIDPreMoveSeenFallback(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name string
		opts fakemail.Options
	}{
		{name: "without UIDPLUS (with MOVE)", opts: fakemail.Options{DisableUIDPlus: true}},
		{name: "without UIDPLUS or MOVE (COPY+EXPUNGE)", opts: fakemail.Options{DisableUIDPlus: true, DisableMove: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := newMoveJobTestEnv(t, tc.opts)

			// Deliver two empty-Message-ID messages: one for Archive (Seen, keep Flagged),
			// one for Trash (Seen + Unflag).
			uidArch, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
				From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
				Subject: "No ID archive", Body: "Body A",
				Flags: []imap.Flag{imap.FlagFlagged},
			})
			if err != nil {
				t.Fatal(err)
			}
			uidTrash, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
				From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
				Subject: "No ID trash", Body: "Body T",
				Flags: []imap.Flag{imap.FlagFlagged},
			})
			if err != nil {
				t.Fatal(err)
			}
			v1, m0 := env.selectInboxState(t)

			// Archive item: Seen=true, Unflag=false.
			msgArch := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "No ID archive"})[0]
			env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -1, message_id_header = '', folder_id = ?, is_read = 1, is_flagged = 1, pre_move_modseq = ? WHERE id = ?`,
				env.archiveID, m0, msgArch)

			err = env.f.svc.moveMessages(t.Context(), jobs.RunContext{Job: jobs.Job{WorkspaceID: env.f.ws}}, moveJobPayload{
				AccountID: env.acctID, SourceFolderID: env.inboxID, UIDValidity: v1, DestFolderID: env.archiveID,
				Items: []moveJobItem{{
					MessageID: msgArch, UID: int64(uidArch), MessageIDHeader: "", PlaceholderUID: -1,
					Seen: true, WasUnread: true, Unflag: false, WasFlagged: true,
				}},
			})
			if err != nil {
				t.Fatalf("moveMessages archive: %v", err)
			}
			gotArch := env.mailboxFlags(t, "Archive")
			if len(gotArch) != 1 || !slices.Equal(gotArch[0], []imap.Flag{imap.FlagFlagged, imap.FlagSeen}) {
				t.Fatalf("Archive flags = %v, want [[\\Flagged \\Seen]]", gotArch)
			}

			// Trash item: Seen=true, Unflag=true.
			msgTrash := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "No ID trash"})[0]
			env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -1, message_id_header = '', folder_id = ?, is_read = 1, is_flagged = 0, pre_move_modseq = ? WHERE id = ?`,
				env.trashID, m0, msgTrash)

			err = env.f.svc.moveMessages(t.Context(), jobs.RunContext{Job: jobs.Job{WorkspaceID: env.f.ws}}, moveJobPayload{
				AccountID: env.acctID, SourceFolderID: env.inboxID, UIDValidity: v1, DestFolderID: env.trashID,
				Items: []moveJobItem{{
					MessageID: msgTrash, UID: int64(uidTrash), MessageIDHeader: "", PlaceholderUID: -1,
					Seen: true, WasUnread: true, Unflag: true, WasFlagged: true,
				}},
			})
			if err != nil {
				t.Fatalf("moveMessages trash: %v", err)
			}
			gotTrash := env.mailboxFlags(t, "Trash")
			if len(gotTrash) != 1 || !slices.Equal(gotTrash[0], []imap.Flag{imap.FlagSeen}) {
				t.Fatalf("Trash flags = %v, want [[\\Seen]]", gotTrash)
			}
		})
	}

	t.Run("UIDPLUS server with empty Message-ID does not mutate source before MOVE", func(t *testing.T) {
		t.Parallel()
		env := newMoveJobTestEnv(t, fakemail.Options{})
		uid, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "Empty ID UIDPLUS", Body: "Body",
		})
		if err != nil {
			t.Fatal(err)
		}
		v1, m0 := env.selectInboxState(t)

		var mu sync.Mutex
		var cmds []string
		env.fake.SetBeforeCommand(func(cmd, _, _ string) {
			mu.Lock()
			cmds = append(cmds, cmd)
			mu.Unlock()
		})

		msgID := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "Empty ID UIDPLUS"})[0]
		env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -1, message_id_header = '', folder_id = ?, is_read = 1, pre_move_modseq = ? WHERE id = ?`,
			env.archiveID, m0, msgID)

		err = env.f.svc.moveMessages(t.Context(), jobs.RunContext{Job: jobs.Job{WorkspaceID: env.f.ws}}, moveJobPayload{
			AccountID: env.acctID, SourceFolderID: env.inboxID, UIDValidity: v1, DestFolderID: env.archiveID,
			Items: []moveJobItem{{
				MessageID: msgID, UID: int64(uid), MessageIDHeader: "", PlaceholderUID: -1,
				Seen: true, WasUnread: true,
			}},
		})
		if err != nil {
			t.Fatalf("moveMessages: %v", err)
		}
		env.fake.SetBeforeCommand(nil)

		mu.Lock()
		moveIdx := slices.Index(cmds, "MOVE")
		storeBeforeMove := moveIdx >= 0 && slices.Contains(cmds[:moveIdx], "STORE")
		mu.Unlock()
		if moveIdx < 0 {
			t.Fatalf("expected MOVE command in %v", cmds)
		}
		if storeBeforeMove {
			t.Fatalf("unexpected source STORE before MOVE on UIDPLUS server: %v", cmds)
		}
		gotArch := env.mailboxFlags(t, "Archive")
		if len(gotArch) != 1 || !slices.Equal(gotArch[0], []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("Archive flags = %v, want [[\\Seen]]", gotArch)
		}
	})

	t.Run("normal message with Message-ID without UIDPLUS does not mutate source before MOVE", func(t *testing.T) {
		t.Parallel()
		env := newMoveJobTestEnv(t, fakemail.Options{DisableUIDPlus: true})
		uid, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "Has ID", Body: "Body",
			Headers: map[string]string{"Message-ID": "<has-id@studio.example>"},
		})
		if err != nil {
			t.Fatal(err)
		}
		v1, m0 := env.selectInboxState(t)

		var mu sync.Mutex
		var cmds []string
		env.fake.SetBeforeCommand(func(cmd, _, _ string) {
			mu.Lock()
			cmds = append(cmds, cmd)
			mu.Unlock()
		})

		msgID := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "Has ID"})[0]
		env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -1, message_id_header = '<has-id@studio.example>', folder_id = ?, is_read = 1, pre_move_modseq = ? WHERE id = ?`,
			env.archiveID, m0, msgID)

		err = env.f.svc.moveMessages(t.Context(), jobs.RunContext{Job: jobs.Job{WorkspaceID: env.f.ws}}, moveJobPayload{
			AccountID: env.acctID, SourceFolderID: env.inboxID, UIDValidity: v1, DestFolderID: env.archiveID,
			Items: []moveJobItem{{
				MessageID: msgID, UID: int64(uid), MessageIDHeader: "<has-id@studio.example>", PlaceholderUID: -1,
				Seen: true, WasUnread: true,
			}},
		})
		if err != nil {
			t.Fatalf("moveMessages: %v", err)
		}
		env.fake.SetBeforeCommand(nil)

		mu.Lock()
		moveIdx := slices.Index(cmds, "MOVE")
		storeBeforeMove := moveIdx >= 0 && slices.Contains(cmds[:moveIdx], "STORE")
		mu.Unlock()
		if moveIdx < 0 {
			t.Fatalf("expected MOVE command in %v", cmds)
		}
		if storeBeforeMove {
			t.Fatalf("unexpected source STORE before MOVE for message with Message-ID: %v", cmds)
		}
		gotArch := env.mailboxFlags(t, "Archive")
		if len(gotArch) != 1 || !slices.Equal(gotArch[0], []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("Archive flags = %v, want [[\\Seen]]", gotArch)
		}
	})

	t.Run("empty Message-ID pre-move STORE updates preMoveModSeq cleanly without false conflict", func(t *testing.T) {
		t.Parallel()
		env := newMoveJobTestEnv(t, fakemail.Options{DisableUIDPlus: true})
		uidClean, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "Empty ID clean", Body: "Clean",
		})
		if err != nil {
			t.Fatal(err)
		}
		uidExternal, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "Empty ID external", Body: "External",
		})
		if err != nil {
			t.Fatal(err)
		}
		v1, m0 := env.selectInboxState(t)

		// Another client touches uidExternal (toggles \Flagged) after Outpost's known m0.
		if err := env.serverAcct.SetFlags("INBOX", []imap.UID{uidExternal}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}

		msgClean := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "Empty ID clean"})[0]
		env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -1, message_id_header = '', folder_id = ?, is_read = 1, pre_move_modseq = ?, modseq = 0 WHERE id = ?`,
			env.archiveID, m0, msgClean)

		msgExternal := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "Empty ID external"})[0]
		env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -2, message_id_header = '', folder_id = ?, is_read = 1, pre_move_modseq = ?, modseq = 0 WHERE id = ?`,
			env.archiveID, m0, msgExternal)

		// First run with missing destination so MOVE fails after pre-flag + fetchModSeqs,
		// letting us inspect persisted progress and verify retry recovery if PreFlagAfterModSeq
		// was lost before saving.
		env.f.exec(`UPDATE mail_folders SET imap_name = 'MissingArchive' WHERE id = ?`, env.archiveID)

		payload := moveJobPayload{
			AccountID: env.acctID, SourceFolderID: env.inboxID, UIDValidity: v1, DestFolderID: env.archiveID,
			Items: []moveJobItem{
				{MessageID: msgClean, UID: int64(uidClean), MessageIDHeader: "", PlaceholderUID: -1, Seen: true, WasUnread: true},
				{MessageID: msgExternal, UID: int64(uidExternal), MessageIDHeader: "", PlaceholderUID: -2, Seen: true, WasUnread: true},
			},
		}

		var savedProgress json.RawMessage
		if err := env.f.svc.moveMessages(t.Context(), jobs.RunContext{
			Job: jobs.Job{WorkspaceID: env.f.ws, Attempts: 1, MaxAttempts: moveJobMaxAttempts + triageSpareAttempts},
			UpdateProgress: func(_ context.Context, raw json.RawMessage) error {
				savedProgress = slices.Clone(raw)
				return nil
			},
		}, payload); err == nil {
			t.Fatal("expected error for MissingArchive")
		}

		var prog moveJobProgress
		if err := json.Unmarshal(savedProgress, &prog); err != nil {
			t.Fatalf("unmarshal progress: %v", err)
		}
		if prog.PreMoveModSeq[msgClean] <= uint64(m0) {
			t.Fatalf("PreMoveModSeq[clean] = %d, want > %d (post-STORE MODSEQ)", prog.PreMoveModSeq[msgClean], m0)
		}
		if prog.PreFlagBeforeModSeq[msgClean] > uint64(m0) || prog.PreFlagAfterModSeq[msgClean] != prog.PreMoveModSeq[msgClean] {
			t.Fatalf("clean progress modseqs = (before=%d after=%d preMove=%d), want before<=%d and after==preMove",
				prog.PreFlagBeforeModSeq[msgClean], prog.PreFlagAfterModSeq[msgClean], prog.PreMoveModSeq[msgClean], m0)
		}
		if prog.PreFlagBeforeModSeq[msgExternal] <= uint64(m0) {
			t.Fatalf("external beforeModSeq = %d, want > %d", prog.PreFlagBeforeModSeq[msgExternal], m0)
		}

		// Simulate a retry where Attempt 1 crashed after saving PreFlaggedSeen +
		// PreFlagBeforeModSeq but before saving PreFlagAfterModSeq: Attempt 2 must
		// backfill PreFlagAfterModSeq from fetchModSeqs cleanly.
		prog.PreFlagAfterModSeq = nil
		prog.PreMoveModSeq = nil
		partialProgress, err := json.Marshal(prog)
		if err != nil {
			t.Fatal(err)
		}
		var retriedProgress json.RawMessage
		if err := env.f.svc.moveMessages(t.Context(), jobs.RunContext{
			Job: jobs.Job{WorkspaceID: env.f.ws, Progress: partialProgress, Attempts: 2, MaxAttempts: moveJobMaxAttempts + triageSpareAttempts},
			UpdateProgress: func(_ context.Context, raw json.RawMessage) error {
				retriedProgress = slices.Clone(raw)
				return nil
			},
		}, payload); err == nil {
			t.Fatal("expected error for MissingArchive on retry")
		}
		var prog2 moveJobProgress
		if err := json.Unmarshal(retriedProgress, &prog2); err != nil {
			t.Fatalf("unmarshal retried progress: %v", err)
		}
		if prog2.PreFlagAfterModSeq[msgClean] == 0 || prog2.PreFlagAfterModSeq[msgClean] != prog2.PreMoveModSeq[msgClean] {
			t.Fatalf("retry did not backfill PreFlagAfterModSeq: %+v", prog2)
		}

		// Verify settleMoveWithMeta + moveHistoryModified using the recorded metadata.
		mapped := map[string]destLoc{
			msgClean:    {uidValidity: 99, uid: 1, modSeq: 50},
			msgExternal: {uidValidity: 99, uid: 2, modSeq: 51},
		}
		meta := &moveFlagMeta{
			beforeModSeq: prog2.PreFlagBeforeModSeq,
			afterModSeq:  prog2.PreFlagAfterModSeq,
		}
		if err := env.f.svc.settleMoveWithMeta(t.Context(), env.f.ws, payload, mapped, prog2.PreMoveModSeq, meta, false, nil); err != nil {
			t.Fatalf("settleMoveWithMeta: %v", err)
		}

		settledClean, err := env.f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: env.f.ws, ID: msgClean})
		if err != nil {
			t.Fatal(err)
		}
		settledExternal, err := env.f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: env.f.ws, ID: msgExternal})
		if err != nil {
			t.Fatal(err)
		}

		// In-flight and pre-move flag jobs must NOT see Outpost's own pre-move STORE as a conflict.
		inFlightClean := storeFlagsItem{MessageID: msgClean, FolderID: env.archiveID, BaseUIDValidity: 0}
		if moveHistoryModified(inFlightClean, settledClean) {
			t.Fatalf("moveHistoryModified(clean) = true (history=%s), want false", settledClean.MoveModseqJson)
		}
		preMoveClean := storeFlagsItem{MessageID: msgClean, FolderID: env.inboxID, BaseUIDValidity: v1, BaseModSeq: m0}
		if moveHistoryModified(preMoveClean, settledClean) {
			t.Fatalf("moveHistoryModified(preMoveClean) = true (history=%s), want false", settledClean.MoveModseqJson)
		}

		// Real external modification on uidExternal MUST still be detected.
		inFlightExternal := storeFlagsItem{MessageID: msgExternal, FolderID: env.archiveID, BaseUIDValidity: 0}
		if !moveHistoryModified(inFlightExternal, settledExternal) {
			t.Fatalf("moveHistoryModified(external) = false (history=%s), want true", settledExternal.MoveModseqJson)
		}
	})
}

func TestMoveJobEmptyMessageIDGiveUpInverseFlagRollback(t *testing.T) {
	t.Parallel()

	t.Run("final attempt failure restores -Seen and +Flagged on server and local row", func(t *testing.T) {
		t.Parallel()
		env := newMoveJobTestEnv(t, fakemail.Options{DisableUIDPlus: true})

		// Item 1: unread + flagged -> Trash (Seen=true, WasUnread=true, Unflag=true, WasFlagged=true).
		uid1, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "Rollback unread flagged", Body: "Body 1",
			Flags: []imap.Flag{imap.FlagFlagged},
		})
		if err != nil {
			t.Fatal(err)
		}
		// Item 2: already read + unflagged -> Trash (Seen=true, WasUnread=false, Unflag=true, WasFlagged=false).
		// Must neither be pre-flagged nor modified on rollback.
		uid2, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "Rollback already read", Body: "Body 2",
			Flags: []imap.Flag{imap.FlagSeen},
		})
		if err != nil {
			t.Fatal(err)
		}
		v1, m0 := env.selectInboxState(t)

		// Rename the destination folder's IMAP name in DB to a nonexistent mailbox so UID MOVE returns NO.
		env.f.exec(`UPDATE mail_folders SET imap_name = 'MissingTrash' WHERE id = ?`, env.trashID)

		msg1 := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "Rollback unread flagged"})[0]
		env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -1, message_id_header = '', folder_id = ?, is_read = 1, is_flagged = 0, flags_json = '["\\Seen"]', pre_move_modseq = ?, modseq = 0 WHERE id = ?`,
			env.trashID, m0, msg1)

		msg2 := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "Rollback already read"})[0]
		env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -2, message_id_header = '', folder_id = ?, is_read = 1, is_flagged = 0, flags_json = '["\\Seen"]', pre_move_modseq = ?, modseq = 0 WHERE id = ?`,
			env.trashID, m0, msg2)

		payload := moveJobPayload{
			AccountID: env.acctID, SourceFolderID: env.inboxID, UIDValidity: v1, DestFolderID: env.trashID,
			Items: []moveJobItem{
				{MessageID: msg1, UID: int64(uid1), MessageIDHeader: "", PlaceholderUID: -1, Seen: true, WasUnread: true, Unflag: true, WasFlagged: true},
				{MessageID: msg2, UID: int64(uid2), MessageIDHeader: "", PlaceholderUID: -2, Seen: true, WasUnread: false, Unflag: true, WasFlagged: false},
			},
		}
		rawPayload, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}

		rc := jobs.RunContext{
			Job: jobs.Job{
				WorkspaceID: env.f.ws,
				Payload:     rawPayload,
				Attempts:    moveJobMaxAttempts,
				MaxAttempts: moveJobMaxAttempts + triageSpareAttempts,
			},
		}
		err = env.f.svc.runMoveMessagesJob(t.Context(), rc)
		if err == nil {
			t.Fatal("runMoveMessagesJob succeeded unexpectedly; want permanent error")
		}

		// Verify IMAP server flags on INBOX: uid1 restored to [\Flagged] (no \Seen), uid2 untouched [\Seen].
		inboxMsgs, err := env.serverAcct.Messages("INBOX")
		if err != nil {
			t.Fatalf("Messages(INBOX): %v", err)
		}
		byUID := map[imap.UID][]imap.Flag{}
		for _, m := range inboxMsgs {
			fl := slices.Clone(m.Flags)
			slices.Sort(fl)
			byUID[m.UID] = fl
		}
		if !slices.Equal(byUID[uid1], []imap.Flag{imap.FlagFlagged}) {
			t.Fatalf("server INBOX uid1 flags after giveUp = %v, want [\\Flagged]", byUID[uid1])
		}
		if !slices.Equal(byUID[uid2], []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("server INBOX uid2 flags after giveUp = %v, want [\\Seen]", byUID[uid2])
		}

		// Verify local DB rows restored cleanly, and msg1's Modseq advanced past our rollback write.
		row1, err := env.f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: env.f.ws, ID: msg1})
		if err != nil {
			t.Fatal(err)
		}
		if row1.FolderID != env.inboxID || row1.Uidvalidity != v1 || row1.Uid != int64(uid1) || row1.IsRead != 0 || row1.IsFlagged != 1 {
			t.Fatalf("local row1 after rollback = (folder=%s v=%d uid=%d read=%d flagged=%d), want INBOX/%d/%d/0/1",
				row1.FolderID, row1.Uidvalidity, row1.Uid, row1.IsRead, row1.IsFlagged, v1, uid1)
		}
		_, postRestoreModSeq := env.selectInboxState(t)
		if row1.Modseq != postRestoreModSeq {
			t.Fatalf("local row1.Modseq after rollback = %d, want %d (post-restore MODSEQ)", row1.Modseq, postRestoreModSeq)
		}
		row2, err := env.f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: env.f.ws, ID: msg2})
		if err != nil {
			t.Fatal(err)
		}
		if row2.FolderID != env.inboxID || row2.IsRead != 1 || row2.IsFlagged != 0 {
			t.Fatalf("local row2 after rollback = (folder=%s read=%d flagged=%d), want INBOX/1/0", row2.FolderID, row2.IsRead, row2.IsFlagged)
		}
	})

	t.Run("cross-attempt rollback via fresh session, pending flag guard, and mid-retry third-party MODSEQ guard", func(t *testing.T) {
		t.Parallel()
		env := newMoveJobTestEnv(t, fakemail.Options{DisableUIDPlus: true})

		uidNormal, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "Cross attempt rollback", Body: "Body 1",
		})
		if err != nil {
			t.Fatal(err)
		}
		uidExternalBetween, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "External change between attempts", Body: "Body 2",
		})
		if err != nil {
			t.Fatal(err)
		}
		uidPending, err := env.serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "Pending flag write skips rollback", Body: "Body 3",
		})
		if err != nil {
			t.Fatal(err)
		}
		v1, m0 := env.selectInboxState(t)

		env.f.exec(`UPDATE mail_folders SET imap_name = 'MissingArchive' WHERE id = ?`, env.archiveID)

		msgNormal := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "Cross attempt rollback"})[0]
		env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -1, message_id_header = '', folder_id = ?, is_read = 1, is_flagged = 0, flags_json = '["\\Seen"]', pre_move_modseq = ?, modseq = 0 WHERE id = ?`,
			env.archiveID, m0, msgNormal)

		msgExternalBetween := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "External change between attempts"})[0]
		env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -2, message_id_header = '', folder_id = ?, is_read = 1, is_flagged = 0, flags_json = '["\\Seen"]', pre_move_modseq = ?, modseq = 0 WHERE id = ?`,
			env.archiveID, m0, msgExternalBetween)

		msgPending := env.f.insert(env.f.ws, env.acctID, env.inboxID, seedMsg{subject: "Pending flag write skips rollback"})[0]
		env.f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -3, message_id_header = '', folder_id = ?, is_read = 1, is_flagged = 0, flags_json = '["\\Seen"]', pre_move_modseq = ?, modseq = 0 WHERE id = ?`,
			env.archiveID, m0, msgPending)

		payload := moveJobPayload{
			AccountID: env.acctID, SourceFolderID: env.inboxID, UIDValidity: v1, DestFolderID: env.archiveID,
			Items: []moveJobItem{
				{MessageID: msgNormal, UID: int64(uidNormal), MessageIDHeader: "", PlaceholderUID: -1, Seen: true, WasUnread: true},
				{MessageID: msgExternalBetween, UID: int64(uidExternalBetween), MessageIDHeader: "", PlaceholderUID: -2, Seen: true, WasUnread: true},
				{MessageID: msgPending, UID: int64(uidPending), MessageIDHeader: "", PlaceholderUID: -3, Seen: true, WasUnread: true},
			},
		}
		rawPayload, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}

		// Attempt 1: pre-flags all three UIDs, saves progress, then fails at UID MOVE.
		var savedProgress json.RawMessage
		rc1 := jobs.RunContext{
			Job: jobs.Job{
				WorkspaceID: env.f.ws,
				Payload:     rawPayload,
				Attempts:    1,
				MaxAttempts: moveJobMaxAttempts + triageSpareAttempts,
			},
			UpdateProgress: func(_ context.Context, raw json.RawMessage) error {
				savedProgress = slices.Clone(raw)
				return nil
			},
		}
		if err := env.f.svc.runMoveMessagesJob(t.Context(), rc1); err == nil {
			t.Fatal("attempt 1 succeeded unexpectedly")
		}
		if len(savedProgress) == 0 {
			t.Fatal("attempt 1 did not persist PreFlagged progress")
		}

		// Between Attempt 1 and final attempt:
		// 1. Another client flags uidExternalBetween (advancing its MODSEQ past afterModSeq).
		if err := env.serverAcct.SetFlags("INBOX", []imap.UID{uidExternalBetween}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}
		// 2. User queues a pending store_flags job for msgPending.
		flagPayload, err := json.Marshal(storeFlagsPayload{
			Items: []storeFlagsItem{{MessageID: msgPending, FolderID: env.archiveID, BaseUIDValidity: 0}},
		})
		if err != nil {
			t.Fatal(err)
		}
		env.f.exec(`INSERT INTO jobs (id, workspace_id, pool, kind, dedupe_key, payload_json, status, attempts, max_attempts, run_at, created_at, updated_at)
			VALUES ('job_pending_flag_1', ?, 'io', ?, 'mail.store_flags:batch:pending1', ?, 'queued', 0, 5, '2026-12-09T12:00:00Z', '2026-12-09T12:00:00Z', '2026-12-09T12:00:00Z')`,
			env.f.ws, KindStoreFlags, string(flagPayload))

		// Final attempt fails before connecting, triggering fresh-session rollback.
		finalCtx, cancelFinal := context.WithCancel(t.Context())
		cancelFinal()
		rcFinal := jobs.RunContext{
			Job: jobs.Job{
				WorkspaceID: env.f.ws,
				Payload:     rawPayload,
				Progress:    savedProgress,
				Attempts:    moveJobMaxAttempts,
				MaxAttempts: moveJobMaxAttempts + triageSpareAttempts,
			},
		}
		if err := env.f.svc.runMoveMessagesJob(finalCtx, rcFinal); err == nil {
			t.Fatal("final attempt succeeded unexpectedly")
		}

		inboxMsgs, err := env.serverAcct.Messages("INBOX")
		if err != nil {
			t.Fatalf("Messages(INBOX): %v", err)
		}
		byUID := map[imap.UID][]imap.Flag{}
		for _, m := range inboxMsgs {
			fl := slices.Clone(m.Flags)
			slices.Sort(fl)
			byUID[m.UID] = fl
		}
		// uidNormal rolled back to unread (empty flags).
		if len(byUID[uidNormal]) != 0 {
			t.Fatalf("uidNormal flags = %v, want []", byUID[uidNormal])
		}
		// uidExternalBetween rolled back -\Seen while keeping other client's \Flagged.
		if !slices.Equal(byUID[uidExternalBetween], []imap.Flag{imap.FlagFlagged}) {
			t.Fatalf("uidExternalBetween flags = %v, want [\\Flagged]", byUID[uidExternalBetween])
		}
		// uidPending was skipped by server rollback because a store_flags job is pending.
		if !slices.Equal(byUID[uidPending], []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("uidPending flags = %v, want [\\Seen] (pending flag write skips rollback)", byUID[uidPending])
		}

		// Local row for msgExternalBetween must NOT absorb the post-rollback MODSEQ
		// because another client modified it between pre-flag and rollback.
		rowExt, err := env.f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: env.f.ws, ID: msgExternalBetween})
		if err != nil {
			t.Fatal(err)
		}
		if rowExt.Modseq != m0 {
			t.Fatalf("rowExt.Modseq = %d, want %d (must not absorb third-party change)", rowExt.Modseq, m0)
		}
		// Local row for msgNormal advances past rollback cleanly.
		rowNormal, err := env.f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: env.f.ws, ID: msgNormal})
		if err != nil {
			t.Fatal(err)
		}
		if rowNormal.FolderID != env.inboxID || rowNormal.IsRead != 0 || rowNormal.Modseq <= m0 {
			t.Fatalf("rowNormal = (folder=%s read=%d modseq=%d), want INBOX/0/>%d", rowNormal.FolderID, rowNormal.IsRead, rowNormal.Modseq, m0)
		}
	})
}
