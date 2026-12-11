package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const maxColumnNameLen = 120

// CreateColumnParams holds validated inputs for POST /api/v1/tasks/columns.
type CreateColumnParams struct {
	Name     string
	BeforeID string
	AfterID  string
}

// UpdateColumnParams holds partial update fields for PATCH /api/v1/tasks/columns/{id}.
type UpdateColumnParams struct {
	Name     *string
	BeforeID *string
	AfterID  *string
	Timezone string
	IfMatch  string
}

// DeleteColumnParams holds inputs for DELETE /api/v1/tasks/columns/{id}.
type DeleteColumnParams struct {
	TransferToColumnID string
	IfMatch            string
}

// ListColumns returns all Board Columns for workspaceID in display order,
// along with each Column's active Board task count.
func (s *Service) ListColumns(ctx context.Context, workspaceID, queryTZ string) ([]ColumnResource, error) {
	today, _ := s.resolveToday(ctx, workspaceID, queryTZ)
	var out []ColumnResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		cols, err := q.ListTaskColumns(ctx, workspaceID)
		if err != nil {
			return err
		}
		counts, err := q.CountBoardTasksByColumn(ctx, sqlcgen.CountBoardTasksByColumnParams{
			WorkspaceID: workspaceID,
			Today:       sql.NullString{String: today, Valid: true},
		})
		if err != nil {
			return err
		}
		countByCol := make(map[string]int64, len(counts))
		for _, c := range counts {
			countByCol[c.ColumnID] = c.TaskCount
		}
		out = make([]ColumnResource, 0, len(cols))
		for _, row := range cols {
			res, err := columnResourceFromRow(row, countByCol[row.ID])
			if err != nil {
				return err
			}
			out = append(out, res)
		}
		return nil
	})
	return out, err
}

// CreateColumnTx creates a new user Board Column inside the caller's write
// transaction, appending to the end of the Board unless before_id/after_id
// specifies a position.
func (s *Service) CreateColumnTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, params CreateColumnParams) (ColumnResource, error) {
	name, err := validateColumnName(params.Name)
	if err != nil {
		return ColumnResource{}, err
	}
	pos, err := s.computeColumnPositionTx(ctx, q, workspaceID, "", strings.TrimSpace(params.BeforeID), strings.TrimSpace(params.AfterID))
	if err != nil {
		return ColumnResource{}, err
	}
	colID, err := id.New(id.PrefixTaskColumn)
	if err != nil {
		return ColumnResource{}, err
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	row, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
		ID:          colID,
		WorkspaceID: workspaceID,
		Name:        name,
		Role:        "",
		Position:    pos,
		CreatedAt:   nowStr,
		UpdatedAt:   nowStr,
	})
	if err != nil {
		return ColumnResource{}, fmt.Errorf("tasks: insert column: %w", err)
	}
	res, err := columnResourceFromRow(row, 0)
	if err != nil {
		return ColumnResource{}, err
	}
	if err := s.recordColumnChangeTx(ctx, q, workspaceID, row.ID, res.ETag, wsync.OpUpsert); err != nil {
		return ColumnResource{}, err
	}
	return res, nil
}

