package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// CompleteTaskTx checks off a task inside the caller's write transaction, moving top-level
// tasks into Done while remembering previous_column_id, cascading check-off to open Subtasks,
// and advancing schedule-based recurring tasks with completion history and return_date.
func (s *Service) CompleteTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef, ifMatch, queryTZ string) (CompleteTaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return CompleteTaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return CompleteTaskResource{}, ErrNotFound
	}
	if err := checkETag(ifMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return CompleteTaskResource{}, err
	}
	doneCol, err := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
		WorkspaceID: workspaceID,
		Role:        ColumnRoleDone,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return CompleteTaskResource{}, ErrNotFound
	}
	if err != nil {
		return CompleteTaskResource{}, err
	}

	today, loc, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, row.FollowTimezone, queryTZ)
	wasReturned := IsReturnedRecurring(row, today)

	if row.CompletedAt.Valid && !wasReturned && (row.ParentID.Valid || row.ColumnID == doneCol.ID) {
		res, err := taskResourceFromRow(row)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return CompleteTaskResource{}, err
		}
		return CompleteTaskResource{TaskResource: res}, nil
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	columnID := row.ColumnID
	previousColumnID := row.PreviousColumnID
	position := row.Position

	if !row.ParentID.Valid {
		if wasReturned {
			restoredColID, rErr := resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
			if rErr != nil {
				return CompleteTaskResource{}, rErr
			}
			previousColumnID = sql.NullString{String: restoredColID, Valid: true}
			columnID = doneCol.ID
		} else if row.ColumnID != doneCol.ID {
			previousColumnID = sql.NullString{String: row.ColumnID, Valid: true}
			columnID = doneCol.ID
		}
	}

	dueDate := row.DueDate
	dueTime := row.DueTime
	schedDueDate := row.ScheduledDueDate
	schedDueTime := row.ScheduledDueTime
	startDate := row.StartDate
	returnDate := row.ReturnDate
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

	updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
		ColumnID:             columnID,
		PreviousColumnID:     previousColumnID,
		Position:             position,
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
		CompletedAt:          sql.NullString{String: nowStr, Valid: true},
		UpdatedAt:            nowStr,
		WorkspaceID:          workspaceID,
		ID:                   row.ID,
	})
	if err != nil {
		return CompleteTaskResource{}, fmt.Errorf("tasks: complete task: %w", err)
	}
	if dueTime.Valid != row.DueTime.Valid {
		remKind, remOff, remTime, rErr := resolveReminderOnScheduleChange(
			s.resolveReminderDefaults(ctx, workspaceID),
			row.DueDate, row.DueTime,
			row.ReminderKind, row.ReminderOffsetMinutes, row.ReminderTime,
			dueDate, dueTime,
			nil,
		)
		if rErr != nil {
			return CompleteTaskResource{}, rErr
		}
		if remKind != updated.ReminderKind || remOff != updated.ReminderOffsetMinutes || remTime != updated.ReminderTime {
			updated, err = q.UpdateTaskReminder(ctx, sqlcgen.UpdateTaskReminderParams{
				ReminderKind:          remKind,
				ReminderOffsetMinutes: remOff,
				ReminderTime:          remTime,
				WorkspaceID:           workspaceID,
				ID:                    row.ID,
			})
			if err != nil {
				return CompleteTaskResource{}, fmt.Errorf("tasks: update reminder on complete: %w", err)
			}
		}
	}
	if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
		return CompleteTaskResource{}, err
	}
	if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
		return CompleteTaskResource{}, err
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
		return CompleteTaskResource{}, err
	}
	var cascaded []string
	if !row.ParentID.Valid {
		if wasReturned {
			// Subtasks were effectively open upon return; reopen them first so
			// cascadeCompleteSubtasksTx records them cleanly for Undo.
			if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
				return CompleteTaskResource{}, err
			}
		}
		cascaded, err = s.cascadeCompleteSubtasksTx(ctx, q, workspaceID, row.ID, columnID, nowStr)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, cascaded...); err != nil {
			return CompleteTaskResource{}, err
		}
		if columnID != row.ColumnID {
			if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
				return CompleteTaskResource{}, err
			}
		}
	}
	completedIDs := append([]string{row.ID}, cascaded...)
	touched, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, workspaceID, nowStr, completedIDs...)
	if err != nil {
		return CompleteTaskResource{}, err
	}
	if tRow, ok := touched[updated.ID]; ok {
		updated = tRow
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

// UncompleteTaskTx unchecks a task inside the caller's write transaction, restoring top-level
// tasks to previous_column_id (or Inbox if that Column was deleted), cleanly removing any
// completion history entry for a waiting recurring task, and optionally reopening
// cascaded Subtasks on Undo.
func (s *Service) UncompleteTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef string, params UncompleteTaskParams) (TaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return TaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	if err := checkETag(params.IfMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return TaskResource{}, err
	}
	if row.ParentID.Valid && len(params.RestoreSubtaskIDs) > 0 {
		return TaskResource{}, fmt.Errorf("%w: subtasks cannot restore child subtasks", ErrValidation)
	}
	doneCol, err := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
		WorkspaceID: workspaceID,
		Role:        ColumnRoleDone,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return TaskResource{}, ErrNotFound
	}
	if err != nil {
		return TaskResource{}, err
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	today, _, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, row.FollowTimezone, params.Timezone)

	if IsReturnedRecurring(row, today) {
		// Already effectively open for the next occurrence: materialize return
		// without deleting prior completion history.
		updated, _, err := s.materializeReturnIfDueTx(ctx, q, workspaceID, row, today, true)
		if err != nil {
			return TaskResource{}, err
		}
		out, err := taskResourceFromRow(updated)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
			return TaskResource{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, out.ETag, wsync.OpUpsert); err != nil {
			return TaskResource{}, err
		}
		return out, nil
	}

	if !row.CompletedAt.Valid && (row.ParentID.Valid || row.ColumnID != doneCol.ID) {
		if len(params.RestoreSubtaskIDs) > 0 {
			if err := s.restoreCascadedSubtasksTx(ctx, q, workspaceID, row.ID, params.RestoreSubtaskIDs, nowStr); err != nil {
				return TaskResource{}, err
			}
		}
		res, err := taskResourceFromRow(row)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
		return res, nil
	}

	columnID := row.ColumnID
	position := row.Position

	if !row.ParentID.Valid {
		restoredColID, rErr := resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
		if rErr != nil {
			return TaskResource{}, rErr
		}
		if restoredColID != row.ColumnID {
			columnID = restoredColID
			if !IsValidOrderKey(position) {
				position, err = s.computePositionTx(ctx, q, workspaceID, columnID, "", row.ID, "", "", "top")
				if err != nil {
					return TaskResource{}, err
				}
			}
		}
	}

	dueDate, dueTime, schedDueDate, schedDueTime, err := revertRecurringCompletionTx(ctx, q, workspaceID, row)
	if err != nil {
		return TaskResource{}, err
	}
	startDate := row.StartDate
	if row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday {
		baseDue := schedDueDate
		if !baseDue.Valid {
			baseDue = dueDate
		}
		startDate = computeFollowStartDate(baseDue.String, row.FollowShowDaysBefore)
	}

	updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
		ColumnID:             columnID,
		PreviousColumnID:     sql.NullString{},
		Position:             position,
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
		ReturnDate:           sql.NullString{},
		RecurrenceAnchorDate: row.RecurrenceAnchorDate,
		CompletedAt:          sql.NullString{},
		UpdatedAt:            nowStr,
		WorkspaceID:          workspaceID,
		ID:                   row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: uncomplete task: %w", err)
	}
	if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
		return TaskResource{}, err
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
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, out.ETag, wsync.OpUpsert); err != nil {
		return TaskResource{}, err
	}
	if !row.ParentID.Valid {
		if columnID != row.ColumnID {
			if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
				return TaskResource{}, err
			}
		}
		if len(params.RestoreSubtaskIDs) > 0 {
			if err := s.restoreCascadedSubtasksTx(ctx, q, workspaceID, row.ID, params.RestoreSubtaskIDs, nowStr); err != nil {
				return TaskResource{}, err
			}
		}
	}
	return out, nil
}
