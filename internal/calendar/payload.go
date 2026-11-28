// Package calendar owns the canonical iCalendar payload and its Agenda projection.
package calendar

import (
	"errors"
	"io"
	"strings"
	"time"
	_ "time/tzdata" // Resolve IANA time zones in the standalone binary and Docker image.

	"github.com/emersion/go-ical"
)

var ErrRecurring = errors.New("recurring events require a series editor")

type Payload struct {
	Raw           string
	UID           string
	Summary       string
	Start         string
	StartZone     string
	EditableStart bool
	Recurring     bool
}

type Fields struct {
	Summary *string `json:"summary,omitempty" maxLength:"255"`
	Start   *string `json:"start,omitempty" doc:"Date (YYYY-MM-DD) or floating local date and time (YYYY-MM-DDTHH:MM[:SS])."`
}

func Create(raw, uid string, fields Fields, now time.Time) (Payload, error) {
	if raw != "" {
		if fields.Summary != nil || fields.Start != nil {
			return Payload{}, errors.New("supply iCalendar or event fields")
		}
		_, _, result, err := decode(raw)
		return result, err
	}
	cal := ical.NewCalendar()
	cal.Props.SetText(ical.PropVersion, "2.0")
	cal.Props.SetText(ical.PropProductID, "-//Outpost//Calendar//EN")
	event := ical.NewEvent()
	event.Props.SetText(ical.PropUID, uid)
	event.Props.SetDateTime(ical.PropDateTimeStamp, now.UTC())
	cal.Children = append(cal.Children, event.Component)
	if fields.Summary == nil || fields.Start == nil {
		return Payload{}, errors.New("summary and start are required")
	}
	return patch(cal, *event, fields, "")
}

func Patch(raw string, fields Fields) (Payload, error) {
	cal, event, result, err := decode(raw)
	if err != nil {
		return Payload{}, err
	}
	if result.Recurring {
		return Payload{}, ErrRecurring
	}
	return patch(cal, event, fields, raw)
}

func Inspect(raw string) (Payload, error) {
	_, _, result, err := decode(raw)
	return result, err
}

func decode(raw string) (*ical.Calendar, ical.Event, Payload, error) {
	decoder := ical.NewDecoder(strings.NewReader(raw))
	cal, err := decoder.Decode()
	if err != nil {
		return nil, ical.Event{}, Payload{}, errors.New("invalid iCalendar payload")
	}
	if _, err := decoder.Decode(); !errors.Is(err, io.EOF) {
		return nil, ical.Event{}, Payload{}, errors.New("expected one iCalendar object")
	}
	var master ical.Event
	events := cal.Events()
	for _, event := range events {
		if event.Props.Get(ical.PropRecurrenceID) != nil {
			continue
		}
		if master.Component != nil {
			return nil, ical.Event{}, Payload{}, errors.New("expected one master event")
		}
		master = event
	}
	if master.Component == nil {
		return nil, ical.Event{}, Payload{}, errors.New("expected a master event")
	}
	uid, err := master.Props.Text(ical.PropUID)
	if err != nil || uid == "" || len(master.Props.Values(ical.PropUID)) != 1 {
		return nil, ical.Event{}, Payload{}, errors.New("expected one event UID")
	}
	for _, event := range events {
		eventUID, err := event.Props.Text(ical.PropUID)
		if err != nil || eventUID != uid {
			return nil, ical.Event{}, Payload{}, errors.New("exceptions must share the master UID")
		}
	}
	start := master.Props.Get(ical.PropDateTimeStart)
	if start == nil || len(master.Props.Values(ical.PropDateTimeStart)) != 1 {
		return nil, ical.Event{}, Payload{}, errors.New("expected one event start")
	}
	startValue, startZone, err := projectStart(start)
	if err != nil {
		return nil, ical.Event{}, Payload{}, err
	}
	summary, err := master.Props.Text(ical.PropSummary)
	if err != nil {
		return nil, ical.Event{}, Payload{}, errors.New("invalid event summary")
	}
	recurring := len(events) > 1
	for _, prop := range []string{"RRULE", "RDATE", "EXRULE", "EXDATE"} {
		recurring = recurring || master.Props.Get(prop) != nil
	}
	return cal, master, Payload{
		Raw: raw, UID: uid, Summary: summary, Start: startValue, StartZone: startZone,
		EditableStart: !recurring && canChangeStart(master, start), Recurring: recurring,
	}, nil
}

func projectStart(start *ical.Prop) (value, unresolvedZone string, err error) {
	switch start.ValueType() {
	case ical.ValueDate:
		at, err := time.Parse("20060102", start.Value)
		if err == nil {
			return at.Format("2006-01-02"), "", nil
		}
	case ical.ValueDateTime:
		zone := start.Params.Get(ical.ParamTimezoneID)
		if strings.HasSuffix(start.Value, "Z") {
			at, err := time.Parse("20060102T150405Z", start.Value)
			if err == nil {
				return at.Format(time.RFC3339), "", nil
			}
			break
		}
		wall, err := time.Parse("20060102T150405", start.Value)
		if err != nil {
			break
		}
		if zone != "" && zone != "Local" {
			if loc, err := time.LoadLocation(zone); err == nil {
				return zonedStart(wall, loc).Format(time.RFC3339), "", nil
			}
		}
		// Preserve custom TZID starts and show their source zone in the Agenda.
		return wall.Format("2006-01-02T15:04:05"), zone, nil
	}
	return "", "", errors.New("invalid event start")
}

