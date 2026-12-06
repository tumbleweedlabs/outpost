package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	maxBulkTasks = 100

	BulkActionMove     = "move"
	BulkActionPriority = "priority"
	BulkActionDueDate  = "due_date"
)

// BulkTasksParams holds validated inputs for POST /api/v1/tasks/bulk.
type BulkTasksParams struct {
	TaskIDs  []string
	Action   string
	ColumnID *string
	Priority *string
	DueDate  *string
	DueTime  *string
}

// BulkTasksResult is the response payload of POST /api/v1/tasks/bulk.
type BulkTasksResult struct {
	Action             string         `json:"action" enum:"move,priority,due_date" doc:"Bulk action applied to the selected Tasks."`
	UpdatedCount       int            `json:"updated_count" doc:"Number of target Tasks modified."`
	Tasks              []TaskResource `json:"tasks" doc:"Resulting Task resources in request order."`
	CascadedSubtaskIDs []string       `json:"cascaded_subtask_ids,omitempty" doc:"IDs of open Subtasks checked off as a cascade when moving parents into Done, for Undo."`
}

// BulkTasksTx atomically applies a bulk action across up to 100 Tasks in
// workspaceID inside the caller's write transaction, maintaining tasks_fts,
// workspace_changes, and after-commit SSE notifications.
func (s *Service) BulkTasksTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, params BulkTasksParams) (BulkTasksResult, error) {
	if len(params.TaskIDs) == 0 {
		return BulkTasksResult{}, fmt.Errorf("%w: task_ids must contain at least 1 task", ErrValidation)
	}
	if len(params.TaskIDs) > maxBulkTasks {
		return BulkTasksResult{}, fmt.Errorf("%w: task_ids exceeds %d items", ErrValidation, maxBulkTasks)
	}

	action := strings.ToLower(strings.TrimSpace(params.Action))
	switch action {
	case BulkActionMove, BulkActionPriority, BulkActionDueDate:
	default:
		return BulkTasksResult{}, fmt.Errorf("%w: unknown bulk action %q", ErrValidation, params.Action)
	}

	// Validate action-specific parameters and destination ownership before mutating any row.
	var (
		destCol        sqlcgen.TaskColumn
		targetPriority string
		targetDueDate  sql.NullString
		hasDueTime     bool
		targetDueTime  sql.NullString
	)
	switch action {
	case BulkActionMove:
		if params.ColumnID == nil || strings.TrimSpace(*params.ColumnID) == "" {
			return BulkTasksResult{}, fmt.Errorf("%w: column_id is required for move", ErrValidation)
		}
		var err error
		destCol, err = q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
			WorkspaceID: workspaceID,
			ID:          strings.TrimSpace(*params.ColumnID),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return BulkTasksResult{}, ErrNotFound
		}
		if err != nil {
			return BulkTasksResult{}, err
		}
	case BulkActionPriority:
		if params.Priority == nil || strings.TrimSpace(*params.Priority) == "" {
			return BulkTasksResult{}, fmt.Errorf("%w: priority is required for priority action", ErrValidation)
		}
		var err error
		targetPriority, err = validatePriority(*params.Priority)
		if err != nil {
			return BulkTasksResult{}, err
		}
	case BulkActionDueDate:
		if params.DueDate == nil {
			return BulkTasksResult{}, fmt.Errorf("%w: due_date is required for due_date action", ErrValidation)
		}
		rawDate := strings.TrimSpace(*params.DueDate)
		if rawDate != "" {
			d, err := validateDate(rawDate)
			if err != nil {
				return BulkTasksResult{}, err
			}
			targetDueDate = sql.NullString{String: d, Valid: true}
		}
		if params.DueTime != nil {
			hasDueTime = true
			rawTime := strings.TrimSpace(*params.DueTime)
			if rawTime != "" {
				if !targetDueDate.Valid {
					return BulkTasksResult{}, fmt.Errorf("%w: due_time requires due_date", ErrValidation)
				}
				tm, err := validateTime(rawTime)
				if err != nil {
					return BulkTasksResult{}, err
				}
				targetDueTime = sql.NullString{String: tm, Valid: true}
			}
		}
	}

	// Resolve and verify ownership of every target task before mutating any row.
	rows := make([]sqlcgen.Task, 0, len(params.TaskIDs))
	seen := make(map[string]struct{}, len(params.TaskIDs))
	for _, rawID := range params.TaskIDs {
		row, err := resolveTaskTx(ctx, q, workspaceID, strings.TrimSpace(rawID))
		if err != nil {
			return BulkTasksResult{}, err
		}
		if row.DeletedAt.Valid {
			return BulkTasksResult{}, ErrNotFound
		}
		if _, dup := seen[row.ID]; dup {
			continue
		}
		seen[row.ID] = struct{}{}
		if action == BulkActionMove && row.ParentID.Valid {
			return BulkTasksResult{}, fmt.Errorf("%w: subtasks inherit their parent's Column", ErrValidation)
		}
		rows = append(rows, row)
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	switch action {
	case BulkActionMove:
		return s.bulkMoveTx(ctx, q, workspaceID, rows, destCol, nowStr)
	case BulkActionPriority:
		return s.bulkPriorityTx(ctx, q, workspaceID, rows, targetPriority, nowStr)
	case BulkActionDueDate:
		return s.bulkDueDateTx(ctx, q, workspaceID, rows, targetDueDate, hasDueTime, targetDueTime, nowStr)
	default:
		return BulkTasksResult{}, fmt.Errorf("%w: unknown bulk action %q", ErrValidation, params.Action)
	}
}

