package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type resolvedCreateFollow struct {
	kind              string
	eventID           sql.NullString
	eventUID          sql.NullString
	contactID         sql.NullString
	showDaysBefore    sql.NullInt64
	timezone          string
	dueDate           sql.NullString
	dueTime           sql.NullString
	startDate         sql.NullString
	autoLinkEventID   string
	autoLinkContactID string
}

// CreateTaskTx creates a Task or 1-level Subtask inside the caller's write transaction,
// allocates a monotonic T- number, appends workspace_changes, and schedules SSE fan-out after commit.
func (s *Service) CreateTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, params CreateTaskParams) (TaskResource, error) {
	title := strings.TrimSpace(params.Title)
	if title == "" {
		return TaskResource{}, fmt.Errorf("%w: title is required", ErrValidation)
	}
	if len(title) > 500 {
		return TaskResource{}, fmt.Errorf("%w: title exceeds 500 characters", ErrValidation)
	}
	priority, err := validatePriority(params.Priority)
	if err != nil {
		return TaskResource{}, err
	}

	dueDate, dueTime, startDate, err := validateCreateSchedule(params)
	if err != nil {
		return TaskResource{}, err
	}

	rule, err := validateCreateRecurrence(params, dueDate, startDate)
	if err != nil {
		return TaskResource{}, err
	}
	recFreq, recInterval, recWeekdays, showDays := recurrenceToRowColumns(rule)
	var recAnchor sql.NullString
	if rule != nil {
		recAnchor = dueDate
	}

	follow, err := s.resolveCreateFollowTx(ctx, q, workspaceID, params, rule != nil, dueDate, dueTime, startDate)
	if err != nil {
		return TaskResource{}, err
	}
	dueDate = follow.dueDate
	dueTime = follow.dueTime
	startDate = follow.startDate

	parentID, targetCol, err := resolveCreateTargetColumnTx(ctx, q, workspaceID, params)
	if err != nil {
		return TaskResource{}, err
	}

	placement, err := normalizeCreatePlacement(params.Placement, parentID.Valid)
	if err != nil {
		return TaskResource{}, err
	}

	normalizedTags, err := normalizeTaskTags(params.Tags)
	if err != nil {
		return TaskResource{}, err
	}

	incomingLinks := mergeAutoFollowLinks(params.Links, follow.autoLinkEventID, follow.autoLinkContactID)
	var preparedLinks []preparedTaskLink
	if len(incomingLinks) > 0 {
		preparedLinks, err = prepareTaskLinksTx(ctx, q, workspaceID, "", incomingLinks, nil)
		if err != nil {
			return TaskResource{}, err
		}
	}

	var preparedWaiting []preparedTaskWaitingOn
	if len(params.WaitingOn) > 0 && s.taskWaitingEnabled {
		preparedWaiting, err = prepareTaskWaitingOnTx(ctx, q, workspaceID, "", params.WaitingOn, nil)
		if err != nil {
			return TaskResource{}, err
		}
	}

	pos, err := s.computePositionTx(ctx, q, workspaceID, targetCol.ID, parentID.String, "", params.BeforeID, params.AfterID, placement)
	if err != nil {
		return TaskResource{}, err
	}

	taskID, err := id.New(id.PrefixTask)
	if err != nil {
		return TaskResource{}, err
	}
	taskNumber, err := q.AllocateTaskNumber(ctx, workspaceID)
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: allocate task number: %w", err)
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	var completedAt sql.NullString
	if !parentID.Valid && targetCol.Role == ColumnRoleDone {
		completedAt = sql.NullString{String: nowStr, Valid: true}
	}

	reminderKind, reminderOffset, reminderTime, err := s.resolveCreateReminder(ctx, workspaceID, params.Reminder, dueDate.Valid, dueTime.Valid)
	if err != nil {
		return TaskResource{}, err
	}

	row, err := q.InsertTask(ctx, sqlcgen.InsertTaskParams{
		ID:                    taskID,
		WorkspaceID:           workspaceID,
		TaskNumber:            taskNumber,
		ParentID:              parentID,
		ColumnID:              targetCol.ID,
		Position:              pos,
		Title:                 title,
		Description:           params.Description,
		Priority:              priority,
		DueDate:               dueDate,
		DueTime:               dueTime,
		ScheduledDueDate:      dueDate,
		ScheduledDueTime:      dueTime,
		StartDate:             startDate,
		RecurrenceFreq:        recFreq,
		RecurrenceInterval:    recInterval,
		RecurrenceWeekdays:    recWeekdays,
		ShowDaysBeforeDue:     showDays,
		RecurrenceAnchorDate:  recAnchor,
		ReminderKind:          reminderKind,
		ReminderOffsetMinutes: reminderOffset,
		ReminderTime:          reminderTime,
		FollowKind:            follow.kind,
		FollowEventID:         follow.eventID,
		FollowEventUid:        follow.eventUID,
		FollowContactID:       follow.contactID,
		FollowShowDaysBefore:  follow.showDaysBefore,
		CompletedAt:           completedAt,
		CreatedAt:             nowStr,
		UpdatedAt:             nowStr,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: insert task: %w", err)
	}
	if follow.kind != "" && follow.timezone != "" {
		row, err = q.UpdateTaskFollowFields(ctx, sqlcgen.UpdateTaskFollowFieldsParams{
			FollowKind:           follow.kind,
			FollowEventID:        follow.eventID,
			FollowEventUid:       follow.eventUID,
			FollowContactID:      follow.contactID,
			FollowShowDaysBefore: follow.showDaysBefore,
			FollowEventDeleted:   0,
			FollowTimezone:       follow.timezone,
			WorkspaceID:          workspaceID,
			ID:                   row.ID,
		})
		if err != nil {
			return TaskResource{}, fmt.Errorf("tasks: persist follow timezone: %w", err)
		}
	}
	if len(normalizedTags) > 0 {
		if _, err := s.replaceTaskTagsTx(ctx, q, workspaceID, row.ID, normalizedTags, nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if len(preparedLinks) > 0 {
		if err := replaceTaskLinksTx(ctx, q, workspaceID, row.ID, preparedLinks, nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if len(preparedWaiting) > 0 {
		if err := replaceTaskWaitingOnTx(ctx, q, workspaceID, row.ID, preparedWaiting, nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if err := s.indexTaskTx(ctx, q, row); err != nil {
		return TaskResource{}, err
	}
	if err := s.syncTaskDAVTx(ctx, q, row, false); err != nil {
		return TaskResource{}, err
	}
	res, err := taskResourceFromRow(row)
	if err != nil {
		return TaskResource{}, err
	}
	if len(normalizedTags) > 0 {
		if err := s.attachTaskTagsTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
	}
	if len(preparedLinks) > 0 {
		if err := s.attachTaskLinksTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
	}
	if len(preparedWaiting) > 0 {
		if err := s.attachTaskWaitingOnTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
	}
	if follow.kind != "" {
		if err := s.attachTaskFollowInfoTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, row.ID, row.ParentID.String, res.ETag, wsync.OpUpsert); err != nil {
		return TaskResource{}, err
	}
	return res, nil
}

func validateCreateSchedule(params CreateTaskParams) (dueDate, dueTime, startDate sql.NullString, err error) {
	if params.DueDate != nil && strings.TrimSpace(*params.DueDate) != "" {
		d, err := validateDate(*params.DueDate)
		if err != nil {
			return sql.NullString{}, sql.NullString{}, sql.NullString{}, err
		}
		dueDate = sql.NullString{String: d, Valid: true}
	}
	if params.DueTime != nil && strings.TrimSpace(*params.DueTime) != "" {
		if !dueDate.Valid {
			return sql.NullString{}, sql.NullString{}, sql.NullString{}, fmt.Errorf("%w: due_time requires due_date", ErrValidation)
		}
		tm, err := validateTime(*params.DueTime)
		if err != nil {
			return sql.NullString{}, sql.NullString{}, sql.NullString{}, err
		}
		dueTime = sql.NullString{String: tm, Valid: true}
	}
	if params.StartDate != nil && strings.TrimSpace(*params.StartDate) != "" {
		sd, err := validateDate(*params.StartDate)
		if err != nil {
			return sql.NullString{}, sql.NullString{}, sql.NullString{}, err
		}
		startDate = sql.NullString{String: sd, Valid: true}
	}
	return dueDate, dueTime, startDate, nil
}

func validateCreateRecurrence(params CreateTaskParams, dueDate, startDate sql.NullString) (*TaskRecurrence, error) {
	if params.Recurrence == nil {
		return nil, nil
	}
	rule, err := NormalizeRecurrence(*params.Recurrence)
	if err != nil {
		return nil, err
	}
	if rule != nil {
		if strings.TrimSpace(params.ParentID) != "" {
			return nil, fmt.Errorf("%w: subtasks cannot repeat", ErrValidation)
		}
		if !dueDate.Valid {
			return nil, fmt.Errorf("%w: recurring tasks require a due_date", ErrValidation)
		}
		if startDate.Valid {
			return nil, fmt.Errorf("%w: recurring tasks cannot set start_date", ErrValidation)
		}
	}
	return rule, nil
}

func (s *Service) resolveCreateFollowTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	params CreateTaskParams,
	hasRecurrence bool,
	dueDate, dueTime, startDate sql.NullString,
) (resolvedCreateFollow, error) {
	res := resolvedCreateFollow{
		dueDate:   dueDate,
		dueTime:   dueTime,
		startDate: startDate,
	}
	if params.Follow == nil {
		return res, nil
	}
	kind := strings.ToLower(strings.TrimSpace(params.Follow.Kind))
	if kind == "" || kind == FollowKindNone {
		return res, nil
	}
	if strings.TrimSpace(params.ParentID) != "" {
		return resolvedCreateFollow{}, fmt.Errorf("%w: subtasks cannot follow events or birthdays", ErrValidation)
	}
	if hasRecurrence {
		return resolvedCreateFollow{}, fmt.Errorf("%w: following tasks cannot set manual recurrence", ErrValidation)
	}
	today, loc, storedTZ := s.resolveFollowTodayAndLoc(ctx, workspaceID, "", params.Timezone)
	switch kind {
	case FollowKindEvent:
		resolved, fErr := s.resolveEventFollowInputTx(ctx, q, workspaceID, *params.Follow, today, loc)
		if fErr != nil {
			return resolvedCreateFollow{}, fErr
		}
		if resolved != nil {
			res.kind = FollowKindEvent
			res.eventID = sql.NullString{String: resolved.Event.ID, Valid: true}
			res.eventUID = nullStrIfNonEmpty(resolved.Event.Uid)
			res.showDaysBefore = resolved.ShowDaysBefore
			res.timezone = storedTZ
			res.dueDate = resolved.DueDate
			res.dueTime = resolved.DueTime
			res.startDate = resolved.StartDate
			res.autoLinkEventID = resolved.Event.ID
		}
	case FollowKindBirthday:
		resolved, fErr := s.resolveBirthdayFollowInputTx(ctx, q, workspaceID, *params.Follow, today, loc)
		if fErr != nil {
			return resolvedCreateFollow{}, fErr
		}
		if resolved != nil {
			res.kind = FollowKindBirthday
			res.contactID = sql.NullString{String: resolved.Contact.ID, Valid: true}
			res.showDaysBefore = resolved.ShowDaysBefore
			res.timezone = storedTZ
			res.dueDate = resolved.DueDate
			res.dueTime = sql.NullString{}
			res.startDate = resolved.StartDate
			res.autoLinkContactID = resolved.Contact.ID
		}
	default:
		return resolvedCreateFollow{}, fmt.Errorf("%w: unsupported follow kind %q", ErrValidation, params.Follow.Kind)
	}
	return res, nil
}

func resolveCreateTargetColumnTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, params CreateTaskParams) (sql.NullString, sqlcgen.TaskColumn, error) {
	if rawParent := strings.TrimSpace(params.ParentID); rawParent != "" {
		parent, err := resolveTaskTx(ctx, q, workspaceID, rawParent)
		if err != nil {
			return sql.NullString{}, sqlcgen.TaskColumn{}, err
		}
		if parent.DeletedAt.Valid || parent.ArchivedAt.Valid {
			return sql.NullString{}, sqlcgen.TaskColumn{}, ErrNotFound
		}
		if parent.ParentID.Valid {
			return sql.NullString{}, sqlcgen.TaskColumn{}, ErrNestingTooDeep
		}
		parentID := sql.NullString{String: parent.ID, Valid: true}
		targetCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{WorkspaceID: workspaceID, ID: parent.ColumnID})
		if err != nil {
			return sql.NullString{}, sqlcgen.TaskColumn{}, err
		}
		return parentID, targetCol, nil
	}
	if rawCol := strings.TrimSpace(params.ColumnID); rawCol != "" {
		targetCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{WorkspaceID: workspaceID, ID: rawCol})
		if errors.Is(err, sql.ErrNoRows) {
			return sql.NullString{}, sqlcgen.TaskColumn{}, ErrNotFound
		}
		if err != nil {
			return sql.NullString{}, sqlcgen.TaskColumn{}, err
		}
		return sql.NullString{}, targetCol, nil
	}
	targetCol, err := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
		WorkspaceID: workspaceID,
		Role:        ColumnRoleInbox,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return sql.NullString{}, sqlcgen.TaskColumn{}, ErrNotFound
	}
	if err != nil {
		return sql.NullString{}, sqlcgen.TaskColumn{}, err
	}
	return sql.NullString{}, targetCol, nil
}

func normalizeCreatePlacement(raw string, isSubtask bool) (string, error) {
	placement := strings.ToLower(strings.TrimSpace(raw))
	if placement == "" {
		if isSubtask {
			return "bottom", nil
		}
		return "top", nil
	}
	if placement != "top" && placement != "bottom" {
		return "", fmt.Errorf("%w: position must be top or bottom", ErrValidation)
	}
	return placement, nil
}

func (s *Service) resolveCreateReminder(ctx context.Context, workspaceID string, input *TaskReminderInput, hasDueDate, hasDueTime bool) (string, sql.NullInt64, sql.NullString, error) {
	if input != nil {
		return NormalizeReminder(*input, hasDueDate, hasDueTime)
	}
	defaults := s.resolveReminderDefaults(ctx, workspaceID)
	kind, offset, tm := DefaultReminderColumns(defaults, hasDueDate, hasDueTime)
	return kind, offset, tm, nil
}

func mergeAutoFollowLinks(links []TaskLinkInput, autoLinkEventID, autoLinkContactID string) []TaskLinkInput {
	out := links
	copied := false
	appendIfMissing := func(kind, targetID string) {
		if targetID == "" {
			return
		}
		for _, l := range out {
			if strings.EqualFold(strings.TrimSpace(l.Kind), kind) && strings.TrimSpace(l.TargetID) == targetID {
				return
			}
		}
		if !copied {
			out = append([]TaskLinkInput(nil), out...)
			copied = true
		}
		out = append(out, TaskLinkInput{Kind: kind, TargetID: targetID})
	}
	appendIfMissing(LinkKindEvent, autoLinkEventID)
	appendIfMissing(LinkKindContact, autoLinkContactID)
	return out
}
