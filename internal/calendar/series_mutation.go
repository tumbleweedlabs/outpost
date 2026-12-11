package calendar

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

var (
	ErrOccurrenceNotFound    = errors.New("this occurrence is no longer in the series")
	ErrSeriesSplit           = errors.New("this recurrence cannot be changed at the selected scope without changing other dates")
	ErrDeleteStandaloneEvent = errors.New("delete the whole event when removing its only occurrence")
)

// ChangeOccurrence updates the original calendar object with a detached event
// or an EXDATE. A moved override keeps its original recurrence identity.
func ChangeOccurrence(ctx context.Context, raw, key string, fields *Fields) (Payload, error) {
	s, err := readSeriesSelection(ctx, raw, key)
	if err != nil {
		return Payload{}, err
	}
	base := s.withoutSelected()
	if s.exact != nil && isRange(s.exact.event) {
		continued, err := s.continueRangeAfterPivot(ctx, *s.exact, Fields{})
		if err != nil {
			return Payload{}, err
		}
		base = appendEventComponents(base, continued)
	}
	if fields == nil {
		if s.master.event.Component == nil {
			if len(s.exceptions) <= 1 {
				return Payload{}, ErrDeleteStandaloneEvent
			}
			return Inspect(base)
		}
		exdate, err := s.identity(ical.PropExceptionDates, s.pivot)
		if err != nil {
			return Payload{}, err
		}
		edits := map[string]contentEdit{
			ical.PropExceptionDates: {lines: []string{exdate}, keep: func(string) bool { return true }},
		}
		return Inspect(applyContentEdits(s.master.event, base, edits))
	}
	if fields.Recurrence != nil {
		return Payload{}, errors.New("change recurrence at the series scope")
	}
	var rid string
	if s.exact != nil {
		prop := *s.exact.event.Props.Get(ical.PropRecurrenceID)
		prop.Params = copyDateParams(prop.Params, "RANGE")
		rid = propertyLine(prop)
	} else {
		rid, err = s.identity(ical.PropRecurrenceID, s.pivot)
		if err != nil {
			return Payload{}, err
		}
	}

	source := s.master
	if s.effective != nil {
		source = *s.effective
	}
	event := source.raw
	if s.exact == nil {
		event, err = rebaseComponent(source, s.start, s.end, s.period)
		if err != nil {
			return Payload{}, err
		}
	}
	event = editComponent(source.event, event, clearSchedule())
	edited, err := Patch(s.object(event), withMovedEnd(*fields, s.start, s.end,
		s.period || source.event.Props.Get(ical.PropDateTimeEnd) != nil), false)
	if err != nil {
		return Payload{}, err
	}
	part := calendarComponents(edited.Raw, ical.CompEvent)[0].raw
	part = editComponent(ical.Event{Component: ical.NewComponent(ical.CompEvent)}, part,
		map[string]contentEdit{ical.PropRecurrenceID: {lines: []string{rid}}})
	// A detached edit can introduce a different time zone. Keep the original
	// definitions and add any zone generated while editing the detached event.
	base = spliceEditorTimezones(base, nil, addedEventTimezones(s.cal, edited.Raw))
	raw = appendEventComponents(base, part)
	if fields.Start != nil || fields.End != nil || fields.Timezone != nil {
		raw = refreshMutationTimezones(raw, true)
	}
	return Inspect(raw)
}

type eventComponent struct {
	event      ical.Event
	raw        string
	start, end int
}

type seriesSelection struct {
	raw              string
	cal              *ical.Calendar
	master           eventComponent
	exceptions       []eventComponent
	exact, effective *eventComponent
	clocks           occurrenceClocks
	clock            occurrenceClock
	anchor, pivot    occurrenceDate
	start, end       occurrenceDate
	inherited        *eventComponent
	period           bool
}

