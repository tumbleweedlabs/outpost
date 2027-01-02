package mail

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/mail/threading"
)

// arrivalFloorSkew tolerates small out-of-order delivery or server clock skew
// when comparing a newly synced message's arrival time against the newest
// message already stored in the Inbox, while still rejecting older messages
// moved remotely into the Inbox after their source folder synced the expunge.
const arrivalFloorSkew = 5 * time.Minute

// ownAddressesTx returns the lowercased set of email addresses owned by the
// Workspace (the receiving account's email and every Sending Identity in the
// Workspace) so mail the User sent never triggers a new-mail notification.
func ownAddressesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountEmail string) (map[string]bool, error) {
	own := map[string]bool{}
	if addr := strings.ToLower(strings.TrimSpace(accountEmail)); addr != "" {
		own[addr] = true
	}
	idents, err := q.ListMailIdentities(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	for _, ident := range idents {
		if addr := strings.ToLower(strings.TrimSpace(ident.Email)); addr != "" {
			own[addr] = true
		}
	}
	return own, nil
}

func isOwnSender(fromAddr string, own map[string]bool) bool {
	addr := strings.ToLower(strings.TrimSpace(fromAddr))
	return addr != "" && own[addr]
}

// arrivalDedupeKey returns a normalized key identifying a message within a
// single sync batch so duplicate copies in the same batch notify at most once.
func arrivalDedupeKey(messageIDHeader, rawBlobSHA256 string) string {
	if own, _ := threading.Keys(threading.Message{MessageID: messageIDHeader}); own != "" {
		return "mid:" + own
	}
	if rawBlobSHA256 != "" {
		return "blob:" + rawBlobSHA256
	}
	return ""
}

// inboxArrivalFloor returns the newest received_at timestamp already stored in
// folderID (using the mail server's own INTERNALDATE timeline), or the zero
// time when the folder currently holds no messages.
func inboxArrivalFloor(ctx context.Context, q *sqlcgen.Queries, workspaceID, folderID string) (time.Time, error) {
	rows, err := q.ListMailFolderMessagesBefore(ctx, sqlcgen.ListMailFolderMessagesBeforeParams{
		WorkspaceID:  workspaceID,
		FolderID:     folderID,
		BeforeSortAt: "9999-12-31T23:59:59.999999Z",
		BeforeID:     "~",
		PageSize:     1,
	})
	if err != nil || len(rows) == 0 {
		return time.Time{}, err
	}
	t, perr := time.Parse(db.TimestampFormat, rows[0].ReceivedAt)
	if perr != nil {
		return time.Time{}, nil
	}
	return t.UTC(), nil
}

// inboxArrivalFloorThroughUID returns the newest received_at timestamp among
// messages already stored in folderID at or below maxUID for uidValidity, or
// the zero time when none exist. IMAP incremental sync uses this with
// folder.LastSyncedUid so that resuming after a partial/yielded batch never
// raises the floor to the newest message from batch 1 and suppresses new-mail
// notifications or calendar auto-apply for older batches in the same delta.
func inboxArrivalFloorThroughUID(ctx context.Context, dbReader *sql.DB, workspaceID, folderID string, uidValidity, maxUID int64) (time.Time, error) {
	if maxUID <= 0 {
		return time.Time{}, nil
	}
	var raw string
	err := dbReader.QueryRowContext(ctx, `
		SELECT COALESCE(MAX(received_at), '')
		FROM mail_messages
		WHERE workspace_id = ?
		  AND folder_id = ?
		  AND uidvalidity = ?
		  AND uid <= ?
	`, workspaceID, folderID, uidValidity, maxUID).Scan(&raw)
	if err != nil || raw == "" {
		return time.Time{}, err
	}
	t, perr := time.Parse(db.TimestampFormat, raw)
	if perr != nil {
		return time.Time{}, nil
	}
	return t.UTC(), nil
}

// isOlderThanArrivalFloor reports whether receivedAt is older than the Inbox's
// pre-sync newest arrival time minus arrivalFloorSkew.
func isOlderThanArrivalFloor(receivedAt string, floor time.Time) bool {
	if floor.IsZero() {
		return false
	}
	t, err := time.Parse(db.TimestampFormat, receivedAt)
	if err != nil {
		return false
	}
	return t.UTC().Before(floor.Add(-arrivalFloorSkew))
}

// isAllMailFolder reports whether f is a catch-all folder (such as Gmail's
// [Gmail]/All Mail, which Outpost maps to RoleArchive) that mirrors every
// message in the mailbox. A twin stored there before INBOX syncs must not
// suppress a genuine new-mail notification for INBOX.
func isAllMailFolder(provider string, f sqlcgen.MailFolder) bool {
	if provider == "gmail" && f.Role == RoleArchive {
		return true
	}
	return strings.EqualFold(folderLeafName(f.ImapName, f.Delimiter), "All Mail")
}

// messageAlreadyInAccountTx reports whether a message with the same Message-ID
// is already stored under another non-All-Mail row in this Mail Account (such
// as an older message moved into INBOX from Archive/Trash on another client or
// a sent message echoed back). When no Message-ID header is present, it falls
// back to hasPriorBlobRef (which checks Workspace-wide blob references before
// the new row is inserted).
func messageAlreadyInAccountTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, accountID, provider, messageIDHeader, excludeID string,
	hasPriorBlobRef bool,
) (bool, error) {
	own, _ := threading.Keys(threading.Message{MessageID: messageIDHeader})
	if own == "" {
		return hasPriorBlobRef, nil
	}
	ids, err := q.ListMailMessageIDsByRef(ctx, sqlcgen.ListMailMessageIDsByRefParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
		Ref:           own,
		RowLimit:      64,
	})
	if err != nil {
		return false, err
	}
	otherIDs := make([]string, 0, len(ids))
	for _, mid := range ids {
		if mid != excludeID {
			otherIDs = append(otherIDs, mid)
		}
	}
	if len(otherIDs) == 0 {
		return false, nil
	}
	rows, err := q.ListMailThreadingRowsByIDs(ctx, sqlcgen.ListMailThreadingRowsByIDsParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
		Ids:           otherIDs,
	})
	if err != nil {
		return false, err
	}
	folderCache := map[string]sqlcgen.MailFolder{}
	for _, r := range rows {
		otherOwn, _ := threading.Keys(threading.Message{MessageID: r.MessageIDHeader})
		if otherOwn != own {
			continue
		}
		msg, merr := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
			WorkspaceID: workspaceID,
			ID:          r.ID,
		})
		if errors.Is(merr, sql.ErrNoRows) {
			continue
		}
		if merr != nil {
			return false, merr
		}
		folder, ok := folderCache[msg.FolderID]
		if !ok {
			f, ferr := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
				WorkspaceID: workspaceID,
				ID:          msg.FolderID,
			})
			if errors.Is(ferr, sql.ErrNoRows) {
				return true, nil
			}
			if ferr != nil {
				return false, ferr
			}
			folder = f
			folderCache[msg.FolderID] = f
		}
		if isAllMailFolder(provider, folder) {
			continue
		}
		return true, nil
	}
	return false, nil
}
