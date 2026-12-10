package tasks

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const maxRestoreSubtasks = 500

// cascadeCompleteSubtasksTx marks all open, active Subtasks of parentID as
// completed in columnID, records workspace_changes for each, and returns their
// IDs so the caller can reverse the cascade on Undo without unchecking Subtasks
// that were already done beforehand.
func (s *Service) cascadeCompleteSubtasksTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, parentID, columnID, nowStr string,
) ([]string, error) {
	cascaded, err := q.CascadeCompleteSubtasksByParent(ctx, sqlcgen.CascadeCompleteSubtasksByParentParams{
		CompletedAt: sql.NullString{String: nowStr, Valid: true},
		ColumnID:    columnID,
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		ParentID:    sql.NullString{String: parentID, Valid: true},
	})
	if err != nil {
		return nil, fmt.Errorf("tasks: cascade complete subtasks: %w", err)
	}
	ids := make([]string, 0, len(cascaded))
	for _, sub := range cascaded {
		ids = append(ids, sub.ID)
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, sub.ID, sub.ParentID.String, TaskETag(sub.ID, sub.Version), wsync.OpUpsert); err != nil {
			return nil, err
		}
	}
	if err := s.syncTaskIDsDAVTx(ctx, q, workspaceID, ids...); err != nil {
		return nil, err
	}
	return ids, nil
}

// restoreCascadedSubtasksTx reopens the named Subtasks of parentID that were
// checked off by a parent completion cascade (for Undo). Foreign or unknown
// task IDs return ErrNotFound to enforce strict Workspace isolation.
func (s *Service) restoreCascadedSubtasksTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, parentID string,
	subtaskIDs []string,
	nowStr string,
) error {
	if len(subtaskIDs) == 0 {
		return nil
	}
	if len(subtaskIDs) > maxRestoreSubtasks {
		return fmt.Errorf("%w: restore_subtask_ids exceeds %d items", ErrValidation, maxRestoreSubtasks)
	}
	seen := make(map[string]struct{}, len(subtaskIDs))
	for _, raw := range subtaskIDs {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		sub, err := resolveTaskTx(ctx, q, workspaceID, trimmed)
		if err != nil {
			return err
		}
		if _, dup := seen[sub.ID]; dup {
			continue
		}
		seen[sub.ID] = struct{}{}
		if !sub.ParentID.Valid || sub.ParentID.String != parentID {
			// Skip subtasks that were promoted or reparented since check-off so Undo
			// still restores the parent and remaining cascaded subtasks.
			continue
		}
		if !sub.CompletedAt.Valid || sub.DeletedAt.Valid || sub.ArchivedAt.Valid {
			continue
		}
		upd, err := q.RestoreSubtaskOpen(ctx, sqlcgen.RestoreSubtaskOpenParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          sub.ID,
			ParentID:    sql.NullString{String: parentID, Valid: true},
		})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return fmt.Errorf("tasks: restore subtask %s: %w", sub.ID, err)
		}
		if err := s.syncTaskIDsDAVTx(ctx, q, workspaceID, upd.ID); err != nil {
			return err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, upd.ID, upd.ParentID.String, TaskETag(upd.ID, upd.Version), wsync.OpUpsert); err != nil {
			return err
		}
	}
	return nil
}

