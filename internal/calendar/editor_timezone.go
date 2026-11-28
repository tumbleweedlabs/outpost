package calendar

import (
	"fmt"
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

// A single event needs the observances active at its start and end, including
// transitions during a multi-day event. Series use their own recurrence path.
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

	var out strings.Builder
	out.WriteString("BEGIN:VTIMEZONE\r\n")
	writeContentLine(&out, "TZID:"+zone)
	writeContentLine(&out, generatedTimezone+":TRUE")
	// Include the previous offset for wall-clock times in gaps and folds.
	for at := first.Add(-48 * time.Hour).In(loc); ; {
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
		fmt.Fprintf(&out, "BEGIN:%s\r\nDTSTART:%s\r\nTZOFFSETFROM:%s\r\nTZOFFSETTO:%s\r\nEND:%s\r\n",
			kind, wall.Format("20060102T150405"), utcOffset(from), utcOffset(to), kind)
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
