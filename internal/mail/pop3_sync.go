package mail

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// One POP3 sync downloads new mail into the local Inbox, then deletes on the
// server what the account's retention says to, then QUITs. The order is what
// keeps mail safe:
//
//  1. A message and the record that it was downloaded commit in one
//     transaction. A crash before that commit downloads it again next time;
//     after it, the record stops a second copy.
//  2. DELE is sent only for messages whose record is committed.
//  3. The server deletes nothing until QUIT gets +OK (RFC 1939 §6), so a
//     session that breaks after DELE deletes nothing, and the next one sends
//     DELE again.
//
// Messages are known by their UIDL. Without one, and to catch a server that
// renumbers its UIDLs, a fingerprint of the header block and size is the
// fallback key, so deleted mail never downloads again.

const (
	// pop3RunMaxMessages and pop3RunMaxBytes bound one run's downloads; a
	// larger backlog continues in the next run.
	pop3RunMaxMessages = 100
	pop3RunMaxBytes    = 128 << 20
	// pop3MaxHeaderBytes caps the header block TOP returns.
	pop3MaxHeaderBytes = 1 << 20
)

// pop3Fingerprint identifies a message by its header block and size. The
// header block holds the Received chain and Message-ID, so two different
// messages almost never share one.
func pop3Fingerprint(header []byte, size int64) string {
	norm := bytes.ReplaceAll(header, []byte("\r\n"), []byte("\n"))
	if i := bytes.Index(norm, []byte("\n\n")); i >= 0 {
		norm = norm[:i]
	}
	norm = bytes.TrimRight(norm, "\n")
	h := sha256.New()
	h.Write(norm)
	h.Write([]byte("\n" + strconv.FormatInt(size, 10)))
	return hex.EncodeToString(h.Sum(nil))
}

// pop3ShouldDelete reports whether retention says a message whose record is
// row should now be deleted from the server.
func pop3ShouldDelete(acct sqlcgen.GetMailAccountForSyncRow, row sqlcgen.ListMailPOP3SeenRow, now time.Time) bool {
	if row.DeleteRequested {
		return true
	}
	switch acct.Pop3Retention {
	case "immediate":
		return true
	case "days":
		downloaded, err := time.Parse(db.TimestampFormat, row.DownloadedAt)
		if err != nil {
			return false
		}
		return !now.Before(downloaded.Add(time.Duration(acct.Pop3RetentionDays) * 24 * time.Hour))
	default:
		return false
	}
}

func (s *Service) runSyncAccountPOP3(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, creds AccountCredentials) (mailboxSyncResult, error) {
	releaseSlot, err := s.acquireDialSlot(ctx, acct.WorkspaceID, acct.ID)
	if err != nil {
		return mailboxSyncResult{}, err
	}
	defer releaseSlot()
	s.takeSyncDirty(acct.ID)
	if s.sse != nil {
		s.sse.PublishSyncStatus(acct.WorkspaceID, sse.SyncStatusEvent{
			Pillar: "mail", ConnectionID: acct.ID, State: "syncing",
		})
	}

	var inbox sqlcgen.MailFolder
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.ensureLocalFoldersTx(ctx, q, acct.WorkspaceID, acct.ID); err != nil {
			return err
		}
		inbox, err = localFolderByRole(ctx, q, acct.WorkspaceID, acct.ID, RoleInbox)
		return err
	})
	if err != nil {
		return mailboxSyncResult{}, err
	}

	connectCtx, cancelConnect := context.WithTimeout(ctx, defaultIMAPConnectTimeout)
	c, err := s.dialPOP3(connectCtx, IMAPConnectConfig{
		WorkspaceID: acct.WorkspaceID,
		AccountID:   acct.ID,
		Host:        acct.ImapHost,
		Port:        int(acct.ImapPort),
		Security:    acct.ImapSecurity,
		Username:    acct.ImapUsername,
		Password:    creds.IMAPPassword,
	})
	cancelConnect()
	if err != nil {
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", err.Error())
		return mailboxSyncResult{}, err
	}
	defer func() { _ = c.Close() }()
	defer c.watch(ctx)()

	if err := c.login(acct.ImapUsername, creds.IMAPPassword); err != nil {
		classified := s.pop3LoginFailed(ctx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
		if errors.Is(classified, ErrMailAuthFailed) {
			// Paused: no retry hammers the server with a refused password.
			return mailboxSyncResult{}, jobs.Permanent(ErrMailAuthFailed)
		}
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", classified.Error())
		return mailboxSyncResult{}, classified
	}

	result, err := s.pop3Session(ctx, c, acct, inbox)
	if err != nil {
		var perr *pop3Error
		if errors.As(err, &perr) {
			// The server answered: end the session cleanly. Any DELE sent so
			// far was for committed mail, so letting it take effect is safe.
			_ = c.quit()
		}
		if !result.progressMade {
			s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error",
				fmt.Errorf("%w: %v", ErrMailConnectionFailed, err).Error())
		}
		return result, err
	}
	return result, nil
}

