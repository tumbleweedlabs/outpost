package backup

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// RunStatus reports whether a recorded backup job run succeeded or failed.
type RunStatus string

const (
	// RunStatusSucceeded indicates the backup archive was created, verified,
	// and (for scheduled runs) retention pruning completed.
	RunStatusSucceeded RunStatus = "succeeded"
	// RunStatusFailed indicates the backup job failed; Error carries a summary.
	RunStatusFailed RunStatus = "failed"

	defaultListRunsLimit = 200
	maxStoredBackupRuns  = 200
	maxRunErrorBytes     = 512
)

// RunRecord is the persisted outcome of a single scheduled or manual backup job
// run stored in the backup_runs table.
type RunRecord struct {
	ID             string    `json:"id"`
	Kind           Kind      `json:"kind"`
	Status         RunStatus `json:"status"`
	JobID          string    `json:"job_id,omitempty"`
	ArchiveName    string    `json:"archive_name,omitempty"`
	SizeBytes      int64     `json:"size_bytes"`
	OutpostVersion string    `json:"outpost_version,omitempty"`
	SchemaVersion  int64     `json:"schema_version,omitempty"`
	DatabaseSHA256 string    `json:"database_sha256,omitempty"`
	Error          string    `json:"error,omitempty"`
	PrunedCount    int       `json:"pruned_count"`
	StartedAt      time.Time `json:"started_at"`
	FinishedAt     time.Time `json:"finished_at"`
}

