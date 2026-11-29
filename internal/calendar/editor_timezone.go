package calendar

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

const generatedTimezone = "X-OUTPOST-GENERATED-TIMEZONE"

// includeEditorTimezones refreshes Outpost's observances even after a DAV
// client has saved the event or a server has changed its IANA database.
// Definitions supplied by other clients keep their original bytes.
func includeEditorTimezones(cal *ical.Calendar, edited Payload) string {
	zones := []string{edited.Details.Timezone, edited.Details.EndTimezone}
	definitions := make(map[string]string)
	for _, zone := range zones {
		if zone == "" || zone == "UTC" || zone == "Local" || definitions[zone] != "" {
			continue
		}
		if loc, err := time.LoadLocation(zone); err == nil {
			definitions[zone] = editorTimezone(edited, zone, loc)
		}
	}
	replacements := make(map[int]string)
	zoneIndex := 0
	for _, child := range cal.Children {
		if child.Name != ical.CompTimezone {
			continue
		}
		zone, _ := child.Props.Text(ical.PropTimezoneID)
		definition := definitions[zone]
		marker := child.Props.Get(generatedTimezone)
		if marker != nil && marker.Value == "TRUE" &&
			(definition != "" || !hasTimezoneReference(cal.Component, zone)) {
			replacements[zoneIndex] = definition
		}
		delete(definitions, zone)
		zoneIndex++
	}
	var additional strings.Builder
	for _, zone := range zones {
		additional.WriteString(definitions[zone])
		delete(definitions, zone)
	}
	if len(replacements) == 0 && additional.Len() == 0 {
		return edited.Raw
	}
	return spliceEditorTimezones(edited.Raw, replacements, additional.String())
}

// Replace only complete top-level timezone components, in decoder order.
func spliceEditorTimezones(raw string, replacements map[int]string, additional string) string {
	var out strings.Builder
	depth, zoneIndex, zoneStart, copied := 0, 0, 0, 0
	walkCalendarLines(raw, func(line string, start, end int) {
		upper := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(upper, "BEGIN:"):
			if depth == 1 && upper == "BEGIN:VTIMEZONE" {
				zoneStart = start
			}
			depth++
		case strings.HasPrefix(upper, "END:"):
			depth--
			if depth == 1 && upper == "END:VTIMEZONE" {
				if definition, replace := replacements[zoneIndex]; replace {
					out.WriteString(raw[copied:zoneStart])
					out.WriteString(definition)
					copied = end
				}
				zoneIndex++
			}
			if depth == 0 && upper == "END:VCALENDAR" {
				out.WriteString(raw[copied:start])
				out.WriteString(additional)
				copied = start
			}
		}
	})
	out.WriteString(raw[copied:])
	return out.String()
}

func hasTimezoneReference(component *ical.Component, zone string) bool {
	for _, props := range component.Props {
		for _, prop := range props {
			if prop.Params.Get(ical.ParamTimezoneID) == zone {
				return true
			}
		}
	}
	for _, child := range component.Children {
		if hasTimezoneReference(child, zone) {
			return true
		}
	}
	return false
}

// Include the offsets active at the event and the future transitions a
// recurring event can encounter. Imported definitions are handled by the caller.
func editorTimezone(payload Payload, zone string, loc *time.Location) string {
	var first, last time.Time
	found := false
	for _, endpoint := range []struct{ zone, value string }{
		{payload.Details.Timezone, payload.Start}, {payload.Details.EndTimezone, payload.End},
	} {
		if endpoint.zone != zone {
			continue
		}
		at, err := time.Parse(time.RFC3339, endpoint.value)
		if err != nil {
			continue
		}
		if !found || at.Before(first) {
			first = at
		}
		if !found || at.After(last) {
			last = at
		}
		found = true
	}
	if !found {
		return ""
	}
	return timezoneDefinition(zone, loc, first, last, payload.Recurring)
}

// TimezoneDefinition returns a VTIMEZONE for an IANA zone with the offsets
// active from first to last, or every later transition for a recurring
// event. It is empty for a zone this runtime does not know.
func TimezoneDefinition(zone string, first, last time.Time, recurring bool) string {
	loc, err := time.LoadLocation(zone)
	if err != nil || zone == "" || zone == "UTC" || zone == "Local" {
		return ""
	}
	return timezoneDefinition(zone, loc, first, last, recurring)
}

