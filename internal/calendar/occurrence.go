package calendar

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-ical"
	"github.com/teambition/rrule-go"
)

const (
	maxWindowDays       = 370
	maxSearchWindowDays = 93
	// Scaling maxOccurrences to 4096 (~4x alongside the 93 -> 370 day window
	// bump) preserves ~11 occurrences/day so multi-daily rules such as
	// FREQ=DAILY;BYHOUR=8,14,20 (1,110/370d) and FREQ=HOURLY;INTERVAL=4
	// (2,220/370d) stay complete across a full 370-day window while still
	// bounding pathological sub-hour rules. maxCandidates = 100_000 covers
	// multi-decade daily rules (~73k steps over 200 years).
	maxCandidates  = 100_000
	maxOccurrences = 4096
)

const icalDateTime = "20060102T150405"

// OccurrenceWindow defines a half-open range of civil days in the viewer's
// zone. DATE and floating time are compared as civil values.
type OccurrenceWindow struct {
	Start, End             time.Time
	fromInstant, toInstant time.Time
	floatingZone           *observanceZone
	clockThrough           time.Time
	matchOnly              bool
}

func NewOccurrenceWindow(start, end, timezone string) (OccurrenceWindow, error) {
	return newOccurrenceWindow(start, end, timezone, maxWindowDays, "supply a Calendar date range of 1 to 370 days")
}

// NewSearchOccurrenceWindow bounds Calendar search range filters to 93 days
// per ADR-0010 so un-limited search rescans stay bounded.
func NewSearchOccurrenceWindow(start, end, timezone string) (OccurrenceWindow, error) {
	return newOccurrenceWindow(start, end, timezone, maxSearchWindowDays, "supply a Calendar date range of 1 to 93 days")
}

func newOccurrenceWindow(start, end, timezone string, maxDays int, rangeErrMsg string) (OccurrenceWindow, error) {
	from, startErr := time.Parse(time.DateOnly, start)
	to, endErr := time.Parse(time.DateOnly, end)
	if startErr != nil || endErr != nil || from.Year() < 1 || !from.Before(to) || to.After(from.AddDate(0, 0, maxDays)) {
		return OccurrenceWindow{}, errors.New(rangeErrMsg)
	}
	if timezone == "" {
		timezone = "UTC"
	}
	zone, err := time.LoadLocation(timezone)
	if err != nil || timezone == "Local" {
		return OccurrenceWindow{}, errors.New("supply an IANA Calendar time zone")
	}
	return OccurrenceWindow{Start: from, End: to, fromInstant: zonedStart(from, zone), toInstant: zonedStart(to, zone)}, nil
}

type Occurrence struct {
	// RecurrenceID identifies the original instance even if an override
	// moved it to a different day. It is empty for a non-recurring event.
	RecurrenceID string
	// SearchSource identifies the exception whose fields apply, including
	// later instances that a RANGE=THISANDFUTURE exception changed. Empty
	// means the series master.
	SearchSource                            string
	Summary, Start, End, StartZone, EndZone string
	Details
}

type Expansion struct {
	Occurrences []Occurrence
	// Incomplete indicates an unsupported rule or an exhausted work bound.
	Incomplete bool
}

type occurrenceDate struct {
	wall, at       time.Time
	zone           string
	date, absolute bool
	valid          bool
}

func (d occurrenceDate) value() string {
	if d.date {
		return d.wall.Format(time.DateOnly)
	}
	if d.absolute {
		return d.at.Format(time.RFC3339)
	}
	return d.wall.Format("2006-01-02T15:04:05")
}

func (d occurrenceDate) unresolved() string {
	if !d.absolute {
		return d.zone
	}
	return ""
}

func (d occurrenceDate) key() string {
	return d.value()
}

type occurrenceClock struct {
	date   bool
	zone   string
	local  *time.Location
	custom *observanceZone
}

