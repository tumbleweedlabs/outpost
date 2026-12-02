package mail

import (
	"context"
	"database/sql"
	"encoding/json"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// pendingMoveSource is a message a move or delete job is taking out of a
// folder: the server still has it there until the job finishes.
type pendingMoveSource struct {
	folderID    string
	uidValidity int64
	uid         int64
}

// pendingMoveSourcesTx lists where unfinished move and delete jobs are
// taking mail from. A sync that finds one of those messages at its old place
// must not store it again: the local row already moved, and storing the
// source would show the message twice until the job removes it.
func pendingMoveSourcesTx(ctx context.Context, q *sqlcgen.Queries, ws string) (map[pendingMoveSource]bool, error) {
	rows, err := q.ListPendingMailMoves(ctx, sql.NullString{String: ws, Valid: true})
	if err != nil {
		return nil, err
	}
	out := map[pendingMoveSource]bool{}
	for _, raw := range rows {
		var p struct {
			SourceFolderID string `json:"source_folder_id"`
			FolderID       string `json:"folder_id"`
			UIDValidity    int64  `json:"uidvalidity"`
			Items          []struct {
				UID int64 `json:"uid"`
			} `json:"items"`
		}
		if json.Unmarshal([]byte(raw), &p) != nil {
			continue
		}
		folder := p.SourceFolderID // A move.
		if folder == "" {
			folder = p.FolderID // A delete.
		}
		for _, it := range p.Items {
			out[pendingMoveSource{folder, p.UIDValidity, it.UID}] = true
		}
	}
	return out, nil
}
