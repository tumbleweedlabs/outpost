package calendar

import (
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/emersion/go-ical"
)

const (
	MaxImportBytes         = 5 << 20
	maxImportEvents        = 5000
	maxExpandedImportBytes = 32 << 20
	emptyCalendar          = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Calendar//EN\r\nEND:VCALENDAR\r\n"
)

type ImportWarning struct {
	Entry   int    `json:"entry" doc:"One-based VEVENT number in the file."`
	UID     string `json:"uid,omitempty"`
	Message string `json:"message"`
}

type ImportEvent struct {
	Entry int
	Payload
}

type Import struct {
	Components int
	Events     []ImportEvent
	Warnings   []ImportWarning
}

type calendarSpan struct {
	start, end int
}

type calendarObject struct {
	events []calendarSpan
	shared []calendarSpan
	closed bool
}

// calendarObjects separates raw VEVENTs from the surrounding calendar data.
// Shared data is the calendar's own properties and its VTIMEZONEs. METHOD and
// other component types (VTODO, VJOURNAL, VFREEBUSY) are left out, because a
// stored event must be a valid CalDAV object resource (RFC 4791 §4.1).
// A new event or calendar boundary also ends a damaged event, so it cannot
// consume subsequent valid entries.
func calendarObjects(raw string) (objects []calendarObject) {
	var object calendarObject
	var active, skipping bool
	var sharedStart, eventStart, otherDepth int
	addShared := func(end int) {
		if sharedStart < end {
			object.shared = append(object.shared, calendarSpan{sharedStart, end})
		}
	}
	finishObject := func(start, end int, closed bool) {
		if eventStart >= 0 {
			object.events = append(object.events, calendarSpan{eventStart, start})
			sharedStart = start
		}
		if skipping {
			sharedStart = start
		}
		addShared(end)
		object.closed = closed
		objects = append(objects, object)
		active = false
	}
	walkCalendarLines(raw, func(line string, start, end int) {
		if active && eventStart < 0 && otherDepth == 0 && isMethodLine(line) {
			addShared(start)
			sharedStart = end
			return
		}
		if !strings.EqualFold(line[:min(len(line), 6)], "BEGIN:") &&
			!strings.EqualFold(line[:min(len(line), 4)], "END:") {
			return
		}
		switch upper := strings.ToUpper(line); upper {
		case "BEGIN:VCALENDAR":
			if active {
				finishObject(start, start, false)
			}
			active, skipping = true, false
			object = calendarObject{}
			sharedStart, eventStart, otherDepth = start, -1, 0
		case "BEGIN:VEVENT":
			if !active || otherDepth != 0 {
				return
			}
			if eventStart >= 0 {
				object.events = append(object.events, calendarSpan{eventStart, start})
			} else {
				addShared(start)
			}
			eventStart = start
		case "END:VEVENT":
			if active && eventStart >= 0 {
				object.events = append(object.events, calendarSpan{eventStart, end})
				sharedStart, eventStart = end, -1
			}
		case "END:VCALENDAR":
			if active {
				finishObject(start, end, true)
			}
		default:
			if !active || eventStart >= 0 {
				return
			}
			if strings.HasPrefix(upper, "BEGIN:") {
				if otherDepth == 0 && upper != "BEGIN:VTIMEZONE" {
					addShared(start)
					skipping = true
				}
				otherDepth++
				return
			}
			otherDepth = max(0, otherDepth-1)
			if otherDepth == 0 && skipping {
				skipping = false
				sharedStart = end
			}
		}
	})
	if active {
		finishObject(len(raw), len(raw), false)
	}
	return objects
}

func isMethodLine(line string) bool {
	name, _, _ := strings.Cut(line, ":")
	name, _, _ = strings.Cut(name, ";")
	return strings.EqualFold(name, "METHOD")
}

func calendarBytes(raw string, shared, events []calendarSpan) string {
	var out strings.Builder
	for _, span := range shared {
		for len(events) > 0 && events[0].start < span.start {
			out.WriteString(raw[events[0].start:events[0].end])
			events = events[1:]
		}
		out.WriteString(raw[span.start:span.end])
	}
	for _, span := range events {
		out.WriteString(raw[span.start:span.end])
	}
	return out.String()
}

type importComponent struct {
	entry         int
	span          calendarSpan
	recurrenceKey string
}

type importSeries struct {
	master    *importComponent
	overrides []importComponent
}

