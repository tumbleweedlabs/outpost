package tasks

import (
	"cmp"
	"context"
	"database/sql"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	ReminderKindNone          = "none"
	ReminderKindAtTime        = "at_time"
	ReminderKindMinutesBefore = "minutes_before"
	ReminderKindDaysBefore    = "days_before"
	ReminderKindOnDay         = "on_day"
	ReminderKindDayBefore     = "day_before"

	DefaultTimedReminder    = "at_time"
	DefaultDateReminder     = "none"
	DefaultDateReminderTime = "09:00"

	dayInMinutes            = 24 * 60
	maxReminderOffsetMins   = 7 * dayInMinutes
	maxReminderLeadDays     = 7
	reminderQueryDatePad    = 2
	maxReminderWindowLength = 48 * time.Hour
)

// TaskReminder is the normalized reminder configuration returned on a TaskResource.
type TaskReminder struct {
	Kind          string  `json:"kind" enum:"none,at_time,minutes_before,days_before,on_day,day_before" doc:"Reminder trigger mode."`
	OffsetMinutes *int    `json:"offset_minutes,omitempty" minimum:"1" maximum:"10080" doc:"Minutes before due time when kind is minutes_before (e.g. 5, 15, 30, 60) or days_before (1440 for 1 day)."`
	Time          *string `json:"time,omitempty" maxLength:"5" doc:"Optional floating local clock time (HH:MM) override for date-only reminders (on_day, day_before). When omitted, uses the Workspace tasks_date_reminder_time preference."`
}

// TaskReminderInput sets or clears (kind="none") a task's reminder on create or update.
type TaskReminderInput struct {
	Kind          string  `json:"kind" enum:"none,at_time,minutes_before,days_before,on_day,day_before" doc:"Reminder trigger mode (none, at_time, minutes_before, days_before for timed tasks; none, on_day, day_before for date-only tasks)."`
	OffsetMinutes *int    `json:"offset_minutes,omitempty" minimum:"0" maximum:"10080" doc:"Minutes before due time for minutes_before (e.g. 5, 15, 30, 60) or days_before (default 1440)."`
	Time          *string `json:"time,omitempty" maxLength:"5" doc:"Optional floating local clock time (HH:MM) override for date-only reminders (on_day, day_before)."`
}

// ReminderDefaults supplies a Workspace's Settings -> Tasks reminder defaults.
type ReminderDefaults struct {
	TimedReminder    string // "none", "at_time", "5m", "15m", "30m", "60m", "1d"
	DateReminder     string // "none", "on_day", "day_before"
	DateReminderTime string // "HH:MM", default "09:00"
}

// ReminderWindow bounds due-reminder evaluation in (From, Through] for Zone.
type ReminderWindow struct {
	From             time.Time
	Through          time.Time
	Zone             *time.Location
	DateReminderTime string
}

// TaskReminderItem is a due task reminder returned by GET /api/v1/tasks/reminders.
type TaskReminderItem struct {
	TaskID      string    `json:"task_id" doc:"Task identifier (tsk_...)."`
	Ref         string    `json:"ref" doc:"Permanent human-readable task reference (e.g. T-12)."`
	Title       string    `json:"title" doc:"Task title."`
	ParentID    *string   `json:"parent_id,omitempty" doc:"Parent task ID when this reminder is for a Subtask."`
	ParentTitle *string   `json:"parent_title,omitempty" doc:"Parent task title when this reminder is for a Subtask."`
	DueDate     string    `json:"due_date" doc:"Task due date (YYYY-MM-DD)."`
	DueTime     *string   `json:"due_time,omitempty" doc:"Optional task floating local clock time (HH:MM)."`
	DueAt       time.Time `json:"due_at" doc:"UTC instant when this reminder becomes due."`
	URL         string    `json:"url" doc:"App-relative URL opening this task (e.g. /tasks/T-12)."`
}

// WorkspaceDueReminder pairs a due TaskReminderItem with the row's current
// version so Web Push polling can guard against concurrent task mutations.
type WorkspaceDueReminder struct {
	TaskReminderItem
	TaskVersion int64
}

