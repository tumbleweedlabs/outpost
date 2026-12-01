package mail

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Folder management: the User creates, renames and deletes folders on the
// mail server from the sidebar.
//
// Each change runs while the request waits, on the account's one command
// connection (connslot.go), so it queues behind a running sync and no sync
// can list the folders halfway through it. The server answers first; the
// local rows change only after it agreed.
//
//   - Rename keeps the folder's ID, UIDVALIDITY and messages and renames the
//     folders under it, as the server does. The next sync opens the folder
//     under its new name and, when the server kept UIDVALIDITY (RFC 3501
//     requires it), only fetches what changed. A server that changes
//     UIDVALIDITY on rename gets the ordinary full refresh of that folder.
//   - Delete only removes an empty folder with no folders under it. A folder
//     that still holds mail on the server, or mail still moving into it, is
//     refused with how many messages are left, so a delete never takes mail
//     with it.
//   - Special-use folders (Inbox, Sent, Drafts, Archive, Trash, Spam,
//     Snoozed), and folders that hold one, are never renamed or deleted.

var (
	// ErrInvalidFolderName rejects a name the server cannot take as one folder.
	ErrInvalidFolderName = errors.New("Enter a folder name.")
	// ErrFolderProtected rejects renaming or deleting a special-use folder.
	ErrFolderProtected = errors.New("Inbox, Sent, Drafts, Archive, Trash, Spam and Snoozed folders, and folders that hold them, can't be renamed or deleted.")
	// ErrFolderExists means the account already has a folder by that name.
	ErrFolderExists = errors.New("A folder with that name already exists.")
	// ErrFolderHasChildren rejects deleting a folder that has folders under it.
	ErrFolderHasChildren = errors.New("This folder has folders inside it. Delete or move those first.")
	// ErrMailAccountNeedsReconnect means the account must be reconnected in
	// Mail settings before Outpost changes anything on its server.
	ErrMailAccountNeedsReconnect = errors.New("Reconnect this Mail Account in Mail settings before changing its folders.")
)

// FolderNotEmptyError rejects deleting a folder that still holds mail.
type FolderNotEmptyError struct {
	Count  int64
	Moving bool
}

func (e *FolderNotEmptyError) Error() string {
	if e.Moving {
		return "Messages are still moving into this folder. Try again when they arrive."
	}
	if e.Count == 1 {
		return "This folder still has 1 message. Move it to another folder or Trash first."
	}
	return fmt.Sprintf("This folder still has %d messages. Move them to another folder or Trash first.", e.Count)
}

// FolderServerError carries the mail server's refusal of a folder change.
type FolderServerError struct{ Text string }

func (e *FolderServerError) Error() string {
	if e.Text == "" {
		return "The mail server refused the folder change."
	}
	return "The mail server refused the folder change: " + e.Text
}

// maxFolderNameRunes bounds one folder name segment.
const maxFolderNameRunes = 200

// CreateFolderParams is a request to create one folder.
type CreateFolderParams struct {
	AccountID      string
	Name           string
	ParentFolderID string
	// Method, Path and IdempotencyKey identify a retried request.
	Method, Path, IdempotencyKey string
}

// cleanFolderName trims name and rejects what one folder name segment cannot
// hold: the hierarchy delimiter, LIST wildcards and control characters.
func cleanFolderName(name, delimiter string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", ErrInvalidFolderName
	}
	if !utf8.ValidString(name) || utf8.RuneCountInString(name) > maxFolderNameRunes {
		return "", fmt.Errorf("%w Use up to %d characters.", ErrInvalidFolderName, maxFolderNameRunes)
	}
	if delimiter != "" && strings.Contains(name, delimiter) {
		return "", fmt.Errorf("%w A folder name can't contain %q.", ErrInvalidFolderName, delimiter)
	}
	for _, r := range name {
		if r == '%' || r == '*' {
			return "", fmt.Errorf("%w A folder name can't contain %% or *.", ErrInvalidFolderName)
		}
		if unicode.IsControl(r) {
			return "", fmt.Errorf("%w A folder name can't contain control characters.", ErrInvalidFolderName)
		}
	}
	return name, nil
}

