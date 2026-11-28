package httpapi

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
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

const (
	birthdayScanLimit = 128
	birthdayScanBatch = 16
)

func registerBirthdayOccurrences(api huma.API, deps Dependencies) {
	op := calendarOperation("listBirthdayOccurrences", http.MethodGet, "/api/v1/calendar/birthdays", "List read-only Birthdays Calendar occurrences")
	op.Description = "Projects annual all-day occurrences from Contacts in this Workspace. Entries are local to Outpost and excluded from DAV and provider sync. Follow next_cursor even if a page has no matching birthdays."
	huma.Register(api, op, func(ctx context.Context, in *birthdayPageInput) (*calendarPage[BirthdayOccurrence], error) {
		store, principal, err := calendarStore(ctx, deps)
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

		page := pagination.Page[BirthdayOccurrence]{Items: make([]BirthdayOccurrence, 0, in.Limit)}
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			after := cursor.ID
			for scanned := 0; ; {
				count := min(birthdayScanBatch, birthdayScanLimit-scanned+1)
				rows, err := q.ListBirthdaySourceCards(ctx, sqlcgen.ListBirthdaySourceCardsParams{
					WorkspaceID: principal.WorkspaceID, AfterID: after, ScanLimit: int64(count),
				})
				if err != nil {
					return err
				}
				for _, row := range rows {
					if scanned == birthdayScanLimit {
						break
					}
					occurrence, ok := projectBirthday(row, from, to)
					if ok && len(page.Items) == in.Limit {
						break
					}
					if ok {
						page.Items = append(page.Items, occurrence)
					}
					after = row.ID
					scanned++
				}
				if len(rows) > 0 && after != rows[len(rows)-1].ID {
					// Advance past scanned cards, even when none matched this range.
					next, err := pagination.EncodeCursor(pagination.Cursor{Timestamp: scope, ID: after})
					page.HasMore, page.NextCursor = true, &next
					return err
				}
				if len(rows) < count {
					return nil
				}
			}
		})
		return &calendarPage[BirthdayOccurrence]{CacheControl: privateCalendar, Body: page}, calendarError(ctx, deps, err)
	})
}

func projectBirthday(row sqlcgen.ListBirthdaySourceCardsRow, from, to time.Time) (BirthdayOccurrence, bool) {
	month, day := contacts.Birthday(row.Card)
	if day == 0 {
		return BirthdayOccurrence{}, false
	}
	for year := from.Year(); year <= to.Year(); year++ {
		date := time.Date(year, month, day, 0, 0, 0, 0, time.UTC)
		// time.Date normalizes February 29 to March 1 in non-leap years.
		if date.Month() != month || date.Before(from) || date.After(to) {
			continue
		}
		name := strings.TrimSpace(contacts.FormattedName(row.Card))
		if name == "" {
			name = strings.TrimSpace(row.FirstName + " " + row.LastName)
		}
		if name == "" {
			name = row.Organization
		}
		summary := "Birthday"
		if name != "" {
			summary = name + "’s birthday"
		}
		return BirthdayOccurrence{
			ContactID: row.ID, Summary: summary,
			Date: date.Format(time.DateOnly),
		}, true
	}
	return BirthdayOccurrence{}, false
}