// moveTaskParentTx promotes a Subtask to top-level (targetParentRef == "") or
// nests a Task under a top-level parent (enforcing max nesting depth 1 and
// hoisting any existing Subtasks of the moved Task up beside it).
func (s *Service) moveTaskParentTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	row sqlcgen.Task,
	targetParentRef string,
	targetColID *string,
	beforeID, afterID string,
) (TaskResource, error) {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	targetParentRef = strings.TrimSpace(targetParentRef)

	// Promote Subtask to top-level Task.
	if targetParentRef == "" {
		colID := row.ColumnID
		if targetColID != nil && strings.TrimSpace(*targetColID) != "" {
			colID = strings.TrimSpace(*targetColID)
		}
		destCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
			WorkspaceID: workspaceID,
			ID:          colID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return TaskResource{}, ErrNotFound
		}
		if err != nil {
			return TaskResource{}, err
		}
		placement := "top"
		if beforeID == "" && afterID == "" && destCol.ID == row.ColumnID && row.ParentID.Valid {
			// Story 25: "Make task" places a promoted Subtask just below its parent
			// in its parent's Column when no explicit neighbour is supplied.
			if parentRow, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
				WorkspaceID: workspaceID,
				ID:          row.ParentID.String,
			}); err == nil && !parentRow.DeletedAt.Valid && !parentRow.ArchivedAt.Valid && parentRow.ColumnID == destCol.ID {
				afterID = parentRow.ID
			}
		}
		newPos, err := s.computePositionTx(ctx, q, workspaceID, destCol.ID, "", row.ID, beforeID, afterID, placement)
		if err != nil {
			return TaskResource{}, err
		}
		completedAt := row.CompletedAt
		previousColumnID := row.PreviousColumnID
		if destCol.Role == ColumnRoleDone {
			if !completedAt.Valid {
				completedAt = sql.NullString{String: nowStr, Valid: true}
			}
			if !previousColumnID.Valid && row.ColumnID != destCol.ID {
				previousColumnID = sql.NullString{String: row.ColumnID, Valid: true}
			}
		} else {
			completedAt = sql.NullString{}
			previousColumnID = sql.NullString{}
		}
		updated, err := q.ReparentTask(ctx, sqlcgen.ReparentTaskParams{
			ParentID:         sql.NullString{},
			ColumnID:         destCol.ID,
			PreviousColumnID: previousColumnID,
			Position:         newPos,
			CompletedAt:      completedAt,
			UpdatedAt:        nowStr,
			WorkspaceID:      workspaceID,
			ID:               row.ID,
		})
		if err != nil {
			return TaskResource{}, fmt.Errorf("tasks: promote subtask: %w", err)
		}
		if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
			return TaskResource{}, err
		}
		out, err := taskResourceFromRow(updated)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
			return TaskResource{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, "", out.ETag, wsync.OpUpsert); err != nil {
			return TaskResource{}, err
		}
		if destCol.Role == ColumnRoleDone && !row.CompletedAt.Valid {
			if _, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, workspaceID, nowStr, row.ID); err != nil {
				return TaskResource{}, err
			}
		}
		return out, nil
	}

	// Nest under targetParent (strictly max depth 1).
	targetParent, err := resolveTaskTx(ctx, q, workspaceID, targetParentRef)
	if err != nil {
		return TaskResource{}, err
	}
	if targetParent.DeletedAt.Valid || targetParent.ArchivedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	if targetParent.ID == row.ID {
		return TaskResource{}, fmt.Errorf("%w: a task cannot be a Subtask of itself", ErrValidation)
	}
	if targetParent.ParentID.Valid {
		return TaskResource{}, ErrNestingTooDeep
	}
	if recurrenceFromRow(row) != nil {
		return TaskResource{}, fmt.Errorf("%w: recurring tasks cannot be nested as subtasks", ErrValidation)
	}
	if strings.TrimSpace(row.FollowKind) != "" {
		return TaskResource{}, fmt.Errorf("%w: following tasks cannot be nested as subtasks", ErrValidation)
	}

	newPos, err := s.computePositionTx(ctx, q, workspaceID, targetParent.ColumnID, targetParent.ID, row.ID, beforeID, afterID, "bottom")
	if err != nil {
		return TaskResource{}, err
	}

	updated, err := q.ReparentTask(ctx, sqlcgen.ReparentTaskParams{
		ParentID:         sql.NullString{String: targetParent.ID, Valid: true},
		ColumnID:         targetParent.ColumnID,
		PreviousColumnID: sql.NullString{},
		Position:         newPos,
		CompletedAt:      row.CompletedAt,
		UpdatedAt:        nowStr,
		WorkspaceID:      workspaceID,
		ID:               row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: nest task: %w", err)
	}
	if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
		return TaskResource{}, err
	}
	out, err := taskResourceFromRow(updated)
	if err != nil {
		return TaskResource{}, err
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
		return TaskResource{}, err
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, targetParent.ID, out.ETag, wsync.OpUpsert); err != nil {
		return TaskResource{}, err
	}

	// If the moved task was previously a parent, hoist EVERY existing Subtask
	// (including trashed/archived ones) up beside it under targetParent so no
	// row in tasks ever sits 2 levels deep.
	if !row.ParentID.Valid {
		children, err := q.ListAllTasksByParent(ctx, sqlcgen.ListAllTasksByParentParams{
			WorkspaceID: workspaceID,
			ParentID:    sql.NullString{String: row.ID, Valid: true},
		})
		if err != nil {
			return TaskResource{}, err
		}
		for _, child := range children {
			childPos, err := s.computePositionTx(ctx, q, workspaceID, targetParent.ColumnID, targetParent.ID, child.ID, "", "", "bottom")
			if err != nil {
				return TaskResource{}, err
			}
			hoisted, err := q.ReparentTask(ctx, sqlcgen.ReparentTaskParams{
				ParentID:         sql.NullString{String: targetParent.ID, Valid: true},
				ColumnID:         targetParent.ColumnID,
				PreviousColumnID: sql.NullString{},
				Position:         childPos,
				CompletedAt:      child.CompletedAt,
				UpdatedAt:        nowStr,
				WorkspaceID:      workspaceID,
				ID:               child.ID,
			})
			if err != nil {
				return TaskResource{}, fmt.Errorf("tasks: hoist subtask %s: %w", child.ID, err)
			}
			if err := s.syncTaskDAVTx(ctx, q, hoisted, false); err != nil {
				return TaskResource{}, err
			}
			if err := s.recordTaskChangeTx(ctx, q, workspaceID, hoisted.ID, targetParent.ID, TaskETag(hoisted.ID, hoisted.Version), wsync.OpUpsert); err != nil {
				return TaskResource{}, err
			}
		}
	}

	return out, nil
}

