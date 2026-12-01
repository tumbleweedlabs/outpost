package mail

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

// ErrDriveUnavailable means the Instance runs without Drive, so there is
// nowhere to save an attachment.
var ErrDriveUnavailable = errors.New("Drive is unavailable on this Instance.")

// SaveToDriveRequest names the attachments to copy and where they go.
type SaveToDriveRequest struct {
	WorkspaceID string
	UserID      string
	MessageID   string
	// PartID is one attachment's part_id, or "" for every attachment.
	PartID string
	// FolderID is a Drive folder of the Workspace, or "" for the top of Drive.
	FolderID string
	// IdempotencyKey is a canonical UUID from parseIdempotencyKey, or "".
	IdempotencyKey string
	// Path is the request path the retry record is filed under.
	Path string
}

// driveSave is the retry record for one attachment of a save.
type driveSave struct {
	key  sqlcgen.GetIdempotencyKeyParams
	hash string
}

// SaveToDrive copies attachments from the mail cache into a Drive folder of
// the caller's Workspace, through the same staging, lock, index and change
// feed as an upload. Each attachment is decoded to a temporary file whose
// message digest is checked first, so a file is published whole or not at
// all. A name already in the folder gets a number instead of being
// replaced. With an IdempotencyKey, a retry answers with the files the
// first request saved, including after it saved only some of them.
func (s *Service) SaveToDrive(ctx context.Context, req SaveToDriveRequest) ([]drive.Item, error) {
	if s.drive == nil {
		return nil, ErrDriveUnavailable
	}
	scope := req.PartID
	if scope == "" {
		scope = "*"
	}
	metadata, err := json.Marshal([3]string{req.MessageID, scope, req.FolderID})
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(metadata)
	hash := hex.EncodeToString(digest[:])
	record := func(suffix string) *driveSave {
		if req.IdempotencyKey == "" {
			return nil
		}
		return &driveSave{hash: hash, key: sqlcgen.GetIdempotencyKeyParams{
			WorkspaceID: req.WorkspaceID, Method: http.MethodPost, Path: req.Path + suffix, Key: req.IdempotencyKey,
		}}
	}

	if req.PartID != "" {
		retry := record("")
		var saved drive.UploadResult
		if found, err := s.replayDriveSave(ctx, req.UserID, retry, &saved); err != nil || found {
			return []drive.Item{saved.Item}, err
		}
		part, err := s.OpenMessagePart(ctx, req.WorkspaceID, req.MessageID, req.PartID)
		if err != nil {
			return nil, err
		}
		defer func() { _ = part.Close() }()
		name := cleanArchiveName(part.Filename, maxArchiveNameBytes)
		item, err := s.commitToDrive(ctx, req, retry, name, req.PartID, part.File)
		if err != nil {
			return nil, err
		}
		return []drive.Item{item}, nil
	}

	// A finished Save all is answered from its own record, so a retry
	// works even after the message or its cached body is gone.
	whole := record("")
	var done []drive.Item
	if found, err := s.replayDriveSave(ctx, req.UserID, whole, &done); err != nil || found {
		return done, err
	}
	archive, err := s.OpenAttachmentsArchive(ctx, req.WorkspaceID, req.MessageID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = archive.Close() }()
	items := make([]drive.Item, 0, len(archive.entries))
	for _, entry := range archive.entries {
		// Every attachment has its own record too, so a retry after a
		// failure part way through saves only what is missing.
		item, err := s.saveArchiveEntry(ctx, req, record("#part="+entry.partID), entry)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	if whole != nil {
		// Each file is already recorded, so losing this shortcut only means
		// a retry stages the attachments again.
		_ = s.rememberDriveSave(ctx, s.store.WriteQueries(), req.UserID, whole, items)
	}
	return items, nil
}

func (s *Service) saveArchiveEntry(ctx context.Context, req SaveToDriveRequest, retry *driveSave, entry archiveEntry) (drive.Item, error) {
	var saved drive.UploadResult
	if found, err := s.replayDriveSave(ctx, req.UserID, retry, &saved); err != nil || found {
		return saved.Item, err
	}
	f, err := os.Open(entry.path)
	if err != nil {
		return drive.Item{}, err
	}
	defer func() { _ = f.Close() }()
	return s.commitToDrive(ctx, req, retry, entry.name, entry.partID, f)
}

// commitToDrive publishes one attachment's bytes. A name Drive still
// refuses after cleaning (a reserved or Outpost-internal name) is saved as
// attachment-<part_id> instead.
func (s *Service) commitToDrive(ctx context.Context, req SaveToDriveRequest, retry *driveSave, name, partID string, src io.ReadSeeker) (drive.Item, error) {
	options := drive.FileCommitOptions{
		KeepBoth: true,
		Before: func(ctx context.Context) (*drive.UploadResult, error) {
			if err := ensureActiveWorkspaceTx(ctx, s.store.Queries(), req.UserID, req.WorkspaceID); err != nil {
				return nil, err
			}
			// Under the Workspace's mutation lock: a concurrent retry that
			// finished first is answered from its record.
			var saved drive.UploadResult
			if found, err := s.replayDriveSave(ctx, req.UserID, retry, &saved); err != nil || !found {
				return nil, err
			}
			return &saved, nil
		},
	}
	if retry != nil {
		options.Remember = func(ctx context.Context, q *sqlcgen.Queries, result drive.UploadResult) error {
			return s.rememberDriveSave(ctx, q, req.UserID, retry, result)
		}
	}
	fallback := "attachment-" + partID
	if name == "" {
		name = fallback
	}
	result, err := s.drive.CommitFile(ctx, req.WorkspaceID, req.FolderID, name, src, options)
	if errors.Is(err, drive.ErrInvalidName) && name != fallback {
		if _, err := src.Seek(0, io.SeekStart); err != nil {
			return drive.Item{}, err
		}
		result, err = s.drive.CommitFile(ctx, req.WorkspaceID, req.FolderID, fallback, src, options)
	}
	return result.Item, err
}

// replayDriveSave decodes the saved answer for retry into out and reports
// whether there was one.
func (s *Service) replayDriveSave(ctx context.Context, userID string, retry *driveSave, out any) (bool, error) {
	if retry == nil {
		return false, nil
	}
	row, err := s.store.Queries().GetIdempotencyKey(ctx, retry.key)
	if errors.Is(err, sql.ErrNoRows) || err == nil && row.ExpiresAt <= db.FormatTime(s.clock.Now().UTC()) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if row.RequestHash != retry.hash {
		return false, ErrIdempotencyConflict
	}
	body, err := s.crypto.DecryptForUser(ctx, userID, retryRecordID(retry.key), retryResponsePurpose, string(row.ResponseBody))
	if err != nil {
		return false, ErrIdempotencyUnavailable
	}
	defer clear(body)
	if err := json.Unmarshal(body, out); err != nil {
		return false, ErrIdempotencyUnavailable
	}
	return true, nil
}

func (s *Service) rememberDriveSave(ctx context.Context, q *sqlcgen.Queries, userID string, retry *driveSave, result any) error {
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	body, err := s.crypto.EncryptWithExistingUserDEK(ctx, userID, retryRecordID(retry.key), retryResponsePurpose, raw)
	if err != nil {
		return err
	}
	if err := q.DeleteExpiredIdempotencyKey(ctx, sqlcgen.DeleteExpiredIdempotencyKeyParams{
		WorkspaceID: retry.key.WorkspaceID, Method: retry.key.Method, Path: retry.key.Path, Key: retry.key.Key, ExpiresAt: nowStr,
	}); err != nil {
		return err
	}
	return q.InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID: retry.key.WorkspaceID, Method: retry.key.Method, Path: retry.key.Path, Key: retry.key.Key,
		RequestHash: retry.hash, ResponseStatus: http.StatusCreated, ResponseHeadersJson: "{}", ResponseBody: []byte(body),
		CreatedAt: nowStr, ExpiresAt: db.FormatTime(now.Add(idempotencyTTL)),
	})
}
