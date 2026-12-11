package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	maxBulkTasks = 100

	BulkActionMove     = "move"
	BulkActionPriority = "priority"
	BulkActionDueDate  = "due_date"
	BulkActionTag      = "tag"
	BulkActionArchive  = "archive"
	BulkActionDelete   = "delete"
)

// BulkTasksParams holds validated inputs for POST /api/v1/tasks/bulk.
type BulkTasksParams struct {
	TaskIDs    []string
	Action     string
	ColumnID   *string
	Priority   *string
	DueDate    *string
	DueTime    *string
	AddTags    []string
	RemoveTags []string
	Timezone   string
}

// BulkTasksResult is the response payload of POST /api/v1/tasks/bulk.
type BulkTasksResult struct {
	Action             string         `json:"action" enum:"move,priority,due_date,tag,archive,delete" doc:"Bulk action applied to the selected Tasks."`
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
	case BulkActionMove, BulkActionPriority, BulkActionDueDate, BulkActionTag, BulkActionArchive, BulkActionDelete:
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
		addTags        []string
		removeTags     []string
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
	case BulkActionTag:
		var err error
		addTags, err = normalizeTaskTags(params.AddTags)
		if err != nil {
			return BulkTasksResult{}, err
		}
		removeTags, err = normalizeTaskTags(params.RemoveTags)
		if err != nil {
			return BulkTasksResult{}, err
		}
		if len(addTags) == 0 && len(removeTags) == 0 {
			return BulkTasksResult{}, fmt.Errorf("%w: add_tags or remove_tags is required for tag action", ErrValidation)
		}
		for _, tag := range addTags {
			if slices.Contains(removeTags, tag) {
				return BulkTasksResult{}, fmt.Errorf("%w: tag %q cannot appear in both add_tags and remove_tags", ErrValidation, tag)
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
		if row.DeletedAt.Valid || (action != BulkActionDelete && row.ArchivedAt.Valid) {
			return BulkTasksResult{}, ErrNotFound
		}
		if _, dup := seen[row.ID]; dup {
			continue
		}
		seen[row.ID] = struct{}{}
		if action == BulkActionMove && row.ParentID.Valid {
			return BulkTasksResult{}, fmt.Errorf("%w: subtasks inherit their parent's Column", ErrValidation)
		}
		if action == BulkActionDueDate && !targetDueDate.Valid && row.RecurrenceFreq.Valid && strings.TrimSpace(row.RecurrenceFreq.String) != "" {
			return BulkTasksResult{}, fmt.Errorf("%w: recurring tasks require a due_date", ErrValidation)
		}
		rows = append(rows, row)
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	today, loc := s.resolveToday(ctx, workspaceID, params.Timezone)
	var (
		res BulkTasksResult
		err error
	)
	switch action {
	case BulkActionMove:
		res, err = s.bulkMoveTx(ctx, q, workspaceID, rows, destCol, today, loc, nowStr)
	case BulkActionPriority:
		res, err = s.bulkPriorityTx(ctx, q, workspaceID, rows, targetPriority, nowStr)
	case BulkActionDueDate:
		res, err = s.bulkDueDateTx(ctx, q, workspaceID, rows, targetDueDate, hasDueTime, targetDueTime, nowStr)
	case BulkActionTag:
		res, err = s.bulkTagTx(ctx, q, workspaceID, rows, addTags, removeTags, nowStr)
	case BulkActionArchive:
		res, err = s.bulkArchiveTx(ctx, q, workspaceID, rows, nowStr)
	case BulkActionDelete:
		res, err = s.bulkDeleteTx(ctx, q, workspaceID, rows, nowStr)
	default:
		return BulkTasksResult{}, fmt.Errorf("%w: unknown bulk action %q", ErrValidation, params.Action)
	}
	if err != nil {
		return BulkTasksResult{}, err
	}
	ptrs := make([]*TaskResource, len(res.Tasks))
	for i := range res.Tasks {
		ptrs[i] = &res.Tasks[i]
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, ptrs...); err != nil {
		return BulkTasksResult{}, err
	}
	return res, nil
}

func (s *Service) bulkMoveTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	rows []sqlcgen.Task,
	destCol sqlcgen.TaskColumn,
	today string,
	loc *time.Location,
	nowStr string,
) (BulkTasksResult, error) {
	cols, err := q.ListTaskColumns(ctx, workspaceID)
	if err != nil {
		return BulkTasksResult{}, err
	}
	colByID := make(map[string]sqlcgen.TaskColumn, len(cols))
	inboxColID := ""
	for _, c := range cols {
		colByID[c.ID] = c
		if c.Role == ColumnRoleInbox {
			inboxColID = c.ID
		}
	}

	out := BulkTasksResult{
		Action: BulkActionMove,
		Tasks:  make([]TaskResource, 0, len(rows)),
	}
	davTZ, err := s.calendarTimezoneForDAV(ctx, workspaceID)
	if err != nil {
		return BulkTasksResult{}, err
	}
	davNow := s.clock.Now()
	lastPlacedID := ""

	for _, row := range rows {
		wasReturned := IsReturnedRecurring(row, today)
		effColID := effectiveColumnIDForRow(row, today, colByID, inboxColID)
		if effColID == destCol.ID && !wasReturned {
			res, err := taskResourceFromRow(row)
			if err != nil {
				return BulkTasksResult{}, err
			}
			out.Tasks = append(out.Tasks, res)
			continue
		}

		oldCol := colByID[effColID]
		position, err := s.computePositionTx(ctx, q, workspaceID, destCol.ID, "", row.ID, "", lastPlacedID, "top")
		if err != nil {
			return BulkTasksResult{}, err
		}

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
		// Mirror MoveTaskTx: only toggle completion when crossing into or out of Done.
		if destCol.Role == ColumnRoleDone && oldCol.Role != ColumnRoleDone {
			movedIntoDone = true
			previousColumnID = sql.NullString{String: oldCol.ID, Valid: true}
			if !completedAt.Valid {
				completedAt = sql.NullString{String: nowStr, Valid: true}
			}
			if recurrenceFromRow(row) != nil {
				dueDate, dueTime, schedDueDate, schedDueTime, returnDate, err = s.applyRecurringCompletionTx(ctx, q, workspaceID, row, today, nowStr)
				if err != nil {
					return BulkTasksResult{}, err
				}
			} else if row.FollowKind == FollowKindEvent {
				rowToday, rowLoc, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, row.FollowTimezone, "")
				if rowToday == "" {
					rowToday, rowLoc = today, loc
				}
				dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyEventFollowCompletionTx(ctx, q, workspaceID, row, rowToday, rowLoc, nowStr)
				if err != nil {
					return BulkTasksResult{}, err
				}
			} else if row.FollowKind == FollowKindBirthday {
				rowToday, _, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, row.FollowTimezone, "")
				if rowToday == "" {
					rowToday = today
				}
				dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyBirthdayFollowCompletionTx(ctx, q, workspaceID, row, rowToday, nowStr)
				if err != nil {
					return BulkTasksResult{}, err
				}
			}
		} else if destCol.Role != ColumnRoleDone && oldCol.Role == ColumnRoleDone && !wasReturned {
			if row.CompletedAt.Valid && (recurrenceFromRow(row) != nil || row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday) {
				dueDate, dueTime, schedDueDate, schedDueTime, err = revertRecurringCompletionTx(ctx, q, workspaceID, row)
				if err != nil {
					return BulkTasksResult{}, err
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

		updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
			ColumnID:             destCol.ID,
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
			CompletedAt:          completedAt,
			UpdatedAt:            nowStr,
			WorkspaceID:          workspaceID,
			ID:                   row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk move task %s: %w", row.ID, err)
		}
		if dueDate != row.DueDate || dueTime != row.DueTime || movedIntoDone ||
			(!wasReturned && (completedAt != row.CompletedAt || returnDate != row.ReturnDate)) {
			if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
				return BulkTasksResult{}, err
			}
		}
		if err := SyncTaskDAVTx(ctx, q, updated, false, davTZ, davNow); err != nil {
			return BulkTasksResult{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
			return BulkTasksResult{}, err
		}
		if wasReturned {
			if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr); err != nil {
				return BulkTasksResult{}, err
			}
		}
		if movedIntoDone {
			cascaded, err := s.cascadeCompleteSubtasksTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr)
			if err != nil {
				return BulkTasksResult{}, err
			}
			if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, cascaded...); err != nil {
				return BulkTasksResult{}, err
			}
			completedIDs := append([]string{row.ID}, cascaded...)
			touched, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, workspaceID, nowStr, completedIDs...)
			if err != nil {
				return BulkTasksResult{}, err
			}
			if tRow, ok := touched[updated.ID]; ok {
				updated = tRow
			}
			// Keep previously appended tasks in sync if a later task in the bulk
			// move unblocked an earlier one and bumped its version.
			for i := range out.Tasks {
				if tRow, ok := touched[out.Tasks[i].ID]; ok {
					refreshed, rErr := taskResourceFromRow(tRow)
					if rErr != nil {
						return BulkTasksResult{}, rErr
					}
					out.Tasks[i] = refreshed
				}
			}
			out.CascadedSubtaskIDs = append(out.CascadedSubtaskIDs, cascaded...)
		}
		if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr); err != nil {
			return BulkTasksResult{}, err
		}
		// Move does not change any FTS-indexed text field (title, description, tags, waiting_on);
		// skip indexTaskTx so tags/Waiting On indexed by later slices are never overwritten.
		res, err := taskResourceFromRow(updated)
		if err != nil {
			return BulkTasksResult{}, err
		}
		lastPlacedID = updated.ID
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
	davTZ, err := s.calendarTimezoneForDAV(ctx, workspaceID)
	if err != nil {
		return BulkTasksResult{}, err
	}
	davNow := s.clock.Now()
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
			ColumnID:             row.ColumnID,
			PreviousColumnID:     row.PreviousColumnID,
			Position:             row.Position,
			Title:                row.Title,
			Description:          row.Description,
			Priority:             targetPriority,
			DueDate:              row.DueDate,
			DueTime:              row.DueTime,
			ScheduledDueDate:     row.ScheduledDueDate,
			ScheduledDueTime:     row.ScheduledDueTime,
			StartDate:            row.StartDate,
			RecurrenceFreq:       row.RecurrenceFreq,
			RecurrenceInterval:   row.RecurrenceInterval,
			RecurrenceWeekdays:   row.RecurrenceWeekdays,
			ShowDaysBeforeDue:    row.ShowDaysBeforeDue,
			ReturnDate:           row.ReturnDate,
			RecurrenceAnchorDate: row.RecurrenceAnchorDate,
			CompletedAt:          row.CompletedAt,
			UpdatedAt:            nowStr,
			WorkspaceID:          workspaceID,
			ID:                   row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk priority task %s: %w", row.ID, err)
		}
		if err := SyncTaskDAVTx(ctx, q, updated, false, davTZ, davNow); err != nil {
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
	davTZ, err := s.calendarTimezoneForDAV(ctx, workspaceID)
	if err != nil {
		return BulkTasksResult{}, err
	}
	davNow := s.clock.Now()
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

		detachFollow := row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday || row.FollowEventDeleted != 0
		returnDate := row.ReturnDate
		if detachFollow {
			returnDate = sql.NullString{}
		}
		if !detachFollow &&
			row.DueDate == dueDate &&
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

		reminderKind, reminderOffset, reminderTime, err := resolveReminderOnScheduleChange(
			s.resolveReminderDefaults(ctx, workspaceID),
			row.DueDate, row.DueTime,
			row.ReminderKind, row.ReminderOffsetMinutes, row.ReminderTime,
			dueDate, dueTime,
			nil,
		)
		if err != nil {
			return BulkTasksResult{}, err
		}
		reminderChanged := reminderKind != row.ReminderKind ||
			reminderOffset != row.ReminderOffsetMinutes ||
			reminderTime != row.ReminderTime

		recAnchor := row.RecurrenceAnchorDate
		if row.RecurrenceFreq.Valid && strings.TrimSpace(row.RecurrenceFreq.String) != "" {
			recAnchor = schedDueDate
		}
		updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
			ColumnID:             row.ColumnID,
			PreviousColumnID:     row.PreviousColumnID,
			Position:             row.Position,
			Title:                row.Title,
			Description:          row.Description,
			Priority:             row.Priority,
			DueDate:              dueDate,
			DueTime:              dueTime,
			ScheduledDueDate:     schedDueDate,
			ScheduledDueTime:     schedDueTime,
			StartDate:            row.StartDate,
			RecurrenceFreq:       row.RecurrenceFreq,
			RecurrenceInterval:   row.RecurrenceInterval,
			RecurrenceWeekdays:   row.RecurrenceWeekdays,
			ShowDaysBeforeDue:    row.ShowDaysBeforeDue,
			ReturnDate:           returnDate,
			RecurrenceAnchorDate: recAnchor,
			CompletedAt:          row.CompletedAt,
			UpdatedAt:            nowStr,
			WorkspaceID:          workspaceID,
			ID:                   row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk due_date task %s: %w", row.ID, err)
		}
		if detachFollow {
			updated, err = q.UpdateTaskFollowFields(ctx, sqlcgen.UpdateTaskFollowFieldsParams{
				FollowKind:           "",
				FollowEventID:        sql.NullString{},
				FollowEventUid:       sql.NullString{},
				FollowContactID:      sql.NullString{},
				FollowShowDaysBefore: sql.NullInt64{},
				FollowEventDeleted:   0,
				FollowTimezone:       "",
				WorkspaceID:          workspaceID,
				ID:                   row.ID,
			})
			if err != nil {
				return BulkTasksResult{}, fmt.Errorf("tasks: bulk due_date clear follow %s: %w", row.ID, err)
			}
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
				return BulkTasksResult{}, fmt.Errorf("tasks: bulk due_date update reminder %s: %w", row.ID, err)
			}
		}
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
			return BulkTasksResult{}, err
		}
		if err := SyncTaskDAVTx(ctx, q, updated, false, davTZ, davNow); err != nil {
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

func (s *Service) bulkTagTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	rows []sqlcgen.Task,
	addTags []string,
	removeTags []string,
	nowStr string,
) (BulkTasksResult, error) {
	out := BulkTasksResult{
		Action: BulkActionTag,
		Tasks:  make([]TaskResource, 0, len(rows)),
	}
	removeSet := make(map[string]struct{}, len(removeTags))
	for _, t := range removeTags {
		removeSet[t] = struct{}{}
	}
	for _, row := range rows {
		current, err := q.ListTaskExplicitTagsByTask(ctx, sqlcgen.ListTaskExplicitTagsByTaskParams{
			WorkspaceID: workspaceID,
			TaskID:      row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk tag load task %s: %w", row.ID, err)
		}
		nextSet := make(map[string]struct{}, len(current)+len(addTags))
		for _, t := range current {
			if _, drop := removeSet[t]; !drop {
				nextSet[t] = struct{}{}
			}
		}
		for _, t := range addTags {
			nextSet[t] = struct{}{}
		}
		if len(nextSet) > maxTagsPerTask {
			return BulkTasksResult{}, fmt.Errorf("%w: at most %d tags per task", ErrValidation, maxTagsPerTask)
		}
		next := make([]string, 0, len(nextSet))
		for t := range nextSet {
			next = append(next, t)
		}
		slices.Sort(next)

		if slices.Equal(current, next) {
			res, err := taskResourceFromRow(row)
			if err != nil {
				return BulkTasksResult{}, err
			}
			out.Tasks = append(out.Tasks, res)
			continue
		}

		if _, err := s.replaceTaskTagsTx(ctx, q, workspaceID, row.ID, next, nowStr); err != nil {
			return BulkTasksResult{}, err
		}
		updated, err := q.TouchTaskRowVersion(ctx, sqlcgen.TouchTaskRowVersionParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk tag touch task %s: %w", row.ID, err)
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

func (s *Service) bulkArchiveTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	rows []sqlcgen.Task,
	nowStr string,
) (BulkTasksResult, error) {
	out := BulkTasksResult{
		Action: BulkActionArchive,
		Tasks:  make([]TaskResource, 0, len(rows)),
	}
	cascaded := make(map[string]struct{})
	for _, row := range rows {
		if _, already := cascaded[row.ID]; already {
			fresh, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
				WorkspaceID: workspaceID,
				ID:          row.ID,
			})
			if err != nil {
				return BulkTasksResult{}, fmt.Errorf("tasks: bulk archive reload task %s: %w", row.ID, err)
			}
			res, err := taskResourceFromRow(fresh)
			if err != nil {
				return BulkTasksResult{}, err
			}
			out.UpdatedCount++
			out.Tasks = append(out.Tasks, res)
			continue
		}
		updated, err := q.ArchiveTask(ctx, sqlcgen.ArchiveTaskParams{
			ArchivedAt:  sql.NullString{String: nowStr, Valid: true},
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk archive task %s: %w", row.ID, err)
		}
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
			return BulkTasksResult{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
			return BulkTasksResult{}, err
		}
		archivedIDs := []string{row.ID}
		if !row.ParentID.Valid {
			subs, err := q.ArchiveSubtasksByParent(ctx, sqlcgen.ArchiveSubtasksByParentParams{
				ArchivedAt:  sql.NullString{String: nowStr, Valid: true},
				UpdatedAt:   nowStr,
				WorkspaceID: workspaceID,
				ParentID:    sql.NullString{String: row.ID, Valid: true},
			})
			if err != nil {
				return BulkTasksResult{}, fmt.Errorf("tasks: bulk archive subtasks of %s: %w", row.ID, err)
			}
			for _, sub := range subs {
				cascaded[sub.ID] = struct{}{}
				archivedIDs = append(archivedIDs, sub.ID)
				if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, sub.ID); err != nil {
					return BulkTasksResult{}, err
				}
				if err := s.recordTaskChangeTx(ctx, q, workspaceID, sub.ID, sub.ParentID.String, TaskETag(sub.ID, sub.Version), wsync.OpUpsert); err != nil {
					return BulkTasksResult{}, err
				}
			}
		}
		if err := s.markTaskIDsDeletedDAVTx(ctx, q, workspaceID, archivedIDs...); err != nil {
			return BulkTasksResult{}, err
		}
		touched, err := s.notifyWaitingTasksForBlockersTx(ctx, q, workspaceID, nowStr, archivedIDs...)
		if err != nil {
			return BulkTasksResult{}, err
		}
		if tRow, ok := touched[updated.ID]; ok {
			updated = tRow
		}
		for i := range out.Tasks {
			if tRow, ok := touched[out.Tasks[i].ID]; ok {
				refreshed, rErr := taskResourceFromRow(tRow)
				if rErr != nil {
					return BulkTasksResult{}, rErr
				}
				out.Tasks[i] = refreshed
			}
		}
		res, err := taskResourceFromRow(updated)
		if err != nil {
			return BulkTasksResult{}, err
		}
		out.UpdatedCount++
		out.Tasks = append(out.Tasks, res)
	}
	return out, nil
}

func (s *Service) bulkDeleteTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	rows []sqlcgen.Task,
	nowStr string,
) (BulkTasksResult, error) {
	out := BulkTasksResult{
		Action: BulkActionDelete,
		Tasks:  make([]TaskResource, 0, len(rows)),
	}
	cascaded := make(map[string]struct{})
	for _, row := range rows {
		if _, already := cascaded[row.ID]; already {
			fresh, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
				WorkspaceID: workspaceID,
				ID:          row.ID,
			})
			if err != nil {
				return BulkTasksResult{}, fmt.Errorf("tasks: bulk delete reload task %s: %w", row.ID, err)
			}
			res, err := taskResourceFromRow(fresh)
			if err != nil {
				return BulkTasksResult{}, err
			}
			out.UpdatedCount++
			out.Tasks = append(out.Tasks, res)
			continue
		}
		deleted, err := q.SoftDeleteTaskTree(ctx, sqlcgen.SoftDeleteTaskTreeParams{
			DeletedAt:   sql.NullString{String: nowStr, Valid: true},
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          row.ID,
			ParentID:    sql.NullString{String: row.ID, Valid: true},
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk delete task %s: %w", row.ID, err)
		}
		deletedIDs := make([]string, 0, len(deleted))
		for _, item := range deleted {
			deletedIDs = append(deletedIDs, item.ID)
			if item.ID != row.ID {
				cascaded[item.ID] = struct{}{}
			}
			if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, item.ID); err != nil {
				return BulkTasksResult{}, err
			}
			if err := s.recordTaskChangeTx(ctx, q, workspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version), wsync.OpDelete); err != nil {
				return BulkTasksResult{}, err
			}
		}
		if err := s.markTaskIDsDeletedDAVTx(ctx, q, workspaceID, deletedIDs...); err != nil {
			return BulkTasksResult{}, err
		}
		if _, err := s.notifyWaitingTasksForBlockersTx(ctx, q, workspaceID, nowStr, deletedIDs...); err != nil {
			return BulkTasksResult{}, err
		}
		fresh, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: workspaceID,
			ID:          row.ID,
		})
		if err != nil {
			return BulkTasksResult{}, fmt.Errorf("tasks: bulk delete load task %s: %w", row.ID, err)
		}
		res, err := taskResourceFromRow(fresh)
		if err != nil {
			return BulkTasksResult{}, err
		}
		out.UpdatedCount++
		out.Tasks = append(out.Tasks, res)
	}
	return out, nil
}
