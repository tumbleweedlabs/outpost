package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// SnoozeTaskParams holds validated inputs for POST /api/v1/tasks/{id}/snooze.
type SnoozeTaskParams struct {
	DueDate  string
	DueTime  *string // nil preserves existing due_time; empty string clears it
	Timezone string
	IfMatch  string
}

// EvaluateFloatingClockTime interprets a floating YYYY-MM-DD date and optional
// HH:MM clock time (defaulting to 00:00) in loc, so "17:00" stays 17:00 in the
// User's timezone across timezones and daylight-saving transitions.
func EvaluateFloatingClockTime(dateStr, timeStr string, loc *time.Location) (time.Time, error) {
	d, err := validateDate(dateStr)
	if err != nil {
		return time.Time{}, err
	}
	parsedDate, err := time.Parse("2006-01-02", d)
	if err != nil {
		return time.Time{}, fmt.Errorf("%w: invalid date %q", ErrValidation, dateStr)
	}
	hour, minute := 0, 0
	if trimmed := strings.TrimSpace(timeStr); trimmed != "" {
		tm, err := validateTime(trimmed)
		if err != nil {
			return time.Time{}, err
		}
		parsedTime, err := time.Parse("15:04", tm)
		if err != nil {
			return time.Time{}, fmt.Errorf("%w: invalid time %q", ErrValidation, timeStr)
		}
		hour, minute = parsedTime.Hour(), parsedTime.Minute()
	}
	if loc == nil {
		loc = time.UTC
	}
	return time.Date(parsedDate.Year(), parsedDate.Month(), parsedDate.Day(), hour, minute, 0, 0, loc), nil
}

// IsTaskEffectivelyOpen reports whether a task is open on today (either never
// completed, or a finished recurring task whose return_date has arrived).
func IsTaskEffectivelyOpen(r sqlcgen.Task, today string) bool {
	if !r.CompletedAt.Valid {
		return true
	}
	return r.ReturnDate.Valid && r.ReturnDate.String <= today
}

// IsUpcomingTask reports whether an active task is waiting off the Board in
// Upcoming on today: either an open task with a future Start date or a finished
// recurring task waiting for its future return date.
func IsUpcomingTask(r sqlcgen.Task, today string) bool {
	if r.DeletedAt.Valid || r.ArchivedAt.Valid {
		return false
	}
	if !r.CompletedAt.Valid {
		return r.StartDate.Valid && r.StartDate.String > today
	}
	return r.ReturnDate.Valid && r.ReturnDate.String > today
}

// EffectiveShowDate returns the YYYY-MM-DD day a task will appear on the Board
// while waiting in Upcoming, or "" if it is not waiting in Upcoming on today.
func EffectiveShowDate(r sqlcgen.Task, today string) string {
	if !IsUpcomingTask(r, today) {
		return ""
	}
	if r.CompletedAt.Valid && r.ReturnDate.Valid {
		return r.ReturnDate.String
	}
	return r.StartDate.String
}

// FreshArrivalDate reports whether a task's Start date (or recurring return
// date) has arrived on or before today AND the row has not been updated or
// manually reordered since that date in loc, so it surfaces at the top of its
// Column on arrival without any background job or read-time write.
func FreshArrivalDate(r sqlcgen.Task, today string, loc *time.Location) (bool, string) {
	if loc == nil {
		loc = time.UTC
	}
	var arrival string
	if !r.CompletedAt.Valid && r.StartDate.Valid && r.StartDate.String <= today {
		arrival = r.StartDate.String
	} else if r.CompletedAt.Valid && r.ReturnDate.Valid && r.ReturnDate.String <= today {
		arrival = r.ReturnDate.String
	}
	if arrival == "" {
		return false, ""
	}
	updated, err := time.Parse(time.RFC3339Nano, r.UpdatedAt)
	if err != nil {
		return false, ""
	}
	if updated.In(loc).Format("2006-01-02") < arrival {
		return true, arrival
	}
	return false, ""
}

