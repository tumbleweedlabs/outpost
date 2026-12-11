package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	FollowKindNone     = "none"
	FollowKindEvent    = "event"
	FollowKindBirthday = "birthday"

	maxFollowShowDaysBefore    = 365
	eventExpandChunkDays       = 90
	eventExpandMaxForwardYears = 10
	eventExpandMaxBackYears    = 5
)

// TaskFollow describes the Calendar event or Contact birthday schedule that a
// Task follows one-way.
type TaskFollow struct {
	Kind           string  `json:"kind" enum:"event,birthday" doc:"Schedule source this Task follows one-way (event or birthday)."`
	EventID        *string `json:"event_id,omitempty" doc:"Followed Calendar event ID (evt_...) when kind is event."`
	EventUID       *string `json:"event_uid,omitempty" doc:"Followed Calendar event UID when kind is event."`
	ContactID      *string `json:"contact_id,omitempty" doc:"Followed Contact ID (cnt_...) when kind is birthday."`
	TargetTitle    *string `json:"target_title,omitempty" doc:"Current display title of the followed Calendar event (or Contact birthday)."`
	ShowDaysBefore *int    `json:"show_days_before,omitempty" minimum:"0" maximum:"365" doc:"Optional lead time in days before the event or birthday to show the Task on the Board (e.g. 1, 3, 7, 14)."`
	Repeating      bool    `json:"repeating,omitempty" doc:"True when the followed event or birthday repeats on a schedule."`
}

// TaskFollowInput configures or clears (kind="none") one-way event or birthday
// following on CreateTask or UpdateTask.
type TaskFollowInput struct {
	Kind           string  `json:"kind" enum:"none,event,birthday" doc:"Follow mode: event, birthday, or none to stop following."`
	EventID        *string `json:"event_id,omitempty" maxLength:"64" doc:"Calendar event ID (evt_...) to follow when kind is event."`
	ContactID      *string `json:"contact_id,omitempty" maxLength:"64" doc:"Contact ID (cnt_...) to follow when kind is birthday."`
	ShowDaysBefore *int    `json:"show_days_before,omitempty" minimum:"0" maximum:"365" doc:"Optional lead time in days before the event or birthday to show the Task on the Board (0..365)."`
}

type eventOccurrenceDateTime struct {
	DueDate string
	DueTime string
}

type resolvedEventFollow struct {
	Event          sqlcgen.GetFollowCalendarEventByIDRow
	ShowDaysBefore sql.NullInt64
	DueDate        sql.NullString
	DueTime        sql.NullString
	StartDate      sql.NullString
	FollowTimezone string
}

func (s *Service) resolveFollowTodayAndLoc(ctx context.Context, workspaceID, taskFollowTZ, requestTZ string) (string, *time.Location, string) {
	fallbackTZ := strings.TrimSpace(requestTZ)
	if fallbackTZ == "" {
		fallbackTZ = strings.TrimSpace(taskFollowTZ)
	}
	today, loc := s.resolveToday(ctx, workspaceID, fallbackTZ)
	storedTZ := ""
	if loc != nil {
		name := loc.String()
		if name != "" && name != "Local" {
			storedTZ = name
		}
	}
	return today, loc, storedTZ
}

func followFromRow(row sqlcgen.Task) *TaskFollow {
	kind := strings.TrimSpace(row.FollowKind)
	if kind == "" {
		return nil
	}
	f := &TaskFollow{
		Kind:      kind,
		EventID:   nullStringPtr(row.FollowEventID),
		EventUID:  nullStringPtr(row.FollowEventUid),
		ContactID: nullStringPtr(row.FollowContactID),
		Repeating: kind == FollowKindBirthday,
	}
	if row.FollowShowDaysBefore.Valid {
		v := int(row.FollowShowDaysBefore.Int64)
		f.ShowDaysBefore = &v
	}
	return f
}

func validateFollowShowDaysBefore(ptr *int) (sql.NullInt64, error) {
	if ptr == nil {
		return sql.NullInt64{}, nil
	}
	if *ptr < 0 || *ptr > maxFollowShowDaysBefore {
		return sql.NullInt64{}, fmt.Errorf("%w: show_days_before must be between 0 and %d", ErrValidation, maxFollowShowDaysBefore)
	}
	return sql.NullInt64{Int64: int64(*ptr), Valid: true}, nil
}

func nullStrIfNonEmpty(s string) sql.NullString {
	if strings.TrimSpace(s) == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}

func locationIANAName(loc *time.Location) string {
	if loc == nil {
		return "UTC"
	}
	name := loc.String()
	if name == "" || name == "Local" {
		return "UTC"
	}
	return name
}

func projectCalendarOccurrence(occ calendar.Occurrence, loc *time.Location) (eventOccurrenceDateTime, bool) {
	if loc == nil {
		loc = time.UTC
	}
	start := strings.TrimSpace(occ.Start)
	if len(start) == 10 {
		if _, err := time.Parse(time.DateOnly, start); err == nil {
			return eventOccurrenceDateTime{DueDate: start}, true
		}
		return eventOccurrenceDateTime{}, false
	}
	if instant, err := time.Parse(time.RFC3339, start); err == nil {
		local := instant.In(loc)
		return eventOccurrenceDateTime{
			DueDate: local.Format(time.DateOnly),
			DueTime: local.Format("15:04"),
		}, true
	}
	if wall, err := time.Parse("2006-01-02T15:04:05", start); err == nil {
		return eventOccurrenceDateTime{
			DueDate: wall.Format(time.DateOnly),
			DueTime: wall.Format("15:04"),
		}, true
	}
	return eventOccurrenceDateTime{}, false
}

