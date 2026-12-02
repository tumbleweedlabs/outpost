package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"slices"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// KindMoveMessages moves messages between folders on the IMAP server with
	// UID MOVE, or COPY, STORE \Deleted and EXPUNGE where MOVE is missing.
	KindMoveMessages = "mail.move_messages"
	// KindDeleteMessages deletes messages for good from Trash or Spam on the
	// IMAP server.
	KindDeleteMessages = "mail.delete_messages"

	moveJobMaxAttempts = 10
	flagJobMaxAttempts = 20
	// triageSpareAttempts are attempts a triage job keeps beyond its last real
	// try. The job manager fails a job whose last attempt was cut off (a
	// restart, a lost lease) without running its handler again, so without
	// them nothing would put the local copy back in line with the server.
	triageSpareAttempts = 2
	triageJobBudget     = 2 * time.Minute
)

// finalTriageAttempt reports whether this attempt is the job's last real try.
// The spare attempts after it only run when that try was cut off.
func finalTriageAttempt(job jobs.Job) bool {
	return job.Attempts >= job.MaxAttempts-triageSpareAttempts
}

// giveUp ends a triage job after its last real try, so the spare attempts
// stay unused.
func giveUp(job jobs.Job, err error) error {
	if err != nil && finalTriageAttempt(job) {
		return jobs.Permanent(err)
	}
	return err
}

// moveJobItem is one message a move job carries: where it was on the server,
// and the placeholder position it waits at in the destination until the
// server names its new UID.
type moveJobItem struct {
	MessageID       string `json:"message_id"`
	UID             int64  `json:"uid"`
	MessageIDHeader string `json:"message_id_header,omitempty"`
	PlaceholderUID  int64  `json:"placeholder_uid"`
	// Unseen clears the message's read flag once it is in the destination,
	// for mail that comes back from Snooze unread.
	Unseen bool `json:"unseen,omitempty"`
}

// moveJobPayload moves messages from one folder to another in one account.
// The source UIDs are only valid under UIDValidity.
type moveJobPayload struct {
	AccountID      string        `json:"account_id"`
	SourceFolderID string        `json:"source_folder_id"`
	UIDValidity    int64         `json:"uidvalidity"`
	DestFolderID   string        `json:"dest_folder_id"`
	Items          []moveJobItem `json:"items"`
}

// moveJobProgress is what a move job without MOVE saves before it copies,
// so a retry can tell its own copies from other mail that shares a
// Message-ID. DestUIDNext is the destination's UIDNEXT before the first copy:
// every copy the job made has a UID at or above it. Copied holds the new UID
// of each message the server named in COPYUID.
type moveJobProgress struct {
	DestUIDValidity uint32            `json:"dest_uidvalidity,omitempty"`
	DestUIDNext     uint32            `json:"dest_uidnext,omitempty"`
	Copied          map[string]uint32 `json:"copied,omitempty"`
}

func (p moveJobProgress) save(ctx context.Context, rc jobs.RunContext) error {
	if rc.UpdateProgress == nil {
		return nil
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return rc.UpdateProgress(ctx, raw)
}

type deleteJobItem struct {
	MessageID string `json:"message_id"`
	UID       int64  `json:"uid"`
}

// deleteJobPayload deletes messages for good from one folder.
type deleteJobPayload struct {
	AccountID   string          `json:"account_id"`
	FolderID    string          `json:"folder_id"`
	UIDValidity int64           `json:"uidvalidity"`
	Items       []deleteJobItem `json:"items"`
}

// storeFlagsItem is one message a flag write-back carries. PriorFlags are the
// message's flags before the User's change, and BaseModSeq the mod-sequence
// Outpost had seen when the User made it, valid only under BaseUIDValidity.
// An item with no FolderID was queued before #312 and writes \Seen only.
type storeFlagsItem struct {
	MessageID       string   `json:"message_id"`
	FolderID        string   `json:"folder_id,omitempty"`
	BaseUIDValidity int64    `json:"base_uidvalidity,omitempty"`
	BaseModSeq      int64    `json:"base_modseq,omitempty"`
	PriorFlags      []string `json:"prior_flags,omitempty"`
}

func (s *Service) registerTriageJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	if err := mgr.Register(KindMoveMessages, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runMoveMessagesJob)); err != nil {
		return err
	}
	return mgr.Register(KindDeleteMessages, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runDeleteMessagesJob))
}

// lockMessages holds the per-message write-back locks for every ID, taken in
// a fixed order so two jobs never wait on each other.
func (s *Service) lockMessages(ids []string) func() {
	sorted := slices.Clone(ids)
	slices.Sort(sorted)
	sorted = slices.Compact(sorted)
	unlocks := make([]func(), 0, len(sorted))
	for _, mid := range sorted {
		unlocks = append(unlocks, s.lockMessageFlagSync(mid))
	}
	return func() {
		for i := len(unlocks) - 1; i >= 0; i-- {
			unlocks[i]()
		}
	}
}

// triageSession is a logged-in IMAP connection for a triage job.
type triageSession struct {
	client *imapclient.Client
	conn   net.Conn
	acct   sqlcgen.GetMailAccountForSyncRow
}