// SnoozeTaskTx moves a task's current due_date (and optional due_time) inside
// the caller's write transaction while keeping its Column, Start date,
// reminder lead time, and scheduled_due_date/scheduled_due_time untouched.
// A task with no prior due date gets one.
func (s *Service) SnoozeTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef string, params SnoozeTaskParams) (TaskResource, error) {
	dueDate, err := validateDate(params.DueDate)
	if err != nil {
		return TaskResource{}, err
	}

	var parsedTime string
	var hasExplicitTime bool
	if params.DueTime != nil {
		hasExplicitTime = true
		trimmed := strings.TrimSpace(*params.DueTime)
		if trimmed != "" {
			parsedTime, err = validateTime(trimmed)
			if err != nil {
				return TaskResource{}, err
			}
		}
	}

	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return TaskResource{}, err
	}
	if row.DeletedAt.Valid || row.ArchivedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	if err := checkETag(params.IfMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return TaskResource{}, err
	}

	today, _ := s.resolveToday(ctx, workspaceID, params.Timezone)
	if IsReturnedRecurring(row, today) {
		var matErr error
		row, _, matErr = s.materializeReturnIfDueTx(ctx, q, workspaceID, row, today, true)
		if matErr != nil {
			return TaskResource{}, matErr
		}
	}

	newDueDate := sql.NullString{String: dueDate, Valid: true}
	newDueTime := row.DueTime
	if hasExplicitTime {
		if parsedTime == "" {
			newDueTime = sql.NullString{}
		} else {
			newDueTime = sql.NullString{String: parsedTime, Valid: true}
		}
	}

	// Preserve scheduled_due_date / scheduled_due_time across repeated snoozes so
	// future recurring occurrences stay anchored to the original schedule.
	// If the task had a due_date with no scheduled snapshot yet, capture it;
	// if it was undated before snooze, leave scheduled_due_date unset.
	schedDueDate := row.ScheduledDueDate
	schedDueTime := row.ScheduledDueTime
	if !schedDueDate.Valid && row.DueDate.Valid {
		schedDueDate = row.DueDate
		schedDueTime = row.DueTime
	}

	if row.DueDate == newDueDate &&
		row.DueTime == newDueTime &&
		row.ScheduledDueDate == schedDueDate &&
		row.ScheduledDueTime == schedDueTime {
		res, err := taskResourceFromRow(row)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
		return res, nil
	}

	reminderKind, reminderOffset, reminderTime, err := resolveReminderOnScheduleChange(
		s.resolveReminderDefaults(ctx, workspaceID),
		row.DueDate, row.DueTime,
		row.ReminderKind, row.ReminderOffsetMinutes, row.ReminderTime,
		newDueDate, newDueTime,
		nil,
	)
	if err != nil {
		return TaskResource{}, err
	}
	reminderChanged := reminderKind != row.ReminderKind ||
		reminderOffset != row.ReminderOffsetMinutes ||
		reminderTime != row.ReminderTime

	nowStr := db.FormatTime(s.clock.Now().UTC())
	updated, err := q.SnoozeTask(ctx, sqlcgen.SnoozeTaskParams{
		DueDate:          newDueDate,
		DueTime:          newDueTime,
		ScheduledDueDate: schedDueDate,
		ScheduledDueTime: schedDueTime,
		UpdatedAt:        nowStr,
		WorkspaceID:      workspaceID,
		ID:               row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: snooze task: %w", err)
	}
	if reminderChanged {
		updated, err = q.UpdateTaskReminder(ctx, sqlcgen.UpdateTaskReminderParams{
			ReminderKind:          reminderKind,
			ReminderOffsetMinutes: reminderOffset,
			ReminderTime:          reminderTime,
			WorkspaceID:           workspaceID,
			ID:                    row.ID,
		})
		if err != nil {
			return TaskResource{}, fmt.Errorf("tasks: update reminder on snooze: %w", err)
		}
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
	return out, nil
}

// ShowNowTaskTx brings a task waiting in Upcoming onto the Board immediately:
// clears start_date (and for a finished recurring task waiting to return,
// clears completed_at and return_date and restores it to its previous Column
// or Inbox) and places top-level cards at the top of their Column.
func (s *Service) ShowNowTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef, ifMatch string) (TaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return TaskResource{}, err
	}
	if row.DeletedAt.Valid || row.ArchivedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	if err := checkETag(ifMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return TaskResource{}, err
	}

	wasWaitingReturn := row.CompletedAt.Valid && row.ReturnDate.Valid
	hasStart := row.StartDate.Valid
	hasReturn := row.ReturnDate.Valid
	if !wasWaitingReturn && !hasStart && !hasReturn {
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
	previousColumnID := row.PreviousColumnID
	completedAt := row.CompletedAt
	position := row.Position

	if wasWaitingReturn {
		completedAt = sql.NullString{}
		previousColumnID = sql.NullString{}
		if !row.ParentID.Valid {
			restoredColID := ""
			if row.PreviousColumnID.Valid && row.PreviousColumnID.String != "" {
				if col, colErr := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
					WorkspaceID: workspaceID,
					ID:          row.PreviousColumnID.String,
				}); colErr == nil && col.Role != ColumnRoleDone {
					restoredColID = col.ID
				}
			}
			if restoredColID == "" {
				inboxCol, colErr := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
					WorkspaceID: workspaceID,
					Role:        ColumnRoleInbox,
				})
				if errors.Is(colErr, sql.ErrNoRows) {
					return TaskResource{}, ErrNotFound
				}
				if colErr != nil {
					return TaskResource{}, colErr
				}
				restoredColID = inboxCol.ID
			}
			columnID = restoredColID
		}
	}

	if !row.ParentID.Valid {
		position, err = s.computePositionTx(ctx, q, workspaceID, columnID, "", row.ID, "", "", "top")
		if err != nil {
			return TaskResource{}, err
		}
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	updated, err := q.ShowTaskNow(ctx, sqlcgen.ShowTaskNowParams{
		ColumnID:         columnID,
		PreviousColumnID: previousColumnID,
		Position:         position,
		CompletedAt:      completedAt,
		UpdatedAt:        nowStr,
		WorkspaceID:      workspaceID,
		ID:               row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: show task now: %w", err)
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
		if wasWaitingReturn {
			if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
				return TaskResource{}, err
			}
		} else if columnID != row.ColumnID {
			if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
				return TaskResource{}, err
			}
		}
	}
	return out, nil
}