func projectRawStart(rawStart string, loc *time.Location) (eventOccurrenceDateTime, bool) {
	return projectCalendarOccurrence(calendar.Occurrence{Start: rawStart}, loc)
}

func compareEventOccurrence(a, b eventOccurrenceDateTime) int {
	if a.DueDate != b.DueDate {
		if a.DueDate < b.DueDate {
			return -1
		}
		return 1
	}
	if a.DueTime != b.DueTime {
		if a.DueTime < b.DueTime {
			return -1
		}
		return 1
	}
	return 0
}

// singleEventOccurrence expands a non-recurring Calendar event via
// calendar.ExpandOccurrences so VTIMEZONE, DST, and STATUS:CANCELLED follow
// Calendar's exact rules.
func singleEventOccurrence(ctx context.Context, rawICal string, loc *time.Location) (eventOccurrenceDateTime, bool, error) {
	payload, err := calendar.Inspect(rawICal)
	if err != nil {
		return eventOccurrenceDateTime{}, false, err
	}
	base, ok := projectRawStart(payload.Start, loc)
	if !ok {
		return eventOccurrenceDateTime{}, false, nil
	}
	day, err := time.Parse(time.DateOnly, base.DueDate)
	if err != nil {
		return eventOccurrenceDateTime{}, false, nil
	}
	window, err := calendar.NewOccurrenceWindow(
		day.AddDate(0, 0, -2).Format(time.DateOnly),
		day.AddDate(0, 0, 3).Format(time.DateOnly),
		locationIANAName(loc),
	)
	if err != nil {
		return base, true, nil
	}
	exp, err := calendar.ExpandOccurrences(ctx, rawICal, window)
	if err != nil {
		if ctx.Err() != nil {
			return eventOccurrenceDateTime{}, false, ctx.Err()
		}
		return eventOccurrenceDateTime{}, false, nil
	}
	if len(exp.Occurrences) == 0 {
		return eventOccurrenceDateTime{}, false, nil
	}
	projected, ok := projectCalendarOccurrence(exp.Occurrences[0], loc)
	return projected, ok, nil
}

// nextEventOccurrence finds the chronologically earliest uncancelled occurrence
// of rawICal in loc whose civil date is >= minDate (when inclusive) or > minDate
// (when !inclusive), reusing calendar.ExpandOccurrences so RRULE, EXDATE,
// RDATE, RECURRENCE-ID overrides, and RANGE=THISANDFUTURE all match Calendar.
func nextEventOccurrence(
	ctx context.Context,
	rawICal string,
	recurring bool,
	minDate string,
	inclusive bool,
	loc *time.Location,
) (eventOccurrenceDateTime, bool, error) {
	if !recurring {
		if !inclusive {
			return eventOccurrenceDateTime{}, false, nil
		}
		return singleEventOccurrence(ctx, rawICal, loc)
	}
	parsedMin, err := parseCivilDate(minDate)
	if err != nil {
		return eventOccurrenceDateTime{}, false, err
	}
	tzName := locationIANAName(loc)
	limit := parsedMin.AddDate(eventExpandMaxForwardYears, 0, 0)
	cursor := parsedMin
	if inclusive {
		cursor = parsedMin.AddDate(0, 0, -1)
	}

	for cursor.Before(limit) {
		if err := ctx.Err(); err != nil {
			return eventOccurrenceDateTime{}, false, err
		}
		chunkEnd := cursor.AddDate(0, 0, eventExpandChunkDays)
		if chunkEnd.After(limit) {
			chunkEnd = limit
		}
		if !cursor.Before(chunkEnd) {
			break
		}
		window, err := calendar.NewOccurrenceWindow(
			cursor.Format(time.DateOnly),
			chunkEnd.Format(time.DateOnly),
			tzName,
		)
		if err != nil {
			return eventOccurrenceDateTime{}, false, err
		}
		exp, err := calendar.ExpandOccurrences(ctx, rawICal, window)
		if err != nil {
			if ctx.Err() != nil {
				return eventOccurrenceDateTime{}, false, ctx.Err()
			}
			return eventOccurrenceDateTime{}, false, nil
		}
		var best eventOccurrenceDateTime
		found := false
		for _, occ := range exp.Occurrences {
			proj, ok := projectCalendarOccurrence(occ, loc)
			if !ok {
				continue
			}
			if inclusive {
				if proj.DueDate < minDate {
					continue
				}
			} else {
				if proj.DueDate <= minDate {
					continue
				}
			}
			if !found || compareEventOccurrence(proj, best) < 0 {
				best = proj
				found = true
			}
		}
		if found {
			return best, true, nil
		}
		cursor = chunkEnd
	}
	return eventOccurrenceDateTime{}, false, nil
}