// openTriageSession waits for the account's command connection, then
// connects and logs in to one Mail Account. The returned context carries the
// job's time budget, which starts once the connection is ours, so a long
// sync ahead in the queue never uses it up; use it for the session's work.
// closeFn logs out and gives the connection back. It returns a nil session
// when the account or its User is gone, so the job has nothing left to do.
func (s *Service) openTriageSession(ctx context.Context, workspaceID, accountID string) (_ *triageSession, _ context.Context, closeFn func(), err error) {
	opCtx, stopOp := s.trackAccountOp(ctx, workspaceID, accountID)
	releaseSlot, err := s.acquireCommandSlot(opCtx, accountID)
	if err != nil {
		stopOp()
		return nil, ctx, nil, err
	}
	ctx, cancel := context.WithTimeout(opCtx, triageJobBudget)
	defer func() {
		if closeFn == nil {
			cancel()
			releaseSlot()
			stopOp()
		}
	}()
	// The account and User are read once the connection is ours, so a User
	// suspended or an account changed while this waited is seen.
	acct, err := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: workspaceID,
		ID:          accountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ctx, nil, nil
	}
	if err != nil {
		return nil, ctx, nil, err
	}
	if acct.UserStatus != "active" || isLocalAccount(acct.Protocol) {
		return nil, ctx, nil, nil
	}
	if acct.CredentialCipher == "" || acct.State == accountStatePaused {
		// Keep the job queued while the User reconnects the Mail Account.
		return nil, ctx, nil, ErrMailAccountNeedsReconnect
	}
	creds, err := s.AccountCredentials(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		return nil, ctx, nil, err
	}
	client, conn, err := s.DialIMAP(ctx, IMAPConnectConfig{
		WorkspaceID: acct.WorkspaceID,
		AccountID:   acct.ID,
		Host:        acct.ImapHost,
		Port:        int(acct.ImapPort),
		Security:    acct.ImapSecurity,
		Username:    acct.ImapUsername,
		Password:    creds.IMAPPassword,
	})
	if err != nil {
		return nil, ctx, nil, err
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stopWatch := cancelConnOnDone(ctx, conn)
	logout := func() {
		stopWatch()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		_ = client.Logout().Wait()
		_ = client.Close()
	}
	if err := s.imapLogin(ctx, client, acct.ImapUsername, &creds); err != nil {
		logout()
		// A refused password pauses the account; a throttle or outage keeps
		// the job retrying.
		return nil, ctx, nil, s.loginFailed(ctx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
	}
	return &triageSession{client: client, conn: conn, acct: acct}, ctx, func() {
		logout()
		cancel()
		releaseSlot()
		stopOp()
	}, nil
}

// presentUIDs returns which of uids the selected mailbox still holds.
func presentUIDs(c *imapclient.Client, uids []imap.UID) (map[imap.UID]bool, error) {
	out := map[imap.UID]bool{}
	if len(uids) == 0 {
		return out, nil
	}
	var set imap.UIDSet
	set.AddNum(uids...)
	data, err := c.UIDSearch(&imap.SearchCriteria{UID: []imap.UIDSet{set}}, nil).Wait()
	if err != nil {
		return nil, fmt.Errorf("imap uid search: %w", err)
	}
	for _, uid := range data.AllUIDs() {
		out[uid] = true
	}
	return out, nil
}

// expungeOwn removes the messages Outpost marked \Deleted in the selected
// mailbox. Without UID EXPUNGE, other messages a different client marked
// \Deleted lose the mark for the one EXPUNGE and get it back straight after
// (RFC 4315, section 1), so mail that client meant to keep until it
// expunges is never removed.
func expungeOwn(c *imapclient.Client, uids imap.UIDSet) error {
	if c.Caps().Has(imap.CapUIDPlus) {
		if err := c.UIDExpunge(uids).Close(); err != nil {
			return fmt.Errorf("imap uid expunge: %w", err)
		}
		return nil
	}
	data, err := c.UIDSearch(&imap.SearchCriteria{Flag: []imap.Flag{imap.FlagDeleted}}, nil).Wait()
	if err != nil {
		return fmt.Errorf("imap search deleted: %w", err)
	}
	var others imap.UIDSet
	for _, uid := range data.AllUIDs() {
		if !uids.Contains(uid) {
			others.AddNum(uid)
		}
	}
	if len(others) > 0 {
		if err := c.Store(others, &imap.StoreFlags{Op: imap.StoreFlagsDel, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
			return fmt.Errorf("imap store -\\Deleted: %w", err)
		}
	}
	expErr := c.Expunge().Close()
	if len(others) > 0 {
		if err := markDeleted(c, others); err != nil {
			return errors.Join(expErr, err)
		}
	}
	if expErr != nil {
		return fmt.Errorf("imap expunge: %w", expErr)
	}
	return nil
}

func markDeleted(c *imapclient.Client, uids imap.UIDSet) error {
	if err := c.Store(uids, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
		return fmt.Errorf("imap store \\Deleted: %w", err)
	}
	return nil
}

// destLoc is where the server put a moved message.
type destLoc struct {
	uidValidity uint32
	uid         imap.UID
}

// pairUIDs maps each source UID of a COPYUID response to its new UID.
func pairUIDs(src, dst imap.NumSet, uidValidity uint32, out map[imap.UID]destLoc) {
	s, ok1 := src.(imap.UIDSet)
	d, ok2 := dst.(imap.UIDSet)
	if !ok1 || !ok2 || uidValidity == 0 {
		return
	}
	sn, ok1 := s.Nums()
	dn, ok2 := d.Nums()
	if !ok1 || !ok2 || len(sn) != len(dn) {
		return
	}
	for i := range sn {
		out[sn[i]] = destLoc{uidValidity: uidValidity, uid: dn[i]}
	}
}

// findByHeader looks up messages in the selected mailbox by Message-ID and
// returns the newest UID for each item found. A minUID above zero only looks
// at UIDs from minUID up.
func findByHeader(c *imapclient.Client, uidValidity uint32, minUID imap.UID, items []moveJobItem, out map[string]destLoc) error {
	for _, it := range items {
		if it.MessageIDHeader == "" {
			continue
		}
		criteria := &imap.SearchCriteria{
			Header: []imap.SearchCriteriaHeaderField{{Key: "Message-ID", Value: it.MessageIDHeader}},
		}
		if minUID > 0 {
			criteria.UID = []imap.UIDSet{{imap.UIDRange{Start: minUID, Stop: 0}}}
		}
		data, err := c.UIDSearch(criteria, nil).Wait()
		if err != nil {
			return fmt.Errorf("imap search Message-ID: %w", err)
		}
		if uids := data.AllUIDs(); len(uids) > 0 {
			out[it.MessageID] = destLoc{uidValidity: uidValidity, uid: slices.Max(uids)}
		}
	}
	return nil
}

func (s *Service) runMoveMessagesJob(ctx context.Context, rc jobs.RunContext) error {
	var p moveJobPayload
	if err := json.Unmarshal(rc.Job.Payload, &p); err != nil || p.AccountID == "" || len(p.Items) == 0 {
		return jobs.Permanent(errors.New("invalid move job payload"))
	}
	ids := make([]string, len(p.Items))
	for i, it := range p.Items {
		ids[i] = it.MessageID
	}
	unlock := s.lockMessages(ids)
	defer unlock()

	err := s.moveMessages(ctx, rc, p)
	if err != nil && finalTriageAttempt(rc.Job) {
		// The server still has the mail where it was: show it there again.
		if rerr := s.settleMove(context.WithoutCancel(ctx), rc.Job.WorkspaceID, p, nil, true, nil); rerr != nil {
			return errors.Join(err, rerr)
		}
		// Mail a wake could not bring back tries again later.
		if rerr := s.retryFailedWake(context.WithoutCancel(ctx), rc.Job.WorkspaceID, p); rerr != nil {
			return errors.Join(err, rerr)
		}
	}
	return giveUp(rc.Job, err)
}

func (s *Service) moveMessages(ctx context.Context, rc jobs.RunContext, p moveJobPayload) error {
	ws := rc.Job.WorkspaceID
	q := s.store.Queries()
	// The folders are read again once the connection is held: a folder can
	// be renamed or deleted while the job waits for it.
	folders := func(ctx context.Context) (src, dest sqlcgen.MailFolder, gone bool, err error) {
		src, err = q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.SourceFolderID})
		srcErr := err
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return src, dest, false, err
		}
		dest, err = q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.DestFolderID})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return src, dest, false, err
		}
		return src, dest, srcErr != nil || err != nil, nil
	}
	if _, _, gone, err := folders(ctx); err != nil || gone {
		if err != nil {
			return err
		}
		// A folder was removed: drop the placeholders and let sync find the mail.
		return s.settleMove(ctx, ws, p, nil, false, rc.CompleteTx)
	}

	sess, ctx, closeFn, err := s.openTriageSession(ctx, ws, p.AccountID)
	if err != nil || sess == nil {
		return err
	}
	defer closeFn()
	c := sess.client
	src, dest, removed, err := folders(ctx)
	if err != nil {
		return err
	}
	if removed {
		return s.settleMove(ctx, ws, p, nil, false, rc.CompleteTx)
	}

	sel, err := c.Select(src.ImapName, nil).Wait()
	if err != nil {
		return fmt.Errorf("select %s: %w", src.ImapName, err)
	}
	if int64(sel.UIDValidity) != p.UIDValidity {
		// Every UID in the source changed. Sync fetches the folder again, so
		// the placeholders go and the mail shows up wherever it is.
		return s.settleMove(ctx, ws, p, nil, false, rc.CompleteTx)
	}
	uids := make([]imap.UID, len(p.Items))
	for i, it := range p.Items {
		uids[i] = imap.UID(it.UID)
	}
	present, err := presentUIDs(c, uids)
	if err != nil {
		return err
	}

	hasMove := c.Caps().Has(imap.CapMove)
	var prog moveJobProgress
	if len(rc.Job.Progress) > 0 {
		_ = json.Unmarshal(rc.Job.Progress, &prog)
	}
	mapped := map[string]destLoc{}
	// Mail no longer at its source UID may already be in the destination: an
	// earlier attempt moved it, or another device did. On a retry without
	// MOVE, an earlier attempt may also have copied mail it did not get to
	// remove from the source. Only this job's own copies count for that, since
	// the original is removed once its copy is found: the UID the server named
	// for the copy, or a Message-ID match among the UIDs the job's copies took.
	var gone, copiedBefore []moveJobItem
	for _, it := range p.Items {
		switch {
		case !present[imap.UID(it.UID)]:
			gone = append(gone, it)
		case !hasMove && prog.DestUIDNext > 0:
			copiedBefore = append(copiedBefore, it)
		}
	}
	if len(gone)+len(copiedBefore) > 0 {
		dsel, err := c.Select(dest.ImapName, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			return fmt.Errorf("examine %s: %w", dest.ImapName, err)
		}
		sameDest := dsel.UIDValidity == prog.DestUIDValidity
		if sameDest && len(prog.Copied) > 0 {
			var known []imap.UID
			for _, it := range append(slices.Clone(gone), copiedBefore...) {
				if uid, ok := prog.Copied[it.MessageID]; ok {
					known = append(known, imap.UID(uid))
				}
			}
			still, err := presentUIDs(c, known)
			if err != nil {
				return err
			}
			for mid, uid := range prog.Copied {
				if still[imap.UID(uid)] {
					mapped[mid] = destLoc{uidValidity: dsel.UIDValidity, uid: imap.UID(uid)}
				}
			}
		}
		unmapped := func(items []moveJobItem) []moveJobItem {
			return slices.DeleteFunc(slices.Clone(items), func(it moveJobItem) bool {
				_, ok := mapped[it.MessageID]
				return ok
			})
		}
		if err := findByHeader(c, dsel.UIDValidity, 0, unmapped(gone), mapped); err != nil {
			return err
		}
		if sameDest {
			if err := findByHeader(c, dsel.UIDValidity, imap.UID(prog.DestUIDNext), unmapped(copiedBefore), mapped); err != nil {
				return err
			}
		}
		if sel, err = c.Select(src.ImapName, nil).Wait(); err != nil {
			return fmt.Errorf("select %s: %w", src.ImapName, err)
		}
		if int64(sel.UIDValidity) != p.UIDValidity {
			return s.settleMove(ctx, ws, p, nil, false, rc.CompleteTx)
		}
	}

	var all, toCopy imap.UIDSet
	var moved []moveJobItem
	for _, it := range p.Items {
		uid := imap.UID(it.UID)
		if !present[uid] {
			continue
		}
		all.AddNum(uid)
		moved = append(moved, it)
		if _, done := mapped[it.MessageID]; !done {
			toCopy.AddNum(uid)
		}
	}
	byUID := map[imap.UID]destLoc{}
	if len(all) > 0 {
		if hasMove {
			data, err := c.Move(all, dest.ImapName).Wait()
			if err != nil {
				return fmt.Errorf("imap move to %s: %w", dest.ImapName, err)
			}
			pairUIDs(data.SourceUIDs, data.DestUIDs, data.UIDValidity, byUID)
		} else {
			if len(toCopy) > 0 {
				status, err := c.Status(dest.ImapName, &imap.StatusOptions{UIDNext: true, UIDValidity: true}).Wait()
				if err != nil {
					return fmt.Errorf("imap status %s: %w", dest.ImapName, err)
				}
				if prog.DestUIDNext == 0 || prog.DestUIDValidity != status.UIDValidity {
					prog = moveJobProgress{DestUIDValidity: status.UIDValidity, DestUIDNext: uint32(status.UIDNext)}
					if err := prog.save(ctx, rc); err != nil {
						return err
					}
				}
				data, err := c.Copy(toCopy, dest.ImapName).Wait()
				if err != nil {
					return fmt.Errorf("imap copy to %s: %w", dest.ImapName, err)
				}
				pairUIDs(data.SourceUIDs, data.DestUIDs, data.UIDValidity, byUID)
				if data.UIDValidity == prog.DestUIDValidity {
					for _, it := range moved {
						if loc, ok := byUID[imap.UID(it.UID)]; ok {
							if prog.Copied == nil {
								prog.Copied = map[string]uint32{}
							}
							prog.Copied[it.MessageID] = uint32(loc.uid)
						}
					}
					if len(prog.Copied) > 0 {
						if err := prog.save(ctx, rc); err != nil {
							return err
						}
					}
				}
			}
			// The copy is safe on the server before the original is removed.
			if err := markDeleted(c, all); err != nil {
				return err
			}
			if err := expungeOwn(c, all); err != nil {
				return err
			}
		}
	}
	var unnamed []moveJobItem
	for _, it := range moved {
		if loc, ok := byUID[imap.UID(it.UID)]; ok {
			mapped[it.MessageID] = loc
		} else if _, ok := mapped[it.MessageID]; !ok {
			unnamed = append(unnamed, it)
		}
	}
	if len(unnamed) > 0 {
		// No COPYUID: find the new UIDs by Message-ID.
		dsel, err := c.Select(dest.ImapName, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			return fmt.Errorf("examine %s: %w", dest.ImapName, err)
		}
		var minUID imap.UID
		if prog.DestUIDValidity == dsel.UIDValidity {
			minUID = imap.UID(prog.DestUIDNext)
		}
		if err := findByHeader(c, dsel.UIDValidity, minUID, unnamed, mapped); err != nil {
			return err
		}
	}
	if err := clearSeenInDest(c, dest.ImapName, p.Items, mapped); err != nil {
		return err
	}
	return s.settleMove(ctx, ws, p, mapped, false, rc.CompleteTx)
}

