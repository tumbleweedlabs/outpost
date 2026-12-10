package mail

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

// A sync the User asks for while one is running may come after that run
// already read the folders it changed, so the running sync runs again when
// it ends. One that is only queued has read nothing yet and covers it.
func TestEnqueueAccountSyncDuringARunningSyncRunsItAgain(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	mgr, err := jobs.NewManager(jobs.Options{Store: f.store, Clock: f.svc.clock})
	if err != nil {
		t.Fatal(err)
	}
	f.svc.jobs = mgr
	acct := f.account(f.ws)
	var userID string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
		t.Fatal(err)
	}

	queued, err := f.svc.EnqueueAccountSync(t.Context(), f.ws, userID, acct)
	if err != nil {
		t.Fatal(err)
	}
	again, err := f.svc.EnqueueAccountSync(t.Context(), f.ws, userID, acct)
	if err != nil {
		t.Fatal(err)
	}
	if again.ID != queued.ID {
		t.Fatalf("second request got job %s, want the queued %s", again.ID, queued.ID)
	}
	if f.svc.takeSyncDirty(acct) {
		t.Fatal("a request while the sync is only queued asked for another run")
	}

	f.exec(`UPDATE jobs SET status = 'running' WHERE id = ?`, queued.ID)
	running, err := f.svc.EnqueueAccountSync(t.Context(), f.ws, userID, acct)
	if err != nil {
		t.Fatal(err)
	}
	if running.ID != queued.ID || running.Status != jobs.StatusRunning {
		t.Fatalf("request during the run got job %s (%s), want the running %s", running.ID, running.Status, queued.ID)
	}
	if !f.svc.takeSyncDirty(acct) {
		t.Fatal("a request while the sync is running did not ask for another run")
	}
}

// TestApplyFolderDeltaHoldsCheckpointWhenUserActsBeforeTx reproduces the race
// where a User changes a message's flags after sync read pending write-backs
// and before applyFolderDelta opens its WriteTx, while the server's flags
// still equal the old local snapshot (another device toggled \Seen on then off).
// The folder checkpoint must stay at the old mod-sequence so a subsequent
// User flag change cannot take the other device's mod-sequence as its base.
func TestApplyFolderDeltaHoldsCheckpointWhenUserActsBeforeTx(t *testing.T) {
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
	uid, err := serverAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Checkpoint race",
		Body:    "Body",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Read the initial UIDVALIDITY and HIGHESTMODSEQ from the fake server.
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
	uidValidity := int64(sel0.UIDValidity)
	m0 := sel0.HighestModSeq

	// Another device marks the message read and then unread again: server flags
	// return to empty (matching the old local snapshot), while modseq advances.
	if err := serverAcct.SetFlags("INBOX", []imap.UID{uid}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
		t.Fatal(err)
	}
	if err := serverAcct.SetFlags("INBOX", []imap.UID{uid}, imap.StoreFlagsDel, imap.FlagSeen); err != nil {
		t.Fatal(err)
	}
	sel2, err := c.Select("INBOX", &imap.SelectOptions{CondStore: true}).Wait()
	if err != nil {
		t.Fatal(err)
	}
	m2 := sel2.HighestModSeq
	if m2 <= m0 {
		t.Fatalf("server modseq did not advance: m0=%d m2=%d", m0, m2)
	}

	f := newThreadFixture(t)
	mgr, err := jobs.NewManager(jobs.Options{Store: f.store, Clock: f.svc.clock})
	if err != nil {
		t.Fatal(err)
	}
	f.svc.jobs = mgr
	acctID := f.account(f.ws)
	var userID string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	folderID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	f.exec(`UPDATE mail_folders SET uidvalidity = ?, highest_modseq = ?, last_synced_uid = ? WHERE id = ?`,
		uidValidity, int64(m0), int64(uid), folderID)
	msgID := f.insert(f.ws, acctID, folderID, seedMsg{subject: "Checkpoint race"})[0]
	f.exec(`UPDATE mail_messages SET uidvalidity = ?, uid = ?, flags_json = '[]', is_read = 0, version = 1 WHERE id = ?`,
		uidValidity, int64(uid), msgID)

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
	localRows, err := f.store.Queries().ListMailMessageFlagStates(t.Context(), sqlcgen.ListMailMessageFlagStatesParams{
		WorkspaceID: f.ws,
		FolderID:    folderID,
		Uidvalidity: uidValidity,
	})
	if err != nil {
		t.Fatal(err)
	}
	local := map[imap.UID]sqlcgen.ListMailMessageFlagStatesRow{
		uid: localRows[0],
	}
	delta := newFolderDelta()
	delta.flags[uid] = []imap.Flag{}

	// Simulate the User marking the message read right before applyFolderDelta
	// opens its WriteTx.
	isRead := true
	f.svc.beforeApplyDeltaTx = func() {
		f.svc.beforeApplyDeltaTx = nil
		if _, err := f.svc.UpdateMessage(t.Context(), f.ws, userID, msgID, UpdateMessageParams{IsRead: &isRead}); err != nil {
			t.Errorf("UpdateMessage during hook: %v", err)
		}
	}
	_, heldBack, _, err := f.svc.applyFolderDelta(t.Context(), acctRow, folderRow, uidValidity, local, delta, true, m2, int64(uid), false)
	if err != nil {
		t.Fatal(err)
	}
	if !heldBack {
		t.Fatal("applyFolderDelta reported heldBack=false, want true")
	}

	afterFolder, err := f.store.Queries().GetMailFolder(t.Context(), sqlcgen.GetMailFolderParams{
		WorkspaceID: f.ws,
		ID:          folderID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if afterFolder.HighestModseq != int64(m0) {
		t.Fatalf("folder highest_modseq = %d, want %d (must not advance past held-back change at %d)", afterFolder.HighestModseq, m0, m2)
	}

	// Now the User also stars the message; its write-back must take the old
	// checkpoint (m0), not the other device's mod-sequence (m2), so the server's
	// newer unread/unflagged state beats it.
	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action:     ActionFlag,
		MessageIDs: []string{msgID},
	}); err != nil {
		t.Fatal(err)
	}
	var payloadRaw string
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT payload_json FROM jobs WHERE workspace_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
		f.ws, KindStoreFlags).Scan(&payloadRaw); err != nil {
		t.Fatal(err)
	}
	var payload storeFlagsPayload
	if err := json.Unmarshal([]byte(payloadRaw), &payload); err != nil {
		t.Fatal(err)
	}
	msgRow, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{
		WorkspaceID: f.ws,
		ID:          msgID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.svc.storeMessageFlags(t.Context(), c, nil, acctRow, afterFolder, flagTarget{
		item: payload.Items[0],
		row:  msgRow,
	}, true); err != nil {
		t.Fatal(err)
	}

	serverFlags, err := serverAcct.MessageFlags("INBOX", uid)
	if err != nil {
		t.Fatal(err)
	}
	serverFlags = slices.DeleteFunc(serverFlags, func(fl imap.Flag) bool { return fl == `\Recent` })
	if len(serverFlags) != 0 {
		t.Fatalf("server flags = %v, want empty (other device's newer state must win)", serverFlags)
	}
}