// initialEventOccurrence computes the initial due date/time for a task newly
// attached to follow an event. For repeating events it picks the next
// occurrence on or after today, falling back to the latest past occurrence when
// a bounded series has already ended.
func initialEventOccurrence(
	ctx context.Context,
	rawICal string,
	recurring bool,
	today string,
	loc *time.Location,
) (eventOccurrenceDateTime, bool, error) {
	occ, found, err := nextEventOccurrence(ctx, rawICal, recurring, today, true, loc)
	if err != nil || found {
		return occ, found, err
	}
	if !recurring {
		return eventOccurrenceDateTime{}, false, nil
	}
	parsedToday, err := parseCivilDate(today)
	if err != nil {
		return eventOccurrenceDateTime{}, false, err
	}
	tzName := locationIANAName(loc)
	floor := parsedToday.AddDate(-eventExpandMaxBackYears, 0, 0)
	cursor := parsedToday.AddDate(0, 0, 1)
	for cursor.After(floor) {
		if err := ctx.Err(); err != nil {
			return eventOccurrenceDateTime{}, false, err
		}
		chunkStart := cursor.AddDate(0, 0, -eventExpandChunkDays)
		if chunkStart.Before(floor) {
			chunkStart = floor
		}
		if !chunkStart.Before(cursor) {
			break
		}
		window, err := calendar.NewOccurrenceWindow(
			chunkStart.Format(time.DateOnly),
			cursor.Format(time.DateOnly),
			tzName,
		)
		if err != nil {
			break
		}
		exp, err := calendar.ExpandOccurrences(ctx, rawICal, window)
		if err != nil {
			if ctx.Err() != nil {
				return eventOccurrenceDateTime{}, false, ctx.Err()
			}
			break
		}
		var latest eventOccurrenceDateTime
		have := false
		for _, item := range exp.Occurrences {
			proj, ok := projectCalendarOccurrence(item, loc)
			if !ok || proj.DueDate > today {
				continue
			}
			if !have || compareEventOccurrence(proj, latest) > 0 {
				latest = proj
				have = true
			}
		}
		if have {
			return latest, true, nil
		}
		cursor = chunkStart
	}
	payload, err := calendar.Inspect(rawICal)
	if err != nil {
		return eventOccurrenceDateTime{}, false, nil
	}
	proj, ok := projectRawStart(payload.Start, loc)
	return proj, ok, nil
}

func computeFollowStartDate(dueDate string, showDaysBefore sql.NullInt64) sql.NullString {
	if !showDaysBefore.Valid || showDaysBefore.Int64 <= 0 || strings.TrimSpace(dueDate) == "" {
		return sql.NullString{}
	}
	d, err := parseCivilDate(dueDate)
	if err != nil {
		return sql.NullString{}
	}
	return sql.NullString{String: formatCivilDate(d.AddDate(0, 0, -int(showDaysBefore.Int64))), Valid: true}
}

func computeFollowReturnDate(nextDueDate, completedDate string, showDaysBefore sql.NullInt64, weekStartPref string) (string, error) {
	nextDue, err := parseCivilDate(nextDueDate)
	if err != nil {
		return "", err
	}
	completed, err := parseCivilDate(completedDate)
	if err != nil {
		return "", err
	}
	nextDayFloor := completed.AddDate(0, 0, 1)
	var candidate time.Time
	if showDaysBefore.Valid {
		candidate = nextDue.AddDate(0, 0, -int(showDaysBefore.Int64))
	} else {
		candidate = startOfWeekCivil(nextDue, parseWeekStart(weekStartPref))
	}
	if candidate.Before(nextDayFloor) {
		candidate = nextDayFloor
	}
	return formatCivilDate(candidate), nil
}

// resolveEventFollowInputTx validates a TaskFollowInput targeting an event
// within workspaceID (returning ErrNotFound for missing or foreign-Workspace
// events) and computes the initial due/start schedule from the event.
func (s *Service) resolveEventFollowInputTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	in TaskFollowInput,
	today string,
	loc *time.Location,
) (*resolvedEventFollow, error) {
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	switch kind {
	case "", FollowKindNone:
		return nil, nil
	case FollowKindEvent:
	default:
		return nil, fmt.Errorf("%w: unsupported follow kind %q", ErrValidation, in.Kind)
	}

	if in.EventID == nil || strings.TrimSpace(*in.EventID) == "" {
		return nil, fmt.Errorf("%w: follow.event_id is required when follow.kind is event", ErrValidation)
	}
	eventID := strings.TrimSpace(*in.EventID)

	showDays, err := validateFollowShowDaysBefore(in.ShowDaysBefore)
	if err != nil {
		return nil, err
	}

	evt, err := q.GetFollowCalendarEventByID(ctx, sqlcgen.GetFollowCalendarEventByIDParams{
		WorkspaceID: workspaceID,
		ID:          eventID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("tasks: load followed event: %w", err)
	}

	occ, found, err := initialEventOccurrence(ctx, evt.Ical, evt.Recurring, today, loc)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, fmt.Errorf("%w: followed event has no schedulable occurrence", ErrValidation)
	}

	dueDate := sql.NullString{String: occ.DueDate, Valid: true}
	dueTime := nullStrIfNonEmpty(occ.DueTime)
	startDate := computeFollowStartDate(occ.DueDate, showDays)

	return &resolvedEventFollow{
		Event:          evt,
		ShowDaysBefore: showDays,
		DueDate:        dueDate,
		DueTime:        dueTime,
		StartDate:      startDate,
		FollowTimezone: locationIANAName(loc),
	}, nil
}

func (s *Service) loadFollowedEventTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.Task) (sqlcgen.GetFollowCalendarEventByIDRow, bool, error) {
	if row.FollowEventID.Valid && strings.TrimSpace(row.FollowEventID.String) != "" {
		evt, err := q.GetFollowCalendarEventByID(ctx, sqlcgen.GetFollowCalendarEventByIDParams{
			WorkspaceID: workspaceID,
			ID:          row.FollowEventID.String,
		})
		if err == nil {
			return evt, true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.GetFollowCalendarEventByIDRow{}, false, err
		}
	}
	if row.FollowEventUid.Valid && strings.TrimSpace(row.FollowEventUid.String) != "" {
		candidates, err := q.FindFollowCalendarEventsByUID(ctx, sqlcgen.FindFollowCalendarEventsByUIDParams{
			WorkspaceID: workspaceID,
			Uid:         row.FollowEventUid.String,
		})
		if err != nil {
			return sqlcgen.GetFollowCalendarEventByIDRow{}, false, err
		}
		if len(candidates) > 0 {
			c := candidates[0]
			return sqlcgen.GetFollowCalendarEventByIDRow{
				ID:               c.ID,
				WorkspaceID:      c.WorkspaceID,
				CalendarID:       c.CalendarID,
				Uid:              c.Uid,
				Ical:             c.Ical,
				Summary:          c.Summary,
				StartsAt:         c.StartsAt,
				EndsAt:           c.EndsAt,
				Recurring:        c.Recurring,
				Version:          c.Version,
				CalendarReadOnly: c.CalendarReadOnly,
				IsSubscription:   c.IsSubscription,
			}, true, nil
		}
	}
	return sqlcgen.GetFollowCalendarEventByIDRow{}, false, nil
}