// clearSeenInDest clears the read flag of the moved messages marked Unseen,
// at their new UIDs in the destination.
func clearSeenInDest(c *imapclient.Client, destName string, items []moveJobItem, mapped map[string]destLoc) error {
	var set imap.UIDSet
	var validity uint32
	for _, it := range items {
		loc, ok := mapped[it.MessageID]
		if !it.Unseen || !ok {
			continue
		}
		set.AddNum(loc.uid)
		validity = loc.uidValidity
	}
	if len(set) == 0 {
		return nil
	}
	sel, err := c.Select(destName, nil).Wait()
	if err != nil {
		return fmt.Errorf("select %s: %w", destName, err)
	}
	if sel.UIDValidity != validity {
		return nil
	}
	if err := c.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsDel, Silent: true, Flags: []imap.Flag{imap.FlagSeen}}, nil).Close(); err != nil {
		return fmt.Errorf("imap store -flags \\Seen in %s: %w", destName, err)
	}
	return nil
}

// settleMove records where a move job's messages ended up. A mapped message
// takes its server position under the same ID. An unmapped one goes back to
// its source position when restore is set (the server never moved it), or
// is dropped for sync to find again.
func (s *Service) settleMove(
	ctx context.Context,
	ws string,
	p moveJobPayload,
	mapped map[string]destLoc,
	restore bool,
	complete func(context.Context, *sqlcgen.Queries, json.RawMessage) error,
) error {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	touched := map[string]map[string]bool{p.AccountID: {p.SourceFolderID: true, p.DestFolderID: true}}
	var last wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		last = wsync.Change{}
		record := func(messageID, folderID string, version int64, op wsync.Op) error {
			in := wsync.AppendInput{
				WorkspaceID:  ws,
				Pillar:       "mail",
				ResourceType: "mail_message",
				ResourceID:   messageID,
				ParentID:     folderID,
				Op:           op,
			}
			if op == wsync.OpUpsert {
				in.ETag = mailMessageETag(messageID, version)
			}
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, in)
			last = ch
			return err
		}
		resync := false
		for _, it := range p.Items {
			row, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: ws, ID: it.MessageID})
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			if row.FolderID != p.DestFolderID || row.Uidvalidity != 0 || row.Uid != it.PlaceholderUID {
				continue // Settled by an earlier attempt.
			}
			to := sqlcgen.SetMailMessageLocationParams{
				UpdatedAt:       nowStr,
				WorkspaceID:     ws,
				ID:              it.MessageID,
				FromFolderID:    p.DestFolderID,
				FromUidvalidity: 0,
				FromUid:         it.PlaceholderUID,
			}
			if loc, ok := mapped[it.MessageID]; ok {
				to.FolderID, to.Uidvalidity, to.Uid = p.DestFolderID, int64(loc.uidValidity), int64(loc.uid)
			} else if restore {
				to.FolderID, to.Uidvalidity, to.Uid = p.SourceFolderID, p.UIDValidity, it.UID
			} else {
				if err := q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{WorkspaceID: ws, ID: it.MessageID}); err != nil {
					return err
				}
				resync = true
				if err := record(it.MessageID, p.DestFolderID, 0, wsync.OpDelete); err != nil {
					return err
				}
				continue
			}
			// Sync may already hold the server's copy at that position under
			// another ID. The moved message keeps its own ID.
			other, err := q.GetMailMessageIDAt(ctx, sqlcgen.GetMailMessageIDAtParams{
				WorkspaceID: ws, FolderID: to.FolderID, Uidvalidity: to.Uidvalidity, Uid: to.Uid,
			})
			switch {
			case errors.Is(err, sql.ErrNoRows):
			case err != nil:
				return err
			default:
				if err := q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{WorkspaceID: ws, ID: other}); err != nil {
					return err
				}
				if err := record(other, to.FolderID, 0, wsync.OpDelete); err != nil {
					return err
				}
			}
			n, err := q.SetMailMessageLocation(ctx, to)
			if err != nil {
				return err
			}
			if n > 0 {
				if err := record(it.MessageID, to.FolderID, row.Version+1, wsync.OpUpsert); err != nil {
					return err
				}
			}
		}
		if resync && s.jobs != nil {
			// A dropped message is no longer at its source UID; sync finds it
			// as new mail wherever the server holds it now.
			if _, err := s.enqueueSyncAccountTx(ctx, q, ws, p.AccountID); err != nil {
				return err
			}
		}
		if err := refreshTouchedFolders(ctx, q, s.clock, ws, nowStr, touched, func(ch wsync.Change) { last = ch }); err != nil {
			return err
		}
		if complete != nil {
			return complete(ctx, q, nil)
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.publishTouchedCounts(ctx, ws, touched)
	if last.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(last)
	}
	return nil
}