func readSeriesSelection(ctx context.Context, raw, key string) (*seriesSelection, error) {
	cal, master, payload, err := decode(raw)
	if err != nil {
		return nil, err
	}
	hasMaster := master.Component != nil && master.Props.Get(ical.PropRecurrenceID) == nil
	if !payload.Recurring || (hasMaster && cancelled(master)) || key == "" {
		return nil, ErrOccurrenceNotFound
	}
	through, err := recurrenceKeyTime(key)
	if err != nil {
		return nil, ErrOccurrenceNotFound
	}
	s := &seriesSelection{raw: raw, cal: cal}
	s.clocks = newOccurrenceClocks(cal, through.AddDate(0, 0, 2))
	components := calendarComponents(raw, ical.CompEvent)
	for i, event := range cal.Events() {
		component := components[i]
		component.event = event
		if event.Props.Get(ical.PropRecurrenceID) == nil {
			s.master = component
		} else {
			s.exceptions = append(s.exceptions, component)
		}
		for _, name := range []string{ical.PropDateTimeStart, ical.PropDateTimeEnd, ical.PropRecurrenceID} {
			if prop := event.Props.Get(name); prop != nil {
				if wall, err := recurrenceWall(prop); err == nil {
					s.clocks.through = maxTime(s.clocks.through, wall)
				}
			}
		}
	}
	if hasMaster {
		s.includeScheduleDates(master)
		startProp := master.Props.Get(ical.PropDateTimeStart)
		s.clock = s.clocks.forProperty(startProp)
		s.anchor, err = s.clocks.parse(startProp)
		if err != nil {
			return nil, err
		}
	}
	if s.pivot, err = s.findOccurrence(ctx, key, through.AddDate(0, 0, 2)); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *seriesSelection) includeScheduleDates(event ical.Event) {
	extend := func(value string) {
		for _, layout := range []string{icalDateTime, "20060102"} {
			if wall, err := time.Parse(layout, strings.TrimSuffix(value, "Z")); err == nil {
				s.clocks.through = maxTime(s.clocks.through, wall)
				return
			}
		}
	}
	for _, name := range []string{ical.PropRecurrenceDates, ical.PropExceptionDates} {
		for _, prop := range event.Props.Values(name) {
			for _, value := range strings.FieldsFunc(prop.Value, func(r rune) bool { return r == ',' || r == '/' }) {
				extend(value)
			}
		}
	}
	for _, name := range []string{ical.PropRecurrenceRule, "EXRULE"} {
		for _, prop := range event.Props.Values(name) {
			extend(ruleParts(prop.Value)["UNTIL"])
		}
	}
}

func recurrenceKeyTime(key string) (time.Time, error) {
	for _, layout := range []string{time.DateOnly, time.DateTime, time.RFC3339} {
		value := key
		if layout == time.DateTime {
			value = strings.Replace(key, "T", " ", 1)
		}
		if at, err := time.Parse(layout, value); err == nil {
			return at.UTC(), nil
		}
	}
	return time.Time{}, ErrOccurrenceNotFound
}

func isRange(event ical.Event) bool {
	prop := event.Props.Get(ical.PropRecurrenceID)
	return prop != nil && strings.EqualFold(prop.Params.Get("RANGE"), "THISANDFUTURE")
}

