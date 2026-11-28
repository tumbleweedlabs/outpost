package contacts

import (
	"regexp"
	"strings"
	"time"
)

// Accept both the basic vCard 4.0 and extended vCard 3.0 time formats.
// The time serves only to validate a date-time value. Its date is civil.
var birthdayTime = regexp.MustCompile(`^(?:[01][0-9]|2[0-3])(?::?[0-5][0-9](?::?(?:[0-5][0-9]|60)(?:[.,][0-9]+)?)?)?(?:Z|[+-](?:[01][0-9]|2[0-3])(?::?[0-5][0-9])?)?$`)

// Birthday returns the month and day of the first usable BDAY in a canonical
// vCard. Text and dates missing a month or day cannot place an occurrence.
func Birthday(card string) (time.Month, int) {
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
		if monthDay, partial := strings.CutPrefix(date, "--"); partial {
			switch len(monthDay) {
			case 4:
				date = "2000" + monthDay
			case 5:
				date = "2000-" + monthDay
			}
		}
		for _, layout := range []string{time.DateOnly, "20060102"} {
			if parsed, err := time.Parse(layout, date); err == nil {
				return parsed.Month(), parsed.Day()
			}
		}
	}
	return 0, 0
}
