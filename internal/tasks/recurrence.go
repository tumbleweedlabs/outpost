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

const (
	RecurrenceDaily   = "daily"
	RecurrenceWeekly  = "weekly"
	RecurrenceMonthly = "monthly"
	RecurrenceYearly  = "yearly"

	maxRecurrenceInterval    = 999
	maxShowDaysBeforeDue     = 365
	defaultCalendarWeekStart = "sunday"
)

// TaskRecurrence is the normalized schedule-based repeat rule returned on a TaskResource.
type TaskRecurrence struct {
	Frequency         string   `json:"frequency" enum:"daily,weekly,monthly,yearly" doc:"Repeat frequency (daily, weekly, monthly, yearly)."`
	Interval          int      `json:"interval" minimum:"1" maximum:"999" doc:"Repeat every N units (1..999)."`
	Weekdays          []string `json:"weekdays,omitempty" doc:"Optional canonical weekdays for weekly repeats (MO, TU, WE, TH, FR, SA, SU)."`
	ShowDaysBeforeDue *int     `json:"show_days_before_due,omitempty" minimum:"0" maximum:"365" doc:"For monthly or yearly repeats, return this many days before the next due date instead of at the start of the week it is due."`
}

// TaskRecurrenceInput sets or clears (frequency="none" or "") a task's repeat schedule.
type TaskRecurrenceInput struct {
	Frequency         string   `json:"frequency" enum:"none,daily,weekly,monthly,yearly" doc:"Repeat frequency (daily, weekly, monthly, yearly), or none to stop repeating."`
	Interval          int      `json:"interval,omitempty" minimum:"0" maximum:"999" doc:"Repeat every N units (default 1, max 999)."`
	Weekdays          []string `json:"weekdays,omitempty" maxItems:"7" doc:"Optional weekly weekdays (MO, TU, WE, TH, FR, SA, SU)."`
	ShowDaysBeforeDue *int     `json:"show_days_before_due,omitempty" minimum:"0" maximum:"365" doc:"For monthly or yearly repeats, return this many days before the next due date."`
}

var canonicalWeekdayOrder = []string{"MO", "TU", "WE", "TH", "FR", "SA", "SU"}

var weekdayCodeToTime = map[string]time.Weekday{
	"MO": time.Monday,
	"TU": time.Tuesday,
	"WE": time.Wednesday,
	"TH": time.Thursday,
	"FR": time.Friday,
	"SA": time.Saturday,
	"SU": time.Sunday,
}

// NormalizeRecurrence validates and canonicalizes a TaskRecurrenceInput.
// Passing frequency "none" or "" returns (nil, nil) to clear recurrence.
func NormalizeRecurrence(in TaskRecurrenceInput) (*TaskRecurrence, error) {
	freq := strings.ToLower(strings.TrimSpace(in.Frequency))
	if freq == "" || freq == "none" {
		return nil, nil
	}
	switch freq {
	case RecurrenceDaily, RecurrenceWeekly, RecurrenceMonthly, RecurrenceYearly:
	default:
		return nil, fmt.Errorf("%w: invalid recurrence frequency %q", ErrValidation, in.Frequency)
	}

	interval := in.Interval
	if interval == 0 {
		interval = 1
	}
	if interval < 1 || interval > maxRecurrenceInterval {
		return nil, fmt.Errorf("%w: recurrence interval must be between 1 and %d", ErrValidation, maxRecurrenceInterval)
	}

	var weekdays []string
	if len(in.Weekdays) > 0 {
		if freq != RecurrenceWeekly {
			return nil, fmt.Errorf("%w: recurrence weekdays are only supported for weekly repeats", ErrValidation)
		}
		seen := make(map[string]struct{}, len(in.Weekdays))
		for _, raw := range in.Weekdays {
			code := strings.ToUpper(strings.TrimSpace(raw))
			if _, ok := weekdayCodeToTime[code]; !ok {
				return nil, fmt.Errorf("%w: invalid recurrence weekday %q", ErrValidation, raw)
			}
			seen[code] = struct{}{}
		}
		for _, code := range canonicalWeekdayOrder {
			if _, ok := seen[code]; ok {
				weekdays = append(weekdays, code)
			}
		}
	}

	var showDays *int
	if in.ShowDaysBeforeDue != nil {
		if freq != RecurrenceMonthly && freq != RecurrenceYearly {
			return nil, fmt.Errorf("%w: show_days_before_due is only supported for monthly and yearly repeats", ErrValidation)
		}
		v := *in.ShowDaysBeforeDue
		if v < 0 || v > maxShowDaysBeforeDue {
			return nil, fmt.Errorf("%w: show_days_before_due must be between 0 and %d", ErrValidation, maxShowDaysBeforeDue)
		}
		showDays = &v
	}

	return &TaskRecurrence{
		Frequency:         freq,
		Interval:          interval,
		Weekdays:          weekdays,
		ShowDaysBeforeDue: showDays,
	}, nil
}