func (c occurrenceClock) resolve(wall time.Time) occurrenceDate {
	result := occurrenceDate{wall: wall, at: wall, zone: c.zone, date: c.date, valid: true}
	switch {
	case c.custom != nil:
		result.at, _ = c.custom.resolve(wall)
		result.absolute = true
	case c.local != nil:
		result.at = zonedStart(wall, c.local)
		result.absolute = true
	}
	return result
}

func (c occurrenceClock) fromInstant(at time.Time) occurrenceDate {
	wall := at
	if c.custom != nil {
		wall = c.custom.wall(at)
	} else if c.local != nil {
		wall = wallClock(at.In(c.local))
	}
	return occurrenceDate{wall: wall, at: at, zone: c.zone, date: c.date, valid: true, absolute: c.custom != nil || c.local != nil}
}

func wallClock(at time.Time) time.Time {
	return time.Date(at.Year(), at.Month(), at.Day(), at.Hour(), at.Minute(), at.Second(), 0, time.UTC)
}

type occurrenceClocks struct {
	ctx        context.Context
	cal        *ical.Calendar
	cache      map[string]occurrenceClock
	through    time.Time
	incomplete bool
}

func newOccurrenceClocks(cal *ical.Calendar, through time.Time) occurrenceClocks {
	return occurrenceClocks{ctx: context.Background(), cal: cal, cache: make(map[string]occurrenceClock), through: through}
}

func (c *occurrenceClocks) forProperty(prop *ical.Prop) occurrenceClock {
	if prop.ValueType() == ical.ValueDate {
		return occurrenceClock{date: true}
	}
	if strings.HasSuffix(prop.Value, "Z") {
		return occurrenceClock{zone: "UTC", local: time.UTC}
	}
	zone := propertyZone(prop)
	if clock, ok := c.cache[zone]; ok {
		return clock
	}
	clock := occurrenceClock{zone: zone}
	for _, child := range c.cal.Children {
		if child.Name != ical.CompTimezone {
			continue
		}
		tzid, _ := child.Props.Text(ical.PropTimezoneID)
		if tzid == zone && zone != "" {
			// Generated components mirror local tzdata. Imported definitions can
			// intentionally differ even when they use a familiar IANA name.
			if marker := child.Props.Get(generatedTimezone); marker == nil || marker.Value != "TRUE" {
				clock.custom = readObservanceZone(c.ctx, child, c.through)
				c.incomplete = c.incomplete || clock.custom == nil
			}
			break
		}
	}
	if clock.custom == nil && zone != "" {
		if zone != "Local" {
			clock.local, _ = time.LoadLocation(zone)
		}
		c.incomplete = c.incomplete || clock.local == nil
	}
	c.cache[zone] = clock
	return clock
}

func (c *occurrenceClocks) parse(prop *ical.Prop) (occurrenceDate, error) {
	if prop == nil {
		return occurrenceDate{}, errors.New("missing occurrence date")
	}
	wall, err := recurrenceWall(prop)
	if err != nil {
		return occurrenceDate{}, err
	}
	return c.forProperty(prop).resolve(wall), nil
}

type occurrenceDuration struct {
	days  int
	exact time.Duration
	end   occurrenceClock
}

func (c *occurrenceClocks) duration(event ical.Event, start occurrenceDate, clock occurrenceClock) occurrenceDuration {
	d := occurrenceDuration{end: clock}
	if endProp := event.Props.Get(ical.PropDateTimeEnd); endProp != nil {
		if end, err := c.parse(endProp); err == nil && start.date == end.date && start.absolute == end.absolute && end.at.After(start.at) {
			d.end = c.forProperty(endProp)
			if start.date {
				d.days = int(end.at.Unix()-start.at.Unix()) / 86400
			} else {
				d.exact = end.at.Sub(start.at)
			}
			return d
		}
	} else if duration := event.Props.Get(ical.PropDuration); duration != nil {
		if days, exact, ok := durationParts(duration); ok && (!start.date || (exact == 0 && days > 0)) {
			d.days, d.exact = days, exact
			return d
		}
	}
	if start.date {
		d.days = 1
	}
	return d
}