func ParseImport(raw string) (Import, error) {
	result := Import{Warnings: []ImportWarning{}, Events: []ImportEvent{}}
	if !utf8.ValidString(raw) {
		return result, errors.New("the file must be UTF-8 iCalendar data")
	}
	raw = strings.TrimPrefix(raw, "\ufeff")
	objects := calendarObjects(raw)
	if len(objects) == 0 {
		return result, errors.New("expected an iCalendar object")
	}
	seen := make(map[string]bool)
	expanded := 0
	for _, object := range objects {
		groups := make(map[string]*importSeries)
		var order []string
		warn := func(entry int, uid, message string) {
			result.Warnings = append(result.Warnings, ImportWarning{entry, uid, message})
		}
		for _, span := range object.events {
			result.Components++
			if result.Components > maxImportEvents {
				return result, errors.New("the file exceeds 5,000 event components")
			}
			entry := result.Components
			uid, recurrenceKey, err := parseImportComponent(raw[span.start:span.end])
			if err != nil {
				warn(entry, uid, err.Error())
				continue
			}
			group := groups[uid]
			if group == nil {
				group = &importSeries{}
				groups[uid] = group
				order = append(order, uid)
			}
			component := importComponent{entry, span, recurrenceKey}
			switch {
			case recurrenceKey != "":
				group.overrides = append(group.overrides, component)
			case group.master != nil:
				warn(entry, uid, "Repeated master event for this UID.")
			default:
				group.master = &component
			}
		}
		for _, uid := range order {
			group := groups[uid]
			if group.master == nil {
				for _, override := range group.overrides {
					warn(override.entry, uid, "Recurrence exception has no valid master in this calendar object.")
				}
				continue
			}
			if seen[uid] {
				warn(group.master.entry, uid, "Repeated event UID in the file.")
				continue
			}
			spans := []calendarSpan{group.master.span}
			recurrences := make(map[string]bool)
			for _, override := range group.overrides {
				if recurrences[override.recurrenceKey] {
					warn(override.entry, uid, "Repeated recurrence exception for this UID.")
					continue
				}
				recurrences[override.recurrenceKey] = true
				spans = append(spans, override.span)
			}
			slices.SortFunc(spans, func(a, b calendarSpan) int { return a.start - b.start })
			eventRaw := calendarBytes(raw, object.shared, spans)
			if !object.closed {
				if !strings.HasSuffix(eventRaw, "\n") {
					eventRaw += "\r\n"
				}
				eventRaw += "END:VCALENDAR\r\n"
			}
			expanded += len(eventRaw)
			if expanded > maxExpandedImportBytes {
				return result, errors.New("the calendar data is too large when separated into individual events")
			}
			payload, err := Inspect(eventRaw)
			if err != nil {
				warn(group.master.entry, uid, err.Error())
				continue
			}
			result.Events = append(result.Events, ImportEvent{group.master.entry, payload})
			seen[uid] = true
		}
	}
	slices.SortFunc(result.Warnings, func(a, b ImportWarning) int { return a.Entry - b.Entry })
	return result, nil
}

func parseImportComponent(raw string) (uid, recurrenceKey string, err error) {
	if !strings.HasSuffix(raw, "\n") {
		raw += "\r\n"
	}
	cal, err := decodeCalendar("BEGIN:VCALENDAR\r\n" + raw + "END:VCALENDAR\r\n")
	if err != nil || len(cal.Children) != 1 || cal.Children[0].Name != ical.CompEvent {
		return "", "", errors.New("Malformed event component.")
	}
	props := cal.Children[0].Props
	uid, err = props.Text(ical.PropUID)
	if err != nil || strings.TrimSpace(uid) == "" || len(props.Values(ical.PropUID)) != 1 {
		return "", "", errors.New("Expected one event UID.")
	}
	for _, name := range []string{ical.PropDateTimeStart, ical.PropRecurrenceID} {
		prop := props.Get(name)
		if prop == nil {
			continue
		}
		value, zone, err := projectDateTime(prop)
		if err != nil || len(props.Values(name)) != 1 {
			return uid, "", errors.New("Invalid event start or recurrence identifier.")
		}
		if name == ical.PropRecurrenceID {
			recurrenceKey = value + "\x00" + zone
		}
	}
	if recurrenceKey == "" {
		if _, _, err := projectCalendar(cal, raw); err != nil {
			return uid, "", err
		}
	} else {
		status, _ := props.Text(ical.PropStatus)
		if props.Get(ical.PropDateTimeStart) == nil && !strings.EqualFold(status, "CANCELLED") {
			return uid, "", errors.New("Expected an exception start.")
		}
	}
	return uid, recurrenceKey, nil
}

// Export combines resources with identical calendar-level data. Distinct
// envelopes stay separate iCalendar objects so custom timezone definitions
// (even conflicting definitions for one TZID) keep their original meaning.
func Export(payloads []string) string {
	if len(payloads) == 0 {
		return emptyCalendar
	}
	type group struct {
		first   string
		trailer int
		events  strings.Builder
	}
	groups := make(map[string]*group)
	var ordered []*group
	for _, raw := range payloads {
		objects := calendarObjects(raw)
		if len(objects) != 1 || !objects[0].closed || len(objects[0].events) == 0 {
			ordered = append(ordered, &group{first: raw, trailer: len(raw)})
			continue
		}
		obj := objects[0]
		key := calendarBytes(raw, obj.shared, nil)
		g := groups[key]
		if g == nil {
			g = &group{first: raw, trailer: obj.events[len(obj.events)-1].end}
			groups[key] = g
			ordered = append(ordered, g)
			continue
		}
		for _, span := range obj.events {
			g.events.WriteString(raw[span.start:span.end])
		}
	}
	var out strings.Builder
	for _, g := range ordered {
		if out.Len() > 0 && !strings.HasSuffix(out.String(), "\n") {
			out.WriteString("\r\n")
		}
		out.WriteString(g.first[:g.trailer])
		out.WriteString(g.events.String())
		out.WriteString(g.first[g.trailer:])
	}
	return out.String()
}