// LastScheduledRun returns the most recently recorded scheduled backup run from
// store, or (RunRecord{}, false, nil) when no scheduled backup has run yet.
//
// Admin surfaces such as the Backups and System screens call this to surface
// whether the latest scheduled backup succeeded or failed.
func LastScheduledRun(ctx context.Context, store *db.Store) (RunRecord, bool, error) {
	if store == nil {
		return RunRecord{}, false, errors.New("backup: db store is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	row, err := store.Queries().GetLatestBackupRunByKind(ctx, string(KindScheduled))
	if errors.Is(err, sql.ErrNoRows) {
		return RunRecord{}, false, nil
	}
	if err != nil {
		return RunRecord{}, false, fmt.Errorf("backup: query last scheduled run: %w", err)
	}
	rec, err := runRecordFromRow(row)
	if err != nil {
		return RunRecord{}, false, err
	}
	return rec, true, nil
}

// LastScheduledRunFromDB reads the most recently recorded scheduled backup run
// using a direct (typically read-only) SQLite connection. It returns
// (RunRecord{}, false, nil) when no scheduled backup has run or when the
// database predates the backup_runs table.
func LastScheduledRunFromDB(ctx context.Context, conn *sql.DB) (RunRecord, bool, error) {
	if conn == nil {
		return RunRecord{}, false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var exists int
	err := conn.QueryRowContext(ctx,
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'backup_runs'",
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return RunRecord{}, false, nil
	}
	if err != nil {
		return RunRecord{}, false, fmt.Errorf("backup: check backup_runs table: %w", err)
	}
	row, err := sqlcgen.New(conn).GetLatestBackupRunByKind(ctx, string(KindScheduled))
	if errors.Is(err, sql.ErrNoRows) {
		return RunRecord{}, false, nil
	}
	if err != nil {
		return RunRecord{}, false, fmt.Errorf("backup: query last scheduled run: %w", err)
	}
	rec, err := runRecordFromRow(row)
	if err != nil {
		return RunRecord{}, false, err
	}
	return rec, true, nil
}

// GetRun loads a single recorded backup run by its typed bak_... ID, returning
// (RunRecord{}, false, nil) if no matching row exists or runID is invalid.
func GetRun(ctx context.Context, store *db.Store, runID string) (RunRecord, bool, error) {
	if store == nil {
		return RunRecord{}, false, errors.New("backup: db store is required")
	}
	if !id.IsValid(id.PrefixBackup, runID) {
		return RunRecord{}, false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	row, err := store.Queries().GetBackupRunByID(ctx, runID)
	if errors.Is(err, sql.ErrNoRows) {
		return RunRecord{}, false, nil
	}
	if err != nil {
		return RunRecord{}, false, fmt.Errorf("backup: query backup run %s: %w", runID, err)
	}
	rec, err := runRecordFromRow(row)
	if err != nil {
		return RunRecord{}, false, err
	}
	return rec, true, nil
}

// ListRuns returns recorded backup job runs newest first, up to limit rows
// (defaulting to 200 when limit <= 0).
func ListRuns(ctx context.Context, store *db.Store, limit int) ([]RunRecord, error) {
	if store == nil {
		return nil, errors.New("backup: db store is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if limit <= 0 {
		limit = defaultListRunsLimit
	}
	rows, err := store.Queries().ListBackupRuns(ctx, int64(limit))
	if err != nil {
		return nil, fmt.Errorf("backup: list backup runs: %w", err)
	}
	out := make([]RunRecord, 0, len(rows))
	for _, row := range rows {
		rec, err := runRecordFromRow(row)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, nil
}

// EntryID returns a deterministic, canonical bak_<uuidv7> identifier for an
// on-disk backup Entry that does not have a persisted backup_runs row (for
// example, CLI backups or automatic pre-migration snapshots).
func EntryID(e Entry) string {
	var raw [16]byte
	tsMS := e.CreatedAt.UTC().UnixMilli()
	if tsMS < 0 {
		tsMS = 0
	}
	// First 48 bits carry the Unix millisecond timestamp per RFC 9562 UUIDv7.
	var tsBuf [8]byte
	binary.BigEndian.PutUint64(tsBuf[:], uint64(tsMS))
	copy(raw[0:6], tsBuf[2:8])

	// Remaining bits are derived deterministically from (kind, name).
	sum := sha256.Sum256([]byte("outpost-backup-entry-id\x00" + string(e.Kind) + "\x00" + e.Name))
	copy(raw[6:16], sum[0:10])
	raw[6] = (raw[6] & 0x0f) | 0x70 // Version 7
	raw[8] = (raw[8] & 0x3f) | 0x80 // RFC 9562 variant

	u, _ := uuid.FromBytes(raw[:])
	return string(id.PrefixBackup) + "_" + u.String()
}

// SanitizeError converts err into a single-line, bounded, control-character-free
// failure summary suitable for storing in backup_runs and rendering in Admin UI.
func SanitizeError(err error) string {
	if err == nil {
		return ""
	}
	raw := strings.TrimSpace(err.Error())
	if raw == "" {
		return "backup failed"
	}
	var b strings.Builder
	b.Grow(min(len(raw), maxRunErrorBytes))
	prevSpace := false
	for _, r := range raw {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			if !prevSpace && b.Len() > 0 {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		prevSpace = false
		if b.Len()+len(string(r)) > maxRunErrorBytes {
			break
		}
		b.WriteRune(r)
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return "backup failed"
	}
	return out
}

func runRecordFromRow(row sqlcgen.BackupRun) (RunRecord, error) {
	startedAt, err := time.Parse(time.RFC3339Nano, row.StartedAt)
	if err != nil {
		return RunRecord{}, fmt.Errorf("backup: parse backup_runs.started_at %q: %w", row.StartedAt, err)
	}
	finishedAt, err := time.Parse(time.RFC3339Nano, row.FinishedAt)
	if err != nil {
		return RunRecord{}, fmt.Errorf("backup: parse backup_runs.finished_at %q: %w", row.FinishedAt, err)
	}
	return RunRecord{
		ID:             row.ID,
		Kind:           Kind(row.Kind),
		Status:         RunStatus(row.Status),
		JobID:          row.JobID.String,
		ArchiveName:    row.ArchiveName.String,
		SizeBytes:      row.SizeBytes,
		OutpostVersion: row.OutpostVersion.String,
		SchemaVersion:  row.SchemaVersion,
		DatabaseSHA256: row.DatabaseSha256.String,
		Error:          row.ErrorMessage.String,
		PrunedCount:    int(row.PrunedCount),
		StartedAt:      startedAt.UTC(),
		FinishedAt:     finishedAt.UTC(),
	}, nil
}

func nullText(s string) sql.NullString {
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}