func (d occurrenceDuration) apply(start occurrenceDate, clock occurrenceClock) occurrenceDate {
	at := start.at
	if d.days > 0 {
		at = clock.resolve(start.wall.AddDate(0, 0, d.days)).at
	}
	return d.end.fromInstant(at.Add(d.exact))
}

func durationParts(duration *ical.Prop) (days int, exact time.Duration, ok bool) {
	total, err := duration.Duration()
	if err != nil || total <= 0 {
		return 0, 0, false
	}
	if nominal, _, _ := strings.Cut(strings.ToUpper(duration.Value), "T"); nominal != "P" && nominal != "+P" {
		part := *duration
		part.Value = nominal
		dayDuration, err := part.Duration()
		if err != nil || dayDuration < 0 || dayDuration > total {
			return 0, 0, false
		}
		days = int(dayDuration / (24 * time.Hour))
		total -= dayDuration
	}
	return days, total, true
}

func overlaps(start, end occurrenceDate, window OccurrenceWindow) bool {
	from, to := window.Start, window.End
	startAt, endAt := start.at, end.at
	if start.absolute {
		from, to = window.fromInstant, window.toInstant
	} else if window.floatingZone != nil {
		startAt, _ = window.floatingZone.resolve(start.wall)
		endAt, _ = window.floatingZone.resolve(end.wall)
	}
	return startAt.Before(to) && (endAt.After(from) || !startAt.Before(from))
}

func projectOccurrence(event ical.Event, start, end occurrenceDate, key string) Occurrence {
	summary, _ := event.Props.Text(ical.PropSummary)
	details := eventDetails(event)
	details.Timezone, details.EndTimezone = start.zone, end.zone
	details.WallStart = start.wall.Format("2006-01-02T15:04:05")
	if start.date {
		details.WallStart = start.value()
		details.WallEnd = end.value()
	} else if end.at.After(start.at) {
		details.WallEnd = end.wall.Format("2006-01-02T15:04:05")
	}
	return Occurrence{
		RecurrenceID: key, Summary: summary, Details: details,
		Start: start.value(), End: end.value(), StartZone: start.unresolved(), EndZone: end.unresolved(),
	}
}

// ExpandOccurrences projects canonical iCalendar into a bounded view. It
// leaves the input untouched and can be used by Calendar search as well as the
// schedule. The result has a stable order by original recurrence identity.
func ExpandOccurrences(ctx context.Context, raw string, window OccurrenceWindow) (Expansion, error) {
	cal, master, payload, err := decode(raw)
	if err != nil {
		return Expansion{}, err
	}
	clocks := clocksForExpansion(ctx, cal, window)
	return expandCalendar(ctx, cal, master, payload.Recurring, &clocks, window, nil)
}

// NextOccurrence finds the first instance from the day before from through
// the following year that shows the given search source's text. It lets a
// series search hit open a current occurrence rather than the series start.
func NextOccurrence(ctx context.Context, raw string, from time.Time, source string) (Occurrence, bool, error) {
	day := time.Date(from.Year(), from.Month(), from.Day(), 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1)
	window := OccurrenceWindow{Start: day, End: day.AddDate(1, 0, 1), fromInstant: day, toInstant: day.AddDate(1, 0, 1)}
	expansion, err := ExpandOccurrences(ctx, raw, window)
	for _, occurrence := range expansion.Occurrences {
		if occurrence.SearchSource == source {
			return occurrence, true, err
		}
	}
	return Occurrence{}, false, err
}