// applyEventFollowCompletionTx records completion history and advances an
// event-following task to the followed repeating event's next occurrence (if
// any), computing return_date from follow_show_days_before or calendar_week_start.
func (s *Service) applyEventFollowCompletionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	row sqlcgen.Task,
	today string,
	loc *time.Location,
	nowStr string,
) (dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate sql.NullString, err error) {
	dueDate = row.DueDate
	dueTime = row.DueTime
	schedDueDate = row.ScheduledDueDate
	schedDueTime = row.ScheduledDueTime
	startDate = row.StartDate
	returnDate = sql.NullString{}

	if row.FollowKind != FollowKindEvent {
		return dueDate, dueTime, schedDueDate, schedDueTime, startDate, row.ReturnDate, nil
	}

	evt, found, err := s.loadFollowedEventTx(ctx, q, workspaceID, row)
	if err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, err
	}
	if !found || !evt.Recurring {
		return dueDate, dueTime, schedDueDate, schedDueTime, startDate, sql.NullString{}, nil
	}

	currentSched := row.ScheduledDueDate
	if !currentSched.Valid || strings.TrimSpace(currentSched.String) == "" {
		currentSched = row.DueDate
	}
	if !currentSched.Valid || strings.TrimSpace(currentSched.String) == "" {
		currentSched = sql.NullString{String: today, Valid: true}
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
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, fmt.Errorf("tasks: record event-follow completion history: %w", err)
	}

	nextOcc, hasNext, err := nextEventOccurrence(ctx, evt.Ical, true, minExclusive, false, loc)
	if err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, err
	}
	if !hasNext {
		// Repeating series ended after this occurrence: stay completed in Done.
		return dueDate, dueTime, schedDueDate, schedDueTime, sql.NullString{}, sql.NullString{}, nil
	}

	weekStart := s.resolveWeekStart(ctx, workspaceID)
	retStr, err := computeFollowReturnDate(nextOcc.DueDate, today, row.FollowShowDaysBefore, weekStart)
	if err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, err
	}

	nextDue := sql.NullString{String: nextOcc.DueDate, Valid: true}
	nextTime := nullStrIfNonEmpty(nextOcc.DueTime)
	return nextDue, nextTime, nextDue, nextTime, sql.NullString{}, sql.NullString{String: retStr, Valid: true}, nil
}

// CountFollowingTasksTx implements calendar.EventFollowHook and returns the
// number of active Tasks currently following row in workspaceID.
func (s *Service) CountFollowingTasksTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.CalendarEvent) (int64, error) {
	return q.CountActiveTasksFollowingEvent(ctx, sqlcgen.CountActiveTasksFollowingEventParams{
		WorkspaceID: workspaceID,
		EventID:     sql.NullString{String: row.ID, Valid: true},
		EventUid:    sql.NullString{String: row.Uid, Valid: row.Uid != ""},
	})
}

// OnCalendarEventUpsertTx implements calendar.EventFollowHook. It runs inside
// Calendar's canonical InsertEventTx / ReplaceEventTx write transaction for all
// six Calendar Origins (User, DAV, Import, Invitation, ProviderMirror, Subscription).
func (s *Service) OnCalendarEventUpsertTx(ctx context.Context, q *sqlcgen.Queries, _ calendar.Origin, row sqlcgen.CalendarEvent) error {
	return s.syncFollowingTasksToEventTx(ctx, q, row.WorkspaceID, row)
}

