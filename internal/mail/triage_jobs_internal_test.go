package mail

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

// scriptedIMAPServer speaks just enough CONDSTORE IMAP over a net.Pipe for
// deterministic unit tests of unusual server STORE responses.
type scriptedIMAPServer struct {
	mu          sync.Mutex
	uidValidity uint32
	uid         imap.UID
	flags       []imap.Flag
	modseq      uint64
	onStore     func(s *scriptedIMAPServer, tag, args string) []string
	serverConn  net.Conn
	done        chan struct{}
}

func startScriptedIMAP(t *testing.T, uidValidity uint32, uid imap.UID, flags []imap.Flag, modseq uint64, onStore func(s *scriptedIMAPServer, tag, args string) []string) (*scriptedIMAPServer, *imapclient.Client, *imapWire) {
	t.Helper()
	serverConn, clientConn := net.Pipe()
	srv := &scriptedIMAPServer{
		uidValidity: uidValidity,
		uid:         uid,
		flags:       slices.Clone(flags),
		modseq:      modseq,
		onStore:     onStore,
		serverConn:  serverConn,
		done:        make(chan struct{}),
	}
	go srv.serve()

	stopCancel := context.AfterFunc(t.Context(), func() {
		_ = clientConn.Close()
		_ = serverConn.Close()
	})
	wire := newIMAPWire(clientConn, nil, "")
	client := imapclient.New(wire, nil)
	t.Cleanup(func() {
		stopCancel()
		_ = client.Close()
		_ = serverConn.Close()
		<-srv.done
	})
	if err := client.WaitGreeting(); err != nil {
		t.Fatalf("WaitGreeting: %v", err)
	}
	return srv, client, wire
}

func (s *scriptedIMAPServer) serve() {
	defer close(s.done)
	_, _ = s.serverConn.Write([]byte("* OK [CAPABILITY IMAP4rev1 CONDSTORE] scripted ready\r\n"))
	r := bufio.NewReader(s.serverConn)
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		tag, rest, ok := strings.Cut(line, " ")
		if !ok {
			return
		}
		upper := strings.ToUpper(rest)

		var replies []string
		switch {
		case strings.HasPrefix(upper, "CAPABILITY"):
			replies = []string{
				"* CAPABILITY IMAP4rev1 CONDSTORE",
				tag + " OK CAPABILITY completed",
			}
		case strings.HasPrefix(upper, "SELECT "):
			s.mu.Lock()
			v, m := s.uidValidity, s.modseq
			s.mu.Unlock()
			replies = []string{
				"* 1 EXISTS",
				fmt.Sprintf("* OK [UIDVALIDITY %d] UIDs valid", v),
				fmt.Sprintf("* OK [HIGHESTMODSEQ %d] Highest", m),
				tag + " OK [READ-WRITE] SELECT completed",
			}
		case strings.HasPrefix(upper, "UID FETCH "):
			s.mu.Lock()
			u, fl, m := s.uid, formatIMAPFlags(s.flags), s.modseq
			s.mu.Unlock()
			replies = []string{
				fmt.Sprintf("* 1 FETCH (UID %d FLAGS (%s) MODSEQ (%d))", u, fl, m),
				tag + " OK UID FETCH completed",
			}
		case strings.HasPrefix(upper, "UID STORE "):
			args := rest[len("UID STORE "):]
			replies = s.onStore(s, tag, args)
		case strings.HasPrefix(upper, "LOGOUT"):
			replies = []string{
				"* BYE logging out",
				tag + " OK LOGOUT completed",
			}
			for _, rep := range replies {
				_, _ = s.serverConn.Write([]byte(rep + "\r\n"))
			}
			return
		default:
			replies = []string{tag + " BAD unexpected command: " + rest}
		}
		for _, rep := range replies {
			if _, err := s.serverConn.Write([]byte(rep + "\r\n")); err != nil {
				return
			}
		}
	}
}

func formatIMAPFlags(flags []imap.Flag) string {
	parts := make([]string, len(flags))
	for i, f := range flags {
		parts[i] = string(f)
	}
	return strings.Join(parts, " ")
}

func setupTwoStepFlagFixture(t *testing.T, uidValidity, uid, baseModSeq int64) (*threadFixture, sqlcgen.GetMailAccountForSyncRow, sqlcgen.MailFolder, sqlcgen.MailMessage, storeFlagsItem) {
	t.Helper()
	f := newThreadFixture(t)
	acctID := f.account(f.ws)
	folderID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	f.exec(`UPDATE mail_folders SET uidvalidity = ?, highest_modseq = ?, last_synced_uid = ? WHERE id = ?`,
		uidValidity, baseModSeq, uid, folderID)
	msgID := f.insert(f.ws, acctID, folderID, seedMsg{subject: "Two-step"})[0]
	// Local desired state: unread (\Seen removed) and flagged (\Flagged added),
	// starting from PriorFlags=[\Seen].
	f.exec(`UPDATE mail_messages SET uidvalidity = ?, uid = ?, flags_json = '["\\Flagged"]', is_read = 0, is_flagged = 1, version = 2 WHERE id = ?`,
		uidValidity, uid, msgID)

	acctRow, err := f.store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: f.ws,
		ID:          acctID,
	})
	if err != nil {
		t.Fatal(err)
	}
	folderRow, err := f.store.Queries().GetMailFolder(t.Context(), sqlcgen.GetMailFolderParams{
		WorkspaceID: f.ws,
		ID:          folderID,
	})
	if err != nil {
		t.Fatal(err)
	}
	msgRow, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{
		WorkspaceID: f.ws,
		ID:          msgID,
	})
	if err != nil {
		t.Fatal(err)
	}
	item := storeFlagsItem{
		MessageID:       msgID,
		FolderID:        folderID,
		BaseUIDValidity: uidValidity,
		BaseModSeq:      baseModSeq,
		PriorFlags:      []string{string(imap.FlagSeen)},
	}
	return f, acctRow, folderRow, msgRow, item
}