func timezoneDefinition(zone string, loc *time.Location, first, last time.Time, recurring bool) string {
	var out strings.Builder
	out.WriteString("BEGIN:VTIMEZONE\r\n")
	writeContentLine(&out, "TZID:"+zone)
	writeContentLine(&out, generatedTimezone+":TRUE")
	first = first.Add(-48 * time.Hour)
	if recurring {
		writeSeriesObservances(&out, loc, first)
	} else {
		for _, transition := range editorObservances(loc, first, last) {
			transition.write(&out, "")
		}
	}
	out.WriteString("END:VTIMEZONE\r\n")
	return out.String()
}

func utcOffset(seconds int) string {
	sign := '+'
	if seconds < 0 {
		sign, seconds = '-', -seconds
	}
	offset := fmt.Sprintf("%c%02d%02d", sign, seconds/3600, seconds/60%60)
	if seconds%60 != 0 {
		offset += fmt.Sprintf("%02d", seconds%60)
	}
	return offset
}

type editorObservance struct {
	wall     time.Time
	from, to int
	kind     string
}

func (o editorObservance) write(out *strings.Builder, rule string) {
	fmt.Fprintf(out, "BEGIN:%s\r\nDTSTART:%s\r\nTZOFFSETFROM:%s\r\nTZOFFSETTO:%s\r\n",
		o.kind, o.wall.Format(icalDateTime), utcOffset(o.from), utcOffset(o.to))
	if rule != "" {
		writeContentLine(out, "RRULE:FREQ=YEARLY;BYMONTH="+strconv.Itoa(int(o.wall.Month()))+";"+rule)
	}
	fmt.Fprintf(out, "END:%s\r\n", o.kind)
}

// Include the preceding offset for gaps and folds. Future POSIX tzdata can
// also expose artificial year boundaries, which do not change an offset.
func editorObservances(loc *time.Location, first, last time.Time) []editorObservance {
	var result []editorObservance
	for at := first.In(loc); ; {
		boundary, next := at.ZoneBounds()
		_, to := at.Zone()
		from := to
		if boundary.IsZero() {
			boundary = at
		} else {
			_, from = boundary.Add(-time.Second).In(loc).Zone()
		}
		wall := boundary.UTC().Add(time.Duration(from) * time.Second)
		if wall.Year() < 0 {
			wall = time.Date(0, time.January, 1, 0, 0, 0, 0, time.UTC)
		}
		kind := ical.CompTimezoneStandard
		if at.IsDST() {
			kind = ical.CompTimezoneDaylight
		}
		previous := editorObservance{}
		if len(result) > 0 {
			previous = result[len(result)-1]
		}
		if wall.Year() <= 9999 && (len(result) == 0 ||
			(wall.After(previous.wall) && (from != to || previous.kind != kind))) {
			result = append(result, editorObservance{wall, from, to, kind})
		}
		if next.IsZero() {
			break
		}
		// Go's projected future bounds can end a day early in leap years.
		if !next.After(at) {
			next = time.Date(at.UTC().Year()+1, time.January, 1, 0, 0, 0, 0, time.UTC).In(loc)
		}
		if next.After(last) {
			break
		}
		at = next
	}
	return result
}

func writeSeriesObservances(out *strings.Builder, loc *time.Location, first time.Time) {
	// POSIX future transitions repeat over the Gregorian 400-year cycle.
	// Verify a complete cycle before writing perpetual rules for that zone.
	tailYear := max(2051, first.UTC().Year()+1)
	last := time.Date(min(tailYear+400, 10000), time.January, 2, 0, 0, 0, 0, time.UTC)
	observances := editorObservances(loc, first, last)
	tail := make([][]editorObservance, 400)
	for _, transition := range observances {
		year := transition.wall.Year() - tailYear
		if year >= 0 && year < len(tail) {
			tail[year] = append(tail[year], transition)
		}
	}
	rules := recurringObservanceRules(tail)
	if len(rules) > 0 {
		prior := 0
		for prior < len(observances) && observances[prior].wall.Year() < tailYear {
			prior++
		}
		writeExplicitObservances(out, observances[:prior])
		for i, transition := range tail[0] {
			transition.write(out, rules[i])
		}
		return
	}
	// Zones without a perpetual rule have a finite transition table. The
	// fallback also covers POSIX dates that cannot be represented as an
	// ordinal weekday or a fixed day of the month.
	if len(tail[len(tail)-1]) > 0 {
		observances = editorObservances(loc, first, time.Date(10000, time.January, 2, 0, 0, 0, 0, time.UTC))
	}
	writeExplicitObservances(out, observances)
}