// folderProtected reports whether f, or a folder under it, holds a role.
func folderProtected(f sqlcgen.MailFolder, all []sqlcgen.MailFolder) bool {
	if isInboxName(f.ImapName) || f.Role != "" || f.DetectedRole != "" {
		return true
	}
	prefix := f.ImapName + f.Delimiter
	for _, other := range all {
		if f.Delimiter != "" && strings.HasPrefix(other.ImapName, prefix) && (other.Role != "" || other.DetectedRole != "") {
			return true
		}
	}
	return false
}

// folderManageTarget loads the account and, when folderID is set, the
// folder, checking both belong to the caller's Workspace.
func (s *Service) folderManageTarget(ctx context.Context, workspaceID, userID, accountID, folderID string) (sqlcgen.MailAccount, sqlcgen.MailFolder, error) {
	q := s.store.Queries()
	if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
		return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, err
	}
	var folder sqlcgen.MailFolder
	if folderID != "" {
		f, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: folderID})
		if errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, ErrFolderNotFound
		}
		if err != nil {
			return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, err
		}
		if accountID != "" && f.MailAccountID != accountID {
			return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, ErrFolderNotFound
		}
		folder = f
		accountID = f.MailAccountID
	}
	acct, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, ErrAccountNotFound
	}
	if err != nil {
		return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, err
	}
	if acct.CredentialCipher == "" || acct.State == "reauthorization_required" {
		return sqlcgen.MailAccount{}, sqlcgen.MailFolder{}, ErrMailAccountNeedsReconnect
	}
	return acct, folder, nil
}

// withFolderSession runs fn on the account's command connection. The
// folder rows fn reads are current: no sync runs while it holds the slot.
func (s *Service) withFolderSession(ctx context.Context, workspaceID, accountID string, fn func(ctx context.Context, sess *triageSession) error) error {
	sess, ctx, closeFn, err := s.openTriageSession(ctx, workspaceID, accountID)
	if err != nil {
		return err
	}
	if sess == nil {
		return ErrAccountNotFound
	}
	defer closeFn()
	return fn(ctx, sess)
}

// folderServerError turns the server's NO into the error the User sees.
func folderServerError(err error) error {
	var imapErr *imap.Error
	if !errors.As(err, &imapErr) {
		return err
	}
	switch imapErr.Code {
	case imap.ResponseCodeAlreadyExists:
		return ErrFolderExists
	case imap.ResponseCodeNonExistent:
		return ErrFolderNotFound
	}
	return &FolderServerError{Text: imapErr.Text}
}

// accountDelimiter picks the hierarchy delimiter for a new top-level
// folder: the server's personal namespace when it says, else the one its
// folders use.
func accountDelimiter(folders []sqlcgen.MailFolder, ns *imap.NamespaceDescriptor) string {
	if ns != nil && ns.Delim != 0 {
		return string(ns.Delim)
	}
	for _, f := range folders {
		if isInboxName(f.ImapName) && f.Delimiter != "" {
			return f.Delimiter
		}
	}
	for _, f := range folders {
		if f.Delimiter != "" {
			return f.Delimiter
		}
	}
	return "/"
}