func (s *Service) bulkMoveTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	rows []sqlcgen.Task,
	destCol sqlcgen.TaskColumn,
	nowStr string,
) (BulkTasksResult, error) {
	cols, err := q.ListTaskColumns(ctx, workspaceID)
	if err != nil {
		return BulkTasksResult{}, err
	}
	colByID := make(map[string]sqlcgen.TaskColumn, len(cols))
	for _, c := range cols {
		colByID[c.ID] = c
	}

	out := BulkTasksResult{
		Action: BulkActionMove,
		Tasks:  make([]TaskResource, 0, len(rows)),
	}
	lastPlacedID := ""

	for _, row := range rows {
		oldCol := colByID[row.ColumnID]
		sameColumn := row.ColumnID == destCol.ID
		doneStateAligned := (destCol.Role == ColumnRoleDone && row.CompletedAt.Valid) ||
			(destCol.Role != ColumnRoleDone && !row.CompletedAt.Valid)
		if sameColumn && doneStateAligned {
			res, err := taskResourceFromRow(row)
			if err != nil {
				return BulkTasksResult{}, err
			}
			out.Tasks = append(out.Tasks, res)
			continue
		}

		position := row.Position
		if !sameColumn {
			position, err = s.computePositionTx(ctx, q, workspaceID, destCol.ID, "", row.ID, "", lastPlacedID, "top")
			if err != nil {
				return BulkTasksResult{}, err
			}
		}

		previousColumnID := row.PreviousColumnID
		completedAt := row.CompletedAt
		movedIntoDone := false
		if destCol.Role == ColumnRoleDone && oldCol.Role != ColumnRoleDone {
			movedIntoDone = true
			previousColumnID = sql.NullString{String: oldCol.ID, Valid: true}
			if !completedAt.Valid {
				completedAt = sql.NullString{String: nowStr, Valid: true}
			}
		} else if destCol.Role == ColumnRoleDone && !completedAt.Valid {
			movedIntoDone = true
			completedAt = sql.NullString{String: nowStr, Valid: true}
		} else if destCol.Role != ColumnRoleDone && (oldCol.Role == ColumnRoleDone || completedAt.Valid) {
			previousColumnID = sql.NullString{}
			completedAt = sql.NullString{}
		}

		updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
			ColumnID:         destCol.ID,
			PreviousColumnID: previousColumnID,
			Position:         position,
			Title:            row.Title,
			Description:      row.Description,
			Priority:         row.Priority,
			DueDate:          row.DueDate,
			DueTime:          row.DueTime,
			ScheduledDueDate: row.ScheduledDueDate,
			ScheduledDueTime: row.ScheduledDueTime,
			StartDate:        row.StartDate,
			CompletedAt:      completedAt,
			UpdatedAt:        nowStr,
			WorkspaceID:      workspaceID,
			ID:               row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk move task %s: %w", row.ID, err)
		}
		if err := s.indexTaskTx(ctx, q, updated); err != nil {
			return BulkTasksResult{}, err
		}
		res, err := taskResourceFromRow(updated)
		if err != nil {
			return BulkTasksResult{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, res.ETag, wsync.OpUpsert); err != nil {
			return BulkTasksResult{}, err
		}
		if movedIntoDone {
			cascaded, err := s.cascadeCompleteSubtasksTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr)
			if err != nil {
				return BulkTasksResult{}, err
			}
			out.CascadedSubtaskIDs = append(out.CascadedSubtaskIDs, cascaded...)
		}
		if !sameColumn {
			if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr); err != nil {
				return BulkTasksResult{}, err
			}
			lastPlacedID = updated.ID
		}
		out.UpdatedCount++
		out.Tasks = append(out.Tasks, res)
	}
	return out, nil
}