// TestStoreMessageFlagsWithoutUntaggedFetchCompletesTwoStepWrite reproduces
// case 2 of #343: a server applies the first conditional STORE (+FLAGS) and
// replies OK without [MODIFIED] and without an untagged FETCH line. Outpost
// must verify via FETCH and continue to the second STORE (-FLAGS) instead of
// stopping halfway.
func TestStoreMessageFlagsWithoutUntaggedFetchCompletesTwoStepWrite(t *testing.T) {
	t.Parallel()
	const (
		uidValidity = 42
		uid         = imap.UID(7)
	)
	srv, client, wire := startScriptedIMAP(t, uidValidity, uid, []imap.Flag{imap.FlagSeen}, 10, func(s *scriptedIMAPServer, tag, args string) []string {
		s.mu.Lock()
		defer s.mu.Unlock()
		upper := strings.ToUpper(args)
		switch {
		case strings.Contains(upper, "+FLAGS"):
			if !slices.Contains(s.flags, imap.FlagFlagged) {
				s.flags = append(s.flags, imap.FlagFlagged)
			}
			s.modseq = 11
			// Quirky server: succeeds without [MODIFIED] and omits the untagged FETCH.
			return []string{tag + " OK STORE completed"}
		case strings.Contains(upper, "-FLAGS"):
			s.flags = slices.DeleteFunc(s.flags, func(fl imap.Flag) bool { return fl == imap.FlagSeen })
			s.modseq = 12
			return []string{
				fmt.Sprintf("* 1 FETCH (UID %d FLAGS (%s) MODSEQ (%d))", s.uid, formatIMAPFlags(s.flags), s.modseq),
				tag + " OK STORE completed",
			}
		default:
			return []string{tag + " BAD unexpected STORE: " + args}
		}
	})

	f, acctRow, folderRow, msgRow, item := setupTwoStepFlagFixture(t, uidValidity, int64(uid), 10)
	sess := &triageSession{client: client, conn: wire, acct: acctRow}
	err := f.svc.storeAccountFlags(t.Context(), sess, map[string][]flagTarget{
		folderRow.ID: {{item: item, row: msgRow}},
	})
	if err != nil {
		t.Fatalf("storeAccountFlags: %v", err)
	}

	srv.mu.Lock()
	gotFlags := slices.Clone(srv.flags)
	srv.mu.Unlock()
	if !slices.Equal(gotFlags, []imap.Flag{imap.FlagFlagged}) {
		t.Fatalf("server flags = %v, want [\\Flagged] (second STORE -FLAGS \\Seen must run)", gotFlags)
	}
	after, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{
		WorkspaceID: f.ws,
		ID:          msgRow.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if after.IsRead != 0 || after.IsFlagged != 1 || after.Modseq != 12 {
		t.Fatalf("local row after two-step write: is_read=%d is_flagged=%d modseq=%d, want 0, 1, 12", after.IsRead, after.IsFlagged, after.Modseq)
	}
}

// TestStoreMessageFlagsRefusedModifiedWithMatchingFetchDoesNotProceed
// reproduces case 3 of #343: another device adds \Flagged between pre-store
// FETCH and STORE +FLAGS (\Flagged). The server refuses UNCHANGEDSINCE with
// OK [MODIFIED <uid>] while also sending an untagged FETCH carrying the
// matching [\Seen \Flagged] flags and higher mod-sequence. Outpost must treat
// [MODIFIED] as a refusal and stop instead of adopting the mod-sequence and
// running -FLAGS (\Seen).
func TestStoreMessageFlagsRefusedModifiedWithMatchingFetchDoesNotProceed(t *testing.T) {
	t.Parallel()
	const (
		uidValidity = 42
		uid         = imap.UID(7)
	)
	storeCount := 0
	srv, client, wire := startScriptedIMAP(t, uidValidity, uid, []imap.Flag{imap.FlagSeen}, 10, func(s *scriptedIMAPServer, tag, args string) []string {
		s.mu.Lock()
		defer s.mu.Unlock()
		storeCount++
		if storeCount == 1 {
			// Another device already flagged the message at modseq 11 before
			// our conditional STORE ran. The server sends a unilateral FETCH
			// with those matching flags AND refuses our STORE with [MODIFIED].
			s.flags = []imap.Flag{imap.FlagSeen, imap.FlagFlagged}
			s.modseq = 11
			return []string{
				fmt.Sprintf("* 1 FETCH (UID %d FLAGS (\\Seen \\Flagged) MODSEQ (11))", s.uid),
				fmt.Sprintf("%s OK [MODIFIED %d] Conditional STORE failed", tag, s.uid),
			}
		}
		// If Outpost wrongly treated the refused STORE as success and sent a
		// second STORE -FLAGS (\Seen), apply it so the assertion fails loudly.
		s.flags = slices.DeleteFunc(s.flags, func(fl imap.Flag) bool { return fl == imap.FlagSeen })
		s.modseq = 12
		return []string{
			fmt.Sprintf("* 1 FETCH (UID %d FLAGS (%s) MODSEQ (%d))", s.uid, formatIMAPFlags(s.flags), s.modseq),
			tag + " OK STORE completed",
		}
	})

	f, acctRow, folderRow, msgRow, item := setupTwoStepFlagFixture(t, uidValidity, int64(uid), 10)
	sess := &triageSession{client: client, conn: wire, acct: acctRow}
	err := f.svc.storeAccountFlags(t.Context(), sess, map[string][]flagTarget{
		folderRow.ID: {{item: item, row: msgRow}},
	})
	if err != nil {
		t.Fatalf("storeAccountFlags: %v", err)
	}

	srv.mu.Lock()
	gotFlags := slices.Clone(srv.flags)
	gotStores := storeCount
	srv.mu.Unlock()
	if gotStores != 1 {
		t.Fatalf("server saw %d STORE commands, want 1 (must stop after [MODIFIED])", gotStores)
	}
	if !slices.Equal(gotFlags, []imap.Flag{imap.FlagSeen, imap.FlagFlagged}) {
		t.Fatalf("server flags = %v, want [\\Seen \\Flagged] (other device's newer change must win)", gotFlags)
	}
	after, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{
		WorkspaceID: f.ws,
		ID:          msgRow.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if after.IsRead != 1 || after.IsFlagged != 1 || after.Modseq != 11 {
		t.Fatalf("local row after [MODIFIED] refusal: is_read=%d is_flagged=%d modseq=%d, want 1, 1, 11", after.IsRead, after.IsFlagged, after.Modseq)
	}
}

func TestMoveHistoryModified(t *testing.T) {
	t.Parallel()

	hopsJSON := func(hops ...moveModSeqHop) string {
		raw := ""
		for _, h := range hops {
			raw = appendMoveModSeqHop(raw, h)
		}
		return raw
	}

	t.Run("pre-move change by another device detected", func(t *testing.T) {
		row := sqlcgen.MailMessage{
			FolderID:    "fld_arch",
			Uidvalidity: 2,
			Modseq:      50,
			MoveModseqJson: hopsJSON(moveModSeqHop{
				FromFolderID: "fld_inbox", FromUIDValidity: 1, FromUID: 10,
				FromKnownModSeq: 10, PreMoveModSeq: 12,
				DestFolderID: "fld_arch", DestUIDValidity: 2, DestUID: 1, DestModSeq: 50,
			}),
		}
		item := storeFlagsItem{FolderID: "fld_inbox", BaseUIDValidity: 1, BaseModSeq: 10}
		if !moveHistoryModified(item, row) {
			t.Fatal("want modified=true when PreMoveModSeq (12) > BaseModSeq (10)")
		}
	})

	t.Run("outpost own write before move is not treated as conflict", func(t *testing.T) {
		row := sqlcgen.MailMessage{
			FolderID:    "fld_arch",
			Uidvalidity: 2,
			Modseq:      50,
			MoveModseqJson: hopsJSON(moveModSeqHop{
				FromFolderID: "fld_inbox", FromUIDValidity: 1, FromUID: 10,
				FromKnownModSeq: 11, PreMoveModSeq: 11,
				DestFolderID: "fld_arch", DestUIDValidity: 2, DestUID: 1, DestModSeq: 50,
			}),
		}
		item := storeFlagsItem{FolderID: "fld_inbox", BaseUIDValidity: 1, BaseModSeq: 10}
		if moveHistoryModified(item, row) {
			t.Fatal("want modified=false when PreMoveModSeq (11) equals FromKnownModSeq (11)")
		}
	})

	t.Run("flag queued while moving placeholder sees pre-move change", func(t *testing.T) {
		row := sqlcgen.MailMessage{
			FolderID:    "fld_arch",
			Uidvalidity: 2,
			Modseq:      50,
			MoveModseqJson: hopsJSON(moveModSeqHop{
				FromFolderID: "fld_inbox", FromUIDValidity: 1, FromUID: 10,
				FromKnownModSeq: 10, PreMoveModSeq: 12,
				DestFolderID: "fld_arch", DestUIDValidity: 2, DestUID: 1, DestModSeq: 50,
			}),
		}
		item := storeFlagsItem{FolderID: "fld_arch", BaseUIDValidity: 0, BaseModSeq: 0}
		if !moveHistoryModified(item, row) {
			t.Fatal("want modified=true for in-flight placeholder item when PreMoveModSeq > FromKnownModSeq")
		}
	})

	t.Run("round-trip move back to original folder catches pre-move change", func(t *testing.T) {
		row := sqlcgen.MailMessage{
			FolderID:    "fld_inbox",
			Uidvalidity: 1,
			Modseq:      20,
			MoveModseqJson: hopsJSON(
				moveModSeqHop{
					FromFolderID: "fld_inbox", FromUIDValidity: 1, FromUID: 10,
					FromKnownModSeq: 10, PreMoveModSeq: 12,
					DestFolderID: "fld_arch", DestUIDValidity: 2, DestUID: 1, DestModSeq: 50,
				},
				moveModSeqHop{
					FromFolderID: "fld_arch", FromUIDValidity: 2, FromUID: 1,
					FromKnownModSeq: 50, PreMoveModSeq: 50,
					DestFolderID: "fld_inbox", DestUIDValidity: 1, DestUID: 11, DestModSeq: 20,
				},
			),
		}
		oldItem := storeFlagsItem{FolderID: "fld_inbox", BaseUIDValidity: 1, BaseModSeq: 10}
		if !moveHistoryModified(oldItem, row) {
			t.Fatal("want modified=true for pre-round-trip item")
		}
		newItem := storeFlagsItem{FolderID: "fld_inbox", BaseUIDValidity: 1, BaseModSeq: 20}
		if moveHistoryModified(newItem, row) {
			t.Fatal("want modified=false for item queued after round-trip returned")
		}
	})
}

// TestMoveMessagesRetryKeepsPreMoveModSeq verifies that a MOVE job persists
// PreMoveModSeq in its job progress before UID MOVE runs, so a retry after a
// connection drop between UID MOVE and settleMove still detects another
// device's pre-move flag toggle.
func TestMoveMessagesRetryKeepsPreMoveModSeq(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{DisableIdle: true})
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
	uid, err := serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Retry move guard",
		Body:    "Body",
		Headers: map[string]string{"Message-ID": "<retry-move-guard@studio.example>"},
	})
	if err != nil {
		t.Fatal(err)
	}

	c, err := imapclient.DialInsecure(fake.PlainAddr(), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	if err := c.Login("alice@example.test", "secret").Wait(); err != nil {
		t.Fatal(err)
	}
	sel0, err := c.Select("INBOX", &imap.SelectOptions{CondStore: true}).Wait()
	if err != nil {
		t.Fatal(err)
	}
	v1 := int64(sel0.UIDValidity)
	m0 := int64(sel0.HighestModSeq)

	// Another device toggles \Flagged on then off in INBOX before the move runs.
	if err := serverAcct.SetFlags("INBOX", []imap.UID{uid}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
		t.Fatal(err)
	}
	if err := serverAcct.SetFlags("INBOX", []imap.UID{uid}, imap.StoreFlagsDel, imap.FlagFlagged); err != nil {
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
	f.exec(`UPDATE mail_folders SET uidvalidity = ?, highest_modseq = ?, last_synced_uid = ? WHERE id = ?`,
		v1, m0, int64(uid), inboxID)

	msgID := f.insert(f.ws, acctID, inboxID, seedMsg{subject: "Retry move guard"})[0]
	f.exec(`UPDATE mail_messages SET uidvalidity = ?, uid = ?, message_id_header = '<retry-move-guard@studio.example>', folder_id = ?, pre_move_modseq = ?, modseq = 0 WHERE id = ?`,
		0, -1, archiveID, m0, msgID)

	payload := moveJobPayload{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		UIDValidity:    v1,
		DestFolderID:   archiveID,
		Items: []moveJobItem{{
			MessageID:       msgID,
			UID:             int64(uid),
			MessageIDHeader: "<retry-move-guard@studio.example>",
			PlaceholderUID:  -1,
		}},
	}

	// Attempt 1: cancel right after UID MOVE succeeds, when moveMessages tries
	// to EXAMINE Archive to fetch the destination mod-sequence.
	attempt1Ctx, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	var savedProgress json.RawMessage
	fake.SetBeforeCommand(func(cmd, _, args string) {
		if cmd == "EXAMINE" && strings.Contains(args, "Archive") {
			cancel1()
		}
	})
	rc1 := jobs.RunContext{
		Job: jobs.Job{WorkspaceID: f.ws},
		UpdateProgress: func(_ context.Context, raw json.RawMessage) error {
			savedProgress = slices.Clone(raw)
			return nil
		},
	}
	if err := f.svc.moveMessages(attempt1Ctx, rc1, payload); err == nil {
		t.Fatal("attempt 1 succeeded unexpectedly; want cancelled error after UID MOVE")
	}
	fake.SetBeforeCommand(nil)
	if len(savedProgress) == 0 {
		t.Fatal("attempt 1 did not persist PreMoveModSeq in job progress before UID MOVE")
	}

	// Attempt 2: message is already gone from INBOX and sitting in Archive.
	// Retry must carry PreMoveModSeq from savedProgress into the settled hop.
	rc2 := jobs.RunContext{
		Job: jobs.Job{WorkspaceID: f.ws, Progress: savedProgress},
		UpdateProgress: func(_ context.Context, raw json.RawMessage) error {
			savedProgress = slices.Clone(raw)
			return nil
		},
	}
	if err := f.svc.moveMessages(t.Context(), rc2, payload); err != nil {
		t.Fatalf("attempt 2 moveMessages: %v", err)
	}

	settled, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{
		WorkspaceID: f.ws,
		ID:          msgID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if settled.FolderID != archiveID || settled.Uidvalidity == 0 || settled.Modseq == 0 {
		t.Fatalf("settled row = (folder=%s uidvalidity=%d modseq=%d), want Archive with non-zero uidvalidity and modseq",
			settled.FolderID, settled.Uidvalidity, settled.Modseq)
	}
	item := storeFlagsItem{
		MessageID:       msgID,
		FolderID:        inboxID,
		BaseUIDValidity: v1,
		BaseModSeq:      m0,
	}
	if !moveHistoryModified(item, settled) {
		t.Fatalf("moveHistoryModified = false after retried MOVE (history=%s), want true", settled.MoveModseqJson)
	}
}

// TestDeleteMessagesRetryAfterDisconnectAndSettle verifies that an interrupted
// permanent-delete job retries the exact same snapshot after a dropped
// connection, leaves mail arriving after the snapshot untouched on the server,
// and cleans up any snapshot rows re-imported locally with accurate folder counts.
func TestDeleteMessagesRetryAfterDisconnectAndSettle(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{DisableIdle: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	serverAcct, err := fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatal(err)
	}
	if err := serverAcct.CreateMailbox("Trash", imap.MailboxAttrTrash); err != nil {
		t.Fatal(err)
	}
	uid1, err := serverAcct.DeliverMessage("Trash", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
		Subject: "Snap 1", Body: "First",
	})
	if err != nil {
		t.Fatal(err)
	}
	uid2, err := serverAcct.DeliverMessage("Trash", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
		Subject: "Snap 2", Body: "Second",
	})
	if err != nil {
		t.Fatal(err)
	}

	c, err := imapclient.DialInsecure(fake.PlainAddr(), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	if err := c.Login("alice@example.test", "secret").Wait(); err != nil {
		t.Fatal(err)
	}
	sel, err := c.Select("Trash", nil).Wait()
	if err != nil {
		t.Fatal(err)
	}
	v1 := int64(sel.UIDValidity)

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

	trashID := f.folder(f.ws, acctID, "Trash", RoleTrash)
	f.exec(`UPDATE mail_folders SET uidvalidity = ? WHERE id = ?`, v1, trashID)

	payload := deleteJobPayload{
		AccountID:   acctID,
		FolderID:    trashID,
		UIDValidity: v1,
		Items: []deleteJobItem{
			{MessageID: "msg_snap1", UID: int64(uid1)},
			{MessageID: "msg_snap2", UID: int64(uid2)},
		},
	}

	// Attempt 1 drops the connection during the read-only UID SEARCH before
	// any STORE or EXPUNGE is sent, so both snapshot messages stay on the server.
	attempt1Ctx, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	fake.SetBeforeCommand(func(cmd, _, _ string) {
		if cmd == "SEARCH" {
			cancel1()
		}
	})
	if err := f.svc.deleteMessages(attempt1Ctx, f.ws, payload, nil); err == nil {
		t.Fatal("attempt 1 succeeded unexpectedly; want error when cancelled during SEARCH")
	}
	fake.SetBeforeCommand(nil)

	afterAttempt1, err := serverAcct.Messages("Trash")
	if err != nil {
		t.Fatal(err)
	}
	if len(afterAttempt1) != 2 {
		t.Fatalf("server Trash after interrupted attempt 1 = %d messages, want both snapshot messages still present", len(afterAttempt1))
	}

	// New mail arrives on the server AFTER the snapshot, and suppose a sync
	// re-imported one snapshot message plus the new arrival locally.
	uid3, err := serverAcct.DeliverMessage("Trash", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
		Subject: "Arrived later", Body: "Must survive",
	})
	if err != nil {
		t.Fatal(err)
	}
	reimportedID := f.insert(f.ws, acctID, trashID, seedMsg{subject: "Snap 1"})[0]
	f.exec(`UPDATE mail_messages SET uidvalidity = ?, uid = ? WHERE id = ?`, v1, int64(uid1), reimportedID)
	laterID := f.insert(f.ws, acctID, trashID, seedMsg{subject: "Arrived later"})[0]
	f.exec(`UPDATE mail_messages SET uidvalidity = ?, uid = ? WHERE id = ?`, v1, int64(uid3), laterID)
	f.exec(`UPDATE mail_folders SET total_count = 2, unread_count = 2 WHERE id = ?`, trashID)

	// Attempt 2 retries the exact same snapshot and settles cleanly.
	if err := f.svc.deleteMessages(t.Context(), f.ws, payload, nil); err != nil {
		t.Fatalf("attempt 2 deleteMessages: %v", err)
	}

	// Server holds only "Arrived later".
	serverMsgs, err := serverAcct.Messages("Trash")
	if err != nil {
		t.Fatal(err)
	}
	if len(serverMsgs) != 1 || serverMsgs[0].UID != uid3 {
		t.Fatalf("server Trash after retry = %+v, want only uid %d", serverMsgs, uid3)
	}
	// Re-imported snapshot row was removed, later row stays, counts are 1/1.
	if _, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: reimportedID}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("re-imported snapshot row still exists: err=%v", err)
	}
	if _, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: laterID}); err != nil {
		t.Fatalf("later message missing locally: %v", err)
	}
	gotFolder, err := f.store.Queries().GetMailFolder(t.Context(), sqlcgen.GetMailFolderParams{WorkspaceID: f.ws, ID: trashID})
	if err != nil {
		t.Fatal(err)
	}
	if gotFolder.TotalCount != 1 || gotFolder.UnreadCount != 1 {
		t.Fatalf("Trash counts after settle = %d/%d, want 1/1", gotFolder.TotalCount, gotFolder.UnreadCount)
	}
}