// OnCalendarEventSplitTx implements calendar.EventFollowHook for "this and
// following" edits that split a recurring series into pastRow (truncated
// original row) and futureRow (new event row with a fresh ID and UID). Any
// following task whose current or waiting occurrence is no longer covered by
// pastRow rebinds to futureRow and syncs to its updated schedule.
func (s *Service) OnCalendarEventSplitTx(ctx context.Context, q *sqlcgen.Queries, _ calendar.Origin, pastRow, futureRow sqlcgen.CalendarEvent) error {
	candidates, err := q.ListActiveTasksFollowingEventForUpsert(ctx, sqlcgen.ListActiveTasksFollowingEventForUpsertParams{
		WorkspaceID: pastRow.WorkspaceID,
		EventID:     sql.NullString{String: pastRow.ID, Valid: true},
		EventUid:    sql.NullString{String: pastRow.Uid, Valid: pastRow.Uid != ""},
	})
	if err != nil {
		return fmt.Errorf("tasks: list tasks following split event: %w", err)
	}
	if len(candidates) == 0 {
		return nil
	}

	weekStart := s.resolveWeekStart(ctx, pastRow.WorkspaceID)
	defaults := s.resolveReminderDefaults(ctx, pastRow.WorkspaceID)
	nowStr := db.FormatTime(s.clock.Now().UTC())

	for _, t := range candidates {
		if t.FollowKind == FollowKindEvent && t.FollowEventID.Valid && t.FollowEventID.String != "" && t.FollowEventID.String != pastRow.ID {
			if _, liveErr := q.GetFollowCalendarEventByID(ctx, sqlcgen.GetFollowCalendarEventByIDParams{
				WorkspaceID: pastRow.WorkspaceID,
				ID:          t.FollowEventID.String,
			}); liveErr == nil {
				continue
			} else if !errors.Is(liveErr, sql.ErrNoRows) {
				return liveErr
			}
		}

		today, loc, _ := s.resolveFollowTodayAndLoc(ctx, pastRow.WorkspaceID, t.FollowTimezone, "")
		_, coveredByPast, err := s.findEventOccurrenceForTaskTx(ctx, q, pastRow.WorkspaceID, t, pastRow, today, loc)
		if err != nil {
			return err
		}
		target := pastRow
		if !coveredByPast {
			target = futureRow
		}
		if err := s.syncSingleFollowingTaskToEventTx(ctx, q, pastRow.WorkspaceID, t, target, today, loc, weekStart, defaults, nowStr); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) syncFollowingTasksToEventTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.CalendarEvent) error {
	candidates, err := q.ListActiveTasksFollowingEventForUpsert(ctx, sqlcgen.ListActiveTasksFollowingEventForUpsertParams{
		WorkspaceID: workspaceID,
		EventID:     sql.NullString{String: row.ID, Valid: true},
		EventUid:    sql.NullString{String: row.Uid, Valid: row.Uid != ""},
	})
	if err != nil {
		return fmt.Errorf("tasks: list tasks following event on upsert: %w", err)
	}
	if len(candidates) == 0 {
		return nil
	}

	weekStart := s.resolveWeekStart(ctx, workspaceID)
	defaults := s.resolveReminderDefaults(ctx, workspaceID)
	nowStr := db.FormatTime(s.clock.Now().UTC())

	for _, t := range candidates {
		// Defensive guard: never heal an externally-deleted task if the user has
		// already configured a manual recurrence rule on it.
		if t.FollowEventDeleted != 0 && t.RecurrenceFreq.Valid && strings.TrimSpace(t.RecurrenceFreq.String) != "" {
			continue
		}
		// If this task actively follows a different, still-live copy of the same UID
		// (e.g. a second copy exists on a subscription calendar), leave it attached
		// to its current live event rather than hijacking it.
		if t.FollowKind == FollowKindEvent && t.FollowEventID.Valid && t.FollowEventID.String != "" && t.FollowEventID.String != row.ID {
			if _, liveErr := q.GetFollowCalendarEventByID(ctx, sqlcgen.GetFollowCalendarEventByIDParams{
				WorkspaceID: workspaceID,
				ID:          t.FollowEventID.String,
			}); liveErr == nil {
				continue
			} else if !errors.Is(liveErr, sql.ErrNoRows) {
				return liveErr
			}
		}

		today, loc, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, t.FollowTimezone, "")
		if err := s.syncSingleFollowingTaskToEventTx(ctx, q, workspaceID, t, row, today, loc, weekStart, defaults, nowStr); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) findEventOccurrenceForTaskTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	t sqlcgen.Task,
	evt sqlcgen.CalendarEvent,
	today string,
	loc *time.Location,
) (eventOccurrenceDateTime, bool, error) {
	restingInDone := t.CompletedAt.Valid && t.ReturnDate.Valid && !IsReturnedRecurring(t, today)
	openOrReturned := !t.CompletedAt.Valid || IsReturnedRecurring(t, today)

	var completedDay string
	if t.CompletedAt.Valid {
		completedDay = today
		if ts, pErr := time.Parse(time.RFC3339Nano, t.CompletedAt.String); pErr == nil {
			completedDay = ts.In(loc).Format(time.DateOnly)
		}
	}

	switch {
	case restingInDone:
		minExclusive := completedDay
		if hist, hErr := q.GetLatestTaskCompletionHistoryForTask(ctx, sqlcgen.GetLatestTaskCompletionHistoryForTaskParams{
			WorkspaceID: workspaceID,
			TaskID:      t.ID,
		}); hErr == nil {
			histSched := hist.ScheduledDueDate.String
			if strings.TrimSpace(histSched) == "" {
				histSched = hist.DueDate
			}
			if histSched > minExclusive {
				minExclusive = histSched
			}
		} else if !errors.Is(hErr, sql.ErrNoRows) {
			return eventOccurrenceDateTime{}, false, hErr
		}
		return nextEventOccurrence(ctx, evt.Ical, evt.Recurring, minExclusive, false, loc)

	case openOrReturned:
		if evt.Recurring {
			hist, hErr := q.GetLatestTaskCompletionHistoryForTask(ctx, sqlcgen.GetLatestTaskCompletionHistoryForTaskParams{
				WorkspaceID: workspaceID,
				TaskID:      t.ID,
			})
			if hErr == nil {
				histSched := hist.ScheduledDueDate.String
				if strings.TrimSpace(histSched) == "" {
					histSched = hist.DueDate
				}
				if histSched != "" {
					return nextEventOccurrence(ctx, evt.Ical, true, histSched, false, loc)
				}
			} else if !errors.Is(hErr, sql.ErrNoRows) {
				return eventOccurrenceDateTime{}, false, hErr
			}
			minDate := today
			if t.ScheduledDueDate.Valid && t.ScheduledDueDate.String != "" && t.ScheduledDueDate.String < minDate {
				minDate = t.ScheduledDueDate.String
			}
			return nextEventOccurrence(ctx, evt.Ical, true, minDate, true, loc)
		}
		return singleEventOccurrence(ctx, evt.Ical, loc)

	default:
		return nextEventOccurrence(ctx, evt.Ical, evt.Recurring, today, true, loc)
	}
}