// FindOccurrence uses the Agenda's rules but keeps only the requested
// instance, so a dense series cannot crowd it out of the result. The date is
// the day the occurrence actually starts, which differs from the recurrence
// ID's day when an exception moved it. That day may be taken in the event's
// or the viewer's time zone, because the adjoining days are searched too.
func FindOccurrence(ctx context.Context, raw string, date time.Time, recurrenceID string) (Occurrence, bool, error) {
	cal, master, payload, err := decode(raw)
	if err != nil || !payload.Recurring || recurrenceID == "" {
		return Occurrence{}, false, err
	}
	from, to := date.AddDate(0, 0, -1), date.AddDate(0, 0, 2)
	window := OccurrenceWindow{Start: from, End: to, fromInstant: from, toInstant: to}
	clocks := clocksForExpansion(ctx, cal, window)
	expansion, err := expandCalendar(ctx, cal, master, true, &clocks, window,
		func(_ ical.Event, _, _ occurrenceDate, key string) bool { return key == recurrenceID })
	if len(expansion.Occurrences) == 0 {
		return Occurrence{}, false, err
	}
	return expansion.Occurrences[0], true, err
}

// HasUpcomingOccurrence reports whether raw has any uncancelled occurrence
// ending at or after now. Unreadable payloads return false with no error;
// only context cancellation returns an error.
func HasUpcomingOccurrence(ctx context.Context, raw string, now time.Time) (bool, error) {
	cal, master, payload, err := decode(raw)
	if err != nil {
		return false, nil
	}
	from := now.UTC()
	to := time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC)
	window := OccurrenceWindow{
		Start:        from.Add(-time.Nanosecond),
		End:          to,
		fromInstant:  from.Add(-time.Nanosecond),
		toInstant:    to,
		clockThrough: from.AddDate(1, 0, 0),
		matchOnly:    true,
	}
	clocks := clocksForExpansion(ctx, cal, window)
	expansion, err := expandCalendar(ctx, cal, master, payload.Recurring, &clocks, window,
		func(_ ical.Event, _, end occurrenceDate, _ string) bool {
			return !end.at.Before(from)
		})
	if err != nil {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		return false, nil
	}
	return len(expansion.Occurrences) > 0, nil
}

// isRestoredEventPast reports whether the restored event (or the single
// restored occurrence when recurrenceID is non-empty) has already ended
// according to now. Future and in-progress events/occurrences return false.
// Floating and all-day dates are evaluated in loc (defaulting to UTC when nil).
// When ignoreCancelled is true (used when computing metadata for an
// organizer-canceled Trash snapshot whose VEVENT carries STATUS:CANCELLED),
// STATUS:CANCELLED components are still evaluated against their schedule.
func isRestoredEventPast(ctx context.Context, raw, recurrenceID string, ignoreCancelled bool, now time.Time, loc *time.Location) (bool, error) {
	if loc == nil {
		loc = time.UTC
	}
	from := now.UTC()
	fromLocal := from.In(loc)
	fromWall := time.Date(fromLocal.Year(), fromLocal.Month(), fromLocal.Day(), fromLocal.Hour(), fromLocal.Minute(), fromLocal.Second(), fromLocal.Nanosecond(), time.UTC)
	evalRaw := raw
	if ignoreCancelled && evalRaw != "" {
		evalRaw = stripCancelledStatus(evalRaw)
	}
	cal, master, payload, err := decode(evalRaw)
	if err != nil {
		return false, nil
	}
	rid := utcInstant(strings.TrimSpace(recurrenceID))
	if rid != "" && payload.Recurring {
		if sel, selErr := readSeriesSelection(ctx, evalRaw, rid); selErr == nil {
			return occurrenceDateRangeEnded(sel.start, sel.end, from, loc), nil
		}
	}
	to := time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC)
	window := OccurrenceWindow{
		Start:        fromWall.Add(-time.Nanosecond),
		End:          to,
		fromInstant:  from.Add(-time.Nanosecond),
		toInstant:    to,
		clockThrough: from.AddDate(1, 0, 0),
		matchOnly:    true,
	}
	clocks := clocksForExpansion(ctx, cal, window)
	expansion, err := expandCalendar(ctx, cal, master, payload.Recurring, &clocks, window,
		func(_ ical.Event, start, end occurrenceDate, _ string) bool {
			return !occurrenceDateRangeEnded(start, end, from, loc)
		})
	if err != nil {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		return false, nil
	}
	return len(expansion.Occurrences) == 0, nil
}