// RFC 5545 uses the earlier offset for repeated and skipped wall-clock times.
func zonedStart(wall time.Time, loc *time.Location) time.Time {
	at := time.Date(wall.Year(), wall.Month(), wall.Day(), wall.Hour(), wall.Minute(), wall.Second(), 0, loc)
	_, offset := at.Zone()
	before, after := at.ZoneBounds()
	for _, boundary := range []time.Time{before, after} {
		if boundary.IsZero() {
			continue
		}
		_, oldOffset := boundary.Add(-time.Second).In(loc).Zone()
		_, newOffset := boundary.In(loc).Zone()
		oldWall := boundary.UTC().Add(time.Duration(oldOffset) * time.Second)
		newWall := boundary.UTC().Add(time.Duration(newOffset) * time.Second)
		lo, hi := oldWall, newWall
		if hi.Before(lo) {
			lo, hi = hi, lo
		}
		if !wall.Before(lo) && wall.Before(hi) {
			offset = oldOffset
			break
		}
	}
	return wall.Add(-time.Duration(offset) * time.Second)
}

func canChangeStart(event ical.Event, start *ical.Prop) bool {
	return event.Props.Get(ical.PropDateTimeEnd) == nil && event.Props.Get(ical.PropDuration) == nil &&
		start.Params.Get(ical.ParamTimezoneID) == "" && !strings.HasSuffix(start.Value, "Z")
}

func patch(cal *ical.Calendar, event ical.Event, fields Fields, original string) (Payload, error) {
	if fields.Summary != nil {
		title := strings.TrimSpace(*fields.Summary)
		if title == "" || strings.ContainsRune(title, '\r') {
			return Payload{}, errors.New("invalid event summary")
		}
		if prop := event.Props.Get(ical.PropSummary); prop != nil {
			prop.SetText(title)
			event.Props.Set(prop)
		} else {
			event.Props.SetText(ical.PropSummary, title)
		}
	}
	if fields.Start != nil {
		start, err := time.Parse("2006-01-02", *fields.Start)
		allDay := err == nil
		if !allDay {
			value := *fields.Start
			if len(value) == len("2006-01-02T15:04") {
				value += ":00"
			}
			start, err = time.Parse("2006-01-02T15:04:05", value)
			if err != nil {
				return Payload{}, errors.New("invalid event start")
			}
		}
		old := event.Props.Get(ical.PropDateTimeStart)
		if old != nil && !canChangeStart(event, old) {
			return Payload{}, errors.New("this event’s start requires a timezone or duration editor")
		}
		if allDay {
			event.Props.SetDate(ical.PropDateTimeStart, start)
		} else {
			prop := ical.NewProp(ical.PropDateTimeStart)
			prop.Value = start.Format("20060102T150405")
			event.Props.Set(prop)
		}
	}
	if original != "" {
		replacements := map[string]string{}
		if fields.Summary != nil {
			replacements["SUMMARY"] = event.Props.Get(ical.PropSummary).Value
		}
		if fields.Start != nil {
			start := event.Props.Get(ical.PropDateTimeStart)
			key := "DTSTART"
			if start.ValueType() == ical.ValueDate {
				key += ";VALUE=DATE"
			}
			replacements["DTSTART"] = key + ":" + start.Value
		}
		return Inspect(patchContentLines(original, replacements))
	}
	var raw strings.Builder
	if err := ical.NewEncoder(&raw).Encode(cal); err != nil {
		return Payload{}, errors.New("invalid iCalendar event")
	}
	return Inspect(raw.String())
}

// patchContentLines replaces only top-level VEVENT fields. Keep untouched
// physical lines, including folds, parameters, custom components and alarms.
func patchContentLines(raw string, replacements map[string]string) string {
	var out strings.Builder
	lines := strings.SplitAfter(raw, "\n")
	depth := 0
	inEvent := false
	for i := 0; i < len(lines); {
		j := i + 1
		line := strings.TrimRight(lines[i], "\r\n")
		for j < len(lines) && (strings.HasPrefix(lines[j], " ") || strings.HasPrefix(lines[j], "\t")) {
			line += strings.TrimRight(lines[j][1:], "\r\n")
			j++
		}
		upper := strings.ToUpper(line)
		if upper == "BEGIN:VEVENT" && depth == 1 {
			inEvent = true
		}
		if inEvent && depth == 2 {
			nameEnd := strings.IndexAny(upper, ";:")
			if upper == "END:VEVENT" {
				if summary, ok := replacements["SUMMARY"]; ok {
					out.WriteString("SUMMARY:" + summary + "\r\n")
				}
				inEvent = false
			} else if nameEnd >= 0 {
				name := upper[:nameEnd]
				if value, ok := replacements[name]; ok {
					if name == "SUMMARY" {
						// The delimiter can occur inside a quoted parameter.
						quoted := false
						for k := nameEnd; k < len(line); k++ {
							if line[k] == '"' {
								quoted = !quoted
							}
							if line[k] == ':' && !quoted {
								value = line[:k+1] + value
								break
							}
						}
					}
					out.WriteString(value + "\r\n")
					delete(replacements, name)
					i = j
					continue
				}
			}
		}
		if strings.HasPrefix(upper, "BEGIN:") {
			depth++
		}
		if strings.HasPrefix(upper, "END:") {
			depth--
		}
		for _, physical := range lines[i:j] {
			out.WriteString(physical)
		}
		i = j
	}
	return out.String()
}