// UpdateColumn renames and/or reorders a Board Column (including protected Inbox
// and Done Columns). Requires If-Match.
func (s *Service) UpdateColumn(ctx context.Context, principal *authctx.Principal, columnID string, params UpdateColumnParams) (ColumnResource, error) {
	today, _ := s.resolveToday(ctx, principal.WorkspaceID, params.Timezone)
	var out ColumnResource
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutationTx(ctx, q, principal); err != nil {
			return err
		}
		row, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
			WorkspaceID: principal.WorkspaceID,
			ID:          strings.TrimSpace(columnID),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		// Check Workspace ownership above before If-Match to avoid existence oracles.
		if err := checkETag(params.IfMatch, ColumnETag(row.ID, row.Version), true); err != nil {
			return err
		}

		name := row.Name
		if params.Name != nil {
			name, err = validateColumnName(*params.Name)
			if err != nil {
				return err
			}
		}

		position := row.Position
		beforeID := ""
		if params.BeforeID != nil {
			beforeID = strings.TrimSpace(*params.BeforeID)
		}
		afterID := ""
		if params.AfterID != nil {
			afterID = strings.TrimSpace(*params.AfterID)
		}
		if beforeID != "" || afterID != "" {
			position, err = s.computeColumnPositionTx(ctx, q, principal.WorkspaceID, row.ID, beforeID, afterID)
			if err != nil {
				return err
			}
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		updated, err := q.UpdateTaskColumn(ctx, sqlcgen.UpdateTaskColumnParams{
			Name:        name,
			Position:    position,
			UpdatedAt:   nowStr,
			WorkspaceID: principal.WorkspaceID,
			ID:          row.ID,
		})
		if err != nil {
			return fmt.Errorf("tasks: update column: %w", err)
		}
		count, err := q.CountBoardTasksInColumn(ctx, sqlcgen.CountBoardTasksInColumnParams{
			WorkspaceID: principal.WorkspaceID,
			ColumnID:    updated.ID,
			Today:       sql.NullString{String: today, Valid: true},
		})
		if err != nil {
			return err
		}
		out, err = columnResourceFromRow(updated, count)
		if err != nil {
			return err
		}
		return s.recordColumnChangeTx(ctx, q, principal.WorkspaceID, updated.ID, out.ETag, wsync.OpUpsert)
	})
	return out, err
}

