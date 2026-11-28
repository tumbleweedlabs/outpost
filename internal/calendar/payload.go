// Package calendar owns the canonical iCalendar payload and its read projection.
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
	End           string
	EndZone       string
	EditableStart bool
	Recurring     bool
	Details
}

func Create(raw, uid string, fields Fields, now time.Time) (Payload, error) {
	if raw != "" {
		if !fields.empty() {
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
	var rawEvent strings.Builder
	if err := ical.NewEncoder(&rawEvent).Encode(cal); err != nil {
		return Payload{}, errors.New("invalid iCalendar event")
	}
	return patch(*event, Payload{}, fields, rawEvent.String())
}

func Patch(raw string, fields Fields) (Payload, error) {
	_, event, result, err := decode(raw)
	if err != nil {
		return Payload{}, err
	}
	if result.Recurring {
		return Payload{}, ErrRecurring
	}
	return patch(event, result, fields, raw)
}

func Inspect(raw string) (Payload, error) {
	_, _, result, err := decode(raw)
	return result, err
}

func decode(raw string) (*ical.Calendar, ical.Event, Payload, error) {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return nil, ical.Event{}, Payload{}, err
	}
	event, payload, err := projectCalendar(cal, raw)
	return cal, event, payload, err
}

func decodeCalendar(raw string) (*ical.Calendar, error) {
	decoder := ical.NewDecoder(strings.NewReader(raw))
	cal, err := decoder.Decode()
	if err != nil {
		return nil, errors.New("invalid iCalendar payload")
	}
	if _, err := decoder.Decode(); !errors.Is(err, io.EOF) {
		return nil, errors.New("expected one iCalendar object")
	}
	return cal, nil
}

func projectCalendar(cal *ical.Calendar, raw string) (ical.Event, Payload, error) {
	var master ical.Event
	events := cal.Events()
	for _, event := range events {
		if event.Props.Get(ical.PropRecurrenceID) != nil {
			continue
		}
		if master.Component != nil {
			return ical.Event{}, Payload{}, errors.New("expected one master event")
		}
		master = event
	}
	if master.Component == nil {
		return ical.Event{}, Payload{}, errors.New("expected a master event")
	}
	uid, err := master.Props.Text(ical.PropUID)
	if err != nil || uid == "" || len(master.Props.Values(ical.PropUID)) != 1 {
		return ical.Event{}, Payload{}, errors.New("expected one event UID")
	}
	for _, event := range events {
		eventUID, err := event.Props.Text(ical.PropUID)
		if err != nil || eventUID != uid {
			return ical.Event{}, Payload{}, errors.New("exceptions must share the master UID")
		}
	}
	start := master.Props.Get(ical.PropDateTimeStart)
	if start == nil || len(master.Props.Values(ical.PropDateTimeStart)) != 1 {
		return ical.Event{}, Payload{}, errors.New("expected one event start")
	}
	startValue, startZone, err := projectDateTime(start)
	if err != nil {
		return ical.Event{}, Payload{}, err
	}
	summary, err := master.Props.Text(ical.PropSummary)
	if err != nil {
		return ical.Event{}, Payload{}, errors.New("invalid event summary")
	}
	recurring := len(events) > 1
	for _, prop := range []string{"RRULE", "RDATE", "EXRULE", "EXDATE"} {
		recurring = recurring || master.Props.Get(prop) != nil
	}
	end, endZone := projectEnd(master, start, startValue, startZone)
	return master, Payload{
		Raw: raw, UID: uid, Summary: summary, Start: startValue, StartZone: startZone, End: end, EndZone: endZone,
		EditableStart: !recurring && canChangeStart(master, start), Recurring: recurring,
		Details: projectDetails(master, start, startValue, end, endZone),
	}, nil
}

func projectDateTime(prop *ical.Prop) (value, unresolvedZone string, err error) {
	switch prop.ValueType() {
	case ical.ValueDate:
		at, err := time.Parse("20060102", prop.Value)
		if err == nil {
			return at.Format("2006-01-02"), "", nil
		}
	case ical.ValueDateTime:
		zone := prop.Params.Get(ical.ParamTimezoneID)
		if strings.HasSuffix(prop.Value, "Z") {
			at, err := time.Parse("20060102T150405Z", prop.Value)
			if err == nil {
				return at.Format(time.RFC3339), "", nil
			}
			break
		}
		wall, err := time.Parse("20060102T150405", prop.Value)
		if err != nil {
			break
		}
		if zone != "" && zone != "Local" {
			if loc, err := time.LoadLocation(zone); err == nil {
				return zonedStart(wall, loc).Format(time.RFC3339), "", nil
			}
		}
		// Keep custom TZIDs as wall times with their source zone.
		return wall.Format("2006-01-02T15:04:05"), zone, nil
	}
	return "", "", errors.New("invalid event date or time")
}

func projectEnd(event ical.Event, start *ical.Prop, startValue, startZone string) (string, string) {
	allDay := start.ValueType() == ical.ValueDate
	if end := event.Props.Get(ical.PropDateTimeEnd); end != nil {
		value, zone, err := projectDateTime(end)
		sameClock := strings.HasSuffix(startValue, "Z") == strings.HasSuffix(value, "Z") && startZone == zone
		if err == nil && end.ValueType() == start.ValueType() && (!sameClock || value > startValue) {
			return value, zone
		}
	} else if duration := event.Props.Get(ical.PropDuration); duration != nil {
		if value := endFromDuration(start, duration, startValue); value != "" {
			return value, startZone
		}
	}
	// Older payloads can carry an unusable end. Retain the event and use the
	// RFC 5545 defaults: one day for a DATE and zero duration for a DATE-TIME.
	if allDay {
		day, _ := time.Parse(time.DateOnly, startValue)
		return day.AddDate(0, 0, 1).Format(time.DateOnly), ""
	}
	return startValue, startZone
}

func endFromDuration(start, duration *ical.Prop, startValue string) string {
	total, err := duration.Duration()
	if err != nil || total <= 0 {
		return ""
	}
	// Days and weeks are nominal calendar days. Exact hours, minutes and
	// seconds are added after resolving the resulting local day across DST.
	days := 0
	if nominal, _, _ := strings.Cut(strings.ToUpper(duration.Value), "T"); nominal != "P" && nominal != "+P" {
		part := *duration
		part.Value = nominal
		dayDuration, err := part.Duration()
		if err != nil || dayDuration < 0 || dayDuration > total {
			return ""
		}
		days = int(dayDuration / (24 * time.Hour))
		total -= dayDuration
	}
	if start.ValueType() == ical.ValueDate {
		if total != 0 || days == 0 {
			return ""
		}
		day, _ := time.Parse(time.DateOnly, startValue)
		return day.AddDate(0, 0, days).Format(time.DateOnly)
	}
	if strings.HasSuffix(startValue, "Z") {
		instant, _ := time.Parse(time.RFC3339, startValue)
		zone := start.Params.Get(ical.ParamTimezoneID)
		if !strings.HasSuffix(start.Value, "Z") && days > 0 {
			loc, err := time.LoadLocation(zone)
			if err != nil {
				return ""
			}
			wall, _ := time.Parse("20060102T150405", start.Value)
			instant = zonedStart(wall.AddDate(0, 0, days), loc)
			days = 0
		}
		return instant.AddDate(0, 0, days).Add(total).Format(time.RFC3339)
	}
	wall, _ := time.Parse("2006-01-02T15:04:05", startValue)
	return wall.AddDate(0, 0, days).Add(total).Format("2006-01-02T15:04:05")
}

// RFC 5545 uses the pre-transition offset for repeated and skipped wall-clock times.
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