func (s *Service) runDeleteMessagesJob(ctx context.Context, rc jobs.RunContext) error {
	var p deleteJobPayload
	if err := json.Unmarshal(rc.Job.Payload, &p); err != nil || p.AccountID == "" || p.FolderID == "" || len(p.Items) == 0 {
		return jobs.Permanent(errors.New("invalid delete job payload"))
	}
	err := s.deleteMessages(ctx, rc.Job.WorkspaceID, p)
	if err != nil && finalTriageAttempt(rc.Job) {
		// The delete never reached the server: reset the folder's sync point so
		// sync restores any message the server still holds.
		if rerr := s.reconcileFolders(context.WithoutCancel(ctx), rc.Job.WorkspaceID, p.AccountID, []string{p.FolderID}); rerr != nil {
			return errors.Join(err, rerr)
		}
	}
	return giveUp(rc.Job, err)
}

func (s *Service) deleteMessages(ctx context.Context, ws string, p deleteJobPayload) error {
	f, err := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.FolderID})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if !hiddenRole(f.Role) {
		// Deleting for good happens only in Trash and Spam. The folder's role
		// changed since: leave the server alone and let sync restore the mail.
		return s.reconcileFolders(ctx, ws, p.AccountID, []string{p.FolderID})
	}

	sess, ctx, closeFn, err := s.openTriageSession(ctx, ws, p.AccountID)
	if err != nil || sess == nil {
		return err
	}
	defer closeFn()
	c := sess.client

	sel, err := c.Select(f.ImapName, nil).Wait()
	if err != nil {
		return fmt.Errorf("select %s: %w", f.ImapName, err)
	}
	if int64(sel.UIDValidity) != p.UIDValidity {
		// The UIDs no longer name these messages; never delete by them, and
		// reconcile the folder so sync restores what the server still holds.
		return s.reconcileFolders(ctx, ws, p.AccountID, []string{p.FolderID})
	}
	uids := make([]imap.UID, len(p.Items))
	for i, it := range p.Items {
		uids[i] = imap.UID(it.UID)
	}
	present, err := presentUIDs(c, uids)
	if err != nil {
		return err
	}
	var set imap.UIDSet
	for _, uid := range uids {
		if present[uid] {
			set.AddNum(uid)
		}
	}
	if len(set) == 0 {
		return nil
	}
	if err := markDeleted(c, set); err != nil {
		return err
	}
	return expungeOwn(c, set)
}

