package mail

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const mailSearchReindexBatchSize = 200

func checkMailReindexStop(ctx context.Context, shouldStop func() bool) error {
	if shouldStop != nil && shouldStop() {
		return db.ErrSearchReindexCancelled
	}
	return ctx.Err()
}

// ReindexSearch rebuilds mail_fts (messages and drafts) and
// mail_correspondents_fts from canonical Mail tables in bounded write
// transactions, reusing the mail_search_updates and mail_draft_search_updates
// views and triggers, then sweeps orphaned FTS rows.
func ReindexSearch(ctx context.Context, store *db.Store, shouldStop func() bool) (int64, error) {
	if store == nil {
		return 0, errors.New("mail: store is required")
	}
	var indexed int64

	// 1. Rebuild mail_messages search rows via mail_search_updates trigger.
	var afterMsgID string
	for {
		if err := checkMailReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		ids, err := queryStringBatch(ctx, store, `SELECT id FROM mail_messages WHERE id > ? ORDER BY id LIMIT ?`, afterMsgID, mailSearchReindexBatchSize)
		if err != nil {
			return indexed, fmt.Errorf("mail search reindex: list messages: %w", err)
		}
		if len(ids) == 0 {
			break
		}
		rawIDs, err := json.Marshal(ids)
		if err != nil {
			return indexed, fmt.Errorf("mail search reindex: marshal message ids: %w", err)
		}
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkMailReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			_, err := q.DB().ExecContext(ctx, `
INSERT INTO mail_search_updates (id)
SELECT id FROM mail_messages
WHERE id IN (SELECT value FROM json_each(?))`, string(rawIDs))
			return err
		}); err != nil {
			return indexed, fmt.Errorf("mail search reindex: commit message batch: %w", err)
		}
		indexed += int64(len(ids))
		afterMsgID = ids[len(ids)-1]
	}

	// 2. Rebuild mail_drafts search rows via mail_draft_search_updates trigger.
	var afterDraftID string
	for {
		if err := checkMailReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		ids, err := queryStringBatch(ctx, store, `SELECT id FROM mail_drafts WHERE id > ? ORDER BY id LIMIT ?`, afterDraftID, mailSearchReindexBatchSize)
		if err != nil {
			return indexed, fmt.Errorf("mail search reindex: list drafts: %w", err)
		}
		if len(ids) == 0 {
			break
		}
		rawIDs, err := json.Marshal(ids)
		if err != nil {
			return indexed, fmt.Errorf("mail search reindex: marshal draft ids: %w", err)
		}
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkMailReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			_, err := q.DB().ExecContext(ctx, `
INSERT INTO mail_draft_search_updates (id)
SELECT id FROM mail_drafts
WHERE id IN (SELECT value FROM json_each(?))`, string(rawIDs))
			return err
		}); err != nil {
			return indexed, fmt.Errorf("mail search reindex: commit draft batch: %w", err)
		}
		indexed += int64(len(ids))
		afterDraftID = ids[len(ids)-1]
	}

	// 3. Rebuild mail_correspondents_fts from canonical mail_correspondents rows.
	var afterCorrID int64
	for {
		if err := checkMailReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		ids, err := func() ([]int64, error) {
			rows, err := store.Reader().QueryContext(ctx,
				`SELECT id FROM mail_correspondents WHERE id > ? ORDER BY id LIMIT ?`,
				afterCorrID, mailSearchReindexBatchSize,
			)
			if err != nil {
				return nil, fmt.Errorf("mail search reindex: list correspondents: %w", err)
			}
			defer rows.Close()
			ids := make([]int64, 0, mailSearchReindexBatchSize)
			for rows.Next() {
				var id int64
				if err := rows.Scan(&id); err != nil {
					return nil, fmt.Errorf("mail search reindex: scan correspondent id: %w", err)
				}
				ids = append(ids, id)
			}
			if err := rows.Err(); err != nil {
				return nil, fmt.Errorf("mail search reindex: iterate correspondents: %w", err)
			}
			if err := rows.Close(); err != nil {
				return nil, fmt.Errorf("mail search reindex: close correspondents: %w", err)
			}
			return ids, nil
		}()
		if err != nil {
			return indexed, err
		}
		if len(ids) == 0 {
			break
		}
		rawIDs, err := json.Marshal(ids)
		if err != nil {
			return indexed, fmt.Errorf("mail search reindex: marshal correspondent ids: %w", err)
		}
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkMailReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			if _, err := q.DB().ExecContext(ctx, `
DELETE FROM mail_correspondents_fts
WHERE rowid IN (SELECT value FROM json_each(?))`, string(rawIDs)); err != nil {
				return err
			}
			_, err := q.DB().ExecContext(ctx, `
INSERT INTO mail_correspondents_fts (rowid, ws_token, address, name)
SELECT id, 'ws' || lower(hex(workspace_id)), address, name
FROM mail_correspondents
WHERE id IN (SELECT value FROM json_each(?))`, string(rawIDs))
			return err
		}); err != nil {
			return indexed, fmt.Errorf("mail search reindex: commit correspondent batch: %w", err)
		}
		indexed += int64(len(ids))
		afterCorrID = ids[len(ids)-1]
	}

	// 4. Sweep orphaned FTS entries and stray virtual rows.
	if err := checkMailReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM mail_fts_entries
WHERE NOT EXISTS (SELECT 1 FROM mail_messages AS m WHERE m.id = mail_fts_entries.message_id)`); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM mail_draft_fts_entries
WHERE NOT EXISTS (SELECT 1 FROM mail_drafts AS d WHERE d.id = mail_draft_fts_entries.draft_id)`); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM mail_fts
WHERE (rowid > 0 AND rowid NOT IN (SELECT fts_rowid FROM mail_fts_entries))
   OR (rowid < 0 AND (-rowid) NOT IN (SELECT fts_rowid FROM mail_draft_fts_entries))`); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
DELETE FROM mail_correspondents_fts
WHERE rowid NOT IN (SELECT id FROM mail_correspondents)`)
		return err
	}); err != nil {
		return indexed, fmt.Errorf("mail search reindex: sweep orphans: %w", err)
	}
	return indexed, nil
}

func queryStringBatch(ctx context.Context, store *db.Store, query, afterID string, limit int) ([]string, error) {
	rows, err := store.Reader().QueryContext(ctx, query, afterID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0, limit)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