// TestApplySeenInDestBatchesSeenAndUnflag verifies that applySeenInDest batches
// both +FLAGS.SILENT (\Seen) and -FLAGS.SILENT (\Flagged) in the destination
// mailbox for items moved to Trash or Spam.
func TestApplySeenInDestBatchesSeenAndUnflag(t *testing.T) {
	t.Parallel()
	const uidValidity = 77
	var storeArgs []string
	_, client, _ := startScriptedIMAP(t, uidValidity, 10, []imap.Flag{imap.FlagFlagged}, 5, func(s *scriptedIMAPServer, tag, args string) []string {
		s.mu.Lock()
		defer s.mu.Unlock()
		storeArgs = append(storeArgs, args)
		return []string{tag + " OK STORE completed"}
	})

	items := []moveJobItem{
		{MessageID: "msg_1", Seen: true, Unflag: true},
		{MessageID: "msg_2", Seen: true, Unflag: true},
		{MessageID: "msg_3", Unflag: true},
	}
	mapped := map[string]destLoc{
		"msg_1": {uidValidity: uidValidity, uid: 10},
		"msg_2": {uidValidity: uidValidity, uid: 11},
		"msg_3": {uidValidity: uidValidity, uid: 12},
	}
	selected, gotValidity, err := applySeenInDest(client, "Trash", items, mapped, true)
	if err != nil {
		t.Fatalf("applySeenInDest: %v", err)
	}
	if !selected || gotValidity != uidValidity {
		t.Fatalf("applySeenInDest = (selected=%v validity=%d), want (true, %d)", selected, gotValidity, uidValidity)
	}
	if len(storeArgs) != 2 {
		t.Fatalf("STORE commands = %v, want 2 batched commands (+\\Seen and -\\Flagged)", storeArgs)
	}
	upper0 := strings.ToUpper(storeArgs[0])
	upper1 := strings.ToUpper(storeArgs[1])
	if !strings.Contains(upper0, "10:11") || !strings.Contains(upper0, "+FLAGS.SILENT") || !strings.Contains(upper0, `\SEEN`) {
		t.Fatalf("first STORE = %q, want UIDs 10:11 +FLAGS.SILENT (\\Seen)", storeArgs[0])
	}
	if !strings.Contains(upper1, "10:12") || !strings.Contains(upper1, "-FLAGS.SILENT") || !strings.Contains(upper1, `\FLAGGED`) {
		t.Fatalf("second STORE = %q, want UIDs 10:12 -FLAGS.SILENT (\\Flagged)", storeArgs[1])
	}
}