// CreateFolder creates a folder on the server, at the top of the account or
// under ParentFolderID, and records it.
func (s *Service) CreateFolder(ctx context.Context, workspaceID, userID string, p CreateFolderParams) (MailFolderResource, error) {
	idemKey, validKey := parseIdempotencyKey(p.IdempotencyKey)
	if !validKey {
		return MailFolderResource{}, ErrInvalidIdempotencyKey
	}
	accountID := strings.TrimSpace(p.AccountID)
	if accountID == "" {
		return MailFolderResource{}, ErrAccountNotFound
	}
	parentID := strings.TrimSpace(p.ParentFolderID)
	acct, parent, err := s.folderManageTarget(ctx, workspaceID, userID, accountID, parentID)
	if err != nil {
		return MailFolderResource{}, err
	}
	if parentID != "" {
		if _, err := cleanFolderName(p.Name, parent.Delimiter); err != nil {
			return MailFolderResource{}, err
		}
	} else if _, err := cleanFolderName(p.Name, ""); err != nil {
		return MailFolderResource{}, err
	}

	var retry *driveSave
	if idemKey != "" {
		raw, err := json.Marshal([3]string{acct.ID, parentID, strings.TrimSpace(p.Name)})
		if err != nil {
			return MailFolderResource{}, err
		}
		digest := sha256.Sum256(raw)
		retry = &driveSave{hash: hex.EncodeToString(digest[:]), key: sqlcgen.GetIdempotencyKeyParams{
			WorkspaceID: workspaceID, Method: p.Method, Path: p.Path, Key: idemKey,
		}}
	}

	var out MailFolderResource
	err = s.withFolderSession(ctx, workspaceID, acct.ID, func(ctx context.Context, sess *triageSession) error {
		// A retry answered while this waited for the connection gets the
		// first answer, so the folder is created once.
		if found, err := s.replayDriveSave(ctx, userID, retry, &out); err != nil || found {
			return err
		}
		q := s.store.Queries()
		folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: acct.ID})
		if err != nil {
			return err
		}
		var prefix, delimiter string
		if parentID != "" {
			parent, err = q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: parentID})
			if errors.Is(err, sql.ErrNoRows) || err == nil && parent.MailAccountID != acct.ID {
				return ErrFolderNotFound
			}
			if err != nil {
				return err
			}
			if parent.Delimiter == "" {
				return &FolderServerError{Text: "this server does not allow folders inside folders"}
			}
			delimiter = parent.Delimiter
			prefix = parent.ImapName + delimiter
		} else {
			var personal *imap.NamespaceDescriptor
			if sess.client.Caps().Has(imap.CapNamespace) {
				if ns, err := sess.client.Namespace().Wait(); err == nil && len(ns.Personal) > 0 {
					personal = &ns.Personal[0]
				}
			}
			delimiter = accountDelimiter(folders, personal)
			if personal != nil {
				prefix = personal.Prefix
			}
		}
		name, err := cleanFolderName(p.Name, delimiter)
		if err != nil {
			return err
		}
		full := prefix + name
		for _, f := range folders {
			if f.ImapName == full || isInboxName(full) && isInboxName(f.ImapName) {
				return ErrFolderExists
			}
		}
		if err := sess.client.Create(full, nil).Wait(); err != nil {
			return folderServerError(err)
		}
		// Other mail apps often show only subscribed folders.
		_ = sess.client.Subscribe(full).Wait()

		folderID, err := id.New(id.PrefixMailFolder)
		if err != nil {
			return err
		}
		var changes []wsync.Change
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			nowStr := db.FormatTime(s.clock.Now().UTC())
			row, err := q.UpsertMailFolderFromList(ctx, sqlcgen.UpsertMailFolderFromListParams{
				ID:            folderID,
				WorkspaceID:   workspaceID,
				MailAccountID: acct.ID,
				ImapName:      full,
				DisplayName:   folderLeafName(full, delimiter),
				Delimiter:     delimiter,
				Selectable:    true,
				CreatedAt:     nowStr,
				UpdatedAt:     nowStr,
			})
			if err != nil {
				return err
			}
			ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, row.ID, wsync.OpUpsert)
			if err != nil {
				return err
			}
			changes = append(changes, ch)
			out, err = s.folderResourceTx(ctx, q, workspaceID, acct.ID, row.ID)
			if err != nil {
				return err
			}
			if retry != nil {
				return s.rememberDriveSave(ctx, q, userID, retry, out)
			}
			return nil
		})
		if err != nil {
			return err
		}
		s.notifyChanges(changes)
		return nil
	})
	return out, err
}