func (s *Service) syncSingleFollowingTaskToEventTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	t sqlcgen.Task,
	evt sqlcgen.CalendarEvent,
	today string,
	loc *time.Location,
	weekStart string,
	defaults ReminderDefaults,
	nowStr string,
) error {
	restingInDone := t.CompletedAt.Valid && t.ReturnDate.Valid && !IsReturnedRecurring(t, today)
	openOrReturned := !t.CompletedAt.Valid || IsReturnedRecurring(t, today)

	var completedDay string
	if t.CompletedAt.Valid {
		completedDay = today
		if ts, pErr := time.Parse(time.RFC3339Nano, t.CompletedAt.String); pErr == nil {
			completedDay = ts.In(loc).Format(time.DateOnly)
		}
	}

	occ, found, err := s.findEventOccurrenceForTaskTx(ctx, q, workspaceID, t, evt, today, loc)
	if err != nil {
		return err
	}
	if !found {
		if !restingInDone && !openOrReturned {
			return nil
		}
		updated, dErr := q.DetachFollowingTask(ctx, sqlcgen.DetachFollowingTaskParams{
			FollowEventUid:       sql.NullString{},
			FollowShowDaysBefore: sql.NullInt64{},
			FollowEventDeleted:   0,
			FollowTimezone:       "",
			ReturnDate:           sql.NullString{},
			UpdatedAt:            nowStr,
			WorkspaceID:          workspaceID,
			ID:                   t.ID,
		})
		if dErr != nil {
			return fmt.Errorf("tasks: detach ended/truncated event task: %w", dErr)
		}
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, t.ID); err != nil {
			return err
		}
		if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
			return err
		}
		return s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert)
	}

	newSchedDate := sql.NullString{String: occ.DueDate, Valid: true}
	newSchedTime := nullStrIfNonEmpty(occ.DueTime)
	eventMoved := newSchedDate != t.ScheduledDueDate || newSchedTime != t.ScheduledDueTime

	wasSnoozed := !restingInDone && t.ScheduledDueDate.Valid && (t.DueDate != t.ScheduledDueDate || t.DueTime != t.ScheduledDueTime)
	newDueDate := newSchedDate
	newDueTime := newSchedTime
	if wasSnoozed && !eventMoved {
		newDueDate = t.DueDate
		newDueTime = t.DueTime
	}

	newStartDate := t.StartDate
	newReturnDate := t.ReturnDate
	if restingInDone {
		newStartDate = sql.NullString{}
		retStr, rErr := computeFollowReturnDate(occ.DueDate, completedDay, t.FollowShowDaysBefore, weekStart)
		if rErr != nil {
			return rErr
		}
		newReturnDate = sql.NullString{String: retStr, Valid: true}
	} else if openOrReturned && !t.CompletedAt.Valid {
		if eventMoved || t.FollowEventDeleted != 0 || t.FollowKind != FollowKindEvent {
			newStartDate = computeFollowStartDate(newSchedDate.String, t.FollowShowDaysBefore)
		}
	}

	reminderKind, reminderOffset, reminderTime, err := resolveReminderOnScheduleChange(
		defaults,
		t.DueDate, t.DueTime,
		t.ReminderKind, t.ReminderOffsetMinutes, t.ReminderTime,
		newDueDate, newDueTime,
		nil,
	)
	if err != nil {
		return err
	}

	newFollowEventID := sql.NullString{String: evt.ID, Valid: true}
	newFollowEventUID := nullStrIfNonEmpty(evt.Uid)

	unchanged := t.FollowKind == FollowKindEvent &&
		t.FollowEventID == newFollowEventID &&
		t.FollowEventUid == newFollowEventUID &&
		t.FollowEventDeleted == 0 &&
		t.DueDate == newDueDate &&
		t.DueTime == newDueTime &&
		t.ScheduledDueDate == newSchedDate &&
		t.ScheduledDueTime == newSchedTime &&
		t.StartDate == newStartDate &&
		t.ReturnDate == newReturnDate &&
		t.ReminderKind == reminderKind &&
		t.ReminderOffsetMinutes == reminderOffset &&
		t.ReminderTime == reminderTime
	if unchanged {
		return nil
	}

	updated, err := q.SyncFollowingTaskSchedule(ctx, sqlcgen.SyncFollowingTaskScheduleParams{
		FollowKind:            FollowKindEvent,
		FollowEventID:         newFollowEventID,
		FollowEventUid:        newFollowEventUID,
		FollowShowDaysBefore:  t.FollowShowDaysBefore,
		FollowEventDeleted:    0,
		DueDate:               newDueDate,
		DueTime:               newDueTime,
		ScheduledDueDate:      newSchedDate,
		ScheduledDueTime:      newSchedTime,
		StartDate:             newStartDate,
		ReturnDate:            newReturnDate,
		ReminderKind:          reminderKind,
		ReminderOffsetMinutes: reminderOffset,
		ReminderTime:          reminderTime,
		UpdatedAt:             nowStr,
		WorkspaceID:           workspaceID,
		ID:                    t.ID,
	})
	if err != nil {
		return fmt.Errorf("tasks: sync following task schedule: %w", err)
	}

	if newDueDate != t.DueDate || newDueTime != t.DueTime ||
		reminderKind != t.ReminderKind || reminderOffset != t.ReminderOffsetMinutes || reminderTime != t.ReminderTime {
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, t.ID); err != nil {
			return err
		}
	}
	if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
		return err
	}
	return s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert)
}

