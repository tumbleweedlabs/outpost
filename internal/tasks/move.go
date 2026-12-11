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

// MoveTaskTx reorders a task within its Column, moves it to another Column, or
// reparents it (nesting at most 1 level deep or promoting a Subtask), syncing
// completion state when crossing into or out of Done and returning any
// cascaded Subtask IDs for Undo.
func (s *Service) MoveTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef string, params MoveTaskParams) (CompleteTaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return CompleteTaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return CompleteTaskResource{}, ErrNotFound
	}
	if err := checkETag(params.IfMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return CompleteTaskResource{}, err
	}

	today, loc, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, row.FollowTimezone, params.Timezone)
	wasReturned := IsReturnedRecurring(row, today)

	beforeID := ""
	if params.BeforeID != nil {
		beforeID = strings.TrimSpace(*params.BeforeID)
	}
	afterID := ""
	if params.AfterID != nil {
		afterID = strings.TrimSpace(*params.AfterID)
	}

	// Only enter reparenting when nesting under a parent or promoting an actual Subtask.
	// A top-level task sending parent_id="" falls through to the normal move path so
	// subtask column sync, Done cascade, and previous_column_id rules apply.
	if params.ParentID != nil && (row.ParentID.Valid || strings.TrimSpace(*params.ParentID) != "") {
		if wasReturned {
			row, _, err = s.materializeReturnIfDueTx(ctx, q, workspaceID, row, today, false)
			if err != nil {
				return CompleteTaskResource{}, err
			}
		}
		moved, err := s.moveTaskParentTx(ctx, q, workspaceID, row, *params.ParentID, params.ColumnID, beforeID, afterID)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		return CompleteTaskResource{TaskResource: moved}, nil
	}

	if row.ParentID.Valid && params.ColumnID != nil && *params.ColumnID != "" && *params.ColumnID != row.ColumnID {
		return CompleteTaskResource{}, fmt.Errorf("%w: subtasks belong to their parent's Column", ErrValidation)
	}

	effectiveOldColID := row.ColumnID
	if !row.ParentID.Valid && wasReturned {
		effectiveOldColID, err = resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
		if err != nil {
			return CompleteTaskResource{}, err
		}
	}

	targetColID := effectiveOldColID
	if params.ColumnID != nil && strings.TrimSpace(*params.ColumnID) != "" {
		targetColID = strings.TrimSpace(*params.ColumnID)
	}
	destCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
		WorkspaceID: workspaceID,
		ID:          targetColID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return CompleteTaskResource{}, ErrNotFound
	}
	if err != nil {
		return CompleteTaskResource{}, err
	}
	oldCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
		WorkspaceID: workspaceID,
		ID:          effectiveOldColID,
	})
	if err != nil {
		return CompleteTaskResource{}, err
	}

	placement := "bottom"
	if destCol.ID != effectiveOldColID {
		placement = "top"
	}
	newPos, err := s.computePositionTx(ctx, q, workspaceID, destCol.ID, row.ParentID.String, row.ID, beforeID, afterID, placement)
	if err != nil {
		return CompleteTaskResource{}, err
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	previousColumnID := row.PreviousColumnID
	completedAt := row.CompletedAt
	dueDate := row.DueDate
	dueTime := row.DueTime
	schedDueDate := row.ScheduledDueDate
	schedDueTime := row.ScheduledDueTime
	startDate := row.StartDate
	returnDate := row.ReturnDate
	if wasReturned {
		completedAt = sql.NullString{}
		returnDate = sql.NullString{}
		previousColumnID = sql.NullString{}
	}
	movedIntoDone := false
	if !row.ParentID.Valid {
		if destCol.Role == ColumnRoleDone && oldCol.Role != ColumnRoleDone {
			movedIntoDone = true
			previousColumnID = sql.NullString{String: oldCol.ID, Valid: true}
			if !completedAt.Valid {
				completedAt = sql.NullString{String: nowStr, Valid: true}
			}
			if recurrenceFromRow(row) != nil {
				dueDate, dueTime, schedDueDate, schedDueTime, returnDate, err = s.applyRecurringCompletionTx(ctx, q, workspaceID, row, today, nowStr)
				if err != nil {
					return CompleteTaskResource{}, err
				}
			} else if row.FollowKind == FollowKindEvent {
				dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyEventFollowCompletionTx(ctx, q, workspaceID, row, today, loc, nowStr)
				if err != nil {
					return CompleteTaskResource{}, err
				}
			} else if row.FollowKind == FollowKindBirthday {
				dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyBirthdayFollowCompletionTx(ctx, q, workspaceID, row, today, nowStr)
				if err != nil {
					return CompleteTaskResource{}, err
				}
			}
		} else if destCol.Role != ColumnRoleDone && oldCol.Role == ColumnRoleDone && !wasReturned {
			if row.CompletedAt.Valid && (recurrenceFromRow(row) != nil || row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday) {
				dueDate, dueTime, schedDueDate, schedDueTime, err = revertRecurringCompletionTx(ctx, q, workspaceID, row)
				if err != nil {
					return CompleteTaskResource{}, err
				}
				if row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday {
					baseDue := schedDueDate
					if !baseDue.Valid {
						baseDue = dueDate
					}
					startDate = computeFollowStartDate(baseDue.String, row.FollowShowDaysBefore)
				}
			}
			previousColumnID = sql.NullString{}
			completedAt = sql.NullString{}
			returnDate = sql.NullString{}
		}
	}

	updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
		ColumnID:             destCol.ID,
		PreviousColumnID:     previousColumnID,
		Position:             newPos,
		Title:                row.Title,
		Description:          row.Description,
		Priority:             row.Priority,
		DueDate:              dueDate,
		DueTime:              dueTime,
		ScheduledDueDate:     schedDueDate,
		ScheduledDueTime:     schedDueTime,
		StartDate:            startDate,
		RecurrenceFreq:       row.RecurrenceFreq,
		RecurrenceInterval:   row.RecurrenceInterval,
		RecurrenceWeekdays:   row.RecurrenceWeekdays,
		ShowDaysBeforeDue:    row.ShowDaysBeforeDue,
		ReturnDate:           returnDate,
		RecurrenceAnchorDate: row.RecurrenceAnchorDate,
		CompletedAt:          completedAt,
		UpdatedAt:            nowStr,
		WorkspaceID:          workspaceID,
		ID:                   row.ID,
	})
	if err != nil {
		return CompleteTaskResource{}, fmt.Errorf("tasks: move task: %w", err)
	}
	if dueDate != row.DueDate || dueTime != row.DueTime || movedIntoDone ||
		(!wasReturned && (completedAt != row.CompletedAt || returnDate != row.ReturnDate)) {
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
			return CompleteTaskResource{}, err
		}
	}
	if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
		return CompleteTaskResource{}, err
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
		return CompleteTaskResource{}, err
	}
	var cascaded []string
	if !row.ParentID.Valid && wasReturned {
		if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr); err != nil {
			return CompleteTaskResource{}, err
		}
	}
	if !row.ParentID.Valid && movedIntoDone {
		cascaded, err = s.cascadeCompleteSubtasksTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, cascaded...); err != nil {
			return CompleteTaskResource{}, err
		}
		completedIDs := append([]string{row.ID}, cascaded...)
		touched, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, workspaceID, nowStr, completedIDs...)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		if tRow, ok := touched[updated.ID]; ok {
			updated = tRow
		}
	}
	if !row.ParentID.Valid && destCol.ID != row.ColumnID {
		if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr); err != nil {
			return CompleteTaskResource{}, err
		}
	}
	out, err := taskResourceFromRow(updated)
	if err != nil {
		return CompleteTaskResource{}, err
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
		return CompleteTaskResource{}, err
	}
	return CompleteTaskResource{
		TaskResource:       out,
		CascadedSubtaskIDs: cascaded,
	}, nil
}