func recurringObservanceRules(years [][]editorObservance) []string {
	if len(years[0]) == 0 {
		return nil
	}
	rules := make([]string, len(years[0]))
	for i, seed := range years[0] {
		fixedDay, ordinal, reverse, sameWeekday := true, true, true, true
		firstDay, lastDay := seed.wall.Day(), seed.wall.Day()
		for _, year := range years[1:] {
			if len(year) != len(years[0]) {
				return nil
			}
			o := year[i]
			if o.from != seed.from || o.to != seed.to || o.kind != seed.kind ||
				o.wall.Month() != seed.wall.Month() || o.wall.Format(time.TimeOnly) != seed.wall.Format(time.TimeOnly) {
				return nil
			}
			fixedDay = fixedDay && o.wall.Day() == seed.wall.Day()
			sameWeekday = sameWeekday && o.wall.Weekday() == seed.wall.Weekday()
			firstDay, lastDay = min(firstDay, o.wall.Day()), max(lastDay, o.wall.Day())
			ordinal = ordinal && sameWeekday && weekdayOrdinal(o.wall) == weekdayOrdinal(seed.wall)
			reverse = reverse && sameWeekday && reverseWeekdayOrdinal(o.wall) == reverseWeekdayOrdinal(seed.wall)
		}
		day := weekdayCodes[seed.wall.Weekday()]
		switch {
		case fixedDay:
			rules[i] = "BYMONTHDAY=" + strconv.Itoa(seed.wall.Day())
		case ordinal:
			rules[i] = "BYDAY=" + strconv.Itoa(weekdayOrdinal(seed.wall)) + day
		case reverse:
			rules[i] = "BYDAY=" + strconv.Itoa(reverseWeekdayOrdinal(seed.wall)) + day
		case sameWeekday && lastDay-firstDay < 7:
			var days []string
			for n := firstDay; n <= lastDay; n++ {
				days = append(days, strconv.Itoa(n))
			}
			rules[i] = "BYDAY=" + day + ";BYMONTHDAY=" + strings.Join(days, ",")
		default:
			return nil
		}
	}
	return rules
}

func weekdayOrdinal(at time.Time) int {
	return (at.Day()-1)/7 + 1
}

func reverseWeekdayOrdinal(at time.Time) int {
	last := time.Date(at.Year(), at.Month()+1, 0, 0, 0, 0, 0, time.UTC)
	return -(last.Day()-at.Day())/7 - 1
}

func writeExplicitObservances(out *strings.Builder, transitions []editorObservance) {
	type offsetChange struct {
		from, to int
		kind     string
	}
	// Each RDATE shares the preceding DTSTART's offset change.
	dates := map[offsetChange][]time.Time{}
	var order []offsetChange
	for _, transition := range transitions {
		key := offsetChange{transition.from, transition.to, transition.kind}
		if len(dates[key]) == 0 {
			order = append(order, key)
		}
		dates[key] = append(dates[key], transition.wall)
	}
	for _, key := range order {
		set := dates[key]
		fmt.Fprintf(out, "BEGIN:%s\r\nDTSTART:%s\r\nTZOFFSETFROM:%s\r\nTZOFFSETTO:%s\r\n",
			key.kind, set[0].Format(icalDateTime), utcOffset(key.from), utcOffset(key.to))
		for _, at := range set[1:] {
			writeContentLine(out, "RDATE:"+at.Format(icalDateTime))
		}
		fmt.Fprintf(out, "END:%s\r\n", key.kind)
	}
}