// NormalizeReminder validates and canonicalizes a TaskReminderInput into the
// three SQLite columns stored on tasks.
func NormalizeReminder(in TaskReminderInput, hasDueDate, hasDueTime bool) (string, sql.NullInt64, sql.NullString, error) {
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if kind == "" || kind == ReminderKindNone {
		return ReminderKindNone, sql.NullInt64{}, sql.NullString{}, nil
	}
	if !hasDueDate {
		return "", sql.NullInt64{}, sql.NullString{}, fmt.Errorf("%w: reminder requires due_date", ErrValidation)
	}

	switch kind {
	case ReminderKindAtTime, ReminderKindMinutesBefore, ReminderKindDaysBefore:
		if !hasDueTime {
			return "", sql.NullInt64{}, sql.NullString{}, fmt.Errorf("%w: timed reminder requires due_time", ErrValidation)
		}
		if in.Time != nil && strings.TrimSpace(*in.Time) != "" {
			return "", sql.NullInt64{}, sql.NullString{}, fmt.Errorf("%w: reminder time is only supported for date-only reminders", ErrValidation)
		}
		switch kind {
		case ReminderKindAtTime:
			if in.OffsetMinutes != nil && *in.OffsetMinutes != 0 {
				return "", sql.NullInt64{}, sql.NullString{}, fmt.Errorf("%w: at_time reminder does not take offset_minutes", ErrValidation)
			}
			return ReminderKindAtTime, sql.NullInt64{}, sql.NullString{}, nil
		case ReminderKindMinutesBefore:
			if in.OffsetMinutes == nil || *in.OffsetMinutes <= 0 || *in.OffsetMinutes > maxReminderOffsetMins {
				return "", sql.NullInt64{}, sql.NullString{}, fmt.Errorf("%w: minutes_before requires offset_minutes between 1 and %d", ErrValidation, maxReminderOffsetMins)
			}
			return ReminderKindMinutesBefore, sql.NullInt64{Int64: int64(*in.OffsetMinutes), Valid: true}, sql.NullString{}, nil
		case ReminderKindDaysBefore:
			mins := dayInMinutes
			if in.OffsetMinutes != nil && *in.OffsetMinutes != 0 {
				mins = *in.OffsetMinutes
			}
			if mins <= 0 || mins > maxReminderOffsetMins || mins%dayInMinutes != 0 {
				return "", sql.NullInt64{}, sql.NullString{}, fmt.Errorf("%w: days_before offset_minutes must be a positive multiple of %d (up to %d)", ErrValidation, dayInMinutes, maxReminderOffsetMins)
			}
			return ReminderKindDaysBefore, sql.NullInt64{Int64: int64(mins), Valid: true}, sql.NullString{}, nil
		}

	case ReminderKindOnDay, ReminderKindDayBefore:
		if hasDueTime {
			return "", sql.NullInt64{}, sql.NullString{}, fmt.Errorf("%w: date-only reminder cannot be used with due_time", ErrValidation)
		}
		if in.OffsetMinutes != nil && *in.OffsetMinutes != 0 {
			return "", sql.NullInt64{}, sql.NullString{}, fmt.Errorf("%w: offset_minutes is only supported for timed reminders", ErrValidation)
		}
		var reminderTime sql.NullString
		if in.Time != nil && strings.TrimSpace(*in.Time) != "" {
			tm, err := validateTime(*in.Time)
			if err != nil {
				return "", sql.NullInt64{}, sql.NullString{}, err
			}
			reminderTime = sql.NullString{String: tm, Valid: true}
		}
		return kind, sql.NullInt64{}, reminderTime, nil
	}

	return "", sql.NullInt64{}, sql.NullString{}, fmt.Errorf("%w: invalid reminder kind %q", ErrValidation, in.Kind)
}

// DefaultReminderColumns resolves the Workspace's Settings -> Tasks default
// reminder for a task with the given due_date / due_time presence.
func DefaultReminderColumns(defaults ReminderDefaults, hasDueDate, hasDueTime bool) (string, sql.NullInt64, sql.NullString) {
	if !hasDueDate {
		return ReminderKindNone, sql.NullInt64{}, sql.NullString{}
	}
	if hasDueTime {
		pref := strings.ToLower(strings.TrimSpace(defaults.TimedReminder))
		if pref == "" {
			pref = DefaultTimedReminder
		}
		switch pref {
		case "none":
			return ReminderKindNone, sql.NullInt64{}, sql.NullString{}
		case "at_time":
			return ReminderKindAtTime, sql.NullInt64{}, sql.NullString{}
		case "5m":
			return ReminderKindMinutesBefore, sql.NullInt64{Int64: 5, Valid: true}, sql.NullString{}
		case "15m":
			return ReminderKindMinutesBefore, sql.NullInt64{Int64: 15, Valid: true}, sql.NullString{}
		case "30m":
			return ReminderKindMinutesBefore, sql.NullInt64{Int64: 30, Valid: true}, sql.NullString{}
		case "60m":
			return ReminderKindMinutesBefore, sql.NullInt64{Int64: 60, Valid: true}, sql.NullString{}
		case "1d":
			return ReminderKindDaysBefore, sql.NullInt64{Int64: dayInMinutes, Valid: true}, sql.NullString{}
		default:
			return ReminderKindAtTime, sql.NullInt64{}, sql.NullString{}
		}
	}
	pref := strings.ToLower(strings.TrimSpace(defaults.DateReminder))
	switch pref {
	case ReminderKindOnDay:
		return ReminderKindOnDay, sql.NullInt64{}, sql.NullString{}
	case ReminderKindDayBefore:
		return ReminderKindDayBefore, sql.NullInt64{}, sql.NullString{}
	default:
		return ReminderKindNone, sql.NullInt64{}, sql.NullString{}
	}
}

