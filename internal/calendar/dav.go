package calendar

import (
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/emersion/go-ical"
)

var (
	ErrDAVCalendarData = errors.New("invalid iCalendar 2.0 data")
	ErrDAVComponent    = errors.New("CalDAV Calendar supports VEVENT only")
	ErrDAVObject       = errors.New("invalid CalDAV event resource")
)

// InspectDAV checks the event resource rules in RFC 4791 before projecting it
// through the same parser as Agenda. Raw retains the supplied representation.
func InspectDAV(raw string) (Payload, error) {
	if !utf8.ValidString(raw) {
		return Payload{}, ErrDAVCalendarData
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return Payload{}, ErrDAVCalendarData
	}
	if !singleCalendarText(cal.Props, ical.PropVersion, "2.0") || !singleCalendarText(cal.Props, ical.PropProductID, "") {
		return Payload{}, ErrDAVCalendarData
	}
	if cal.Props.Get(ical.PropMethod) != nil {
		return Payload{}, ErrDAVObject
	}
	zones := make(map[string]bool)
	for _, child := range cal.Children {
		switch child.Name {
		case ical.CompEvent:
			for _, alarm := range child.Children {
				if alarm.Name != ical.CompAlarm || len(alarm.Children) != 0 {
					return Payload{}, ErrDAVComponent
				}
			}
		case ical.CompTimezone:
			tzid, err := child.Props.Text(ical.PropTimezoneID)
			if err != nil || tzid == "" || len(child.Props.Values(ical.PropTimezoneID)) != 1 || zones[tzid] || len(child.Children) == 0 {
				return Payload{}, ErrDAVCalendarData
			}
			for _, observance := range child.Children {
				if (observance.Name != ical.CompTimezoneStandard && observance.Name != ical.CompTimezoneDaylight) || len(observance.Children) != 0 {
					return Payload{}, ErrDAVComponent
				}
			}
			zones[tzid] = true
		default:
			return Payload{}, ErrDAVComponent
		}
	}
	for _, event := range cal.Events() {
		if !validDAVEvent(event.Component, zones) {
			return Payload{}, ErrDAVObject
		}
	}
	_, payload, err := projectCalendar(cal, raw)
	if err != nil {
		return Payload{}, ErrDAVObject
	}
	return payload, nil
}

func singleCalendarText(props ical.Props, name, value string) bool {
	got, err := props.Text(name)
	return err == nil && len(props.Values(name)) == 1 && got != "" && (value == "" || got == value)
}

func validDAVEvent(event *ical.Component, zones map[string]bool) bool {
	stamp := event.Props.Get(ical.PropDateTimeStamp)
	if stamp == nil || len(event.Props.Values(ical.PropDateTimeStamp)) != 1 || !strings.HasSuffix(stamp.Value, "Z") ||
		len(event.Props.Values(ical.PropUID)) != 1 || len(event.Props.Values(ical.PropRecurrenceID)) > 1 {
		return false
	}
	if _, err := stamp.DateTime(nil); err != nil {
		return false
	}
	for name, props := range event.Props {
		for _, prop := range props {
			if zone := prop.Params.Get(ical.ParamTimezoneID); zone != "" &&
				!zones[zone] && !strings.HasPrefix(name, "X-") {
				return false
			}
		}
	}
	return true
}