// attachSubtasksAndParentTitles enriches listed TaskResources with ParentTitle
// (for Subtasks) and embedded Subtasks (for top-level Board Cards and Archive /
// Trash entries) using rows already loaded in the read transaction. On the
// Board, open Subtasks with a future Start date are excluded because they live
// in Upcoming until that date.
func attachSubtasksAndParentTitles(allRows []sqlcgen.Task, resources []TaskResource, embedSubtasks bool, view, today string, returnedParents map[string]string) error {
	if len(resources) == 0 {
		return nil
	}
	titleByID := make(map[string]string, len(allRows))
	var subsByParent map[string][]sqlcgen.Task
	if embedSubtasks {
		subsByParent = make(map[string][]sqlcgen.Task)
	}
	for _, r := range allRows {
		titleByID[r.ID] = r.Title
		if !embedSubtasks || !r.ParentID.Valid {
			continue
		}
		switch view {
		case "archive":
			if r.DeletedAt.Valid || !r.ArchivedAt.Valid {
				continue
			}
		case "trash":
			if !r.DeletedAt.Valid {
				continue
			}
		default:
			if r.DeletedAt.Valid || r.ArchivedAt.Valid {
				continue
			}
			if !r.CompletedAt.Valid && r.StartDate.Valid && r.StartDate.String > today {
				continue
			}
		}
		subsByParent[r.ParentID.String] = append(subsByParent[r.ParentID.String], r)
	}
	for i := range resources {
		res := &resources[i]
		if res.ParentID != nil {
			if title, ok := titleByID[*res.ParentID]; ok {
				t := title
				res.ParentTitle = &t
			}
			continue
		}
		if !embedSubtasks {
			continue
		}
		rawSubs := subsByParent[res.ID]
		if len(rawSubs) == 0 {
			continue
		}
		slices.SortFunc(rawSubs, func(a, b sqlcgen.Task) int {
			if c := cmp.Compare(a.Position, b.Position); c != 0 {
				return c
			}
			return cmp.Compare(a.ID, b.ID)
		})
		parentTitle := res.Title
		_, parentReturned := returnedParents[res.ID]
		embedded := make([]TaskResource, 0, len(rawSubs))
		for _, subRow := range rawSubs {
			subRes, err := taskResourceFromRow(subRow)
			if err != nil {
				return err
			}
			if parentReturned || IsReturnedRecurring(subRow, today) {
				subRes.CompletedAt = nil
				subRes.ReturnDate = nil
				subRes.PreviousColumnID = nil
				subRes.ColumnID = res.ColumnID
			}
			pt := parentTitle
			subRes.ParentTitle = &pt
			embedded = append(embedded, subRes)
		}
		res.Subtasks = embedded
	}
	return nil
}

func (s *Service) syncSubtaskColumnsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, parentID, newColumnID, nowStr string) error {
	moved, err := q.UpdateSubtasksColumnByParent(ctx, sqlcgen.UpdateSubtasksColumnByParentParams{
		ColumnID:    newColumnID,
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		ParentID:    sql.NullString{String: parentID, Valid: true},
		ColumnID_2:  newColumnID,
	})
	if err != nil {
		return fmt.Errorf("tasks: sync subtask columns: %w", err)
	}
	for _, sub := range moved {
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, sub.ID, sub.ParentID.String, TaskETag(sub.ID, sub.Version), wsync.OpUpsert); err != nil {
			return err
		}
	}
	return nil
}