// pop3Session runs one signed-in session: download, retention, QUIT.
func (s *Service) pop3Session(ctx context.Context, c *pop3Conn, acct sqlcgen.GetMailAccountForSyncRow, inbox sqlcgen.MailFolder) (mailboxSyncResult, error) {
	var result mailboxSyncResult
	listing, noUIDL, err := c.listing()
	if err != nil {
		return result, err
	}
	rows, err := s.store.Queries().ListMailPOP3Seen(ctx, sqlcgen.ListMailPOP3SeenParams{
		WorkspaceID: acct.WorkspaceID, MailAccountID: acct.ID,
	})
	if err != nil {
		return result, err
	}
	byUIDL := map[string]sqlcgen.ListMailPOP3SeenRow{}
	byFP := map[string]sqlcgen.ListMailPOP3SeenRow{}
	for _, r := range rows {
		if r.Uidl != "" {
			byUIDL[r.Uidl] = r
		}
		if _, ok := byFP[r.Fingerprint]; !ok {
			byFP[r.Fingerprint] = r
		}
	}

	type onServer struct {
		num int
		row sqlcgen.ListMailPOP3SeenRow
	}
	var known []onServer
	bs, err := s.BlobStore()
	if err != nil {
		return result, err
	}
	downloaded, downloadedBytes := 0, int64(0)
	for _, l := range listing {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		if l.UIDL != "" {
			if r, ok := byUIDL[l.UIDL]; ok {
				known = append(known, onServer{l.Num, r})
				continue
			}
		}
		if l.Size > maxBlobDecompressedBytes {
			// Too large to keep: left on the server, never deleted, and not
			// recorded, so a later limit could still take it.
			s.logger.Warn("pop3 message too large to download", "account_id", acct.ID, "size", l.Size)
			continue
		}
		header, err := c.top(l.Num, pop3MaxHeaderBytes)
		if err != nil {
			var perr *pop3Error
			if noUIDL && errors.As(err, &perr) {
				return result, fmt.Errorf("the POP3 server supports neither UIDL nor TOP, so Outpost cannot tell which messages it already has: %w", err)
			}
			if !errors.As(err, &perr) && !errors.Is(err, errPOP3TooLarge) {
				return result, err
			}
			header = nil // fingerprint from the downloaded message instead
		}
		fp := ""
		if header != nil {
			fp = pop3Fingerprint(header, l.Size)
			if r, ok := byFP[fp]; ok {
				if l.UIDL != "" {
					// Seen under another UIDL: record this one too, so the
					// next session matches it without TOP.
					r, err = s.recordPOP3Alias(ctx, acct, l.UIDL, r)
					if err != nil {
						return result, err
					}
					byUIDL[l.UIDL] = r
				}
				known = append(known, onServer{l.Num, r})
				continue
			}
		}
		if downloaded >= pop3RunMaxMessages || downloadedBytes+l.Size > pop3RunMaxBytes && downloaded > 0 {
			result.hasMore = true
			continue
		}
		raw, err := c.retr(l.Num, maxBlobDecompressedBytes)
		if errors.Is(err, errPOP3TooLarge) {
			s.logger.Warn("pop3 message too large to download", "account_id", acct.ID, "listed_size", l.Size)
			continue
		}
		if err != nil {
			return result, err
		}
		if fp == "" {
			fp = pop3Fingerprint(raw, l.Size)
			if r, ok := byFP[fp]; ok {
				known = append(known, onServer{l.Num, r})
				continue
			}
		}
		row, err := s.commitPOP3Message(ctx, bs, acct, inbox, raw, l, fp)
		if err != nil {
			return result, err
		}
		result.progressMade = true
		downloaded++
		downloadedBytes += l.Size
		if l.UIDL != "" {
			byUIDL[l.UIDL] = row
		}
		byFP[fp] = row
		known = append(known, onServer{l.Num, row})
	}

	// Retention. Every message here has a committed record.
	now := s.clock.Now().UTC()
	var deleted []int64
	for _, k := range known {
		if !pop3ShouldDelete(acct, k.row, now) {
			continue
		}
		if err := c.dele(k.num); err != nil {
			var perr *pop3Error
			if errors.As(err, &perr) {
				continue // already gone, or the server refuses: leave it
			}
			// The connection broke: without QUIT the server deletes nothing.
			return result, err
		}
		deleted = append(deleted, k.row.ID)
	}
	if err := c.quit(); err != nil {
		// No clean QUIT: the server keeps every message, and the next
		// session sends DELE again.
		return result, err
	}
	if len(deleted) > 0 {
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return q.MarkMailPOP3ServerDeleted(ctx, sqlcgen.MarkMailPOP3ServerDeletedParams{
				ServerDeletedAt: db.FormatTime(now),
				WorkspaceID:     acct.WorkspaceID,
				MailAccountID:   acct.ID,
				Ids:             deleted,
			})
		}); err != nil {
			return result, err
		}
	}
	return result, nil
}

