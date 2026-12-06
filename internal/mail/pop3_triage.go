package mail

import (
	"context"
	"database/sql"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Triage on a local account (POP3) changes only Outpost's own rows: a move
// files the message into the destination folder under a fresh local UID,
// a delete forgets it, and a flag change is done once stored. No job dials
// the server for any of them.

// localAccount returns the message's account when its folders exist only in
// Outpost, or nil for an IMAP account.
func (r *triageRun) localAccount(ctx context.Context, accountID string) (*sqlcgen.MailAccount, error) {
	if r.local == nil {
		r.local = map[string]*sqlcgen.MailAccount{}
	}
	if acct, ok := r.local[accountID]; ok {
		return acct, nil
	}
	row, err := r.q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: r.ws, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		r.local[accountID] = nil
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var acct *sqlcgen.MailAccount
	if isLocalAccount(row.Protocol) {
		acct = &row
	}
	r.local[accountID] = acct
	return acct, nil
}

// moveLocal files a local message into dest at once.
func (r *triageRun) moveLocal(ctx context.Context, m sqlcgen.MailMessage, dest sqlcgen.MailFolder, markRead bool) error {
	uid, err := r.q.NextLocalMailUID(ctx, sqlcgen.NextLocalMailUIDParams{WorkspaceID: r.ws, FolderID: dest.ID})
	if err != nil {
		return err
	}
	n, err := r.q.SetMailMessageLocation(ctx, sqlcgen.SetMailMessageLocationParams{
		FolderID:        dest.ID,
		Uidvalidity:     localUIDValidity,
		Uid:             uid,
		UpdatedAt:       r.nowStr,
		WorkspaceID:     r.ws,
		ID:              m.ID,
		FromFolderID:    m.FolderID,
		FromUidvalidity: m.Uidvalidity,
		FromUid:         m.Uid,
	})
	if err != nil || n == 0 {
		return err
	}
	r.noteMove(m)
	version := m.Version + 1
	if markRead && m.IsRead == 0 {
		updated, err := r.setLocalReadFlag(ctx, m, true)
		if err != nil {
			return err
		}
		version = updated.Version
	}
	r.touch(m.MailAccountID, m.FolderID, dest.ID)
	return r.record(ctx, m.ID, dest.ID, version, wsync.OpUpsert)
}
