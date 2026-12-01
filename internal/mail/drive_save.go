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
	record := func(partID string) *driveSave {
		if req.IdempotencyKey == "" {
			return nil
		}
		path := req.Path
		if req.PartID == "" {
			// Every attachment of Save all has its own record, so a retry
			// after a partial failure saves only what is missing.
			path += "#part=" + partID
		}
		return &driveSave{hash: hash, key: sqlcgen.GetIdempotencyKeyParams{
			WorkspaceID: req.WorkspaceID, Method: http.MethodPost, Path: path, Key: req.IdempotencyKey,
		}}
	}

	if req.PartID != "" {
		retry := record(req.PartID)
		if saved, err := s.replayDriveSave(ctx, req.UserID, retry); err != nil || saved != nil {
			return driveSaveItems(saved), err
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

	archive, err := s.OpenAttachmentsArchive(ctx, req.WorkspaceID, req.MessageID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = archive.Close() }()
	items := make([]drive.Item, 0, len(archive.entries))
	for _, entry := range archive.entries {
		item, err := s.saveArchiveEntry(ctx, req, record(entry.partID), entry)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func (s *Service) saveArchiveEntry(ctx context.Context, req SaveToDriveRequest, retry *driveSave, entry archiveEntry) (drive.Item, error) {
	saved, err := s.replayDriveSave(ctx, req.UserID, retry)
	if err != nil {
		return drive.Item{}, err
	}
	if saved != nil {
		return saved.Item, nil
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
			return s.replayDriveSave(ctx, req.UserID, retry)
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

func (s *Service) replayDriveSave(ctx context.Context, userID string, retry *driveSave) (*drive.UploadResult, error) {
	if retry == nil {
		return nil, nil
	}
	row, err := s.store.Queries().GetIdempotencyKey(ctx, retry.key)
	if errors.Is(err, sql.ErrNoRows) || err == nil && row.ExpiresAt <= db.FormatTime(s.clock.Now().UTC()) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if row.RequestHash != retry.hash {
		return nil, ErrIdempotencyConflict
	}
	body, err := s.crypto.DecryptForUser(ctx, userID, retryRecordID(retry.key), retryResponsePurpose, string(row.ResponseBody))
	if err != nil {
		return nil, ErrIdempotencyUnavailable
	}
	defer clear(body)
	var result drive.UploadResult
	if err := json.Unmarshal(body, &result); err != nil {
		return nil, ErrIdempotencyUnavailable
	}
	return &result, nil
}

func (s *Service) rememberDriveSave(ctx context.Context, q *sqlcgen.Queries, userID string, retry *driveSave, result drive.UploadResult) error {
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

func driveSaveItems(saved *drive.UploadResult) []drive.Item {
	if saved == nil {
		return nil
	}
	return []drive.Item{saved.Item}
}