// RenameFolder gives a folder a new name in the same place on the server.
func (s *Service) RenameFolder(ctx context.Context, workspaceID, userID, folderID, newName string) (MailFolderResource, error) {
	acct, folder, err := s.folderManageTarget(ctx, workspaceID, userID, "", folderID)
	if err != nil {
		return MailFolderResource{}, err
	}
	if err := s.refuseProtected(ctx, workspaceID, folder); err != nil {
		return MailFolderResource{}, err
	}
	if _, err := cleanFolderName(newName, folder.Delimiter); err != nil {
		return MailFolderResource{}, err
	}
	var out MailFolderResource
	err = s.withFolderSession(ctx, workspaceID, acct.ID, func(ctx context.Context, sess *triageSession) error {
		q := s.store.Queries()
		folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: acct.ID})
		if err != nil {
			return err
		}
		folder, err := findFolder(folders, folderID)
		if err != nil {
			return err
		}
		if folderProtected(folder, folders) {
			return ErrFolderProtected
		}
		name, err := cleanFolderName(newName, folder.Delimiter)
		if err != nil {
			return err
		}
		oldName := folder.ImapName
		newFull := name
		if folder.Delimiter != "" {
			if i := strings.LastIndex(oldName, folder.Delimiter); i >= 0 {
				newFull = oldName[:i+len(folder.Delimiter)] + name
			}
		}
		if newFull == oldName {
			out, err = s.folderResourceTx(ctx, q, workspaceID, acct.ID, folder.ID)
			return err
		}
		var stale []sqlcgen.MailFolder
		for _, f := range folders {
			if f.ID == folder.ID {
				continue
			}
			if f.ImapName == newFull {
				// Only an exact match on the server is a clash; a row
				// differing by case is another folder on most servers.
				stale = append(stale, f)
			}
		}
		if err := sess.client.Rename(oldName, newFull, nil).Wait(); err != nil {
			return folderServerError(err)
		}
		_ = sess.client.Unsubscribe(oldName).Wait()
		_ = sess.client.Subscribe(newFull).Wait()

		var changes []wsync.Change
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			nowStr := db.FormatTime(s.clock.Now().UTC())
			// The server took the new name, so a local row still holding it
			// is left from a folder that no longer exists there.
			for _, f := range stale {
				if err := q.DeleteMailFolder(ctx, sqlcgen.DeleteMailFolderParams{WorkspaceID: workspaceID, ID: f.ID}); err != nil {
					return err
				}
				ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, f.ID, wsync.OpDelete)
				if err != nil {
					return err
				}
				changes = append(changes, ch)
			}
			if err := q.RenameMailFolder(ctx, sqlcgen.RenameMailFolderParams{
				ImapName:    newFull,
				DisplayName: folderLeafName(newFull, folder.Delimiter),
				UpdatedAt:   nowStr,
				WorkspaceID: workspaceID,
				ID:          folder.ID,
			}); err != nil {
				return err
			}
			touched := []string{folder.ID}
			if folder.Delimiter != "" {
				moved, err := q.RenameMailFolderDescendants(ctx, sqlcgen.RenameMailFolderDescendantsParams{
					NewPrefix:     newFull + folder.Delimiter,
					OldPrefix:     oldName + folder.Delimiter,
					UpdatedAt:     nowStr,
					WorkspaceID:   workspaceID,
					MailAccountID: acct.ID,
				})
				if err != nil {
					return err
				}
				touched = append(touched, moved...)
			}
			for _, fid := range touched {
				ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, fid, wsync.OpUpsert)
				if err != nil {
					return err
				}
				changes = append(changes, ch)
			}
			out, err = s.folderResourceTx(ctx, q, workspaceID, acct.ID, folder.ID)
			return err
		})
		if err != nil {
			return err
		}
		s.notifyChanges(changes)
		return nil
	})
	return out, err
}