func (s *seriesSelection) findOccurrence(ctx context.Context, key string, through time.Time) (occurrenceDate, error) {
	overrides, ranges := readOverrides(s.cal, &s.clocks)
	if override, ok := overrides[key]; ok {
		if !override.valid || cancelled(override.event) {
			return occurrenceDate{}, ErrOccurrenceNotFound
		}
		s.exact = s.exceptionComponent(override.event)
		s.effective = s.exact
		s.start, s.end = override.start, override.duration.apply(override.start, override.clock)
		if inherited, ok := latestRange(ranges, override.id); ok {
			s.inherited = s.exceptionComponent(inherited.event)
		}
		return override.id, nil
	}
	if s.master.event.Component == nil {
		return occurrenceDate{}, ErrOccurrenceNotFound
	}

	var pivot occurrenceDate
	found := false
	duration := s.clocks.duration(s.master.event, s.anchor, s.clock)
	match := func(at, end occurrenceDate) {
		if at.key() == key {
			pivot, found = at, true
			s.start, s.end = at, end
		}
	}
	match(s.anchor, duration.apply(s.anchor, s.clock))
	budget := maxCandidates
	complete := found || s.eachRule(ctx, ical.PropRecurrenceRule, through, &budget, func(at occurrenceDate) bool {
		match(at, duration.apply(at, s.clock))
		return !found
	})
	s.clocks.eachDate(s.master.event, ical.PropRecurrenceDates, func(at occurrenceDate, period string, prop *ical.Prop) {
		if at.key() != key {
			return
		}
		clock := s.clocks.forProperty(prop)
		end := duration.apply(at, clock)
		if period != "" {
			end = s.clocks.periodEnd(at, end, period, prop, clock)
			s.period = true
		}
		match(at, end)
	})
	if err := ctx.Err(); err != nil {
		return pivot, err
	}
	if !found {
		if !complete || s.clocks.incomplete {
			return pivot, ErrSeriesSplit
		}
		return pivot, ErrOccurrenceNotFound
	}
	excluded := false
	s.clocks.eachDate(s.master.event, ical.PropExceptionDates, func(at occurrenceDate, _ string, _ *ical.Prop) {
		if !at.date && !at.absolute && s.anchor.absolute {
			at = s.clock.resolve(at.wall)
		}
		excluded = excluded || at.key() == key || (at.date && !pivot.date && at.wall.Equal(dateFloor(pivot.wall)))
	})
	if !s.eachRule(ctx, "EXRULE", through, &budget, func(at occurrenceDate) bool {
		excluded = excluded || at.key() == key
		return true
	}) {
		return pivot, ErrSeriesSplit
	}
	if excluded {
		return pivot, ErrOccurrenceNotFound
	}
	if r, ok := latestRange(ranges, pivot); ok {
		if cancelled(r.event) {
			return pivot, ErrOccurrenceNotFound
		}
		s.effective = s.exceptionComponent(r.event)
		s.inherited = s.effective
		s.start = r.clock.resolve(pivot.wall.Add(r.shift))
		s.end = r.duration.apply(s.start, r.clock)
		s.period = false
	}
	return pivot, nil
}

func (s *seriesSelection) exceptionComponent(event ical.Event) *eventComponent {
	for i := range s.exceptions {
		if s.exceptions[i].event.Component == event.Component {
			return &s.exceptions[i]
		}
	}
	return nil
}

func dateFloor(at time.Time) time.Time {
	return time.Date(at.Year(), at.Month(), at.Day(), 0, 0, 0, 0, time.UTC)
}

func (s *seriesSelection) eachRule(ctx context.Context, name string, through time.Time, budget *int, visit func(occurrenceDate) bool) bool {
	for _, prop := range s.master.event.Props.Values(name) {
		if !walkRule(ctx, prop.Value, s.anchor, s.clock, through, budget, visit) {
			return false
		}
	}
	return true
}

func (s *seriesSelection) identity(name string, at occurrenceDate) (string, error) {
	// Match the master DTSTART's value type and time zone for EXDATE and
	// RECURRENCE-ID, including dates supplied by an RDATE in another zone.
	if at.date != s.anchor.date || at.absolute != s.anchor.absolute {
		return "", ErrSeriesSplit
	}
	if at.zone != s.anchor.zone {
		at = s.clock.fromInstant(at.at)
	}
	return eventDateLine(name, at)
}

func eventDateLine(name string, at occurrenceDate) (string, error) {
	value := at.wall.Format("2006-01-02T15:04:05")
	if at.date {
		value = at.wall.Format(time.DateOnly)
	}
	_, line, err := editorDate(name, value, at.zone)
	return line, err
}

func rebaseComponent(source eventComponent, start, end occurrenceDate, explicitEnd bool) (string, error) {
	line, err := eventDateLine(ical.PropDateTimeStart, start)
	if err != nil {
		return "", err
	}
	edits := map[string]contentEdit{ical.PropDateTimeStart: {lines: []string{line}}}
	if explicitEnd || source.event.Props.Get(ical.PropDateTimeEnd) != nil {
		line, err := eventDateLine(ical.PropDateTimeEnd, end)
		if err != nil {
			return "", err
		}
		edits[ical.PropDateTimeEnd] = contentEdit{lines: []string{line}}
		edits[ical.PropDuration] = contentEdit{}
	}
	return editComponent(source.event, source.raw, edits), nil
}

func clearSchedule() map[string]contentEdit {
	edits := map[string]contentEdit{ical.PropRecurrenceID: {}}
	for _, name := range recurrenceProperties {
		edits[name] = contentEdit{}
	}
	return edits
}