func recurrenceFromRow(row sqlcgen.Task) *TaskRecurrence {
	if !row.RecurrenceFreq.Valid || strings.TrimSpace(row.RecurrenceFreq.String) == "" {
		return nil
	}
	interval := int(row.RecurrenceInterval)
	if interval < 1 {
		interval = 1
	}
	var weekdays []string
	if strings.TrimSpace(row.RecurrenceWeekdays) != "" {
		for _, part := range strings.Split(row.RecurrenceWeekdays, ",") {
			code := strings.ToUpper(strings.TrimSpace(part))
			if _, ok := weekdayCodeToTime[code]; ok {
				weekdays = append(weekdays, code)
			}
		}
	}
	var showDays *int
	if row.ShowDaysBeforeDue.Valid {
		v := int(row.ShowDaysBeforeDue.Int64)
		showDays = &v
	}
	return &TaskRecurrence{
		Frequency:         row.RecurrenceFreq.String,
		Interval:          interval,
		Weekdays:          weekdays,
		ShowDaysBeforeDue: showDays,
	}
}

func recurrenceToRowColumns(rule *TaskRecurrence) (freq sql.NullString, interval int64, weekdays string, showDays sql.NullInt64) {
	if rule == nil {
		return sql.NullString{}, 1, "", sql.NullInt64{}
	}
	iv := int64(rule.Interval)
	if iv < 1 {
		iv = 1
	}
	var sd sql.NullInt64
	if rule.ShowDaysBeforeDue != nil {
		sd = sql.NullInt64{Int64: int64(*rule.ShowDaysBeforeDue), Valid: true}
	}
	return sql.NullString{String: rule.Frequency, Valid: true}, iv, strings.Join(rule.Weekdays, ","), sd
}

func parseCivilDate(raw string) (time.Time, error) {
	d, err := validateDate(raw)
	if err != nil {
		return time.Time{}, err
	}
	t, err := time.Parse("2006-01-02", d)
	if err != nil {
		return time.Time{}, fmt.Errorf("%w: invalid date %q", ErrValidation, raw)
	}
	return t.UTC(), nil
}

func formatCivilDate(t time.Time) string {
	return t.UTC().Format("2006-01-02")
}

func daysBetweenCivil(a, b time.Time) int {
	return int(b.UTC().Sub(a.UTC()) / (24 * time.Hour))
}

func parseWeekStart(raw string) time.Weekday {
	if strings.EqualFold(strings.TrimSpace(raw), "monday") {
		return time.Monday
	}
	return time.Sunday
}

func startOfWeekCivil(d time.Time, weekStart time.Weekday) time.Time {
	offset := (int(d.Weekday()) - int(weekStart) + 7) % 7
	return d.AddDate(0, 0, -offset)
}

func daysInCivilMonth(year int, month time.Month) int {
	return time.Date(year, month+1, 0, 0, 0, 0, 0, time.UTC).Day()
}

func clampedCivilDate(year int, month time.Month, day int) time.Time {
	maxDay := daysInCivilMonth(year, month)
	if day > maxDay {
		day = maxDay
	}
	return time.Date(year, month, day, 0, 0, 0, 0, time.UTC)
}

// NextOccurrence computes the next scheduled due date strictly after
// max(anchorDate, todayDate) for rule, following the schedule anchored at
// anchorDate so late completions jump forward to the next future date without
// generating a backlog of missed occurrences.
func NextOccurrence(anchorDateStr, todayDateStr string, rule TaskRecurrence, weekStartPref string) (string, error) {
	return NextOccurrenceAfter(anchorDateStr, todayDateStr, rule, weekStartPref)
}

