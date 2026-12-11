package contacts

import (
	"context"
	"regexp"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	birthdayScanLimit = 128
	birthdayScanBatch = 16
)

// BirthdayOccurrence is a projected annual all-day birthday occurrence derived
// from a Contact's vCard.
type BirthdayOccurrence struct {
	ContactID string
	Summary   string
	Date      string
}

// ListBirthdaySourceCards scans Contact cards in workspaceID inside one read
// transaction and returns up to limit projected birthdays falling within
// [from, to] (inclusive). When more cards remain to scan, hasMore is true and
// lastID is the last Contact ID inspected for cursor pagination.
func (s *Service) ListBirthdaySourceCards(ctx context.Context, workspaceID string, from, to time.Time, afterID string, limit int) ([]BirthdayOccurrence, string, bool, error) {
	items := make([]BirthdayOccurrence, 0, limit)
	var (
		lastID  string
		hasMore bool
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		after := afterID
		for scanned := 0; ; {
			count := min(birthdayScanBatch, birthdayScanLimit-scanned+1)
			rows, err := q.ListBirthdaySourceCards(ctx, sqlcgen.ListBirthdaySourceCardsParams{
				WorkspaceID: workspaceID, AfterID: after, ScanLimit: int64(count),
			})
			if err != nil {
				return err
			}
			for _, row := range rows {
				if scanned == birthdayScanLimit {
					break
				}
				occurrence, ok := projectBirthday(row, from, to)
				if ok && len(items) == limit {
					break
				}
				if ok {
					items = append(items, occurrence)
				}
				after = row.ID
				scanned++
			}
			if len(rows) > 0 && after != rows[len(rows)-1].ID {
				lastID = after
				hasMore = true
				return nil
			}
			if len(rows) < count {
				return nil
			}
		}
	})
	return items, lastID, hasMore, err
}

func projectBirthday(row sqlcgen.ListBirthdaySourceCardsRow, from, to time.Time) (BirthdayOccurrence, bool) {
	month, day := Birthday(row.Card)
	if day == 0 {
		return BirthdayOccurrence{}, false
	}
	for year := from.Year(); year <= to.Year(); year++ {
		date := time.Date(year, month, day, 0, 0, 0, 0, time.UTC)
		// time.Date normalizes February 29 to March 1 in non-leap years.
		if date.Month() != month || date.Before(from) || date.After(to) {
			continue
		}
		return BirthdayOccurrence{
			ContactID: row.ID,
			Summary:   BirthdaySummary(row.FirstName, row.LastName, row.Organization, row.Card),
			Date:      date.Format(time.DateOnly),
		}, true
	}
	return BirthdayOccurrence{}, false
}

// BirthdaySummary formats the display title for a Contact's birthday entry
// (e.g. "Ada Lovelace’s birthday", falling back to "Birthday" when unnamed).
func BirthdaySummary(firstName, lastName, organization, card string) string {
	name := strings.TrimSpace(FormattedName(card))
	if name == "" {
		name = strings.TrimSpace(firstName + " " + lastName)
	}
	if name == "" {
		name = strings.TrimSpace(organization)
	}
	if name != "" {
		return name + "’s birthday"
	}
	return "Birthday"
}

// Accept both the basic vCard 4.0 and extended vCard 3.0 time formats.
// The time serves only to validate a date-time value. Its date is civil.
var birthdayTime = regexp.MustCompile(`^(?:[01][0-9]|2[0-3])(?::?[0-5][0-9](?::?(?:[0-5][0-9]|60)(?:[.,][0-9]+)?)?)?(?:Z|[+-](?:[01][0-9]|2[0-3])(?::?[0-5][0-9])?)?$`)

// Birthday returns the month and day of the first usable BDAY in a canonical
// vCard. Text and dates missing a month or day cannot place an occurrence.
func Birthday(card string) (time.Month, int) {
	_, month, day, ok := BirthdayDate(card)
	if !ok {
		return 0, 0
	}
	return month, day
}

// BirthdayDate returns the year, month, and day of the first usable BDAY in a
// canonical vCard. Yearless dates (--MM-DD / --MMDD) and unknown-year dates
// (0000-MM-DD) normalize to year 2000 so February 29 stays valid in RFC 5545.
func BirthdayDate(card string) (int, time.Month, int, bool) {
	for line := range cardLines(card) {
		// Skip unrelated properties before unfolding values such as large PHOTO data.
		headEnd := strings.IndexAny(line, ":;\r\n")
		if headEnd >= 0 && strings.ContainsRune(":;", rune(line[headEnd])) {
			grouped := strings.LastIndexByte(line[:headEnd], '.')
			if !strings.EqualFold(line[grouped+1:headEnd], "BDAY") {
				continue
			}
		}
		head, _, kind, value := property(line)
		if kind != "BDAY" {
			continue
		}
		valueKind := valueType(head)
		switch valueKind {
		case "", "date", "date-time", "date-and-or-time":
		default:
			continue
		}
		date, clock, hasTime := strings.Cut(strings.ToUpper(value), "T")
		if (hasTime && (valueKind == "date" || !birthdayTime.MatchString(clock))) || (!hasTime && valueKind == "date-time") {
			continue
		}
		// A leap year validates a month and day supplied without a year.
		yearless := false
		if monthDay, partial := strings.CutPrefix(date, "--"); partial {
			yearless = true
			switch len(monthDay) {
			case 4:
				date = "2000" + monthDay
			case 5:
				date = "2000-" + monthDay
			}
		}
		for _, layout := range []string{time.DateOnly, "20060102"} {
			if parsed, err := time.Parse(layout, date); err == nil {
				year := parsed.Year()
				if yearless || year <= 0 {
					year = 2000
				}
				return year, parsed.Month(), parsed.Day(), true
			}
		}
	}
	return 0, 0, 0, false
}