// OnCalendarEventDeleteTx implements calendar.EventFollowHook. It runs inside
// Calendar's canonical DeleteEventTx transaction for all six Calendar Origins
// and whole-calendar disconnects.
//
//   - User-origin single/series deletes apply action ("keep" detaches cleanly
//     without setting follow_event_deleted; "delete" soft-deletes following
//     tasks and their subtasks to Trash).
//   - Non-User deletes (DAV, Import, Invitation, ProviderMirror, Subscription,
//     whole-calendar disconnect) first check whether another live copy with the
//     same UID survives (cross-calendar move); if so, they rebind to it.
//     Otherwise they detach the task, keep its last due date, set
//     follow_event_deleted = true, bump version, log workspace_changes, and
//     emit an SSE event.
func (s *Service) OnCalendarEventDeleteTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	origin calendar.Origin,
	row sqlcgen.CalendarEvent,
	action calendar.EventFollowAction,
) error {
	candidates, err := q.ListActiveTasksFollowingEventForDelete(ctx, sqlcgen.ListActiveTasksFollowingEventForDeleteParams{
		WorkspaceID: row.WorkspaceID,
		EventID:     sql.NullString{String: row.ID, Valid: true},
		EventUid:    sql.NullString{String: row.Uid, Valid: row.Uid != ""},
	})
	if err != nil {
		return fmt.Errorf("tasks: list tasks following event on delete: %w", err)
	}
	if len(candidates) == 0 {
		return nil
	}

	// Check whether another live copy of this UID still exists in the Workspace.
	var surviving []sqlcgen.FindFollowCalendarEventsByUIDRow
	if strings.TrimSpace(row.Uid) != "" {
		surviving, err = q.FindFollowCalendarEventsByUID(ctx, sqlcgen.FindFollowCalendarEventsByUIDParams{
			WorkspaceID: row.WorkspaceID,
			Uid:         row.Uid,
		})
		if err != nil {
			return fmt.Errorf("tasks: lookup surviving event copies by UID: %w", err)
		}
	}
	survivingByID := make(map[string]sqlcgen.FindFollowCalendarEventsByUIDRow, len(surviving))
	for _, sEvt := range surviving {
		survivingByID[sEvt.ID] = sEvt
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())

	if origin.Kind() == calendar.OriginKindUser {
		for _, t := range candidates {
			// If this task explicitly points at a different still-live copy with the same UID, skip it.
			if t.FollowEventID.Valid && t.FollowEventID.String != "" && t.FollowEventID.String != row.ID {
				if _, stillLive := survivingByID[t.FollowEventID.String]; stillLive {
					continue
				}
			}
			if action == calendar.EventFollowActionDelete {
				if _, err := q.UpdateTaskFollowFields(ctx, sqlcgen.UpdateTaskFollowFieldsParams{
					FollowKind:           "",
					FollowEventID:        sql.NullString{},
					FollowEventUid:       sql.NullString{},
					FollowContactID:      sql.NullString{},
					FollowShowDaysBefore: sql.NullInt64{},
					FollowEventDeleted:   0,
					FollowTimezone:       "",
					WorkspaceID:          row.WorkspaceID,
					ID:                   t.ID,
				}); err != nil {
					return fmt.Errorf("tasks: clear follow fields before trash: %w", err)
				}
				deleted, err := q.SoftDeleteTaskTree(ctx, sqlcgen.SoftDeleteTaskTreeParams{
					DeletedAt:   sql.NullString{String: nowStr, Valid: true},
					UpdatedAt:   nowStr,
					WorkspaceID: row.WorkspaceID,
					ID:          t.ID,
					ParentID:    sql.NullString{String: t.ID, Valid: true},
				})
				if err != nil {
					return fmt.Errorf("tasks: soft delete following task: %w", err)
				}
				deletedIDs := make([]string, 0, len(deleted))
				for _, item := range deleted {
					deletedIDs = append(deletedIDs, item.ID)
					if err := s.clearTaskReminderPushesTx(ctx, q, row.WorkspaceID, item.ID); err != nil {
						return err
					}
					if err := s.recordTaskChangeTx(ctx, q, row.WorkspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version), wsync.OpDelete); err != nil {
						return err
					}
				}
				if err := s.markTaskIDsDeletedDAVTx(ctx, q, row.WorkspaceID, deletedIDs...); err != nil {
					return err
				}
				if _, err := s.notifyWaitingTasksForBlockersTx(ctx, q, row.WorkspaceID, nowStr, deletedIDs...); err != nil {
					return err
				}
				continue
			}

			// Local "Delete event only" (keep): detach permanently without flagging follow_event_deleted.
			updated, err := q.DetachFollowingTask(ctx, sqlcgen.DetachFollowingTaskParams{
				FollowEventUid:       sql.NullString{},
				FollowShowDaysBefore: sql.NullInt64{},
				FollowEventDeleted:   0,
				FollowTimezone:       "",
				ReturnDate:           sql.NullString{},
				UpdatedAt:            nowStr,
				WorkspaceID:          row.WorkspaceID,
				ID:                   t.ID,
			})
			if err != nil {
				return fmt.Errorf("tasks: detach following task on local delete: %w", err)
			}
			if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
				return err
			}
			if err := s.recordTaskChangeTx(ctx, q, row.WorkspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
				return err
			}
		}
		return nil
	}

	// Non-User delete (DAV, Import, Invitation, ProviderMirror, Subscription, whole-calendar disconnect).
	if len(surviving) > 0 {
		// Another copy with the same UID exists (e.g. cross-calendar move inserted the destination first).
		best := surviving[0]
		rebound := sqlcgen.CalendarEvent{
			ID:          best.ID,
			WorkspaceID: best.WorkspaceID,
			CalendarID:  best.CalendarID,
			Uid:         best.Uid,
			Ical:        best.Ical,
			Summary:     best.Summary,
			StartsAt:    best.StartsAt,
			EndsAt:      best.EndsAt,
			Recurring:   best.Recurring,
			Version:     best.Version,
		}
		return s.syncFollowingTasksToEventTx(ctx, q, row.WorkspaceID, rebound)
	}

	for _, t := range candidates {
		// Preserve follow_event_uid, follow_show_days_before, and follow_timezone while flagged
		// so a cross-calendar delete-then-insert sync move in the next collection's tx
		// automatically heals and reattaches the task.
		uid := t.FollowEventUid
		if !uid.Valid || strings.TrimSpace(uid.String) == "" {
			uid = nullStrIfNonEmpty(row.Uid)
		}
		updated, err := q.DetachFollowingTask(ctx, sqlcgen.DetachFollowingTaskParams{
			FollowEventUid:       uid,
			FollowShowDaysBefore: t.FollowShowDaysBefore,
			FollowEventDeleted:   1,
			FollowTimezone:       t.FollowTimezone,
			ReturnDate:           sql.NullString{},
			UpdatedAt:            nowStr,
			WorkspaceID:          row.WorkspaceID,
			ID:                   t.ID,
		})
		if err != nil {
			return fmt.Errorf("tasks: detach following task on external delete: %w", err)
		}
		if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
			return err
		}
		if err := s.recordTaskChangeTx(ctx, q, row.WorkspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
			return err
		}
	}
	return nil
}