func (s *Service) computePositionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, columnID, parentID, excludeTaskID, beforeRef, afterRef, placement string,
) (string, error) {
	var rawSiblings []sqlcgen.Task
	var err error
	if parentID != "" {
		rawSiblings, err = q.ListActiveTasksByParent(ctx, sqlcgen.ListActiveTasksByParentParams{
			WorkspaceID: workspaceID,
			ParentID:    sql.NullString{String: parentID, Valid: true},
		})
	} else {
		rawSiblings, err = q.ListActiveTasksInColumn(ctx, sqlcgen.ListActiveTasksInColumnParams{
			WorkspaceID: workspaceID,
			ColumnID:    columnID,
		})
	}
	if err != nil {
		return "", err
	}

	siblings := make([]sqlcgen.Task, 0, len(rawSiblings))
	seenSiblings := make(map[string]struct{}, len(rawSiblings))
	for _, s := range rawSiblings {
		if s.ID == excludeTaskID {
			continue
		}
		siblings = append(siblings, s)
		seenSiblings[s.ID] = struct{}{}
	}

	var beforeID, afterID string
	var beforeRow, afterRow sqlcgen.Task
	if beforeRef != "" {
		t, err := resolveTaskTx(ctx, q, workspaceID, beforeRef)
		if err != nil {
			return "", err
		}
		beforeID = t.ID
		beforeRow = t
	}
	if afterRef != "" {
		t, err := resolveTaskTx(ctx, q, workspaceID, afterRef)
		if err != nil {
			return "", err
		}
		afterID = t.ID
		afterRow = t
	}
	if beforeID != "" && afterID != "" && beforeID == afterID {
		return "", fmt.Errorf("%w: before_id and after_id cannot be the same task", ErrValidation)
	}

	// For top-level Column placement, align sibling ordering with the on-screen
	// Board order so freshly arrived Start-date and returned recurring cards sit
	// at the top and any move or insert relative to them materializes their top
	// position and returned Column permanently.
	// Use realToday for DB materialization so placing a card next to a future
	// Start-date neighbour never prematurely returns a waiting recurring task.
	anyFreshArrival := false
	freshByID := make(map[string]bool)
	returnedByID := make(map[string]bool)
	if parentID == "" {
		realToday, loc := s.resolveToday(ctx, workspaceID, "")
		sortToday := realToday
		if beforeRow.StartDate.Valid && beforeRow.StartDate.String > sortToday {
			sortToday = beforeRow.StartDate.String
		}
		if afterRow.StartDate.Valid && afterRow.StartDate.String > sortToday {
			sortToday = afterRow.StartDate.String
		}
		if beforeRow.ReturnDate.Valid && beforeRow.ReturnDate.String > sortToday {
			sortToday = beforeRow.ReturnDate.String
		}
		if afterRow.ReturnDate.Valid && afterRow.ReturnDate.String > sortToday {
			sortToday = afterRow.ReturnDate.String
		}
		returnedRows, rErr := q.ListReturnedRecurringTasks(ctx, sqlcgen.ListReturnedRecurringTasksParams{
			WorkspaceID: workspaceID,
			Today:       sql.NullString{String: realToday, Valid: true},
		})
		if rErr != nil {
			return "", rErr
		}
		if len(returnedRows) > 0 {
			cols, cErr := q.ListTaskColumns(ctx, workspaceID)
			if cErr != nil {
				return "", cErr
			}
			colByID := make(map[string]sqlcgen.TaskColumn, len(cols))
			inboxColID := ""
			for _, c := range cols {
				colByID[c.ID] = c
				if c.Role == ColumnRoleInbox {
					inboxColID = c.ID
				}
			}
			for _, rr := range returnedRows {
				if rr.ID == excludeTaskID {
					continue
				}
				if effectiveColumnIDForRow(rr, realToday, colByID, inboxColID) != columnID {
					continue
				}
				returnedByID[rr.ID] = true
				if _, exists := seenSiblings[rr.ID]; !exists {
					siblings = append(siblings, rr)
					seenSiblings[rr.ID] = struct{}{}
				}
			}
		}
		if len(siblings) > 0 {
			for _, sib := range siblings {
				if ok, _ := FreshArrivalDate(sib, sortToday, loc); ok {
					freshByID[sib.ID] = true
					anyFreshArrival = true
				}
				if returnedByID[sib.ID] {
					anyFreshArrival = true
				}
			}
			if anyFreshArrival {
				slices.SortFunc(siblings, func(a, b sqlcgen.Task) int {
					aArr, aArrDate := FreshArrivalDate(a, sortToday, loc)
					bArr, bArrDate := FreshArrivalDate(b, sortToday, loc)
					if aArr != bArr {
						if aArr {
							return -1
						}
						return 1
					}
					if aArr && aArrDate != bArrDate {
						return cmp.Compare(bArrDate, aArrDate)
					}
					if c := cmp.Compare(a.Position, b.Position); c != 0 {
						return c
					}
					return cmp.Compare(a.ID, b.ID)
				})
			}
		}
	}

	insertIdx := 0
	if placement == "bottom" {
		insertIdx = len(siblings)
	}
	if beforeID != "" || afterID != "" {
		beforeIdx, afterIdx := -1, -1
		if beforeID != "" {
			beforeIdx = slices.IndexFunc(siblings, func(s sqlcgen.Task) bool { return s.ID == beforeID })
			if beforeIdx < 0 {
				return "", fmt.Errorf("%w: before_id is not in the target Column", ErrValidation)
			}
		}
		if afterID != "" {
			afterIdx = slices.IndexFunc(siblings, func(s sqlcgen.Task) bool { return s.ID == afterID })
			if afterIdx < 0 {
				return "", fmt.Errorf("%w: after_id is not in the target Column", ErrValidation)
			}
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

	if !anyFreshArrival {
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
	}

	// Rebalance the sibling list cleanly inside the current transaction, bumping
	// versions and recording workspace_changes so delta-sync and SSE clients see the new order.
	nowStr := db.FormatTime(s.clock.Now().UTC())
	rebalanced := InitialKeys(len(siblings) + 1)
	for i, sib := range siblings {
		slot := i
		if i >= insertIdx {
			slot = i + 1
		}
		if returnedByID[sib.ID] {
			upd, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
				ColumnID:             columnID,
				PreviousColumnID:     sql.NullString{},
				Position:             rebalanced[slot],
				Title:                sib.Title,
				Description:          sib.Description,
				Priority:             sib.Priority,
				DueDate:              sib.DueDate,
				DueTime:              sib.DueTime,
				ScheduledDueDate:     sib.ScheduledDueDate,
				ScheduledDueTime:     sib.ScheduledDueTime,
				StartDate:            sib.StartDate,
				RecurrenceFreq:       sib.RecurrenceFreq,
				RecurrenceInterval:   sib.RecurrenceInterval,
				RecurrenceWeekdays:   sib.RecurrenceWeekdays,
				ShowDaysBeforeDue:    sib.ShowDaysBeforeDue,
				ReturnDate:           sql.NullString{},
				RecurrenceAnchorDate: sib.RecurrenceAnchorDate,
				CompletedAt:          sql.NullString{},
				UpdatedAt:            nowStr,
				WorkspaceID:          workspaceID,
				ID:                   sib.ID,
			})
			if err != nil {
				return "", fmt.Errorf("tasks: materialize returned sibling position: %w", err)
			}
			if err := s.syncTaskDAVTx(ctx, q, upd, false); err != nil {
				return "", err
			}
			if err := s.recordTaskChangeTx(ctx, q, workspaceID, upd.ID, upd.ParentID.String, TaskETag(upd.ID, upd.Version), wsync.OpUpsert); err != nil {
				return "", err
			}
			if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, sib.ID, columnID, nowStr); err != nil {
				return "", err
			}
			continue
		}
		if sib.Position == rebalanced[slot] && !freshByID[sib.ID] {
			continue
		}
		upd, err := q.RebalanceTaskPosition(ctx, sqlcgen.RebalanceTaskPositionParams{
			Position:    rebalanced[slot],
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          sib.ID,
		})
		if err != nil {
			return "", fmt.Errorf("tasks: rebalance position: %w", err)
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, upd.ID, upd.ParentID.String, TaskETag(upd.ID, upd.Version), wsync.OpUpsert); err != nil {
			return "", err
		}
	}
	return rebalanced[insertIdx], nil
}