// reconcileFolders clears the named folders' sync checkpoints and queues an
// account sync so local rows and flags match the server again.
func (s *Service) reconcileFolders(ctx context.Context, ws, accountID string, folderIDs []string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: ws, ID: accountID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && fresh.UserStatus != "active") {
			return nil
		}
		if err != nil {
			return err
		}
		for _, fid := range folderIDs {
			if err := q.ResetMailFolderSyncState(ctx, sqlcgen.ResetMailFolderSyncStateParams{
				WorkspaceID: ws,
				ID:          fid,
			}); err != nil {
				return err
			}
		}
		if s.jobs == nil {
			return nil
		}
		_, err = s.enqueueSyncAccountTx(ctx, q, ws, accountID)
		return err
	})
}

// flagPair is the two flags Outpost changes.
type flagPair struct{ seen, flagged bool }

func flagPairOf[F ~string](flags []F) flagPair {
	var p flagPair
	for _, f := range flags {
		switch canonicalFlag(imap.Flag(f)) {
		case imap.FlagSeen:
			p.seen = true
		case imap.FlagFlagged:
			p.flagged = true
		}
	}
	return p
}

type flagTarget struct {
	item storeFlagsItem
	row  sqlcgen.MailMessage
}

// runStoreFlagsJob writes read and flag changes made in Outpost to the
// server. When another device changed the message's other flag since, the
// server wins and Outpost takes the server's flags.
func (s *Service) runStoreFlagsJob(ctx context.Context, rc jobs.RunContext) error {
	var p storeFlagsPayload
	if err := json.Unmarshal(rc.Job.Payload, &p); err != nil {
		return jobs.Permanent(errors.New("invalid store_flags job payload"))
	}
	items := p.Items
	if len(items) == 0 && p.MessageID != "" {
		items = []storeFlagsItem{{MessageID: p.MessageID}}
	}
	if len(items) == 0 {
		return jobs.Permanent(errors.New("invalid store_flags job payload"))
	}
	ids := make([]string, len(items))
	for i, it := range items {
		ids[i] = it.MessageID
	}
	unlock := s.lockMessages(ids)
	defer unlock()

	ws := rc.Job.WorkspaceID
	q := s.store.Queries()
	// account -> folder -> targets
	byAccount := map[string]map[string][]flagTarget{}
	moving := false
	for _, it := range items {
		row, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: ws, ID: it.MessageID})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		if row.Uidvalidity == 0 {
			moving = true // Written once its move names the new UID.
			continue
		}
		folders, ok := byAccount[row.MailAccountID]
		if !ok {
			folders = map[string][]flagTarget{}
			byAccount[row.MailAccountID] = folders
		}
		folders[row.FolderID] = append(folders[row.FolderID], flagTarget{item: it, row: row})
	}

	var runErr error
	for _, accountID := range sortedKeys(keysOf(byAccount)) {
		sess, sessCtx, closeFn, err := s.openTriageSession(ctx, ws, accountID)
		if err != nil {
			runErr = err
			break
		}
		if sess == nil {
			continue
		}
		err = s.storeAccountFlags(sessCtx, sess, byAccount[accountID])
		closeFn()
		if err != nil {
			runErr = err
			break
		}
	}
	if runErr == nil && moving {
		runErr = errors.New("a message is still being moved; its flags are written once the move finishes")
	}
	if runErr != nil && finalTriageAttempt(rc.Job) {
		// The flag write never reached the server: reset each affected folder's
		// sync point so the next sync restores the server's flags.
		for _, accountID := range sortedKeys(keysOf(byAccount)) {
			if rerr := s.reconcileFolders(context.WithoutCancel(ctx), ws, accountID, sortedKeys(keysOf(byAccount[accountID]))); rerr != nil {
				runErr = errors.Join(runErr, rerr)
			}
		}
	}
	return giveUp(rc.Job, runErr)
}

