package calendar

import (
	"errors"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

func editTiming(event ical.Event, current Details, fields Fields, edits map[string]contentEdit) error {
	if fields.Start == nil && fields.End == nil && fields.Timezone == nil {
		return nil
	}
	start, end := event.Props.Get(ical.PropDateTimeStart), event.Props.Get(ical.PropDateTimeEnd)
	zone := current.Timezone
	if fields.Timezone != nil {
		zone = *fields.Timezone
		if zone != "" {
			if _, err := time.LoadLocation(zone); err != nil || zone == "Local" {
				return errors.New("choose an IANA time zone")
			}
		}
	}
	zoneChanged := zone != current.Timezone
	if fields.Start != nil || zoneChanged {
		value := current.WallStart
		if fields.Start != nil {
			value = *fields.Start
		}
		var line string
		var err error
		previous := start
		start, line, err = editorDate(ical.PropDateTimeStart, value, zone)
		if err != nil {
			return err
		}
		edits[ical.PropDateTimeStart] = timeContentEdit(previous, start, line)
	}
	if fields.End != nil || (zoneChanged && end != nil) {
		value, endZone := current.WallEnd, current.EndTimezone
		if fields.End != nil {
			value = *fields.End
			if end == nil {
				endZone = zone
			}
			edits[ical.PropDuration] = contentEdit{}
		}
		if zoneChanged {
			endZone = zone
		}
		previous := end
		end = nil
		edits[ical.PropDateTimeEnd] = contentEdit{}
		if value != "" {
			var line string
			var err error
			end, line, err = editorDate(ical.PropDateTimeEnd, value, endZone)
			if err != nil {
				return err
			}
			edits[ical.PropDateTimeEnd] = timeContentEdit(previous, end, line)
		}
	}
	if end != nil {
		startValue, startZone, startErr := projectDateTime(start)
		endValue, endZone, endErr := projectDateTime(end)
		if startErr != nil || endErr != nil || start.ValueType() != end.ValueType() ||
			startZone != endZone || strings.HasSuffix(startValue, "Z") != strings.HasSuffix(endValue, "Z") || endValue <= startValue {
			return errors.New("end must follow start using compatible date and time values")
		}
	} else if duration := event.Props.Get(ical.PropDuration); duration != nil && fields.End == nil && fields.Start != nil {
		startValue, _, _ := projectDateTime(start)
		if endFromDuration(start, duration, startValue) == "" {
			return errors.New("supply an end compatible with the new start")
		}
	}
	return nil
}

func timeContentEdit(previous, next *ical.Prop, line string) contentEdit {
	if previous != nil && previous.ValueType() == next.ValueType() && propertyZone(previous) == propertyZone(next) &&
		strings.HasSuffix(previous.Value, "Z") == strings.HasSuffix(next.Value, "Z") {
		return contentEdit{lines: []string{next.Value}, keepHeader: true}
	}
	return contentEdit{lines: []string{line}}
}

func editorDate(name, value, zone string) (*ical.Prop, string, error) {
	prop := ical.NewProp(name)
	if date, err := time.Parse(time.DateOnly, value); err == nil {
		prop.SetDate(date)
		return prop, name + ";VALUE=DATE:" + prop.Value, nil
	}
	if len(value) == len("2006-01-02T15:04") {
		value += ":00"
	}
	wall, err := time.Parse("2006-01-02T15:04:05", value)
	if err != nil || strings.ContainsAny(zone, "\"\r\n") {
		return nil, "", errors.New("enter a valid event date or local time")
	}
	prop.Value = wall.Format("20060102T150405")
	header := name
	switch zone {
	case "UTC":
		prop.Value += "Z"
	case "":
	default:
		prop.Params.Set(ical.ParamTimezoneID, zone)
		if strings.ContainsAny(zone, ";:,") {
			zone = `"` + zone + `"`
		}
		header += ";TZID=" + zone
	}
	return prop, header + ":" + prop.Value, nil
}
