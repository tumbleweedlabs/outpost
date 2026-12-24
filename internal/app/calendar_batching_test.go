package app_test

import (
	"context"
	"database/sql"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// TestCalendarAndBirthdaysReferenceWorkspacePageCounts seeds a deterministic
// ADR-0017 Reference Workspace scale dataset:
//   - 1,000 Calendar events across 3 Calendars (15% all-day, 15% recurring
//     weekly/biweekly/monthly, 70% timed single events with ~33% attendees)
//     distributed across ±180 days around anchorDate
//   - 50 recurring Calendar events with display VALARM reminders
//   - 1,000 Contacts across 2 Address Books (~20% / 200 with birthdays)
//
// It verifies the deterministic HTTP page-count and 370-day window contracts:
//   - Calendar 1-month occurrences: <= 2 pages
//   - Calendar ±6-month (366-day) occurrences: <= 4 pages (Incomplete == false)
//   - Calendar Reminders (1-hour window): == 1 page
//   - Birthdays 1-month occurrences: <= 1 page
//   - 370-day window acceptance and 371-day window rejection on both endpoints
//   - calendar_occurrence_batch capability advertised on /meta and /me/capabilities
func TestCalendarAndBirthdaysReferenceWorkspacePageCounts(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)
	ctx := t.Context()

	const (
		refEventCount   = 1000
		refAlarmCount   = 50
		refContactCount = 1000
	)
	anchor := time.Date(2027, 6, 15, 12, 0, 0, 0, time.UTC)

	// Look up Alice's workspace ID directly from the DB.
	var workspaceID string
	if err := f.ti.DB.Reader().QueryRowContext(ctx,
		`SELECT w.id FROM workspaces w JOIN users u ON u.id = w.user_id WHERE u.email = ?`,
		"alice@example.test",
	).Scan(&workspaceID); err != nil {
		t.Fatalf("resolve alice workspace: %v", err)
	}

	seedReferenceCalendarAndBirthdays(t, ctx, f.ti.DB, workspaceID, anchor, refEventCount, refAlarmCount, refContactCount)

	// 1. Calendar 1-month occurrences (default limit=200): <= 2 pages.
	fetchOccurrences := func(start, end string, limit int) (pages int, total int, incomplete bool) {
		t.Helper()
		after := ""
		for {
			q := url.Values{
				"start":    {start},
				"end":      {end},
				"timezone": {"UTC"},
			}
			if limit > 0 {
				q.Set("limit", fmt.Sprintf("%d", limit))
			}
			if after != "" {
				q.Set("after", after)
			}
			resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/calendar/occurrences?"+q.Encode(), nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			page := decodeIsolation[httpapi.CalendarOccurrencePage](t, body)
			pages++
			total += len(page.Items)
			incomplete = incomplete || page.Incomplete
			if !page.HasMore {
				if page.NextCursor != nil {
					t.Fatalf("has_more=false with non-nil next_cursor: %+v", page)
				}
				return pages, total, incomplete
			}
			if page.NextCursor == nil || *page.NextCursor == "" {
				t.Fatalf("has_more=true with empty next_cursor: %+v", page)
			}
			if pages > 20 {
				t.Fatalf("occurrence pagination exceeded sanity cap (20 pages) for %s..%s", start, end)
			}
			after = *page.NextCursor
		}
	}

	oneMonthPages, oneMonthItems, oneMonthIncomplete := fetchOccurrences("2027-06-01", "2027-07-02", 0)
	if oneMonthPages > 2 || oneMonthIncomplete || oneMonthItems == 0 {
		t.Fatalf("Calendar 1-month (1,000 events + 50 alarms): pages=%d (want <=2), items=%d, incomplete=%t",
			oneMonthPages, oneMonthItems, oneMonthIncomplete)
	}

	// 2. Calendar ±6-month (366 days, single 370-day-capped window, limit=1000): <= 4 pages.
	sixMonthPages, sixMonthItems, sixMonthIncomplete := fetchOccurrences("2026-12-15", "2027-12-16", 1000)
	if sixMonthPages > 4 || sixMonthIncomplete || sixMonthItems < 1000 {
		t.Fatalf("Calendar ±6-month (1,000 events + 50 alarms): pages=%d (want <=4), items=%d, incomplete=%t",
			sixMonthPages, sixMonthItems, sixMonthIncomplete)
	}

	// 3. Calendar Reminders (50 recurring VALARM events): == 1 page in both a
	// quiet window (0 due reminders) and an active window (all 50 due at 08:45Z).
	fetchReminders := func(from, through string) (pages int, total int) {
		t.Helper()
		remAfter := ""
		for {
			q := url.Values{
				"from":     {from},
				"through":  {through},
				"timezone": {"UTC"},
			}
			if remAfter != "" {
				q.Set("after", remAfter)
			}
			resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/calendar/reminders?"+q.Encode(), nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			page := decodeIsolation[pagination.Page[httpapi.CalendarReminderResource]](t, body)
			pages++
			total += len(page.Items)
			if !page.HasMore {
				return pages, total
			}
			if page.NextCursor == nil || pages > 10 {
				t.Fatalf("unexpected reminders pagination: pages=%d page=%+v", pages, page)
			}
			remAfter = *page.NextCursor
		}
	}
	if quietPages, quietCount := fetchReminders("2027-06-15T12:00:00Z", "2027-06-15T13:00:00Z"); quietPages != 1 || quietCount != 0 {
		t.Fatalf("Calendar Reminders quiet window (50 recurring VALARM events): pages=%d count=%d, want (1, 0)", quietPages, quietCount)
	}
	if duePages, dueCount := fetchReminders("2027-05-01T08:44:00Z", "2027-05-01T08:46:00Z"); duePages != 1 || dueCount != refAlarmCount {
		t.Fatalf("Calendar Reminders active window (50 recurring VALARM events): pages=%d count=%d, want (1, %d)", duePages, dueCount, refAlarmCount)
	}

	// 4. Birthdays 1-month (1,000 Contacts, 200 birthdays, default limit=50): <= 1 page.
	bdayPages := 0
	bdayItems := 0
	bdayAfter := ""
	for {
		q := url.Values{"from": {"2027-06-01"}, "to": {"2027-06-30"}}
		if bdayAfter != "" {
			q.Set("after", bdayAfter)
		}
		resp, body := doJSONReq(t, f.ti, http.MethodGet, birthdaysPath+"?"+q.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		page := decodeIsolation[pagination.Page[birthdayOccurrence]](t, body)
		bdayPages++
		bdayItems += len(page.Items)
		if !page.HasMore {
			break
		}
		if page.NextCursor == nil || bdayPages > 10 {
			t.Fatalf("unexpected birthdays pagination: pages=%d page=%+v", bdayPages, page)
		}
		bdayAfter = *page.NextCursor
	}
	if bdayPages > 1 || bdayItems == 0 {
		t.Fatalf("Birthdays 1-month (1,000 Contacts, 200 birthdays): pages=%d (want <=1), items=%d", bdayPages, bdayItems)
	}

	// 5. Exact 370-day boundary acceptance and 371-day rejection on both endpoints.
	// Calendar occurrences: end is exclusive -> 2027-01-01 + 370d = 2028-01-06 (OK), 2028-01-07 (422).
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/calendar/occurrences?start=2027-01-01&end=2028-01-06&timezone=UTC&limit=1000", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/calendar/occurrences?start=2027-01-01&end=2028-01-07&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_calendar_range")

	// Birthdays: to is inclusive -> 2027-01-01 + 369d = 2028-01-05 (370 days OK), 2028-01-06 (371 days 422).
	resp, body = doJSONReq(t, f.ti, http.MethodGet, birthdaysPath+"?from=2027-01-01&to=2028-01-05&limit=200", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, birthdaysPath+"?from=2027-01-01&to=2028-01-06", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_birthday_range")

	// 6. Both discovery endpoints advertise calendar_occurrence_batch in sorted order.
	for _, endpoint := range []string{"/api/v1/meta", "/api/v1/me/capabilities"} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		payload := decodeIsolation[struct {
			Capabilities []string `json:"capabilities"`
		}](t, body)
		if !slices.Contains(payload.Capabilities, "calendar_occurrence_batch") {
			t.Fatalf("%s capabilities = %v, missing calendar_occurrence_batch", endpoint, payload.Capabilities)
		}
		if !slices.IsSorted(payload.Capabilities) {
			t.Fatalf("%s capabilities = %v, want sorted", endpoint, payload.Capabilities)
		}
	}
}