func (s *Service) bulkPriorityTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	rows []sqlcgen.Task,
	targetPriority string,
	nowStr string,
) (BulkTasksResult, error) {
	out := BulkTasksResult{
		Action: BulkActionPriority,
		Tasks:  make([]TaskResource, 0, len(rows)),
	}
	for _, row := range rows {
		if row.Priority == targetPriority {
			res, err := taskResourceFromRow(row)
			if err != nil {
				return BulkTasksResult{}, err
			}
			out.Tasks = append(out.Tasks, res)
			continue
		}
		updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
			ColumnID:         row.ColumnID,
			PreviousColumnID: row.PreviousColumnID,
			Position:         row.Position,
			Title:            row.Title,
			Description:      row.Description,
			Priority:         targetPriority,
			DueDate:          row.DueDate,
			DueTime:          row.DueTime,
			ScheduledDueDate: row.ScheduledDueDate,
			ScheduledDueTime: row.ScheduledDueTime,
			StartDate:        row.StartDate,
			CompletedAt:      row.CompletedAt,
			UpdatedAt:        nowStr,
			WorkspaceID:      workspaceID,
			ID:               row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk priority task %s: %w", row.ID, err)
		}
		if err := s.indexTaskTx(ctx, q, updated); err != nil {
			return BulkTasksResult{}, err
		}
		res, err := taskResourceFromRow(updated)
		if err != nil {
			return BulkTasksResult{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, res.ETag, wsync.OpUpsert); err != nil {
			return BulkTasksResult{}, err
		}
		out.UpdatedCount++
		out.Tasks = append(out.Tasks, res)
	}
	return out, nil
}

func (s *Service) bulkDueDateTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	rows []sqlcgen.Task,
	targetDueDate sql.NullString,
	hasDueTime bool,
	targetDueTime sql.NullString,
	nowStr string,
) (BulkTasksResult, error) {
	out := BulkTasksResult{
		Action: BulkActionDueDate,
		Tasks:  make([]TaskResource, 0, len(rows)),
	}
	for _, row := range rows {
		dueDate := targetDueDate
		schedDueDate := targetDueDate
		dueTime := row.DueTime
		schedDueTime := row.ScheduledDueTime
		if !targetDueDate.Valid {
			dueTime = sql.NullString{}
			schedDueTime = sql.NullString{}
		} else if hasDueTime {
			dueTime = targetDueTime
			schedDueTime = targetDueTime
		}

		if row.DueDate == dueDate &&
			row.DueTime == dueTime &&
			row.ScheduledDueDate == schedDueDate &&
			row.ScheduledDueTime == schedDueTime {
			res, err := taskResourceFromRow(row)
			if err != nil {
				return BulkTasksResult{}, err
			}
			out.Tasks = append(out.Tasks, res)
			continue
		}

		updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
			ColumnID:         row.ColumnID,
			PreviousColumnID: row.PreviousColumnID,
			Position:         row.Position,
			Title:            row.Title,
			Description:      row.Description,
			Priority:         row.Priority,
			DueDate:          dueDate,
			DueTime:          dueTime,
			ScheduledDueDate: schedDueDate,
			ScheduledDueTime: schedDueTime,
			StartDate:        row.StartDate,
			CompletedAt:      row.CompletedAt,
			UpdatedAt:        nowStr,
			WorkspaceID:      workspaceID,
			ID:               row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk due_date task %s: %w", row.ID, err)
		}
		if err := s.indexTaskTx(ctx, q, updated); err != nil {
			return BulkTasksResult{}, err
		}
		res, err := taskResourceFromRow(updated)
		if err != nil {
			return BulkTasksResult{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, res.ETag, wsync.OpUpsert); err != nil {
			return BulkTasksResult{}, err
		}
		out.UpdatedCount++
		out.Tasks = append(out.Tasks, res)
	}
	return out, nil
}