// KeepTaskAfterEventDeletedTx clears follow_event_deleted on a detached task
// inside the caller's write transaction, keeping the task and its last due date.
func (s *Service) KeepTaskAfterEventDeletedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef, ifMatch string) (TaskResource, error) {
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
	if row.FollowEventDeleted == 0 {
		res, err := taskResourceFromRow(row)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
		return res, nil
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	updated, err := q.KeepTaskAfterEventDeleted(ctx, sqlcgen.KeepTaskAfterEventDeletedParams{
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		ID:          row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: keep task after event deleted: %w", err)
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

// attachTaskFollowInfoTx resolves TargetTitle, Repeating, and live EventID in
// batch for all Tasks in targets that actively follow a Calendar event, and
// sets HasRecurrence = true when the followed event repeats.
func (s *Service) attachTaskFollowInfoTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, targets ...*TaskResource) error {
	if len(targets) == 0 {
		return nil
	}
	var (
		all      []*TaskResource
		eventIDs []string
		uids     []string
		seenID   = make(map[string]struct{})
		seenUID  = make(map[string]struct{})
	)
	collect := func(t *TaskResource) {
		if t == nil || t.Follow == nil || t.Follow.Kind != FollowKindEvent {
			return
		}
		all = append(all, t)
		if t.Follow.EventID != nil && *t.Follow.EventID != "" {
			if _, ok := seenID[*t.Follow.EventID]; !ok {
				seenID[*t.Follow.EventID] = struct{}{}
				eventIDs = append(eventIDs, *t.Follow.EventID)
			}
		}
		if t.Follow.EventUID != nil && *t.Follow.EventUID != "" {
			if _, ok := seenUID[*t.Follow.EventUID]; !ok {
				seenUID[*t.Follow.EventUID] = struct{}{}
				uids = append(uids, *t.Follow.EventUID)
			}
		}
	}
	for _, t := range targets {
		collect(t)
		for i := range t.Subtasks {
			collect(&t.Subtasks[i])
		}
	}
	if len(all) == 0 {
		return s.attachBirthdayFollowInfoTx(ctx, q, workspaceID, targets...)
	}

	byID := make(map[string]sqlcgen.ListFollowCalendarEventsByIDsRow, len(eventIDs))
	if len(eventIDs) > 0 {
		rows, err := q.ListFollowCalendarEventsByIDs(ctx, sqlcgen.ListFollowCalendarEventsByIDsParams{
			WorkspaceID: workspaceID,
			EventIds:    eventIDs,
		})
		if err != nil {
			return fmt.Errorf("tasks: load followed events by ID: %w", err)
		}
		for _, r := range rows {
			byID[r.ID] = r
		}
	}

	byUID := make(map[string]sqlcgen.ListFollowCalendarEventsByUIDsRow, len(uids))
	if len(uids) > 0 {
		rows, err := q.ListFollowCalendarEventsByUIDs(ctx, sqlcgen.ListFollowCalendarEventsByUIDsParams{
			WorkspaceID: workspaceID,
			Uids:        uids,
		})
		if err != nil {
			return fmt.Errorf("tasks: load followed events by UID: %w", err)
		}
		for _, r := range rows {
			if _, exists := byUID[r.Uid]; !exists {
				byUID[r.Uid] = r
			}
		}
	}

	for _, t := range all {
		if t.Follow.EventID != nil {
			if r, ok := byID[*t.Follow.EventID]; ok {
				title := r.Summary
				t.Follow.TargetTitle = &title
				t.Follow.Repeating = r.Recurring
				if r.Recurring {
					t.HasRecurrence = true
				}
				continue
			}
		}
		if t.Follow.EventUID != nil {
			if r, ok := byUID[*t.Follow.EventUID]; ok {
				idCopy := r.ID
				title := r.Summary
				t.Follow.EventID = &idCopy
				t.Follow.TargetTitle = &title
				t.Follow.Repeating = r.Recurring
				if r.Recurring {
					t.HasRecurrence = true
				}
			}
		}
	}
	return s.attachBirthdayFollowInfoTx(ctx, q, workspaceID, targets...)
}