func keysOf[V any](m map[string]V) map[string]bool {
	out := make(map[string]bool, len(m))
	for k := range m {
		out[k] = true
	}
	return out
}

func (s *Service) storeAccountFlags(ctx context.Context, sess *triageSession, folders map[string][]flagTarget) error {
	c := sess.client
	ws := sess.acct.WorkspaceID
	condstore := c.Caps().Has(imap.CapCondStore)
	for _, folderID := range sortedKeys(keysOf(folders)) {
		f, err := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: folderID})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		var opts *imap.SelectOptions
		if condstore {
			opts = &imap.SelectOptions{CondStore: true}
		}
		sel, err := c.Select(f.ImapName, opts).Wait()
		if err != nil {
			return fmt.Errorf("select %s for flag write-back: %w", f.ImapName, err)
		}
		for _, t := range folders[folderID] {
			if int64(sel.UIDValidity) != t.row.Uidvalidity {
				continue // The UID no longer names this message; sync refetches the folder.
			}
			if err := s.storeMessageFlags(ctx, c, sess.acct, f, t, condstore); err != nil {
				return err
			}
		}
	}
	return nil
}

func fetchFlags(c *imapclient.Client, uid imap.UID, modseq bool) ([]imap.Flag, uint64, bool, error) {
	var set imap.UIDSet
	set.AddNum(uid)
	msgs, err := c.Fetch(set, &imap.FetchOptions{UID: true, Flags: true, ModSeq: modseq}).Collect()
	if err != nil {
		return nil, 0, false, fmt.Errorf("imap fetch flags uid %d: %w", uid, err)
	}
	for _, m := range msgs {
		if m.UID == uid {
			return m.Flags, m.ModSeq, true, nil
		}
	}
	return nil, 0, false, nil
}

type storeResult struct {
	modSeq   uint64
	flags    []imap.Flag
	hasFlags bool
}