func reminderFromRow(row sqlcgen.Task) *TaskReminder {
	if row.ReminderKind == "" || row.ReminderKind == ReminderKindNone {
		return nil
	}
	out := &TaskReminder{
		Kind: row.ReminderKind,
	}
	if row.ReminderOffsetMinutes.Valid && row.ReminderOffsetMinutes.Int64 > 0 {
		v := int(row.ReminderOffsetMinutes.Int64)
		out.OffsetMinutes = &v
	}
	if row.ReminderTime.Valid && row.ReminderTime.String != "" {
		v := row.ReminderTime.String
		out.Time = &v
	}
	return out
}

func resolveReminderOnScheduleChange(
	defaults ReminderDefaults,
	oldDueDate, oldDueTime sql.NullString,
	oldKind string,
	oldOffset sql.NullInt64,
	oldTime sql.NullString,
	newDueDate, newDueTime sql.NullString,
	explicit *TaskReminderInput,
) (string, sql.NullInt64, sql.NullString, error) {
	if explicit != nil {
		return NormalizeReminder(*explicit, newDueDate.Valid, newDueTime.Valid)
	}
	if !newDueDate.Valid {
		return ReminderKindNone, sql.NullInt64{}, sql.NullString{}, nil
	}
	if !oldDueDate.Valid || oldDueTime.Valid != newDueTime.Valid {
		kind, off, tm := DefaultReminderColumns(defaults, true, newDueTime.Valid)
		return kind, off, tm, nil
	}
	return oldKind, oldOffset, oldTime, nil
}

// EvaluateTaskReminderDueAt computes the UTC instant a task's reminder fires in
// loc, using defaultDateReminderTime (falling back to 09:00) for date-only
// reminders without a per-task reminder_time override.
func EvaluateTaskReminderDueAt(row sqlcgen.Task, loc *time.Location, defaultDateReminderTime string) (time.Time, bool) {
	if !row.DueDate.Valid || strings.TrimSpace(row.DueDate.String) == "" {
		return time.Time{}, false
	}
	if row.ReminderKind == "" || row.ReminderKind == ReminderKindNone {
		return time.Time{}, false
	}
	if loc == nil {
		loc = time.UTC
	}

	dueDate := strings.TrimSpace(row.DueDate.String)
	switch row.ReminderKind {
	case ReminderKindAtTime:
		if !row.DueTime.Valid || strings.TrimSpace(row.DueTime.String) == "" {
			return time.Time{}, false
		}
		at, err := EvaluateFloatingClockTime(dueDate, row.DueTime.String, loc)
		if err != nil {
			return time.Time{}, false
		}
		return at.UTC(), true

	case ReminderKindMinutesBefore:
		if !row.DueTime.Valid || strings.TrimSpace(row.DueTime.String) == "" {
			return time.Time{}, false
		}
		if !row.ReminderOffsetMinutes.Valid || row.ReminderOffsetMinutes.Int64 <= 0 {
			return time.Time{}, false
		}
		at, err := EvaluateFloatingClockTime(dueDate, row.DueTime.String, loc)
		if err != nil {
			return time.Time{}, false
		}
		return at.Add(-time.Duration(row.ReminderOffsetMinutes.Int64) * time.Minute).UTC(), true

	case ReminderKindDaysBefore:
		if !row.DueTime.Valid || strings.TrimSpace(row.DueTime.String) == "" {
			return time.Time{}, false
		}
		parsedDate, err := time.Parse("2006-01-02", dueDate)
		if err != nil {
			return time.Time{}, false
		}
		days := 1
		if row.ReminderOffsetMinutes.Valid && row.ReminderOffsetMinutes.Int64 > 0 {
			days = int(row.ReminderOffsetMinutes.Int64 / dayInMinutes)
			if days < 1 {
				days = 1
			}
		}
		targetDate := parsedDate.AddDate(0, 0, -days).Format("2006-01-02")
		at, err := EvaluateFloatingClockTime(targetDate, row.DueTime.String, loc)
		if err != nil {
			return time.Time{}, false
		}
		return at.UTC(), true

	case ReminderKindOnDay, ReminderKindDayBefore:
		clockTime := strings.TrimSpace(row.ReminderTime.String)
		if !row.ReminderTime.Valid || clockTime == "" {
			clockTime = strings.TrimSpace(defaultDateReminderTime)
		}
		if clockTime == "" {
			clockTime = DefaultDateReminderTime
		}
		targetDate := dueDate
		if row.ReminderKind == ReminderKindDayBefore {
			parsedDate, err := time.Parse("2006-01-02", dueDate)
			if err != nil {
				return time.Time{}, false
			}
			targetDate = parsedDate.AddDate(0, 0, -1).Format("2006-01-02")
		}
		at, err := EvaluateFloatingClockTime(targetDate, clockTime, loc)
		if err != nil {
			return time.Time{}, false
		}
		return at.UTC(), true

	default:
		return time.Time{}, false
	}
}