func occurrenceDateRangeEnded(start, end occurrenceDate, nowUTC time.Time, loc *time.Location) bool {
	startAt, endAt := start.at, end.at
	if !start.absolute {
		if loc == nil {
			loc = time.UTC
		}
		startAt = time.Date(start.wall.Year(), start.wall.Month(), start.wall.Day(), start.wall.Hour(), start.wall.Minute(), start.wall.Second(), start.wall.Nanosecond(), loc).UTC()
		endAt = time.Date(end.wall.Year(), end.wall.Month(), end.wall.Day(), end.wall.Hour(), end.wall.Minute(), end.wall.Second(), end.wall.Nanosecond(), loc).UTC()
	}
	if endAt.After(startAt) {
		// Half-open [start, end): in-progress while now < end, ended when now >= end.
		return !endAt.After(nowUTC)
	}
	// Zero-duration event: ended strictly after start.
	return nowUTC.After(startAt)
}

func stripCancelledStatus(raw string) string {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return raw
	}
	changed := false
	for _, ev := range cal.Events() {
		if cancelled(ev) {
			ev.Props.Del(ical.PropStatus)
			changed = true
		}
	}
	if !changed {
		return raw
	}
	encoded, err := encodeCalendar(cal)
	if err != nil {
		return raw
	}
	return encoded
}