// storeFlag writes flags on one message. For a conditional store
// (unchangedSince > 0), it asks for the untagged FETCH response so a CONDSTORE
// server reports the exact mod-sequence of this write (RFC 7162 §3.1.3) rather
// than relying on a later FETCH that could observe another device's change.
func storeFlag(c *imapclient.Client, uid imap.UID, op imap.StoreFlagsOp, flags []imap.Flag, unchangedSince uint64) (storeResult, error) {
	var set imap.UIDSet
	set.AddNum(uid)
	sf := &imap.StoreFlags{Op: op, Silent: unchangedSince == 0, Flags: flags}
	var opts *imap.StoreOptions
	if unchangedSince > 0 {
		opts = &imap.StoreOptions{UnchangedSince: unchangedSince}
	}
	cmd := c.Store(set, sf, opts)
	var res storeResult
	for {
		msg := cmd.Next()
		if msg == nil {
			break
		}
		var (
			gotUID   imap.UID
			gotMod   uint64
			gotFlags []imap.Flag
			hasFlags bool
		)
		for {
			item := msg.Next()
			if item == nil {
				break
			}
			switch data := item.(type) {
			case imapclient.FetchItemDataUID:
				gotUID = data.UID
			case imapclient.FetchItemDataFlags:
				gotFlags = data.Flags
				hasFlags = true
			case imapclient.FetchItemDataModSeq:
				gotMod = data.ModSeq
			}
		}
		if gotUID == uid {
			res = storeResult{modSeq: gotMod, flags: gotFlags, hasFlags: hasFlags}
		}
	}
	if err := cmd.Close(); err != nil {
		return storeResult{}, fmt.Errorf("imap store flags uid %d: %w", uid, err)
	}
	return res, nil
}

