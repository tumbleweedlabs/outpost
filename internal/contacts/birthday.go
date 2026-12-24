package contacts

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// BirthdayOccurrence is a projected annual all-day birthday occurrence derived
// from a Contact's vCard.
type BirthdayOccurrence struct {
	ContactID string
	Summary   string
	Date      string
}

type birthdaySegment struct {
	year      int
	startMMDD int64
	endMMDD   int64
	leapYear  int64
}

func isLeapYear(year int) bool {
	return time.Date(year, time.February, 29, 0, 0, 0, 0, time.UTC).Month() == time.February
}

func birthdaySegments(from, to time.Time) []birthdaySegment {
	segments := make([]birthdaySegment, 0, to.Year()-from.Year()+1)
	for year := from.Year(); year <= to.Year(); year++ {
		startMMDD := int64(101)
		if year == from.Year() {
			startMMDD = int64(from.Month())*100 + int64(from.Day())
		}
		endMMDD := int64(1231)
		if year == to.Year() {
			endMMDD = int64(to.Month())*100 + int64(to.Day())
		}
		leap := int64(0)
		if isLeapYear(year) {
			leap = 1
		}
		segments = append(segments, birthdaySegment{
			year:      year,
			startMMDD: startMMDD,
			endMMDD:   endMMDD,
			leapYear:  leap,
		})
	}
	return segments
}

// ListBirthdayOccurrences queries the indexed contact_birthdays projection in
// one read transaction and returns up to limit chronological birthday
// occurrences falling within [from, to] (inclusive). When resuming with a
// cursor, pass the last returned occurrence's date (YYYY-MM-DD) and Contact ID.
func (s *Service) ListBirthdayOccurrences(ctx context.Context, workspaceID string, from, to time.Time, afterDate, afterID string, limit int) ([]BirthdayOccurrence, string, string, bool, error) {
	segments := birthdaySegments(from, to)
	hasCursor := afterDate != ""
	var (
		afterYear int
		afterMMDD int64
	)
	if hasCursor {
		parsed, err := time.Parse(time.DateOnly, afterDate)
		if err != nil {
			return nil, "", "", false, err
		}
		afterYear = parsed.Year()
		afterMMDD = int64(parsed.Month())*100 + int64(parsed.Day())
	}

	items := make([]BirthdayOccurrence, 0, limit)
	var (
		lastDate string
		lastID   string
		hasMore  bool
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, seg := range segments {
			minMMDD := seg.startMMDD
			var (
				qAfterMMDD int64
				qAfterID   string
			)
			if hasCursor {
				if seg.year < afterYear {
					continue
				}
				if seg.year == afterYear {
					if afterMMDD > seg.endMMDD {
						continue
					}
					if afterMMDD > minMMDD {
						minMMDD = afterMMDD
					}
					qAfterMMDD = afterMMDD
					qAfterID = afterID
				}
			}
			need := limit - len(items)
			queryLimit := int64(need + 1)
			if need == 0 {
				queryLimit = 1
			}
			rows, err := q.ListContactBirthdaysInRange(ctx, sqlcgen.ListContactBirthdaysInRangeParams{
				WorkspaceID:    workspaceID,
				MinMmdd:        minMMDD,
				MaxMmdd:        seg.endMMDD,
				IncludeLeapDay: seg.leapYear,
				AfterMmdd:      qAfterMMDD,
				AfterID:        qAfterID,
				PageLimit:      queryLimit,
			})
			if err != nil {
				return err
			}
			for _, row := range rows {
				if len(items) == limit {
					hasMore = true
					return nil
				}
				dateStr := fmt.Sprintf("%04d-%02d-%02d", seg.year, row.BirthMonth, row.BirthDay)
				items = append(items, BirthdayOccurrence{
					ContactID: row.ContactID,
					Summary:   row.Summary,
					Date:      dateStr,
				})
				lastDate = dateStr
				lastID = row.ContactID
			}
		}
		return nil
	})
	return items, lastDate, lastID, hasMore, err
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
