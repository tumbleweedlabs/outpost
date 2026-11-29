package calendar

import (
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/emersion/go-ical"
)

const maxSubscriptionEvents = 5000
const maxSubscriptionProjectionBytes = 32 << 20

var ErrInvalidFeed = errors.New("The provider did not return a valid iCalendar feed.")

type feedComponent struct {
	name string
	raw  string
}

// ParseSubscription splits a complete feed into canonical per-UID objects. The
// original content lines, alarms, custom properties and exceptions are retained.
func ParseSubscription(raw string) ([]Payload, error) {
	if !utf8.ValidString(raw) {
		return nil, ErrInvalidFeed
	}
	header, components, err := splitFeed(raw)
	if err != nil {
		return nil, err
	}
	cal, err := decodeCalendar(raw)
	if err != nil || !singleCalendarText(cal.Props, ical.PropVersion, "2.0") ||
		len(cal.Children) != len(components) {
		return nil, ErrInvalidFeed
	}
	var shared strings.Builder
	shared.WriteString(header)
	series := make(map[string][]string)
	var uids []string
	for i, component := range components {
		child := cal.Children[i]
		if child.Name != component.name {
			return nil, ErrInvalidFeed
		}
		switch child.Name {
		case ical.CompTimezone:
			shared.WriteString(component.raw)
		case ical.CompEvent:
			uid, err := child.Props.Text(ical.PropUID)
			if err != nil || uid == "" || len(child.Props.Values(ical.PropUID)) != 1 {
				return nil, ErrInvalidFeed
			}
			if _, found := series[uid]; !found {
				uids = append(uids, uid)
			}
			series[uid] = append(series[uid], component.raw)
		}
	}
	const footer = "END:VCALENDAR\r\n"
	projectedBytes := 0
	result := make([]Payload, 0, len(uids))
	for _, uid := range uids {
		var object strings.Builder
		size := shared.Len() + len(footer)
		for _, component := range series[uid] {
			size += len(component)
		}
		projectedBytes += size
		if projectedBytes > maxSubscriptionProjectionBytes {
			return nil, errors.New("The iCalendar feed expands beyond the supported size.")
		}
		object.Grow(size)
		object.WriteString(shared.String())
		for _, component := range series[uid] {
			object.WriteString(component)
		}
		object.WriteString(footer)
		event, err := Inspect(object.String())
		if err != nil {
			return nil, ErrInvalidFeed
		}
		result = append(result, event)
	}
	return result, nil
}

func splitFeed(raw string) (string, []feedComponent, error) {
	var header strings.Builder
	var components []feedComponent
	var stack []string
	var componentStart int
	var invalid, closed bool
	eventCount := 0
	walkCalendarLines(raw, func(line string, start, end int) {
		if invalid || line == "" {
			return
		}
		upper := strings.ToUpper(line)
		switch {
		case closed:
			invalid = true
		case strings.HasPrefix(upper, "BEGIN:"):
			name := strings.TrimPrefix(upper, "BEGIN:")
			switch len(stack) {
			case 0:
				invalid = name != "VCALENDAR"
				header.WriteString(raw[start:end])
			case 1:
				componentStart = start
				if name == ical.CompEvent {
					eventCount++
				}
			}
			stack = append(stack, name)
			invalid = invalid || len(stack) > 4 || eventCount > maxSubscriptionEvents
		case strings.HasPrefix(upper, "END:"):
			if len(stack) == 0 || stack[len(stack)-1] != strings.TrimPrefix(upper, "END:") {
				invalid = true
				return
			}
			if len(stack) == 2 {
				components = append(components, feedComponent{name: stack[1], raw: raw[componentStart:end]})
			}
			stack = stack[:len(stack)-1]
			closed = len(stack) == 0
		case len(stack) == 1:
			header.WriteString(raw[start:end])
		case len(stack) == 0:
			invalid = true
		}
	})
	if eventCount > maxSubscriptionEvents {
		return "", nil, fmt.Errorf("The feed exceeds the limit of %d event components.", maxSubscriptionEvents)
	}
	if invalid || !closed {
		return "", nil, ErrInvalidFeed
	}
	return header.String(), components, nil
}

// SameFeedContent reports whether two stored objects differ only in DTSTAMP.
// Many published feeds stamp DTSTAMP with the time of each download, which
// would otherwise rewrite every event on every poll.
func SameFeedContent(a, b string) bool {
	return withoutStamps(a) == withoutStamps(b)
}

func withoutStamps(raw string) string {
	var out strings.Builder
	out.Grow(len(raw))
	walkCalendarLines(raw, func(line string, _, _ int) {
		name, _, _ := strings.Cut(line, ":")
		name, _, _ = strings.Cut(name, ";")
		if strings.EqualFold(name, ical.PropDateTimeStamp) {
			return
		}
		out.WriteString(line)
		out.WriteString("\r\n")
	})
	return out.String()
}