// NextOccurrenceAfter computes the earliest scheduled due date strictly after
// max(anchorDate, minExclusiveDate) in the recurrence series anchored at
// anchorDate. Keeping anchorDate fixed at the series' original due date ensures
// monthly (31st -> Feb 28 -> Mar 31) and yearly (Feb 29 -> Feb 28 -> Feb 29)
// schedules do not drift permanently after short months or non-leap years.
func NextOccurrenceAfter(anchorDateStr, minExclusiveDateStr string, rule TaskRecurrence, weekStartPref string) (string, error) {
	anchor, err := parseCivilDate(anchorDateStr)
	if err != nil {
		return "", err
	}
	minExclusive, err := parseCivilDate(minExclusiveDateStr)
	if err != nil {
		return "", err
	}
	interval := rule.Interval
	if interval < 1 {
		interval = 1
	}
	if anchor.After(minExclusive) {
		minExclusive = anchor
	}

	switch rule.Frequency {
	case RecurrenceDaily:
		diff := daysBetweenCivil(anchor, minExclusive)
		k := (diff / interval) + 1
		return formatCivilDate(anchor.AddDate(0, 0, k*interval)), nil

	case RecurrenceWeekly:
		if len(rule.Weekdays) == 0 {
			step := 7 * interval
			diff := daysBetweenCivil(anchor, minExclusive)
			k := (diff / step) + 1
			return formatCivilDate(anchor.AddDate(0, 0, k*step)), nil
		}
		allowed := make(map[time.Weekday]bool, len(rule.Weekdays))
		for _, code := range rule.Weekdays {
			if wd, ok := weekdayCodeToTime[strings.ToUpper(strings.TrimSpace(code))]; ok {
				allowed[wd] = true
			}
		}
		if len(allowed) == 0 {
			step := 7 * interval
			diff := daysBetweenCivil(anchor, minExclusive)
			k := (diff / step) + 1
			return formatCivilDate(anchor.AddDate(0, 0, k*step)), nil
		}
		ws := parseWeekStart(weekStartPref)
		anchorWeek := startOfWeekCivil(anchor, ws)
		minWeek := startOfWeekCivil(minExclusive, ws)
		weeksElapsed := daysBetweenCivil(anchorWeek, minWeek) / 7
		if weeksElapsed%interval == 0 {
			for i := 0; i < 7; i++ {
				cand := minWeek.AddDate(0, 0, i)
				if allowed[cand.Weekday()] && cand.After(minExclusive) {
					return formatCivilDate(cand), nil
				}
			}
		}
		rem := weeksElapsed % interval
		nextActiveWeek := minWeek.AddDate(0, 0, (interval-rem)*7)
		for i := 0; i < 7; i++ {
			cand := nextActiveWeek.AddDate(0, 0, i)
			if allowed[cand.Weekday()] {
				return formatCivilDate(cand), nil
			}
		}
		return formatCivilDate(nextActiveWeek), nil

	case RecurrenceMonthly:
		anchorYear, anchorMonth, anchorDay := anchor.Date()
		minYear, minMonth, _ := minExclusive.Date()
		monthsDiff := (minYear-anchorYear)*12 + int(minMonth-anchorMonth)
		k := monthsDiff / interval
		if k < 1 {
			k = 1
		}
		for {
			totalMonths := (int(anchorMonth) - 1) + k*interval
			targetYear := anchorYear + totalMonths/12
			targetMonth := time.Month(totalMonths%12 + 1)
			cand := clampedCivilDate(targetYear, targetMonth, anchorDay)
			if cand.After(minExclusive) {
				return formatCivilDate(cand), nil
			}
			k++
		}

	case RecurrenceYearly:
		anchorYear, anchorMonth, anchorDay := anchor.Date()
		minYear := minExclusive.Year()
		yearsDiff := minYear - anchorYear
		k := yearsDiff / interval
		if k < 1 {
			k = 1
		}
		for {
			targetYear := anchorYear + k*interval
			cand := clampedCivilDate(targetYear, anchorMonth, anchorDay)
			if cand.After(minExclusive) {
				return formatCivilDate(cand), nil
			}
			k++
		}

	default:
		return "", fmt.Errorf("%w: invalid recurrence frequency %q", ErrValidation, rule.Frequency)
	}
}

