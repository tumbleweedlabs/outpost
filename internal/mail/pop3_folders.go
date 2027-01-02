package mail

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Folder management on a local account (POP3): the folders exist only in
// Outpost, so create, rename and delete change Outpost's rows in one
// transaction and dial nothing. The same rules hold as on IMAP: special-use
// folders stay put, and only an empty folder with nothing under it is
// deleted.

// localFolderDelimiter separates the levels of a local folder name.
const localFolderDelimiter = "/"

func (s *Service) createLocalFolder(ctx context.Context, workspaceID, userID string, acct sqlcgen.MailAccount, parentID, rawName string, retry *driveSave) (MailFolderResource, error) {
	name, err := cleanFolderName(rawName, localFolderDelimiter)
	if err != nil {
		return MailFolderResource{}, err
	}
	var (
		out     MailFolderResource
		changes []wsync.Change
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		full := name
		if parentID != "" {
			parent, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: parentID})
			if errors.Is(err, sql.ErrNoRows) || err == nil && parent.MailAccountID != acct.ID {
				return ErrFolderNotFound
			}
			if err != nil {
				return err
			}
			if isInboxName(parent.ImapName) {
				full = name
			} else {
				if (parent.Role != "" && parent.Role != RoleInbox) || (parent.DetectedRole != "" && parent.DetectedRole != RoleInbox) {
					return ErrFolderProtected
				}
				full = parent.ImapName + localFolderDelimiter + name
			}
		}
		if isInboxName(full) {
			return ErrFolderExists
		}
		folderID, err := id.New(id.PrefixMailFolder)
		if err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		row, err := q.CreateLocalMailFolder(ctx, sqlcgen.CreateLocalMailFolderParams{
			ID: folderID, WorkspaceID: workspaceID, MailAccountID: acct.ID,
			ImapName: full, DisplayName: name, CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrFolderExists
		}
		if err != nil {
			return err
		}
		ch, err := appendFolderChangeTx(ctx, s, q, workspaceID, acct.ID, row.ID, wsync.OpUpsert)
		if err != nil {
			return err
		}
		changes = append(changes, ch)
		if out, err = s.folderResourceTx(ctx, q, workspaceID, acct.ID, row.ID); err != nil {
			return err
		}
		if retry != nil {
			return s.rememberDriveSave(ctx, q, userID, retry, out)
		}
		return nil
	})
	if errors.Is(err, ErrFolderExists) {
		// A retry of the same create that finished first gets its answer.
		if found, replayErr := s.replayDriveSave(ctx, userID, retry, &out); replayErr != nil || found {
			return out, replayErr
		}
	}
	if err != nil {
		return MailFolderResource{}, err
	}
	s.notifyChanges(changes)
	return out, nil
}

