package db

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const searchReindexBatchSize = 200

// ErrSearchReindexCancelled is returned when a cooperative cancellation
// checkpoint asks a running search reindex to stop.
var ErrSearchReindexCancelled = errors.New("search reindex cancelled")

func checkReindexStop(ctx context.Context, shouldStop func() bool) error {
	if shouldStop != nil && shouldStop() {
		return ErrSearchReindexCancelled
	}
	return ctx.Err()
}

// ReindexCalendarSearch rebuilds calendar_fts from canonical calendar_events
// rows in bounded write transactions, reusing the calendar_search_updates view
// and trigger, and sweeps orphaned or mismatched FTS rows.
func ReindexCalendarSearch(ctx context.Context, store *Store, shouldStop func() bool) (int64, error) {
	if store == nil {
		return 0, errors.New("db: store is required")
	}
	var indexed int64
	var afterID string
	for {
		if err := checkReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		rows, err := store.Reader().QueryContext(ctx,
			`SELECT id FROM calendar_events WHERE id > ? ORDER BY id LIMIT ?`,
			afterID, searchReindexBatchSize,
		)
		if err != nil {
			return indexed, fmt.Errorf("calendar search reindex: list events: %w", err)
		}
		ids := make([]string, 0, searchReindexBatchSize)
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				_ = rows.Close()
				return indexed, fmt.Errorf("calendar search reindex: scan event id: %w", err)
			}
			ids = append(ids, id)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return indexed, fmt.Errorf("calendar search reindex: iterate events: %w", err)
		}
		if err := rows.Close(); err != nil {
			return indexed, fmt.Errorf("calendar search reindex: close events: %w", err)
		}
		if len(ids) == 0 {
			break
		}
		rawIDs, err := json.Marshal(ids)
		if err != nil {
			return indexed, fmt.Errorf("calendar search reindex: marshal ids: %w", err)
		}
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			_, err := q.DB().ExecContext(ctx, `
INSERT INTO calendar_search_updates (id, workspace_id, ical)
SELECT id, workspace_id, ical FROM calendar_events
WHERE id IN (SELECT value FROM json_each(?))`, string(rawIDs))
			return err
		}); err != nil {
			return indexed, fmt.Errorf("calendar search reindex: commit batch: %w", err)
		}
		indexed += int64(len(ids))
		afterID = ids[len(ids)-1]
	}

	if err := checkReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
DELETE FROM calendar_fts WHERE rowid IN (
    SELECT f.rowid FROM calendar_fts AS f
    LEFT JOIN calendar_events AS e ON e.id = f.event_id
    WHERE e.id IS NULL
       OR f.event_token <> 'evt' || lower(hex(e.id))
       OR f.ws_token <> 'ws' || lower(hex(e.workspace_id))
)`)
		return err
	}); err != nil {
		return indexed, fmt.Errorf("calendar search reindex: sweep orphans: %w", err)
	}
	return indexed, nil
}

// ReindexContactsSearch rebuilds contacts_fts and contacts_fts_entries from
// canonical contacts rows in bounded write transactions, reusing IndexContacts,
// and sweeps orphaned FTS rows.
func ReindexContactsSearch(ctx context.Context, store *Store, shouldStop func() bool) (int64, error) {
	if store == nil {
		return 0, errors.New("db: store is required")
	}
	type contactKey struct {
		workspaceID string
		id          string
	}
	var indexed int64
	var afterWorkspace, afterID string
	for {
		if err := checkReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		rows, err := store.Reader().QueryContext(ctx, `
SELECT workspace_id, id FROM contacts
WHERE (workspace_id, id) > (?, ?)
ORDER BY workspace_id, id
LIMIT ?`, afterWorkspace, afterID, searchReindexBatchSize)
		if err != nil {
			return indexed, fmt.Errorf("contacts search reindex: list contacts: %w", err)
		}
		batch := make([]contactKey, 0, searchReindexBatchSize)
		for rows.Next() {
			var k contactKey
			if err := rows.Scan(&k.workspaceID, &k.id); err != nil {
				_ = rows.Close()
				return indexed, fmt.Errorf("contacts search reindex: scan contact: %w", err)
			}
			batch = append(batch, k)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return indexed, fmt.Errorf("contacts search reindex: iterate contacts: %w", err)
		}
		if err := rows.Close(); err != nil {
			return indexed, fmt.Errorf("contacts search reindex: close contacts: %w", err)
		}
		if len(batch) == 0 {
			break
		}

		// Group contiguous workspace slices (batch is ordered by workspace_id, id).
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			for i := 0; i < len(batch); {
				wsID := batch[i].workspaceID
				j := i + 1
				for j < len(batch) && batch[j].workspaceID == wsID {
					j++
				}
				ids := make([]string, 0, j-i)
				for _, item := range batch[i:j] {
					ids = append(ids, item.id)
				}
				if err := IndexContacts(ctx, q, wsID, ids...); err != nil {
					return err
				}
				i = j
			}
			return nil
		}); err != nil {
			return indexed, fmt.Errorf("contacts search reindex: commit batch: %w", err)
		}
		indexed += int64(len(batch))
		last := batch[len(batch)-1]
		afterWorkspace = last.workspaceID
		afterID = last.id
	}

	if err := checkReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM contacts_fts_entries
WHERE NOT EXISTS (SELECT 1 FROM contacts AS c WHERE c.id = contacts_fts_entries.contact_id)`); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
DELETE FROM contacts_fts
WHERE rowid NOT IN (SELECT fts_rowid FROM contacts_fts_entries)`)
		return err
	}); err != nil {
		return indexed, fmt.Errorf("contacts search reindex: sweep orphans: %w", err)
	}
	return indexed, nil
}