// ComputeReturnDate returns the YYYY-MM-DD date when a finished recurring task
// resting in Done returns to the top of its previous Column:
//   - For monthly/yearly tasks with ShowDaysBeforeDue set: nextDueDate - N days.
//   - Otherwise: the start of the week containing nextDueDate, respecting weekStartPref.
//   - Always clamped to at least completedDate + 1 day (the next-day floor).
func ComputeReturnDate(nextDueDateStr, completedDateStr string, rule TaskRecurrence, weekStartPref string) (string, error) {
	nextDue, err := parseCivilDate(nextDueDateStr)
	if err != nil {
		return "", err
	}
	completed, err := parseCivilDate(completedDateStr)
	if err != nil {
		return "", err
	}
	nextDayFloor := completed.AddDate(0, 0, 1)

	var candidate time.Time
	if (rule.Frequency == RecurrenceMonthly || rule.Frequency == RecurrenceYearly) && rule.ShowDaysBeforeDue != nil {
		candidate = nextDue.AddDate(0, 0, -(*rule.ShowDaysBeforeDue))
	} else {
		ws := parseWeekStart(weekStartPref)
		candidate = startOfWeekCivil(nextDue, ws)
	}
	if candidate.Before(nextDayFloor) {
		candidate = nextDayFloor
	}
	return formatCivilDate(candidate), nil
}

// IsReturnedRecurring reports whether a DB row is a completed recurring task
// whose return_date has arrived on or before today (and has not yet been
// materialized back into its previous Column).
func IsReturnedRecurring(r sqlcgen.Task, today string) bool {
	return r.CompletedAt.Valid && r.ReturnDate.Valid && r.ReturnDate.String <= today
}

func (s *Service) resolveWeekStart(ctx context.Context, workspaceID string) string {
	if s.weekStart != nil {
		if ws, err := s.weekStart(ctx, workspaceID); err == nil && strings.TrimSpace(ws) != "" {
			return strings.TrimSpace(ws)
		}
	}
	return defaultCalendarWeekStart
}

// resolveRestoredColumnIDTx picks previousColumnID if that Column still exists
// and is not Done, otherwise falls back to the Workspace's Inbox Column.
func resolveRestoredColumnIDTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, previousColumnID sql.NullString) (string, error) {
	if previousColumnID.Valid && previousColumnID.String != "" {
		col, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
			WorkspaceID: workspaceID,
			ID:          previousColumnID.String,
		})
		if err == nil && col.Role != ColumnRoleDone {
			return col.ID, nil
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
	}
	inboxCol, err := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
		WorkspaceID: workspaceID,
		Role:        ColumnRoleInbox,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	return inboxCol.ID, nil
}

// effectiveColumnIDForRow returns the read-time Column ID of a top-level task,
// projecting returned recurring tasks back to their previous Column (or Inbox).
func effectiveColumnIDForRow(r sqlcgen.Task, today string, colByID map[string]sqlcgen.TaskColumn, inboxColID string) string {
	if !r.ParentID.Valid && IsReturnedRecurring(r, today) {
		if r.PreviousColumnID.Valid && r.PreviousColumnID.String != "" {
			if col, ok := colByID[r.PreviousColumnID.String]; ok && col.Role != ColumnRoleDone {
				return col.ID
			}
		}
		if inboxColID != "" {
			return inboxColID
		}
	}
	return r.ColumnID
}

// projectReturnedTaskResource clears completed_at, return_date, and
// previous_column_id and moves ColumnID to its restored Column on read when a
// recurring task's return_date has arrived.
func projectReturnedTaskResource(res *TaskResource, row sqlcgen.Task, today string, colByID map[string]sqlcgen.TaskColumn, inboxColID string) {
	if !IsReturnedRecurring(row, today) {
		return
	}
	res.CompletedAt = nil
	res.ReturnDate = nil
	res.PreviousColumnID = nil
	if !row.ParentID.Valid {
		res.ColumnID = effectiveColumnIDForRow(row, today, colByID, inboxColID)
	}
}