func clocksForExpansion(ctx context.Context, cal *ical.Calendar, window OccurrenceWindow) occurrenceClocks {
	through := window.End
	if !window.clockThrough.IsZero() {
		through = window.clockThrough
	}
	clocks := newOccurrenceClocks(cal, through)
	clocks.ctx = ctx
	// Durations and moved exceptions can refer to dates outside the view.
	for _, event := range cal.Events() {
		for _, name := range []string{ical.PropDateTimeStart, ical.PropDateTimeEnd, ical.PropRecurrenceID} {
			if prop := event.Props.Get(name); prop != nil {
				if wall, err := recurrenceWall(prop); err == nil {
					clocks.through = maxTime(clocks.through, wall)
				}
			}
		}
		if !window.clockThrough.IsZero() {
			for _, name := range []string{ical.PropRecurrenceDates, ical.PropExceptionDates} {
				for _, prop := range event.Props.Values(name) {
					for _, value := range strings.FieldsFunc(prop.Value, func(r rune) bool { return r == ',' || r == '/' }) {
						prop.Value = value
						if wall, err := recurrenceWall(&prop); err == nil {
							clocks.through = maxTime(clocks.through, wall)
						}
					}
				}
			}
		}
	}
	return clocks
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

func cancelled(event ical.Event) bool {
	prop := event.Props.Get(ical.PropStatus)
	return prop != nil && strings.EqualFold(prop.Value, string(ical.EventCancelled))
}

func expandCalendar(ctx context.Context, cal *ical.Calendar, master ical.Event, recurring bool, clocks *occurrenceClocks, window OccurrenceWindow,
	match func(ical.Event, occurrenceDate, occurrenceDate, string) bool,
) (Expansion, error) {
	includes := func(event ical.Event, start, end occurrenceDate, key string) bool {
		return overlaps(start, end, window) && (match == nil || match(event, start, end, key))
	}
	// Standalone RECURRENCE-ID objects have no master VEVENT: expand only their
	// explicit non-cancelled override VEVENTs.
	if master.Component == nil || master.Props.Get(ical.PropRecurrenceID) != nil {
		overrides, _ := readOverrides(cal, clocks)
		found := make([]Occurrence, 0, len(overrides))
		complete := true
		for _, key := range slices.Sorted(maps.Keys(overrides)) {
			override := overrides[key]
			if cancelled(override.event) || !override.valid {
				continue
			}
			end := override.duration.apply(override.start, override.clock)
			if !includes(override.event, override.start, end, key) {
				continue
			}
			if len(found) >= maxOccurrences {
				complete = false
				break
			}
			item := projectOccurrence(override.event, override.start, end, key)
			item.SearchSource = key
			found = append(found, item)
			if window.matchOnly {
				return Expansion{Occurrences: found, Incomplete: clocks.incomplete}, ctx.Err()
			}
		}
		return Expansion{Occurrences: found, Incomplete: !complete || clocks.incomplete}, ctx.Err()
	}
	if cancelled(master) {
		return Expansion{}, nil
	}
	startProp := master.Props.Get(ical.PropDateTimeStart)
	start, err := clocks.parse(startProp)
	if err != nil {
		return Expansion{}, err
	}
	clock := clocks.forProperty(startProp)
	duration := clocks.duration(master, start, clock)
	if !recurring {
		end := duration.apply(start, clock)
		if includes(master, start, end, "") {
			return Expansion{Occurrences: []Occurrence{projectOccurrence(master, start, end, "")}, Incomplete: clocks.incomplete}, nil
		}
		return Expansion{Incomplete: clocks.incomplete}, nil
	}

	// A UTC range edge can fall on the adjoining civil date in the event zone.
	through := window.End.AddDate(0, 0, 2)
	overrides, ranges := readOverrides(cal, clocks)
	for _, override := range ranges {
		if override.shift < 0 {
			through = maxTime(through, window.End.Add(-override.shift).AddDate(0, 0, 2))
		}
	}
	excluded := map[string]bool{}
	excludedDays := map[string]bool{}
	clocks.eachDate(master, ical.PropExceptionDates, func(at occurrenceDate, _ string, _ *ical.Prop) {
		if at.date && !start.date {
			excludedDays[at.wall.Format(time.DateOnly)] = true
			return
		}
		if !at.date && !at.absolute && start.absolute {
			at = clock.resolve(at.wall)
		}
		excluded[at.key()] = true
	})
	budget := maxCandidates
	complete := true
	for _, prop := range master.Props.Values("EXRULE") {
		complete = walkRule(ctx, prop.Value, start, clock, through, &budget, func(at occurrenceDate) bool {
			excluded[at.key()] = true
			return true
		}) && complete
	}

	sources := searchSources(master, overrides)
	exclusionsComplete := complete
	found := make(map[string]Occurrence)
	matchResult := func() (Expansion, error) {
		return Expansion{Occurrences: slices.Collect(maps.Values(found)), Incomplete: !exclusionsComplete || clocks.incomplete}, ctx.Err()
	}
	add := func(at occurrenceDate, end occurrenceDate) bool {
		key := at.key()
		if excluded[key] || (len(excludedDays) > 0 && excludedDays[at.wall.Format(time.DateOnly)]) ||
			overrides[key].event.Component != nil {
			return true
		}
		event := master
		source := ""
		rule, ok := latestRange(ranges, at)
		if ok {
			if cancelled(rule.event) {
				return true
			}
			event = rule.event
			source = sources[rule.id.key()]
			at = rule.clock.resolve(at.wall.Add(rule.shift))
			end = rule.duration.apply(at, rule.clock)
		}
		if !includes(event, at, end, key) {
			return true
		}
		if _, seen := found[key]; !seen && len(found) >= maxOccurrences {
			return false
		}
		item := projectOccurrence(event, at, end, key)
		item.SearchSource = source
		found[key] = item
		return !window.matchOnly
	}
	for _, key := range slices.Sorted(maps.Keys(overrides)) {
		override := overrides[key]
		if !cancelled(override.event) && override.valid {
			end := override.duration.apply(override.start, override.clock)
			if includes(override.event, override.start, end, key) {
				if len(found) >= maxOccurrences {
					complete = false
					break
				}
				item := projectOccurrence(override.event, override.start, end, key)
				item.SearchSource = sources[key]
				found[key] = item
				if window.matchOnly {
					return matchResult()
				}
			}
		}
	}
	if window.matchOnly && !add(start, duration.apply(start, clock)) {
		return matchResult()
	}
	for _, prop := range master.Props.Values(ical.PropRecurrenceRule) {
		complete = walkRule(ctx, prop.Value, start, clock, through, &budget, func(at occurrenceDate) bool {
			return add(at, duration.apply(at, clock))
		}) && complete
		if window.matchOnly && len(found) != 0 {
			return matchResult()
		}
	}
	if !window.matchOnly {
		complete = add(start, duration.apply(start, clock)) && complete
	}
	clocks.eachDate(master, ical.PropRecurrenceDates, func(at occurrenceDate, period string, prop *ical.Prop) {
		dateClock := clocks.forProperty(prop)
		end := duration.apply(at, dateClock)
		if period != "" {
			end = clocks.periodEnd(at, end, period, prop, dateClock)
		}
		complete = add(at, end) && complete
	})
	result := Expansion{Occurrences: make([]Occurrence, 0, len(found)), Incomplete: (!complete && (!window.matchOnly || len(found) == 0)) || !exclusionsComplete || clocks.incomplete}
	for _, occurrence := range found {
		result.Occurrences = append(result.Occurrences, occurrence)
	}
	slices.SortFunc(result.Occurrences, func(a, b Occurrence) int {
		return strings.Compare(a.RecurrenceID, b.RecurrenceID)
	})
	return result, ctx.Err()
}

func (c *occurrenceClocks) eachDate(event ical.Event, name string, visit func(occurrenceDate, string, *ical.Prop)) {
	for _, original := range event.Props.Values(name) {
		for _, value := range strings.Split(original.Value, ",") {
			text, period, _ := strings.Cut(value, "/")
			prop := original
			prop.Value = text
			if original.ValueType() == ical.ValuePeriod {
				prop.Params = make(ical.Params)
				if tz := original.Params.Get(ical.ParamTimezoneID); tz != "" {
					prop.Params.Set(ical.ParamTimezoneID, tz)
				}
			}
			at, err := c.parse(&prop)
			if err != nil {
				c.incomplete = true
				continue
			}
			visit(at, period, &prop)
		}
	}
}

func (c *occurrenceClocks) periodEnd(start, fallback occurrenceDate, value string, prop *ical.Prop, clock occurrenceClock) occurrenceDate {
	if strings.HasPrefix(value, "P") {
		duration := ical.NewProp(ical.PropDuration)
		duration.Value = value
		if days, exact, ok := durationParts(duration); ok {
			return (occurrenceDuration{days, exact, clock}).apply(start, clock)
		}
	} else {
		end := *prop
		end.Value = value
		if at, err := c.parse(&end); err == nil && at.at.After(start.at) {
			return at
		}
	}
	c.incomplete = true
	return fallback
}

type overrideOccurrence struct {
	event     ical.Event
	id, start occurrenceDate
	clock     occurrenceClock
	duration  occurrenceDuration
	shift     time.Duration
	valid     bool
}

func readOverrides(cal *ical.Calendar, clocks *occurrenceClocks) (map[string]overrideOccurrence, []overrideOccurrence) {
	overrides := map[string]overrideOccurrence{}
	var ranges []overrideOccurrence
	for _, event := range cal.Events() {
		prop := event.Props.Get(ical.PropRecurrenceID)
		if prop == nil {
			continue
		}
		id, err := clocks.parse(prop)
		if err != nil {
			clocks.incomplete = true
			continue
		}
		override := overrideOccurrence{event: event, id: id}
		start := event.Props.Get(ical.PropDateTimeStart)
		if at, err := clocks.parse(start); err == nil {
			override.start, override.valid = at, true
			override.clock = clocks.forProperty(start)
			override.duration = clocks.duration(event, at, override.clock)
			override.shift = at.wall.Sub(id.wall)
		}
		overrides[id.key()] = override
		if strings.EqualFold(prop.Params.Get("RANGE"), "THISANDFUTURE") && (override.valid || cancelled(event)) {
			ranges = append(ranges, override)
		}
	}
	slices.SortFunc(ranges, func(a, b overrideOccurrence) int { return a.id.at.Compare(b.id.at) })
	return overrides, ranges
}

func latestRange(ranges []overrideOccurrence, at occurrenceDate) (overrideOccurrence, bool) {
	i, _ := slices.BinarySearchFunc(ranges, at, func(o overrideOccurrence, at occurrenceDate) int {
		return o.id.at.Compare(at.at)
	})
	if i > 0 {
		return ranges[i-1], true
	}
	return overrideOccurrence{}, false
}

// go-ical's RecurrenceSet accepts a single value per RDATE/EXDATE and uses
// Go's wall time construction across DST gaps. Use its underlying iterator
// on UTC-shaped civil values, then resolve and count actual occurrences here.
func walkRule(ctx context.Context, value string, start occurrenceDate, clock occurrenceClock, through time.Time, budget *int, visit func(occurrenceDate) bool) bool {
	if start.wall.After(through) {
		return true
	}
	value = strings.TrimRight(value, ";")
	parts := ruleParts(value)
	if len(value) > 4096 || len(parts) == 0 || parts["DTSTART"] != "" || parts["BYEASTER"] != "" ||
		(parts["COUNT"] != "" && parts["UNTIL"] != "") {
		return false
	}
	option, err := rrule.StrToROption(strings.ToUpper(value))
	if err != nil || option.Interval > 10_000 || option.Count < 0 ||
		max(1, len(option.Byhour))*max(1, len(option.Byminute))*max(1, len(option.Bysecond)) > 64 {
		return false
	}
	if option.Freq == rrule.MONTHLY || (option.Freq == rrule.YEARLY && len(option.Bymonth) > 0) {
		for _, day := range option.Byweekday {
			if day.N() < -5 || day.N() > 5 {
				return false
			}
		}
	}
	// Some filtered sub-day rules can cause unbounded searches inside the
	// iterator. The basic sub-day form always advances to the next candidate.
	if option.Freq > rrule.DAILY {
		for name := range parts {
			if strings.HasPrefix(name, "BY") {
				return false
			}
		}
	}
	until, count := option.Until, option.Count
	untilAbsolute := strings.HasSuffix(parts["UNTIL"], "Z") && start.absolute
	option.Dtstart, option.Until, option.Count = start.wall, through, 0
	if !until.IsZero() {
		wallUntil := until
		if untilAbsolute {
			wallUntil = clock.fromInstant(until).wall.Add(24 * time.Hour)
		} else if !start.date && len(parts["UNTIL"]) == 8 {
			// Some exporters put a date on timed rules. Include that whole
			// day in the series' local clock.
			wallUntil = until.Add(24*time.Hour - time.Second)
		}
		if wallUntil.Before(through) {
			option.Until = wallUntil
		}
	}
	rule, err := rrule.NewRRule(*option)
	if err != nil {
		return false
	}
	next := rule.Iterator()
	for {
		if ctx.Err() != nil || *budget <= 0 {
			return false
		}
		wall, ok := next()
		if !ok {
			return true
		}
		*budget -= 1
		at := clock.resolve(wall)
		// RFC 5545 erratum 4271 resolves skipped hours like explicit times.
		if untilAbsolute && at.at.After(until) {
			continue
		}
		if !visit(at) {
			return false
		}
		if count > 0 {
			count--
			if count == 0 {
				return true
			}
		}
	}
}
