package httpapi

import (
	"context"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func changeCalendarEventTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.CalendarEvent, in CalendarEventConditional, fields *calendar.Fields, destination *string) (sqlcgen.CalendarEvent, error) {
	if in.Scope == "" && row.Recurring {
		return row, calendarFieldsError(calendar.ErrRecurring)
	}
	scoped := in.Scope == "occurrence" || in.Scope == "following"
	if scoped != (in.RecurrenceID != "") {
		return row, NewProblem(422, "invalid_recurrence_scope", "Supply an occurrence identity for this or following occurrences only.")
	}
	calendarID := row.CalendarID
	if destination != nil {
		calendarID = *destination
	}
	switch in.Scope {
	case "occurrence":
		if calendarID != row.CalendarID {
			return row, NewProblem(422, "invalid_recurrence_scope", "Choose following occurrences or the whole series to move it to another Calendar.")
		}
		payload, err := calendar.ChangeOccurrence(ctx, row.Ical, in.RecurrenceID, fields)
		if err != nil {
			return row, occurrenceError(err)
		}
		return replaceCalendarEventTx(ctx, deps, q, row, calendarID, payload)
	case "following":
		past, future, err := calendar.SplitSeries(ctx, row.Ical, in.RecurrenceID, fields)
		if err != nil {
			return row, occurrenceError(err)
		}
		if past == nil {
			if future == nil {
				return row, deleteCalendarEventTx(ctx, deps, q, row)
			}
			return replaceCalendarEventTx(ctx, deps, q, row, calendarID, *future)
		}
		if future == nil {
			return replaceCalendarEventTx(ctx, deps, q, row, calendarID, *past)
		}
		if err := requireEventCalendar(ctx, q, row.WorkspaceID, calendarID); err != nil {
			return row, err
		}
		newID, err := id.New(id.PrefixEvent)
		if err != nil {
			return row, err
		}
		next, err := calendar.Duplicate(future.Raw, newID)
		if err != nil {
			return row, calendarFieldsError(err)
		}
		if _, err := replaceCalendarEventTx(ctx, deps, q, row, row.CalendarID, *past); err != nil {
			return row, err
		}
		return createCalendarEventTx(ctx, deps, q, row.WorkspaceID, calendarID, newID, "", next)
	default:
		if fields == nil {
			return row, deleteCalendarEventTx(ctx, deps, q, row)
		}
		payload, err := calendar.Patch(row.Ical, *fields, in.Scope == "series")
		if err != nil {
			return row, calendarFieldsError(err)
		}
		return replaceCalendarEventTx(ctx, deps, q, row, calendarID, payload)
	}
}

func occurrenceError(err error) error {
	switch {
	case errors.Is(err, calendar.ErrOccurrenceNotFound):
		return NewProblem(404, "occurrence_not_found", err.Error())
	case errors.Is(err, calendar.ErrSeriesSplit):
		return NewProblem(409, "unsupported_recurrence_change", err.Error())
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	default:
		return calendarFieldsError(err)
	}
}