// resetSubtasksOnReturnTx reopens all completed active Subtasks of parentID and
// moves them to newColumnID, recording workspace_changes for each updated row.
func (s *Service) resetSubtasksOnReturnTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, parentID, newColumnID, nowStr string) error {
	reset, err := q.ResetCompletedSubtasksByParent(ctx, sqlcgen.ResetCompletedSubtasksByParentParams{
		ColumnID:    newColumnID,
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		ParentID:    sql.NullString{String: parentID, Valid: true},
		ColumnID_2:  newColumnID,
	})
	if err != nil {
		return fmt.Errorf("tasks: reset subtasks on return: %w", err)
	}
	resetIDs := make([]string, 0, len(reset))
	for _, sub := range reset {
		resetIDs = append(resetIDs, sub.ID)
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, sub.ID, sub.ParentID.String, TaskETag(sub.ID, sub.Version), wsync.OpUpsert); err != nil {
			return err
		}
	}
	if err := s.syncTaskIDsDAVTx(ctx, q, workspaceID, resetIDs...); err != nil {
		return err
	}
	return nil
}

// materializeReturnIfDueTx permanently applies a recurring task's read-time
// return inside the caller's write transaction when today >= return_date.
// When placeAtTop is true (for non-move edits), it computes a top position in
// the restored Column. Subtasks are reset to open in the restored Column.
func (s *Service) materializeReturnIfDueTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	row sqlcgen.Task,
	today string,
	placeAtTop bool,
) (sqlcgen.Task, bool, error) {
	if !IsReturnedRecurring(row, today) {
		return row, false, nil
	}
	columnID := row.ColumnID
	position := row.Position
	var err error
	if !row.ParentID.Valid {
		columnID, err = resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
		if err != nil {
			return sqlcgen.Task{}, false, err
		}
		if placeAtTop {
			position, err = s.computePositionTx(ctx, q, workspaceID, columnID, "", row.ID, "", "", "top")
			if err != nil {
				return sqlcgen.Task{}, false, err
			}
		}
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
		ColumnID:             columnID,
		PreviousColumnID:     sql.NullString{},
		Position:             position,
		Title:                row.Title,
		Description:          row.Description,
		Priority:             row.Priority,
		DueDate:              row.DueDate,
		DueTime:              row.DueTime,
		ScheduledDueDate:     row.ScheduledDueDate,
		ScheduledDueTime:     row.ScheduledDueTime,
		StartDate:            row.StartDate,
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
		return sqlcgen.Task{}, false, fmt.Errorf("tasks: materialize return: %w", err)
	}
	if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
		return sqlcgen.Task{}, false, err
	}
	if !row.ParentID.Valid {
		if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
			return sqlcgen.Task{}, false, err
		}
	}
	return updated, true, nil
}

// applyRecurringCompletionTx records a completion history entry and computes
// the advanced due/scheduled dates and return_date for a recurring task being
// checked off (or moved into Done).
func (s *Service) applyRecurringCompletionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	row sqlcgen.Task,
	today string,
	nowStr string,
) (dueDate, dueTime, schedDueDate, schedDueTime, returnDate sql.NullString, err error) {
	rule := recurrenceFromRow(row)
	if rule == nil {
		return row.DueDate, row.DueTime, row.ScheduledDueDate, row.ScheduledDueTime, row.ReturnDate, nil
	}

	currentSched := row.ScheduledDueDate
	if !currentSched.Valid || strings.TrimSpace(currentSched.String) == "" {
		currentSched = row.DueDate
	}
	anchorTime := row.ScheduledDueTime
	if !anchorTime.Valid || strings.TrimSpace(anchorTime.String) == "" {
		anchorTime = row.DueTime
	}
	if !currentSched.Valid || strings.TrimSpace(currentSched.String) == "" {
		// Defensive fallback if legacy/seeded row somehow has recurrence without due_date.
		currentSched = sql.NullString{String: today, Valid: true}
	}
	seriesAnchor := row.RecurrenceAnchorDate
	if !seriesAnchor.Valid || strings.TrimSpace(seriesAnchor.String) == "" {
		seriesAnchor = currentSched
	}
	minExclusive := currentSched.String
	if today > minExclusive {
		minExclusive = today
	}

	historyDue := row.DueDate.String
	if strings.TrimSpace(historyDue) == "" {
		historyDue = currentSched.String
	}
	if _, err := q.InsertTaskCompletionHistory(ctx, sqlcgen.InsertTaskCompletionHistoryParams{
		WorkspaceID:      workspaceID,
		TaskID:           row.ID,
		DueDate:          historyDue,
		ScheduledDueDate: row.ScheduledDueDate,
		DueTime:          row.DueTime,
		ScheduledDueTime: row.ScheduledDueTime,
		CompletedAt:      nowStr,
	}); err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, fmt.Errorf("tasks: record completion history: %w", err)
	}

	weekStart := s.resolveWeekStart(ctx, workspaceID)
	nextDueStr, err := NextOccurrenceAfter(seriesAnchor.String, minExclusive, *rule, weekStart)
	if err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, err
	}
	retStr, err := ComputeReturnDate(nextDueStr, today, *rule, weekStart)
	if err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, err
	}

	nextDue := sql.NullString{String: nextDueStr, Valid: true}
	return nextDue, anchorTime, nextDue, anchorTime, sql.NullString{String: retStr, Valid: true}, nil
}