// DeleteColumn removes a non-protected Board Column and transfers all of its
// tasks (active, subtasks, archived, and trashed) to transfer_to_column_id
// (defaulting to the Workspace's Inbox Column). Protected Inbox and Done
// Columns are refused with ErrColumnProtected (409).
func (s *Service) DeleteColumn(ctx context.Context, principal *authctx.Principal, columnID string, params DeleteColumnParams) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutationTx(ctx, q, principal); err != nil {
			return err
		}
		row, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
			WorkspaceID: principal.WorkspaceID,
			ID:          strings.TrimSpace(columnID),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if row.Role == ColumnRoleInbox || row.Role == ColumnRoleDone {
			return ErrColumnProtected
		}
		if err := checkETag(params.IfMatch, ColumnETag(row.ID, row.Version), false); err != nil {
			return err
		}

		var destCol sqlcgen.TaskColumn
		if targetID := strings.TrimSpace(params.TransferToColumnID); targetID != "" {
			if targetID == row.ID {
				return fmt.Errorf("%w: transfer_to_column_id cannot be the deleted Column", ErrValidation)
			}
			destCol, err = q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
				WorkspaceID: principal.WorkspaceID,
				ID:          targetID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return err
			}
		} else {
			destCol, err = q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
				WorkspaceID: principal.WorkspaceID,
				Role:        ColumnRoleInbox,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return err
			}
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())

		// Transfer active top-level cards in order to the bottom of destCol.
		activeCards, err := q.ListActiveTasksInColumn(ctx, sqlcgen.ListActiveTasksInColumnParams{
			WorkspaceID: principal.WorkspaceID,
			ColumnID:    row.ID,
		})
		if err != nil {
			return err
		}
		for _, card := range activeCards {
			newPos, err := s.computePositionTx(ctx, q, principal.WorkspaceID, destCol.ID, "", card.ID, "", "", "bottom")
			if err != nil {
				return err
			}
			completedAt := card.CompletedAt
			previousColID := card.PreviousColumnID
			if destCol.Role == ColumnRoleDone && !completedAt.Valid {
				completedAt = sql.NullString{String: nowStr, Valid: true}
				previousColID = sql.NullString{}
			} else if destCol.Role != ColumnRoleDone && previousColID.Valid && previousColID.String == row.ID {
				previousColID = sql.NullString{}
			}
			upd, err := q.TransferTaskToColumn(ctx, sqlcgen.TransferTaskToColumnParams{
				ColumnID:         destCol.ID,
				PreviousColumnID: previousColID,
				Position:         newPos,
				CompletedAt:      completedAt,
				UpdatedAt:        nowStr,
				WorkspaceID:      principal.WorkspaceID,
				ID:               card.ID,
			})
			if err != nil {
				return fmt.Errorf("tasks: transfer task %s: %w", card.ID, err)
			}
			if err := s.syncTaskIDsDAVTx(ctx, q, principal.WorkspaceID, upd.ID); err != nil {
				return err
			}
			if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, upd.ID, upd.ParentID.String, TaskETag(upd.ID, upd.Version), wsync.OpUpsert); err != nil {
				return err
			}
			if destCol.Role == ColumnRoleDone {
				if _, err := s.cascadeCompleteSubtasksTx(ctx, q, principal.WorkspaceID, card.ID, destCol.ID, nowStr); err != nil {
					return err
				}
			}
		}

		// When transferring into Done, route open trashed top-level cards to Inbox
		// (instead of Done) so restoring them later never creates an unfinished card in Done.
		if destCol.Role == ColumnRoleDone {
			inboxCol, err := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
				WorkspaceID: principal.WorkspaceID,
				Role:        ColumnRoleInbox,
			})
			if err != nil {
				return err
			}
			trashedMoved, err := q.TransferOpenTrashedTopLevelTasksInColumn(ctx, sqlcgen.TransferOpenTrashedTopLevelTasksInColumnParams{
				ColumnID:    inboxCol.ID,
				UpdatedAt:   nowStr,
				WorkspaceID: principal.WorkspaceID,
				ColumnID_2:  row.ID,
			})
			if err != nil {
				return fmt.Errorf("tasks: transfer open trashed tasks: %w", err)
			}
			for _, item := range trashedMoved {
				if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version), wsync.OpUpsert); err != nil {
					return err
				}
			}
		}

		// Transfer any remaining subtasks, archived, or trashed tasks still referencing row.ID
		// so the ON DELETE RESTRICT FK on tasks.column_id succeeds cleanly.
		remaining, err := q.TransferRemainingTasksInColumn(ctx, sqlcgen.TransferRemainingTasksInColumnParams{
			ColumnID:    destCol.ID,
			UpdatedAt:   nowStr,
			WorkspaceID: principal.WorkspaceID,
			ColumnID_2:  row.ID,
		})
		if err != nil {
			return fmt.Errorf("tasks: transfer remaining tasks: %w", err)
		}
		for _, item := range remaining {
			if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version), wsync.OpUpsert); err != nil {
				return err
			}
		}

		// Clear previous_column_id explicitly (instead of relying silently on ON DELETE SET NULL)
		// so affected Done tasks bump version/ETag and notify SSE clients.
		clearedPrev, err := q.ClearPreviousColumnID(ctx, sqlcgen.ClearPreviousColumnIDParams{
			UpdatedAt:        nowStr,
			WorkspaceID:      principal.WorkspaceID,
			PreviousColumnID: sql.NullString{String: row.ID, Valid: true},
		})
		if err != nil {
			return fmt.Errorf("tasks: clear previous_column_id: %w", err)
		}
		for _, item := range clearedPrev {
			if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version), wsync.OpUpsert); err != nil {
				return err
			}
		}

		if err := q.DeleteTaskColumn(ctx, sqlcgen.DeleteTaskColumnParams{
			WorkspaceID: principal.WorkspaceID,
			ID:          row.ID,
		}); err != nil {
			return fmt.Errorf("tasks: delete column: %w", err)
		}
		return s.recordColumnChangeTx(ctx, q, principal.WorkspaceID, row.ID, ColumnETag(row.ID, row.Version+1), wsync.OpDelete)
	})
}