// DeleteFolder deletes an empty folder from the server and from Outpost.
func (s *Service) DeleteFolder(ctx context.Context, workspaceID, userID, folderID string) error {
	acct, folder, err := s.folderManageTarget(ctx, workspaceID, userID, "", folderID)
	if err != nil {
		return err
	}
	if err := s.refuseProtected(ctx, workspaceID, folder); err != nil {
		return err
	}
	return s.withFolderSession(ctx, workspaceID, acct.ID, func(ctx context.Context, sess *triageSession) error {
		q := s.store.Queries()
		folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: acct.ID})
		if err != nil {
			return err
		}
		folder, err := findFolder(folders, folderID)
		if err != nil {
			return err
		}
		if folderProtected(folder, folders) {
			return ErrFolderProtected
		}
		if folder.Delimiter != "" {
			prefix := folder.ImapName + folder.Delimiter
			for _, f := range folders {
				if strings.HasPrefix(f.ImapName, prefix) {
					return ErrFolderHasChildren
				}
			}
			// A folder made by another mail app since the last sync.
			children, err := sess.client.List("", prefix+"%", nil).Collect()
			if err != nil {
				return folderServerError(err)
			}
			if len(children) > 0 {
				return ErrFolderHasChildren
			}
		}
		moving, err := q.CountMailFolderPlaceholders(ctx, sqlcgen.CountMailFolderPlaceholdersParams{WorkspaceID: workspaceID, FolderID: folder.ID})
		if err != nil {
			return err
		}
		if moving > 0 {
			return &FolderNotEmptyError{Count: moving, Moving: true}
		}
		if folder.Selectable {
			status, err := sess.client.Status(folder.ImapName, &imap.StatusOptions{NumMessages: true}).Wait()
			if err != nil {
				return folderServerError(err)
			}
			if status.NumMessages != nil && *status.NumMessages > 0 {
				return &FolderNotEmptyError{Count: int64(*status.NumMessages)}
			}
		}
		if err := sess.client.Delete(folder.ImapName).Wait(); err != nil {
			if !errors.Is(folderServerError(err), ErrFolderNotFound) {
				return folderServerError(err)
			}
			// Already gone on the server: remove it here too.
		}
		_ = sess.client.Unsubscribe(folder.ImapName).Wait()

		var changes []wsync.Change
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := q.DeleteMailFolder(ctx, sqlcgen.DeleteMailFolderParams{WorkspaceID: workspaceID, ID: folder.ID}); err != nil {
				return err
			}
			ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, folder.ID, wsync.OpDelete)
			if err != nil {
				return err
			}
			changes = append(changes, ch)
			return nil
		})
		if err != nil {
			return err
		}
		s.notifyChanges(changes)
		return nil
	})
}

// refuseProtected refuses a special-use folder before any connection is
// made; the check runs again on the connection, against current rows.
func (s *Service) refuseProtected(ctx context.Context, workspaceID string, folder sqlcgen.MailFolder) error {
	folders, err := s.store.Queries().ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID: workspaceID, MailAccountID: folder.MailAccountID,
	})
	if err != nil {
		return err
	}
	if folderProtected(folder, folders) {
		return ErrFolderProtected
	}
	return nil
}

func findFolder(folders []sqlcgen.MailFolder, folderID string) (sqlcgen.MailFolder, error) {
	for _, f := range folders {
		if f.ID == folderID {
			return f, nil
		}
	}
	return sqlcgen.MailFolder{}, ErrFolderNotFound
}

// folderResourceTx returns one folder as the API shows it, with its parent.
func (s *Service) folderResourceTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, folderID string) (MailFolderResource, error) {
	rows, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: accountID})
	if err != nil {
		return MailFolderResource{}, err
	}
	items := make([]MailFolderResource, 0, len(rows))
	for _, r := range rows {
		items = append(items, folderFromRow(r))
	}
	assignFolderParents(items)
	for _, it := range items {
		if it.ID == folderID {
			return it, nil
		}
	}
	return MailFolderResource{}, ErrFolderNotFound
}

func appendFolderChangeTx(ctx context.Context, s *Service, q *sqlcgen.Queries, workspaceID, accountID, folderID string, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       "mail",
		ResourceType: "mail_folder",
		ResourceID:   folderID,
		ParentID:     accountID,
		Op:           op,
	})
}
