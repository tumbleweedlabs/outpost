package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type calendarReminderInput struct {
	CalendarPageInput
	From     time.Time `query:"from" required:"true" doc:"Exclusive beginning of the reminder window."`
	Through  time.Time `query:"through" required:"true" doc:"Inclusive end, up to one hour after from."`
	Timezone string    `query:"timezone" default:"UTC" maxLength:"128" doc:"IANA time zone used for all-day and floating Calendar events."`
}

type CalendarReminderResource struct {
	EventID string `json:"event_id"`
	calendar.Reminder
}

func registerCalendarReminders(api huma.API, deps Dependencies) {
	huma.Register(api, calendarOperation("listCalendarReminders", http.MethodGet, "/api/v1/calendar/reminders", "List due Calendar reminders"), func(ctx context.Context, in *calendarReminderInput) (*calendarPage[CalendarReminderResource], error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		zone, zoneErr := time.LoadLocation(in.Timezone)
		if zoneErr != nil || in.Timezone == "Local" {
			return nil, NewProblem(422, "invalid_calendar_range", "Supply an IANA Calendar time zone.")
		}
		if !in.From.Before(in.Through) || in.Through.Sub(in.From) > time.Hour || in.From.Year() < 2 || in.Through.Year() > 9998 {
			return nil, NewProblem(422, "invalid_calendar_range", "Supply a nonempty reminder window of at most one hour.")
		}
		cursor, err := readCalendarCursor(in.After, id.PrefixEvent)
		if err != nil {
			return nil, err
		}
		window := calendar.ReminderWindow{From: in.From, Through: in.Through, Zone: zone}
		earliest, latest := window.SourceDateBounds()
		rows, err := store.Queries().ListCalendarReminderSources(ctx, sqlcgen.ListCalendarReminderSourcesParams{
			WorkspaceID: p.WorkspaceID, AfterID: cursor.ID, ResumeSeries: cursor.ID != "" && cursor.Timestamp != "end",
			LatestStart: latest, EarliestEnd: earliest, PageSize: occurrenceSourceBatch + 1,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		page, err := projectReminderPage(ctx, window, rows, cursor, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &calendarPage[CalendarReminderResource]{CacheControl: privateCalendar, Body: page}, nil
	})
}

func projectReminderPage(ctx context.Context, window calendar.ReminderWindow, rows []sqlcgen.CalendarEvent, cursor pagination.Cursor, limit int) (pagination.Page[CalendarReminderResource], error) {
	page := pagination.Page[CalendarReminderResource]{Items: make([]CalendarReminderResource, 0, limit)}
	position := cursor
sources:
	for i, row := range rows {
		if i == occurrenceSourceBatch || len(page.Items) == limit {
			page.HasMore = true
			break
		}
		reminders, err := calendar.DueReminders(ctx, row.Ical, window)
		if err != nil && ctx.Err() != nil {
			return page, ctx.Err()
		}
		position = pagination.Cursor{ID: row.ID, Timestamp: "end"}
		for _, reminder := range reminders {
			if row.ID == cursor.ID && reminder.RecurrenceID <= cursor.Timestamp {
				continue
			}
			if len(page.Items) == limit {
				page.HasMore = true
				break sources
			}
			page.Items = append(page.Items, CalendarReminderResource{EventID: row.ID, Reminder: reminder})
			position.Timestamp = reminder.RecurrenceID
		}
		position.Timestamp = "end"
	}
	if page.HasMore {
		encoded, err := pagination.EncodeCursor(position)
		if err != nil {
			return page, err
		}
		page.NextCursor = &encoded
	}
	return page, nil
}
