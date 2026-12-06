package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// BirthdayOccurrence is a read-only web Calendar projection. The Contact is
// the only durable record; there is no Calendar or event row for DAV or sync.
type BirthdayOccurrence struct {
	ContactID string `json:"contact_id" doc:"Contact that owns this birthday."`
	Summary   string `json:"summary"`
	Date      string `json:"date" format:"date" doc:"All-day civil date."`
}

type birthdayPageInput struct {
	After string `query:"after" maxLength:"256"`
	Limit int    `query:"limit" minimum:"1" maximum:"200" default:"50"`
	From  string `query:"from" required:"true" format:"date" doc:"First civil date (inclusive)."`
	To    string `query:"to" required:"true" format:"date" doc:"Last civil date (inclusive), at most 61 days after from."`
}

func registerBirthdayOccurrences(api huma.API, deps Dependencies) {
	op := calendarOperation("listBirthdayOccurrences", http.MethodGet, "/api/v1/calendar/birthdays", "List read-only Birthdays Calendar occurrences")
	op.Description = "Projects annual all-day occurrences from Contacts in this Workspace. Entries are local to Outpost and excluded from DAV and provider sync. Follow next_cursor even if a page has no matching birthdays."
	huma.Register(api, op, func(ctx context.Context, in *birthdayPageInput) (*calendarPage[BirthdayOccurrence], error) {
		svc, principal, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		from, fromErr := time.Parse(time.DateOnly, in.From)
		to, toErr := time.Parse(time.DateOnly, in.To)
		if fromErr != nil || toErr != nil || from.Year() < 1 || to.Before(from) || to.After(from.AddDate(0, 0, 61)) {
			return nil, NewProblem(422, "invalid_birthday_range", "Supply an inclusive Calendar date range of up to 62 days.")
		}
		cursor, err := readCalendarCursor(in.After, id.PrefixContact)
		if err != nil {
			return nil, err
		}
		scope := in.From + "/" + in.To
		if in.After != "" && cursor.Timestamp != scope {
			return nil, NewProblem(422, "invalid_cursor", "Birthday cursor belongs to another date range.")
		}

		items, lastID, hasMore, err := svc.ListBirthdaySourceCards(ctx, principal.WorkspaceID, from, to, cursor.ID, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		page := pagination.Page[BirthdayOccurrence]{Items: make([]BirthdayOccurrence, 0, len(items))}
		for _, item := range items {
			page.Items = append(page.Items, BirthdayOccurrence{
				ContactID: item.ContactID,
				Summary:   item.Summary,
				Date:      item.Date,
			})
		}
		if hasMore {
			next, err := pagination.EncodeCursor(pagination.Cursor{Timestamp: scope, ID: lastID})
			if err != nil {
				return nil, calendarError(ctx, deps, err)
			}
			page.HasMore, page.NextCursor = true, &next
		}
		return &calendarPage[BirthdayOccurrence]{CacheControl: privateCalendar, Body: page}, nil
	})
}