// storeMessageFlags writes one message's read and flag state.
func (s *Service) storeMessageFlags(ctx context.Context, c *imapclient.Client, acct sqlcgen.GetMailAccountForSyncRow, f sqlcgen.MailFolder, t flagTarget, condstore bool) error {
	uid := imap.UID(t.row.Uid)
	desired := flagPair{seen: t.row.IsRead != 0, flagged: t.row.IsFlagged != 0}
	if t.item.FolderID == "" {
		// Queued before #312: write \Seen as it stands.
		op := imap.StoreFlagsDel
		if desired.seen {
			op = imap.StoreFlagsAdd
		}
		_, err := storeFlag(c, uid, op, []imap.Flag{imap.FlagSeen}, 0)
		return err
	}
	prior := flagPairOf(t.item.PriorFlags)
	intendSeen := prior.seen != desired.seen
	intendFlagged := prior.flagged != desired.flagged
	if !intendSeen && !intendFlagged {
		return nil // The User changed it back before this ran.
	}
	// needed lists the stores that take the server from have to desired.
	needed := func(have flagPair) (add, del []imap.Flag) {
		if intendSeen && have.seen != desired.seen {
			if desired.seen {
				add = append(add, imap.FlagSeen)
			} else {
				del = append(del, imap.FlagSeen)
			}
		}
		if intendFlagged && have.flagged != desired.flagged {
			if desired.flagged {
				add = append(add, imap.FlagFlagged)
			} else {
				del = append(del, imap.FlagFlagged)
			}
		}
		return add, del
	}
	add, del := needed(prior)

	// settled reports whether the server holds the User's change, or has a
	// conflicting change of its own the User never saw.
	settled := func(server []imap.Flag) (done, conflict bool) {
		sp := flagPairOf(server)
		conflict = (!intendSeen && sp.seen != prior.seen) || (!intendFlagged && sp.flagged != prior.flagged)
		done = (!intendSeen || sp.seen == desired.seen) && (!intendFlagged || sp.flagged == desired.flagged)
		return done, conflict
	}

	// The change is conditional on the mod-sequence Outpost had seen when the
	// User made it, or on Outpost's own later write to the message, whichever
	// is newer. A mod-sequence only means something under the UIDVALIDITY it
	// was seen with. If the message moved after the change was queued, the
	// item's base belongs to the old folder, so use the row's mod-sequence if
	// one has already been recorded for its current folder and UIDVALIDITY.
	var base uint64
	if condstore {
		if t.item.FolderID == t.row.FolderID && t.item.BaseUIDValidity == t.row.Uidvalidity {
			base = uint64(max(t.item.BaseModSeq, t.row.Modseq))
		} else if t.row.Uidvalidity > 0 && t.row.Modseq > 0 {
			base = uint64(t.row.Modseq)
		}
	}
	if base > 0 {
		// A message changed since the base is the server's to win, even when a
		// conditional store would leave no trace of being refused (adding a
		// flag the other device also added).
		server, modseq, found, err := fetchFlags(c, uid, true)
		if err != nil || !found {
			return err
		}
		if modseq > base {
			if done, conflict := settled(server); done && !conflict {
				return s.recordMessageModSeq(ctx, t.row, modseq)
			}
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		add, del = needed(flagPairOf(server))
		if len(add) == 0 && len(del) == 0 {
			return s.recordMessageModSeq(ctx, t.row, modseq)
		}
	}
	if base == 0 {
		server, modseq, found, err := fetchFlags(c, uid, condstore)
		if err != nil || !found {
			return err
		}
		done, conflict := settled(server)
		if conflict {
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		if done {
			return s.recordMessageModSeq(ctx, t.row, modseq)
		}
		add, del = needed(flagPairOf(server))
		if condstore && modseq > 0 {
			// Guard the STORE against another device changing the message
			// between this FETCH and the STORE.
			base = modseq
		} else {
			if len(add) > 0 {
				if _, err := storeFlag(c, uid, imap.StoreFlagsAdd, add, 0); err != nil {
					return err
				}
			}
			if len(del) > 0 {
				if _, err := storeFlag(c, uid, imap.StoreFlagsDel, del, 0); err != nil {
					return err
				}
			}
			return nil
		}
	}

	// Store only if the message is unchanged since the User's change was
	// based on it. If the server refuses UNCHANGEDSINCE (because another
	// device changed the message since, even back to the old flag value),
	// the server wins and Outpost takes the server's state.
	hasAll := func(sp flagPair, flags []imap.Flag) bool {
		for _, fl := range flags {
			if (fl == imap.FlagSeen && !sp.seen) || (fl == imap.FlagFlagged && !sp.flagged) {
				return false
			}
		}
		return true
	}
	hasNone := func(sp flagPair, flags []imap.Flag) bool {
		for _, fl := range flags {
			if (fl == imap.FlagSeen && sp.seen) || (fl == imap.FlagFlagged && sp.flagged) {
				return false
			}
		}
		return true
	}
	if len(add) > 0 {
		res, err := storeFlag(c, uid, imap.StoreFlagsAdd, add, base)
		if err != nil {
			return err
		}
		if !res.hasFlags {
			// A non-silent STORE with no untagged FETCH was refused
			// (MODIFIED) or the message was expunged: re-read the server.
			server, modseq, found, err := fetchFlags(c, uid, true)
			if err != nil || !found {
				return err
			}
			if done, conflict := settled(server); done && !conflict {
				return s.recordMessageModSeq(ctx, t.row, modseq)
			}
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		server, modseq := res.flags, res.modSeq
		if modseq == 0 {
			var found bool
			server, modseq, found, err = fetchFlags(c, uid, true)
			if err != nil || !found {
				return err
			}
		}
		sp := flagPairOf(server)
		_, conflict := settled(server)
		if conflict || !hasAll(sp, add) {
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		if err := s.recordMessageModSeq(ctx, t.row, modseq); err != nil {
			return err
		}
		base = modseq
	}
	if len(del) > 0 {
		res, err := storeFlag(c, uid, imap.StoreFlagsDel, del, base)
		if err != nil {
			return err
		}
		if !res.hasFlags {
			server, modseq, found, err := fetchFlags(c, uid, true)
			if err != nil || !found {
				return err
			}
			if done, conflict := settled(server); done && !conflict {
				return s.recordMessageModSeq(ctx, t.row, modseq)
			}
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		server, modseq := res.flags, res.modSeq
		if modseq == 0 {
			var found bool
			server, modseq, found, err = fetchFlags(c, uid, true)
			if err != nil || !found {
				return err
			}
		}
		sp := flagPairOf(server)
		_, conflict := settled(server)
		if conflict || !hasNone(sp, del) {
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		return s.recordMessageModSeq(ctx, t.row, modseq)
	}
	return nil
}

// recordMessageModSeq remembers the mod-sequence of Outpost's own flag write
// on the message, so the User's next change is conditional on that and not on
// the older folder sync point.
func (s *Service) recordMessageModSeq(ctx context.Context, row sqlcgen.MailMessage, modseq uint64) error {
	if modseq == 0 {
		return nil
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SetMailMessageModseq(ctx, sqlcgen.SetMailMessageModseqParams{
			Modseq:      int64(modseq),
			WorkspaceID: row.WorkspaceID,
			ID:          row.ID,
			FolderID:    row.FolderID,
			Uidvalidity: row.Uidvalidity,
			Uid:         row.Uid,
		})
	})
}

// applyServerFlags takes the server's flags for a message whose flag change
// lost to a newer change made on another device.
func (s *Service) applyServerFlags(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, f sqlcgen.MailFolder, row sqlcgen.MailMessage, server []imap.Flag, modseq uint64) error {
	ws := acct.WorkspaceID
	strs, read, flagged, answered, draft := flagFields(server)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	touched := map[string]map[string]bool{acct.ID: {f.ID: true}}
	var last wsync.Change
	applied := false
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.UpdateMailMessageServerFlags(ctx, sqlcgen.UpdateMailMessageServerFlagsParams{
			FlagsJson:   mustMarshalJSON(strs),
			IsRead:      boolToInt64(read),
			IsFlagged:   boolToInt64(flagged),
			IsAnswered:  boolToInt64(answered),
			IsDraft:     boolToInt64(draft),
			UpdatedAt:   nowStr,
			WorkspaceID: ws,
			ID:          row.ID,
			Version:     row.Version,
		})
		if err != nil || n == 0 {
			// No row: the User changed the message again, and that change
			// has its own write-back queued.
			return err
		}
		applied = true
		if modseq > 0 {
			if err := q.SetMailMessageModseq(ctx, sqlcgen.SetMailMessageModseqParams{
				Modseq:      int64(modseq),
				WorkspaceID: ws,
				ID:          row.ID,
				FolderID:    row.FolderID,
				Uidvalidity: row.Uidvalidity,
				Uid:         row.Uid,
			}); err != nil {
				return err
			}
		}
		last, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  ws,
			Pillar:       "mail",
			ResourceType: "mail_message",
			ResourceID:   row.ID,
			ParentID:     row.FolderID,
			Op:           wsync.OpUpsert,
			ETag:         mailMessageETag(row.ID, row.Version+1),
		})
		if err != nil {
			return err
		}
		return refreshTouchedFolders(ctx, q, s.clock, ws, nowStr, touched, func(ch wsync.Change) { last = ch })
	})
	if err != nil || !applied {
		return err
	}
	s.publishTouchedCounts(ctx, ws, touched)
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(last)
	}
	return nil
}