// ListWorkspaceDueReminders returns all open (and returned recurring) task
// reminders due in (window.From, window.Through] for workspaceID, ordered
// deterministically by (DueAt ASC, TaskID ASC).
func ListWorkspaceDueReminders(ctx context.Context, q *sqlcgen.Queries, workspaceID string, window ReminderWindow) ([]WorkspaceDueReminder, error) {
	if window.Zone == nil {
		window.Zone = time.UTC
	}
	if !window.From.Before(window.Through) {
		return nil, nil
	}

	earliest := window.From.In(window.Zone).AddDate(0, 0, -reminderQueryDatePad).Format("2006-01-02")
	latest := window.Through.In(window.Zone).AddDate(0, 0, maxReminderLeadDays+reminderQueryDatePad).Format("2006-01-02")
	today := window.Through.In(window.Zone).Format("2006-01-02")

	rows, err := q.ListTaskReminderCandidates(ctx, sqlcgen.ListTaskReminderCandidatesParams{
		WorkspaceID:     workspaceID,
		EarliestDueDate: sql.NullString{String: earliest, Valid: true},
		LatestDueDate:   sql.NullString{String: latest, Valid: true},
		Today:           sql.NullString{String: today, Valid: true},
	})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}

	defaultClock := strings.TrimSpace(window.DateReminderTime)
	if defaultClock == "" {
		defaultClock = DefaultDateReminderTime
	}

	out := make([]WorkspaceDueReminder, 0, len(rows))
	parentTitles := make(map[string]string)
	for _, row := range rows {
		dueAt, ok := EvaluateTaskReminderDueAt(row, window.Zone, defaultClock)
		if !ok {
			continue
		}
		if !dueAt.After(window.From) || dueAt.After(window.Through) {
			continue
		}
		ref := FormatRef(row.TaskNumber)
		item := TaskReminderItem{
			TaskID:   row.ID,
			Ref:      ref,
			Title:    row.Title,
			ParentID: nullStringPtr(row.ParentID),
			DueDate:  row.DueDate.String,
			DueTime:  nullStringPtr(row.DueTime),
			DueAt:    dueAt,
			URL:      "/tasks/" + ref,
		}
		if row.ParentID.Valid && row.ParentID.String != "" {
			pid := row.ParentID.String
			if title, cached := parentTitles[pid]; cached {
				if title != "" {
					t := title
					item.ParentTitle = &t
				}
			} else if parentRow, pErr := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
				WorkspaceID: workspaceID,
				ID:          pid,
			}); pErr == nil {
				parentTitles[pid] = parentRow.Title
				t := parentRow.Title
				item.ParentTitle = &t
			} else {
				parentTitles[pid] = ""
			}
		}
		out = append(out, WorkspaceDueReminder{
			TaskReminderItem: item,
			TaskVersion:      row.Version,
		})
	}

	slices.SortFunc(out, func(a, b WorkspaceDueReminder) int {
		if c := a.DueAt.Compare(b.DueAt); c != 0 {
			return c
		}
		return cmp.Compare(a.TaskID, b.TaskID)
	})
	return out, nil
}