func seedReferenceCalendarAndBirthdays(t *testing.T, ctx context.Context, store interface {
	WriteTx(context.Context, func(context.Context, *sqlcgen.Queries) error) error
}, workspaceID string, anchor time.Time, eventCount, alarmCount, contactCount int) {
	t.Helper()
	rng := rand.New(rand.NewPCG(1^0x33333333, 1^0x77777777))
	timezones := []string{"UTC", "America/Los_Angeles", "America/New_York", "Europe/London"}

	var calIDs []string
	var bookIDs []string
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, def := range []struct{ slug, name, color string }{
			{"personal-ref", "Personal", "#2563eb"},
			{"work-ref", "Work", "#16a34a"},
			{"milestones-ref", "Milestones", "#d97706"},
		} {
			cid := id.MustNew(id.PrefixCalendar)
			row, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
				ID: cid, WorkspaceID: workspaceID, Slug: def.slug, Name: def.name, Color: def.color,
			})
			if err != nil {
				return err
			}
			calIDs = append(calIDs, row.ID)
		}
		for _, def := range []struct{ slug, name string }{
			{"personal-ref", "Personal"},
			{"work-ref", "Work"},
		} {
			bid := id.MustNew(id.PrefixAddressBook)
			row, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
				ID: bid, WorkspaceID: workspaceID, Slug: def.slug, Name: def.name, Color: "#3b82f6",
			})
			if err != nil {
				return err
			}
			bookIDs = append(bookIDs, row.ID)
		}
		return nil
	}); err != nil {
		t.Fatalf("seed calendars and address books: %v", err)
	}

	// Seed 1,000 Reference Workspace Calendar events in one write transaction.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for i := 1; i <= eventCount; i++ {
			eid := id.MustNew(id.PrefixEvent)
			calID := calIDs[(i-1)%len(calIDs)]
			title := fmt.Sprintf("Reference Event #%d", i)
			dayOffset := rng.IntN(360) - 180
			baseDay := anchor.AddDate(0, 0, dayOffset)

			var fields calendar.Fields
			fields.Summary = &title
			kind := i % 20
			switch {
			case kind < 3:
				startStr := baseDay.Format(time.DateOnly)
				endStr := baseDay.AddDate(0, 0, 1+rng.IntN(3)).Format(time.DateOnly)
				fields.Start = &startStr
				fields.End = &endStr
			case kind < 6:
				hour := 9 + rng.IntN(8)
				startWall := time.Date(baseDay.Year(), baseDay.Month(), baseDay.Day(), hour, 0, 0, 0, time.UTC)
				endWall := startWall.Add(time.Duration(30+30*rng.IntN(2)) * time.Minute)
				startStr := startWall.Format("2006-01-02T15:04:05")
				endStr := endWall.Format("2006-01-02T15:04:05")
				tz := timezones[(i-1)%len(timezones)]
				fields.Start = &startStr
				fields.End = &endStr
				fields.Timezone = &tz
				switch kind {
				case 3:
					fields.Recurrence = &calendar.RecurrenceRule{Frequency: "weekly", Interval: 1, Count: 12}
				case 4:
					fields.Recurrence = &calendar.RecurrenceRule{Frequency: "monthly", Interval: 1, MonthlyBy: "date", Count: 6}
				default:
					fields.Recurrence = &calendar.RecurrenceRule{Frequency: "weekly", Interval: 2, Count: 8}
				}
			default:
				hour := 8 + rng.IntN(10)
				minute := 15 * rng.IntN(4)
				startWall := time.Date(baseDay.Year(), baseDay.Month(), baseDay.Day(), hour, minute, 0, 0, time.UTC)
				endWall := startWall.Add(time.Duration(30+15*rng.IntN(5)) * time.Minute)
				startStr := startWall.Format("2006-01-02T15:04:05")
				endStr := endWall.Format("2006-01-02T15:04:05")
				tz := timezones[(i-1)%len(timezones)]
				fields.Start = &startStr
				fields.End = &endStr
				fields.Timezone = &tz
				if rng.IntN(3) == 0 {
					fields.Attendees = []string{fmt.Sprintf("guest-%d@example.test", i%12)}
				}
			}
			uid := fmt.Sprintf("ref-evt-%05d@outpost.example.test", i)
			payload, err := calendar.Create("", uid, fields, anchor)
			if err != nil {
				return fmt.Errorf("create event %d: %w", i, err)
			}
			if _, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
				ID:                  eid,
				WorkspaceID:         workspaceID,
				CalendarID:          calID,
				Uid:                 payload.UID,
				Ical:                payload.Raw,
				Summary:             payload.Summary,
				StartsAt:            payload.Start,
				UnresolvedStartZone: payload.StartZone,
				EndsAt:              payload.End,
				UnresolvedEndZone:   payload.EndZone,
				EditableStart:       payload.EditableStart,
				Recurring:           payload.Recurring,
				DavName:             sql.NullString{String: eid + ".ics", Valid: true},
			}); err != nil {
				return err
			}
		}

		// Seed 50 recurring VALARM events (none due in the 12:00..13:00 probe window).
		for i := 1; i <= alarmCount; i++ {
			eid := id.MustNew(id.PrefixEvent)
			calID := calIDs[(i-1)%len(calIDs)]
			raw := strings.Join([]string{
				"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Outpost//Ref//EN",
				"BEGIN:VEVENT",
				fmt.Sprintf("UID:ref-alarm-%03d@outpost.example.test", i),
				"DTSTAMP:20270101T000000Z",
				fmt.Sprintf("SUMMARY:Recurring Alarm %d", i),
				"DTSTART:20270501T090000Z",
				"DTEND:20270501T093000Z",
				"RRULE:FREQ=WEEKLY;COUNT=20",
				"BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "DESCRIPTION:Reminder", "END:VALARM",
				"END:VEVENT", "END:VCALENDAR", "",
			}, "\r\n")
			payload, err := calendar.Inspect(raw)
			if err != nil {
				return err
			}
			if _, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
				ID:                  eid,
				WorkspaceID:         workspaceID,
				CalendarID:          calID,
				Uid:                 payload.UID,
				Ical:                payload.Raw,
				Summary:             payload.Summary,
				StartsAt:            payload.Start,
				UnresolvedStartZone: payload.StartZone,
				EndsAt:              payload.End,
				UnresolvedEndZone:   payload.EndZone,
				EditableStart:       payload.EditableStart,
				Recurring:           payload.Recurring,
				DavName:             sql.NullString{String: eid + ".ics", Valid: true},
			}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed reference calendar events: %v", err)
	}

	// Seed 1,000 Reference Workspace Contacts (~20% / 200 with birthdays).
	now := clock.RealClock{}.Now()
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for i := 1; i <= contactCount; i++ {
			cid := id.MustNew(id.PrefixContact)
			bookID := bookIDs[(i-1)%len(bookIDs)]
			first := fmt.Sprintf("RefFirst%04d", i)
			last := fmt.Sprintf("RefLast%04d", i)
			uid := fmt.Sprintf("ref-cnt-%05d@outpost.example.test", i)
			var card strings.Builder
			card.WriteString("BEGIN:VCARD\r\nVERSION:4.0\r\nUID:")
			card.WriteString(uid)
			card.WriteString("\r\nFN:")
			card.WriteString(first)
			card.WriteString(" ")
			card.WriteString(last)
			card.WriteString("\r\nN:")
			card.WriteString(last)
			card.WriteString(";")
			card.WriteString(first)
			card.WriteString(";;;\r\n")
			if i%5 == 0 {
				birthDate := time.Date(1968+(i%35), time.Month(1+(i%12)), 1+(i%28), 0, 0, 0, 0, time.UTC)
				card.WriteString("BDAY:")
				card.WriteString(birthDate.Format(time.DateOnly))
				card.WriteString("\r\n")
			}
			card.WriteString("END:VCARD\r\n")
			row, err := q.CreateContact(ctx, sqlcgen.CreateContactParams{
				ID:            cid,
				WorkspaceID:   workspaceID,
				AddressBookID: bookID,
				FirstName:     first,
				LastName:      last,
				Organization:  "",
				Card:          card.String(),
				Uid:           uid,
				DavName:       sql.NullString{String: cid + ".vcf", Valid: true},
			})
			if err != nil {
				return err
			}
			if err := contacts.SyncBirthdayDAVTx(ctx, q, row, false, now); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed reference contacts: %v", err)
	}
}
