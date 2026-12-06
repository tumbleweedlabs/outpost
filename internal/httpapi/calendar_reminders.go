package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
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
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListReminders(ctx, p.WorkspaceID, in.From, in.Through, in.Timezone, in.After, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]CalendarReminderResource, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, CalendarReminderResource{EventID: item.EventID, Reminder: item.Reminder})
		}
		return &calendarPage[CalendarReminderResource]{
			CacheControl: privateCalendar,
			Body: pagination.Page[CalendarReminderResource]{
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})
}