// ListReminders serves GET /api/v1/tasks/reminders with strict window
// validation, timezone resolution (calendar_timezone pref -> query timezone ->
// UTC), and opaque cursor pagination.
func (s *Service) ListReminders(ctx context.Context, workspaceID string, from, through time.Time, queryTZ, after string, limit int) (pagination.Page[TaskReminderItem], error) {
	if !from.Before(through) || through.Sub(from) > maxReminderWindowLength || from.Year() < 2 || through.Year() > 9998 {
		return pagination.Page[TaskReminderItem]{}, fmt.Errorf("%w: supply a nonempty reminder window of at most 48 hours", ErrValidation)
	}
	trimmedQueryTZ := strings.TrimSpace(queryTZ)
	if trimmedQueryTZ != "" {
		if trimmedQueryTZ == "Local" {
			return pagination.Page[TaskReminderItem]{}, fmt.Errorf("%w: invalid timezone %q", ErrValidation, queryTZ)
		}
		if _, err := time.LoadLocation(trimmedQueryTZ); err != nil {
			return pagination.Page[TaskReminderItem]{}, fmt.Errorf("%w: invalid timezone %q", ErrValidation, queryTZ)
		}
	}

	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Page[TaskReminderItem]{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}
	var cursor pagination.Cursor
	if strings.TrimSpace(after) != "" {
		cursor, err = pagination.DecodeCursor(after)
		if err == nil {
			_, err = id.Parse(id.PrefixTask, cursor.ID)
		}
		if err != nil {
			return pagination.Page[TaskReminderItem]{}, ErrInvalidCursor
		}
	}

	_, loc := s.resolveToday(ctx, workspaceID, trimmedQueryTZ)
	defaults := s.resolveReminderDefaults(ctx, workspaceID)

	var page pagination.Page[TaskReminderItem]
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		due, err := ListWorkspaceDueReminders(ctx, q, workspaceID, ReminderWindow{
			From:             from.UTC(),
			Through:          through.UTC(),
			Zone:             loc,
			DateReminderTime: defaults.DateReminderTime,
		})
		if err != nil {
			return err
		}

		items := make([]TaskReminderItem, 0, len(due))
		for _, d := range due {
			if cursor.ID != "" {
				ts := db.FormatTime(d.DueAt)
				if ts < cursor.Timestamp || (ts == cursor.Timestamp && d.TaskID <= cursor.ID) {
					continue
				}
			}
			items = append(items, d.TaskReminderItem)
		}
		if len(items) > normLimit+1 {
			items = items[:normLimit+1]
		}
		page, err = pagination.BuildPage(items, normLimit, func(item TaskReminderItem) pagination.Cursor {
			return pagination.Cursor{
				Timestamp: db.FormatTime(item.DueAt),
				ID:        item.TaskID,
			}
		})
		return err
	})
	return page, err
}

func (s *Service) resolveReminderDefaults(ctx context.Context, workspaceID string) ReminderDefaults {
	defaults := ReminderDefaults{
		TimedReminder:    DefaultTimedReminder,
		DateReminder:     DefaultDateReminder,
		DateReminderTime: DefaultDateReminderTime,
	}
	if s.reminderDefaults == nil {
		return defaults
	}
	loaded, err := s.reminderDefaults(ctx, workspaceID)
	if err != nil {
		return defaults
	}
	if strings.TrimSpace(loaded.TimedReminder) != "" {
		defaults.TimedReminder = strings.TrimSpace(loaded.TimedReminder)
	}
	if strings.TrimSpace(loaded.DateReminder) != "" {
		defaults.DateReminder = strings.TrimSpace(loaded.DateReminder)
	}
	if strings.TrimSpace(loaded.DateReminderTime) != "" {
		defaults.DateReminderTime = strings.TrimSpace(loaded.DateReminderTime)
	}
	return defaults
}

func (s *Service) clearTaskReminderPushesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, taskIDs ...string) error {
	if !s.reminderPushesEnabled || len(taskIDs) == 0 {
		return nil
	}
	for _, taskID := range taskIDs {
		if taskID == "" {
			continue
		}
		if _, err := q.DeleteTaskReminderPushesByTask(ctx, sqlcgen.DeleteTaskReminderPushesByTaskParams{
			WorkspaceID: workspaceID,
			TaskID:      taskID,
		}); err != nil {
			return fmt.Errorf("tasks: clear reminder pushes for %s: %w", taskID, err)
		}
	}
	return nil
}