// revertRecurringCompletionTx removes the completion history entry created by
// row.CompletedAt (if any) and restores the occurrence's previous due/scheduled
// dates and times when a finished recurring task waiting in Done is unchecked
// or dragged back out of Done.
func revertRecurringCompletionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	row sqlcgen.Task,
) (dueDate, dueTime, schedDueDate, schedDueTime sql.NullString, err error) {
	dueDate = row.DueDate
	dueTime = row.DueTime
	schedDueDate = row.ScheduledDueDate
	schedDueTime = row.ScheduledDueTime
	if !row.CompletedAt.Valid {
		return dueDate, dueTime, schedDueDate, schedDueTime, nil
	}
	hist, err := q.GetLatestTaskCompletionHistoryByCompletedAt(ctx, sqlcgen.GetLatestTaskCompletionHistoryByCompletedAtParams{
		WorkspaceID: workspaceID,
		TaskID:      row.ID,
		CompletedAt: row.CompletedAt.String,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return dueDate, dueTime, schedDueDate, schedDueTime, nil
	}
	if err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, fmt.Errorf("tasks: load completion history for undo: %w", err)
	}
	if err := q.DeleteTaskCompletionHistoryByID(ctx, sqlcgen.DeleteTaskCompletionHistoryByIDParams{
		WorkspaceID: workspaceID,
		ID:          hist.ID,
	}); err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, fmt.Errorf("tasks: delete completion history for undo: %w", err)
	}
	if strings.TrimSpace(hist.DueDate) != "" {
		dueDate = sql.NullString{String: hist.DueDate, Valid: true}
	}
	dueTime = hist.DueTime
	if hist.ScheduledDueDate.Valid && strings.TrimSpace(hist.ScheduledDueDate.String) != "" {
		schedDueDate = hist.ScheduledDueDate
	} else {
		schedDueDate = dueDate
	}
	schedDueTime = hist.ScheduledDueTime
	return dueDate, dueTime, schedDueDate, schedDueTime, nil
}