// TestSettleMoveRollbackRestoresFlagged verifies that settleMove with restore=true
// restores is_flagged=1 and \Flagged when Unflag && WasFlagged and no newer
// pending store_flags job exists, while leaving local flags alone when a newer
// pending flag write exists.
func TestSettleMoveRollbackRestoresFlagged(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acctID := f.account(f.ws)
	inboxID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	trashID := f.folder(f.ws, acctID, "Trash", RoleTrash)

	// msg1: was unread & flagged, moved to Trash (now read & unflagged), no pending flag job.
	// msg2: was read & flagged, moved to Trash (now read & unflagged), no pending flag job.
	// msg3: was unread & flagged, moved to Trash, has a newer pending store_flags job.
	ids := f.insert(f.ws, acctID, trashID,
		seedMsg{subject: "Unread flagged"},
		seedMsg{subject: "Read flagged"},
		seedMsg{subject: "Pending flag write"},
	)
	msg1, msg2, msg3 := ids[0], ids[1], ids[2]
	f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -1, flags_json = '["\\Seen"]', is_read = 1, is_flagged = 0 WHERE id = ?`, msg1)
	f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -2, flags_json = '["\\Seen"]', is_read = 1, is_flagged = 0 WHERE id = ?`, msg2)
	f.exec(`UPDATE mail_messages SET uidvalidity = 0, uid = -3, flags_json = '["\\Seen"]', is_read = 1, is_flagged = 0 WHERE id = ?`, msg3)

	// Insert a queued store_flags job for msg3 so rollback skips restoring msg3's flags.
	rawFlagPayload, err := json.Marshal(storeFlagsPayload{
		Items: []storeFlagsItem{{MessageID: msg3, FolderID: trashID, BaseUIDValidity: 0}},
	})
	if err != nil {
		t.Fatal(err)
	}
	f.exec(`INSERT INTO jobs (id, workspace_id, pool, kind, dedupe_key, payload_json, status, attempts, max_attempts, run_at, created_at, updated_at)
		VALUES ('job_pending_flag', ?, 'io', ?, 'mail.store_flags:batch:job_pending_flag', ?, 'queued', 0, 5, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
		f.ws, KindStoreFlags, string(rawFlagPayload))

	payload := moveJobPayload{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		UIDValidity:    99,
		DestFolderID:   trashID,
		Items: []moveJobItem{
			{MessageID: msg1, UID: 1, PlaceholderUID: -1, Seen: true, WasUnread: true, Unflag: true, WasFlagged: true},
			{MessageID: msg2, UID: 2, PlaceholderUID: -2, Seen: true, WasUnread: false, Unflag: true, WasFlagged: true},
			{MessageID: msg3, UID: 3, PlaceholderUID: -3, Seen: true, WasUnread: true, Unflag: true, WasFlagged: true},
		},
	}
	if err := f.svc.settleMove(t.Context(), f.ws, payload, nil, nil, true, nil); err != nil {
		t.Fatalf("settleMove restore: %v", err)
	}

	got1, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: msg1})
	if err != nil {
		t.Fatal(err)
	}
	if got1.FolderID != inboxID || got1.IsRead != 0 || got1.IsFlagged != 1 || !slices.Equal(decodeStringSlice(got1.FlagsJson), []string{string(imap.FlagFlagged)}) {
		t.Fatalf("msg1 after rollback = (folder=%s read=%d flagged=%d flags=%s), want INBOX unread+flagged", got1.FolderID, got1.IsRead, got1.IsFlagged, got1.FlagsJson)
	}

	got2, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: msg2})
	if err != nil {
		t.Fatal(err)
	}
	if got2.FolderID != inboxID || got2.IsRead != 1 || got2.IsFlagged != 1 || !slices.Equal(decodeStringSlice(got2.FlagsJson), []string{string(imap.FlagFlagged), string(imap.FlagSeen)}) {
		t.Fatalf("msg2 after rollback = (folder=%s read=%d flagged=%d flags=%s), want INBOX read+flagged", got2.FolderID, got2.IsRead, got2.IsFlagged, got2.FlagsJson)
	}

	got3, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: msg3})
	if err != nil {
		t.Fatal(err)
	}
	if got3.FolderID != inboxID || got3.IsRead != 1 || got3.IsFlagged != 0 {
		t.Fatalf("msg3 with pending flag write after rollback = (folder=%s read=%d flagged=%d), want INBOX keeping local read=1 flagged=0", got3.FolderID, got3.IsRead, got3.IsFlagged)
	}
}

// TestBackToBackMarkUnreadAndFlagOutOfOrderNoConflict exercises the real
// ActOnMessages (mark_unread then flag, as Undo runs) and UpdateMessage
// (PATCH is_read while a flag job is queued) paths end to end, verifying the
// queued store_flags payloads inherit the pending baseline and succeed without
// a false conflict even when the second job reaches IMAP before the first.
func TestBackToBackMarkUnreadAndFlagOutOfOrderNoConflict(t *testing.T) {
	t.Parallel()
	const (
		uidValidity = 55
		uid         = imap.UID(19)
	)
	srv, client, wire := startScriptedIMAP(t, uidValidity, uid, []imap.Flag{imap.FlagSeen}, 10, func(s *scriptedIMAPServer, tag, args string) []string {
		s.mu.Lock()
		defer s.mu.Unlock()
		upper := strings.ToUpper(args)
		switch {
		case strings.Contains(upper, "+FLAGS"):
			if strings.Contains(upper, `\FLAGGED`) && !slices.Contains(s.flags, imap.FlagFlagged) {
				s.flags = append(s.flags, imap.FlagFlagged)
			}
		case strings.Contains(upper, "-FLAGS"):
			if strings.Contains(upper, `\SEEN`) {
				s.flags = slices.DeleteFunc(s.flags, func(fl imap.Flag) bool { return fl == imap.FlagSeen })
			}
		default:
			return []string{tag + " BAD unexpected STORE: " + args}
		}
		s.modseq++
		return []string{
			fmt.Sprintf("* 1 FETCH (UID %d FLAGS (%s) MODSEQ (%d))", s.uid, formatIMAPFlags(s.flags), s.modseq),
			tag + " OK STORE completed",
		}
	})

	f := newThreadFixture(t)
	mgr, err := jobs.NewManager(jobs.Options{Store: f.store, Clock: f.svc.clock})
	if err != nil {
		t.Fatal(err)
	}
	f.svc.jobs = mgr
	var userID string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	acctID := f.account(f.ws)
	inboxID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	f.exec(`UPDATE mail_folders SET uidvalidity = ?, highest_modseq = 10, last_synced_uid = ? WHERE id = ?`, uidValidity, int64(uid), inboxID)
	ids := f.insert(f.ws, acctID, inboxID, seedMsg{subject: "Undo race"}, seedMsg{subject: "Patch race"})
	msgID, patchMsgID := ids[0], ids[1]
	f.exec(`UPDATE mail_messages SET uidvalidity = ?, uid = ?, flags_json = '["\\Seen"]', is_read = 1, is_flagged = 0, modseq = 10 WHERE id = ?`, uidValidity, int64(uid), msgID)
	f.exec(`UPDATE mail_messages SET uidvalidity = ?, uid = ?, flags_json = '[]', is_read = 0, is_flagged = 0, modseq = 10 WHERE id = ?`, uidValidity, int64(uid+1), patchMsgID)

	// 1. Real ActOnMessages path: mark_unread immediately followed by flag.
	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action:     ActionMarkUnread,
		MessageIDs: []string{msgID},
	}); err != nil {
		t.Fatalf("ActOnMessages mark_unread: %v", err)
	}
	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action:     ActionFlag,
		MessageIDs: []string{msgID},
	}); err != nil {
		t.Fatalf("ActOnMessages flag: %v", err)
	}

	pendingRows, err := f.store.Queries().ListPendingMailFlagWrites(t.Context(), sql.NullString{String: f.ws, Valid: true})
	if err != nil {
		t.Fatal(err)
	}
	var queuedItems []storeFlagsItem
	for _, r := range pendingRows {
		var pl storeFlagsPayload
		if err := json.Unmarshal([]byte(r.PayloadJson), &pl); err != nil {
			t.Fatal(err)
		}
		for _, it := range pl.Items {
			if it.MessageID == msgID {
				queuedItems = append(queuedItems, it)
			}
		}
	}
	if len(queuedItems) != 2 {
		t.Fatalf("queued store_flags items for %s = %d, want 2", msgID, len(queuedItems))
	}
	for i, it := range queuedItems {
		if !slices.Equal(it.PriorFlags, []string{string(imap.FlagSeen)}) {
			t.Fatalf("queued item %d PriorFlags = %v, want [\\Seen]", i, it.PriorFlags)
		}
	}

	acctRow, err := f.store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{WorkspaceID: f.ws, ID: acctID})
	if err != nil {
		t.Fatal(err)
	}
	msgRow, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: msgID})
	if err != nil {
		t.Fatal(err)
	}
	sess := &triageSession{client: client, conn: wire, acct: acctRow}

	// Execute job2 BEFORE job1, then job1.
	if err := f.svc.storeAccountFlags(t.Context(), sess, map[string][]flagTarget{inboxID: {{item: queuedItems[1], row: msgRow}}}); err != nil {
		t.Fatalf("job2 storeAccountFlags: %v", err)
	}
	msgRow, err = f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: msgID})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.svc.storeAccountFlags(t.Context(), sess, map[string][]flagTarget{inboxID: {{item: queuedItems[0], row: msgRow}}}); err != nil {
		t.Fatalf("job1 storeAccountFlags: %v", err)
	}

	srv.mu.Lock()
	gotServerFlags := slices.Clone(srv.flags)
	srv.mu.Unlock()
	if !slices.Equal(gotServerFlags, []imap.Flag{imap.FlagFlagged}) {
		t.Fatalf("server flags = %v, want [\\Flagged]", gotServerFlags)
	}
	after, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: msgID})
	if err != nil {
		t.Fatal(err)
	}
	if after.IsRead != 0 || after.IsFlagged != 1 {
		t.Fatalf("local row after out-of-order jobs: read=%d flagged=%d, want 0 and 1", after.IsRead, after.IsFlagged)
	}

	// 2. Real UpdateMessage (PATCH is_read) path while a flag job is queued:
	// the PATCH job must inherit PriorFlags without \Flagged so it does not
	// treat the unapplied \Flagged as a server conflict.
	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action:     ActionFlag,
		MessageIDs: []string{patchMsgID},
	}); err != nil {
		t.Fatalf("ActOnMessages flag on patchMsg: %v", err)
	}
	markRead := true
	if _, err := f.svc.UpdateMessage(t.Context(), f.ws, userID, patchMsgID, UpdateMessageParams{IsRead: &markRead}); err != nil {
		t.Fatalf("UpdateMessage is_read=true: %v", err)
	}
	pendingRows, err = f.store.Queries().ListPendingMailFlagWrites(t.Context(), sql.NullString{String: f.ws, Valid: true})
	if err != nil {
		t.Fatal(err)
	}
	var patchItems []storeFlagsItem
	for _, r := range pendingRows {
		var pl storeFlagsPayload
		if err := json.Unmarshal([]byte(r.PayloadJson), &pl); err != nil {
			t.Fatal(err)
		}
		for _, it := range pl.Items {
			if it.MessageID == patchMsgID {
				patchItems = append(patchItems, it)
			}
		}
	}
	if len(patchItems) != 2 {
		t.Fatalf("queued store_flags items for %s = %d, want 2", patchMsgID, len(patchItems))
	}
	for i, it := range patchItems {
		if len(it.PriorFlags) != 0 {
			t.Fatalf("patch queued item %d PriorFlags = %v, want empty (unapplied \\Flagged cleared from prior)", i, it.PriorFlags)
		}
	}
}