func validateColumnName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", fmt.Errorf("%w: column name is required", ErrValidation)
	}
	if len(name) > maxColumnNameLen {
		return "", fmt.Errorf("%w: column name exceeds %d characters", ErrValidation, maxColumnNameLen)
	}
	return name, nil
}

func (s *Service) computeColumnPositionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, excludeColID, beforeID, afterID string,
) (string, error) {
	allCols, err := q.ListTaskColumns(ctx, workspaceID)
	if err != nil {
		return "", err
	}

	if beforeID != "" {
		if beforeID == excludeColID {
			return "", fmt.Errorf("%w: before_id cannot reference the moved Column", ErrValidation)
		}
		if !slices.ContainsFunc(allCols, func(c sqlcgen.TaskColumn) bool { return c.ID == beforeID }) {
			return "", ErrNotFound
		}
	}
	if afterID != "" {
		if afterID == excludeColID {
			return "", fmt.Errorf("%w: after_id cannot reference the moved Column", ErrValidation)
		}
		if !slices.ContainsFunc(allCols, func(c sqlcgen.TaskColumn) bool { return c.ID == afterID }) {
			return "", ErrNotFound
		}
	}
	if beforeID != "" && afterID != "" && beforeID == afterID {
		return "", fmt.Errorf("%w: before_id and after_id cannot be the same Column", ErrValidation)
	}

	siblings := make([]sqlcgen.TaskColumn, 0, len(allCols))
	for _, c := range allCols {
		if c.ID == excludeColID {
			continue
		}
		siblings = append(siblings, c)
	}

	// Default appends to the end of the Board.
	insertIdx := len(siblings)
	if beforeID != "" || afterID != "" {
		beforeIdx, afterIdx := -1, -1
		if beforeID != "" {
			beforeIdx = slices.IndexFunc(siblings, func(c sqlcgen.TaskColumn) bool { return c.ID == beforeID })
		}
		if afterID != "" {
			afterIdx = slices.IndexFunc(siblings, func(c sqlcgen.TaskColumn) bool { return c.ID == afterID })
		}
		switch {
		case beforeIdx >= 0 && afterIdx >= 0:
			if afterIdx >= beforeIdx {
				return "", fmt.Errorf("%w: after_id must precede before_id", ErrValidation)
			}
			insertIdx = beforeIdx
		case beforeIdx >= 0:
			insertIdx = beforeIdx
		default:
			insertIdx = afterIdx + 1
		}
	}

	prevPos := ""
	if insertIdx > 0 {
		prevPos = siblings[insertIdx-1].Position
	}
	nextPos := ""
	if insertIdx < len(siblings) {
		nextPos = siblings[insertIdx].Position
	}

	key, err := KeyBetween(prevPos, nextPos)
	if err == nil && !NeedsRebalance(key) {
		return key, nil
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	rebalanced := InitialKeys(len(siblings) + 1)
	for i, sib := range siblings {
		slot := i
		if i >= insertIdx {
			slot = i + 1
		}
		if sib.Position == rebalanced[slot] {
			continue
		}
		upd, err := q.RebalanceTaskColumnPosition(ctx, sqlcgen.RebalanceTaskColumnPositionParams{
			Position:    rebalanced[slot],
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          sib.ID,
		})
		if err != nil {
			return "", fmt.Errorf("tasks: rebalance column position: %w", err)
		}
		if err := s.recordColumnChangeTx(ctx, q, workspaceID, upd.ID, ColumnETag(upd.ID, upd.Version), wsync.OpUpsert); err != nil {
			return "", err
		}
	}
	return rebalanced[insertIdx], nil
}

func (s *Service) recordColumnChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, columnID, etag string, op wsync.Op) error {
	ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       PillarName,
		ResourceType: "column",
		ResourceID:   columnID,
		Op:           op,
		ETag:         etag,
	})
	if err != nil {
		return err
	}
	db.AfterCommit(ctx, func() { s.notifyChange(ch) })
	return nil
}