func (s *Service) updateLocalFolder(ctx context.Context, workspaceID string, acct sqlcgen.MailAccount, folderID string, p UpdateFolderParams) (MailFolderResource, error) {
	var (
		out     MailFolderResource
		changes []wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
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
		var destPtr *sqlcgen.MailFolder
		if p.ParentFolderSet && p.ParentFolderID != "" {
			dest, err := findFolder(folders, p.ParentFolderID)
			if err != nil {
				return err
			}
			if err := validateReparentDestination(folder, dest, false); err != nil {
				return err
			}
			destPtr = &dest
		}
		oldName := folder.ImapName
		newFull, newDelim, err := computeFolderTargetPath(folder, destPtr, p, folders, nil, true, false)
		if err != nil {
			return err
		}
		if newFull != oldName {
			if isInboxName(newFull) {
				return ErrFolderExists
			}
			oldDescPrefix := ""
			if folder.Delimiter != "" {
				oldDescPrefix = oldName + folder.Delimiter
			}
			newDescPrefix := ""
			if newDelim != "" {
				newDescPrefix = newFull + newDelim
			}
			for _, f := range folders {
				if f.ID == folder.ID {
					continue
				}
				if oldDescPrefix != "" && strings.HasPrefix(f.ImapName, oldDescPrefix) {
					continue
				}
				if f.ImapName == newFull || (newDescPrefix != "" && strings.HasPrefix(f.ImapName, newDescPrefix)) {
					return ErrFolderExists
				}
			}
			nowStr := db.FormatTime(s.clock.Now().UTC())
			if err := q.RenameMailFolder(ctx, sqlcgen.RenameMailFolderParams{
				ImapName: newFull, DisplayName: folderLeafName(newFull, newDelim),
				UpdatedAt: nowStr, WorkspaceID: workspaceID, ID: folder.ID,
			}); err != nil {
				return err
			}
			touched := []string{folder.ID}
			if oldDescPrefix != "" {
				descNewDelim := newDelim
				if descNewDelim == "" {
					descNewDelim = folder.Delimiter
				}
				moved, err := q.RenameMailFolderDescendants(ctx, sqlcgen.RenameMailFolderDescendantsParams{
					NewPrefix: newFull + descNewDelim, OldPrefix: oldDescPrefix,
					UpdatedAt: nowStr, WorkspaceID: workspaceID, MailAccountID: acct.ID,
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
		}
		out, err = s.folderResourceTx(ctx, q, workspaceID, acct.ID, folder.ID)
		return err
	})
	if err != nil {
		return MailFolderResource{}, err
	}
	s.notifyChanges(changes)
	return out, nil
}

func (s *Service) deleteLocalFolder(ctx context.Context, workspaceID string, acct sqlcgen.MailAccount, folderID string) error {
	var changes []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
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
		}
		// The count from the rows themselves, in this transaction, so a
		// message filed meanwhile is never deleted with the folder.
		if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
			UpdatedAt: db.FormatTime(s.clock.Now().UTC()), WorkspaceID: workspaceID, ID: folder.ID,
		}); err != nil {
			return err
		}
		current, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: folder.ID})
		if err != nil {
			return err
		}
		if current.TotalCount > 0 {
			return &FolderNotEmptyError{Count: current.TotalCount}
		}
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
}

// ensureLocalSnoozedFolder gives a local account its Snoozed folder in
// Outpost, since there is no server to create it on. A folder the User
// already named Snoozed, with no other role, becomes it.
func (s *Service) ensureLocalSnoozedFolder(ctx context.Context, workspaceID, accountID string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		nowStr := db.FormatTime(s.clock.Now().UTC())
		folderID, err := id.New(id.PrefixMailFolder)
		if err != nil {
			return err
		}
		_, err = q.CreateLocalMailFolder(ctx, sqlcgen.CreateLocalMailFolderParams{
			ID:            folderID,
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
			ImapName:      snoozedFolderName,
			DisplayName:   snoozedFolderName,
			Role:          RoleSnoozed,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		})
		if errors.Is(err, sql.ErrNoRows) {
			folders, listErr := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
				WorkspaceID: workspaceID, MailAccountID: accountID,
			})
			if listErr != nil {
				return listErr
			}
			i := slices.IndexFunc(folders, func(f sqlcgen.MailFolder) bool { return f.ImapName == snoozedFolderName })
			if i < 0 || folders[i].Role != "" && folders[i].Role != RoleSnoozed {
				return &SnoozedFolderCreateError{Err: errors.New("a folder named Snoozed already has another role")}
			}
			folderID = folders[i].ID
			err = q.SetMailFolderRole(ctx, sqlcgen.SetMailFolderRoleParams{
				Role: RoleSnoozed, UpdatedAt: nowStr, WorkspaceID: workspaceID, ID: folderID,
			})
		}
		if err != nil {
			return err
		}
		_, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_folder",
			ResourceID:   folderID,
			ParentID:     accountID,
			Op:           wsync.OpUpsert,
		})
		return err
	})
}