// StopRepeatingTaskTx ends a task's recurring series inside the caller's write
// transaction, leaving an ordinary task (materializing a returned recurring
// task first if today >= return_date).
func (s *Service) StopRepeatingTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef, ifMatch, queryTZ string) (TaskResource, error) {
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

	today, _ := s.resolveToday(ctx, workspaceID, queryTZ)
	isReturned := IsReturnedRecurring(row, today)
	hasRecurrence := row.RecurrenceFreq.Valid && strings.TrimSpace(row.RecurrenceFreq.String) != ""
	hasFollow := strings.TrimSpace(row.FollowKind) != ""
	if !hasRecurrence && !hasFollow && !row.ReturnDate.Valid && !row.ShowDaysBeforeDue.Valid && row.RecurrenceWeekdays == "" && row.RecurrenceInterval == 1 {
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
	position := row.Position
	completedAt := row.CompletedAt
	nowStr := db.FormatTime(s.clock.Now().UTC())

	if isReturned {
		completedAt = sql.NullString{}
		previousColumnID = sql.NullString{}
		if !row.ParentID.Valid {
			columnID, err = resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
			if err != nil {
				return TaskResource{}, err
			}
			position, err = s.computePositionTx(ctx, q, workspaceID, columnID, "", row.ID, "", "", "top")
			if err != nil {
				return TaskResource{}, err
			}
		}
	}

	updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
		ColumnID:             columnID,
		PreviousColumnID:     previousColumnID,
		Position:             position,
		Title:                row.Title,
		Description:          row.Description,
		Priority:             row.Priority,
		DueDate:              row.DueDate,
		DueTime:              row.DueTime,
		ScheduledDueDate:     row.ScheduledDueDate,
		ScheduledDueTime:     row.ScheduledDueTime,
		StartDate:            row.StartDate,
		RecurrenceFreq:       sql.NullString{},
		RecurrenceInterval:   1,
		RecurrenceWeekdays:   "",
		ShowDaysBeforeDue:    sql.NullInt64{},
		ReturnDate:           sql.NullString{},
		RecurrenceAnchorDate: sql.NullString{},
		CompletedAt:          completedAt,
		UpdatedAt:            nowStr,
		WorkspaceID:          workspaceID,
		ID:                   row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: stop repeating: %w", err)
	}
	if hasFollow {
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
			return TaskResource{}, fmt.Errorf("tasks: clear follow on stop repeating: %w", err)
		}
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
	if isReturned && !row.ParentID.Valid {
		if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	return out, nil
}

// attachCompletionSummariesTx populates CompletionCount and LastCompletedAt in
// a single batch query for all given TaskResources (and any embedded Subtasks).
func (s *Service) attachCompletionSummariesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, targets ...*TaskResource) error {
	if len(targets) == 0 {
		return nil
	}
	all := make([]*TaskResource, 0, len(targets))
	seen := make(map[string]struct{}, len(targets))
	ids := make([]string, 0, len(targets))
	collect := func(t *TaskResource) {
		if t == nil {
			return
		}
		all = append(all, t)
		if _, dup := seen[t.ID]; !dup {
			seen[t.ID] = struct{}{}
			ids = append(ids, t.ID)
		}
	}
	for _, t := range targets {
		collect(t)
		for i := range t.Subtasks {
			collect(&t.Subtasks[i])
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := q.ListTaskCompletionSummariesByTaskIDs(ctx, sqlcgen.ListTaskCompletionSummariesByTaskIDsParams{
		WorkspaceID: workspaceID,
		TaskIds:     ids,
	})
	if err != nil {
		return fmt.Errorf("tasks: load completion summaries: %w", err)
	}
	type summary struct {
		count int64
		last  *time.Time
	}
	byID := make(map[string]summary, len(rows))
	for _, r := range rows {
		var lastPtr *time.Time
		if strings.TrimSpace(r.LastCompletedAt) != "" {
			if ts, parseErr := time.Parse(time.RFC3339Nano, r.LastCompletedAt); parseErr == nil {
				u := ts.UTC()
				lastPtr = &u
			}
		}
		byID[r.TaskID] = summary{count: r.CompletionCount, last: lastPtr}
	}
	for _, t := range all {
		if sum, ok := byID[t.ID]; ok {
			t.CompletionCount = sum.count
			t.LastCompletedAt = sum.last
		}
	}
	return nil
}

// enrichTaskResourcesTx attaches tags, cross-Pillar links, Waiting On blockers,
// follow metadata, and completion history summaries in batch to avoid N+1 queries.
func (s *Service) enrichTaskResourcesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, targets ...*TaskResource) error {
	if err := s.attachTaskTagsTx(ctx, q, workspaceID, targets...); err != nil {
		return err
	}
	if err := s.attachTaskLinksTx(ctx, q, workspaceID, targets...); err != nil {
		return err
	}
	if err := s.attachTaskWaitingOnTx(ctx, q, workspaceID, targets...); err != nil {
		return err
	}
	if err := s.attachTaskFollowInfoTx(ctx, q, workspaceID, targets...); err != nil {
		return err
	}
	return s.attachCompletionSummariesTx(ctx, q, workspaceID, targets...)
}

// isSubtaskOfReturnedParent reports whether a subtask row belongs to a parent
// recurring task whose return_date has arrived on or before today.
func isSubtaskOfReturnedParent(r sqlcgen.Task, returnedParents map[string]string) (string, bool) {
	if !r.ParentID.Valid {
		return "", false
	}
	colID, ok := returnedParents[r.ParentID.String]
	return colID, ok
}

// returnedParentColumns indexes returned top-level recurring parents to their
// effective restored Column ID so Subtasks inherit the parent's returned state.
func returnedParentColumns(rows []sqlcgen.Task, today string, colByID map[string]sqlcgen.TaskColumn, inboxColID string) map[string]string {
	var out map[string]string
	for _, r := range rows {
		if r.ParentID.Valid || !IsReturnedRecurring(r, today) {
			continue
		}
		if out == nil {
			out = make(map[string]string)
		}
		out[r.ID] = effectiveColumnIDForRow(r, today, colByID, inboxColID)
	}
	return out
}