// Operate on one physical VEVENT in isolation with the existing lossless
// property editor. The wrapper only provides its expected component depth.
func editComponent(event ical.Event, raw string, edits map[string]contentEdit) string {
	const begin = "BEGIN:VCALENDAR\r\n"
	const end = "END:VCALENDAR\r\n"
	result := applyEventContentEdits(event, begin+raw+end, edits, false)
	return result[len(begin) : len(result)-len(end)]
}

func calendarComponents(raw, name string) []eventComponent {
	var components []eventComponent
	depth, start := 0, 0
	walkCalendarLines(raw, func(line string, first, last int) {
		upper := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(upper, "BEGIN:"):
			if depth == 1 && upper == "BEGIN:"+name {
				start = first
			}
			depth++
		case strings.HasPrefix(upper, "END:"):
			depth--
			if depth == 1 && upper == "END:"+name {
				components = append(components, eventComponent{raw: raw[start:last], start: start, end: last})
			}
		}
	})
	return components
}

func (s *seriesSelection) object(events string) string {
	target := s.master.start
	if s.master.event.Component == nil && s.exact != nil {
		target = s.exact.start
	}
	var raw strings.Builder
	copied := 0
	for _, part := range calendarComponents(s.raw, ical.CompEvent) {
		raw.WriteString(s.raw[copied:part.start])
		if part.start == target {
			raw.WriteString(events)
		}
		copied = part.end
	}
	raw.WriteString(s.raw[copied:])
	return raw.String()
}

func (s *seriesSelection) withoutSelected() string {
	if s.exact == nil {
		return s.raw
	}
	return s.raw[:s.exact.start] + s.raw[s.exact.end:]
}

func appendEventComponents(raw, events string) string {
	if events == "" {
		return raw
	}
	at := len(raw)
	walkCalendarLines(raw, func(line string, first, _ int) {
		if strings.EqualFold(line, "END:VCALENDAR") {
			at = first
		}
	})
	return raw[:at] + events + raw[at:]
}

func addedEventTimezones(original *ical.Calendar, edited string) string {
	zones := map[string]bool{}
	for _, child := range original.Children {
		if child.Name == ical.CompTimezone {
			zone, _ := child.Props.Text(ical.PropTimezoneID)
			zones[zone] = true
		}
	}
	cal, err := decodeCalendar(edited)
	if err != nil {
		return ""
	}
	parts := calendarComponents(edited, ical.CompTimezone)
	i := 0
	var added strings.Builder
	for _, child := range cal.Children {
		if child.Name == ical.CompTimezone {
			zone, _ := child.Props.Text(ical.PropTimezoneID)
			if !zones[zone] {
				added.WriteString(parts[i].raw)
				zones[zone] = true
			}
			i++
		}
	}
	return added.String()
}

// Detached events can introduce new time zones or move before the master.
// Refresh generated definitions from their earliest affected event time.
func refreshMutationTimezones(raw string, recurring bool) string {
	if !recurring {
		return raw
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return raw
	}
	earliest := map[string]time.Time{}
	for _, event := range cal.Events() {
		for _, name := range []string{ical.PropDateTimeStart, ical.PropDateTimeEnd, ical.PropRecurrenceID} {
			prop := event.Props.Get(name)
			if prop == nil {
				continue
			}
			zone := prop.Params.Get(ical.ParamTimezoneID)
			if zone == "" {
				continue
			}
			at, err := recurrenceWall(prop)
			if old, seen := earliest[zone]; err == nil && (!seen || at.Before(old)) {
				earliest[zone] = at
			}
		}
	}
	replacements := map[int]string{}
	index := 0
	for _, child := range cal.Children {
		if child.Name != ical.CompTimezone {
			continue
		}
		zone, _ := child.Props.Text(ical.PropTimezoneID)
		marker := child.Props.Get(generatedTimezone)
		if at, seen := earliest[zone]; seen && marker != nil && marker.Value == "TRUE" {
			if loc, err := time.LoadLocation(zone); err == nil {
				payload := Payload{Start: zonedStart(at, loc).Format(time.RFC3339), Recurring: true, Details: Details{Timezone: zone}}
				replacements[index] = editorTimezone(payload, zone, loc)
			}
		}
		index++
	}
	if len(replacements) == 0 {
		return raw
	}
	return spliceEditorTimezones(raw, replacements, "")
}