// commitPOP3Message stores a downloaded message in the local Inbox with its
// record, in one transaction, and returns the record.
func (s *Service) commitPOP3Message(ctx context.Context, bs *BlobStore, acct sqlcgen.GetMailAccountForSyncRow, inbox sqlcgen.MailFolder, raw []byte, l pop3Listing, fp string) (sqlcgen.ListMailPOP3SeenRow, error) {
	meta, release, err := s.putHeldBlob(bs, acct.WorkspaceID, raw)
	if err != nil {
		return sqlcgen.ListMailPOP3SeenRow{}, err
	}
	defer release()
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	var row sqlcgen.ListMailPOP3SeenRow
	var change wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		msgID, err := s.storeLocalMessageTx(ctx, q, acct.WorkspaceID, acct.ID, inbox, localMessage{
			raw: raw, blob: meta, receivedAt: now, sizeBytes: l.Size,
		})
		if err != nil {
			return err
		}
		seenID, err := q.InsertMailPOP3Seen(ctx, sqlcgen.InsertMailPOP3SeenParams{
			WorkspaceID:   acct.WorkspaceID,
			MailAccountID: acct.ID,
			Uidl:          l.UIDL,
			Fingerprint:   fp,
			MailMessageID: msgID,
			DownloadedAt:  nowStr,
		})
		if err != nil {
			return err
		}
		row = sqlcgen.ListMailPOP3SeenRow{ID: seenID, Uidl: l.UIDL, Fingerprint: fp, MailMessageID: msgID, DownloadedAt: nowStr}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  acct.WorkspaceID,
			Pillar:       "mail",
			ResourceType: "mail_folder",
			ResourceID:   inbox.ID,
			ParentID:     acct.ID,
			Op:           wsync.OpUpsert,
		})
		return err
	})
	if err != nil {
		return sqlcgen.ListMailPOP3SeenRow{}, err
	}
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	return row, nil
}

// recordPOP3Alias records uidl for a message already downloaded under
// another key, keeping its download time and any deletion request.
func (s *Service) recordPOP3Alias(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, uidl string, r sqlcgen.ListMailPOP3SeenRow) (sqlcgen.ListMailPOP3SeenRow, error) {
	var newID int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		newID, err = q.InsertMailPOP3Seen(ctx, sqlcgen.InsertMailPOP3SeenParams{
			WorkspaceID:     acct.WorkspaceID,
			MailAccountID:   acct.ID,
			Uidl:            uidl,
			Fingerprint:     r.Fingerprint,
			MailMessageID:   r.MailMessageID,
			DownloadedAt:    r.DownloadedAt,
			DeleteRequested: r.DeleteRequested,
		})
		return err
	})
	if err != nil {
		return r, err
	}
	r.ID, r.Uidl, r.ServerDeletedAt = newID, uidl, ""
	return r, nil
}
