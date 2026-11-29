package calendar

import (
	"context"
	"time"

	"github.com/emersion/go-ical"
)

// If a one-off exception occupies the split boundary (or replaces an imported
// range override there), carry the range forward from its next applicable slot.
func (s *seriesSelection) continueRangeAfterPivot(ctx context.Context, rangeComponent eventComponent, fields Fields) (string, error) {
	if s.master.event.Props.Get("EXRULE") != nil {
		return "", ErrSeriesSplit
	}
	overrides, ranges := readOverrides(s.cal, &s.clocks)
	origin, err := s.clocks.parse(rangeComponent.event.Props.Get(ical.PropRecurrenceID))
	if err != nil {
		return "", ErrSeriesSplit
	}
	active := overrides[origin.key()]
	var stop occurrenceDate
	for _, r := range ranges {
		if r.id.at.After(s.pivot.at) {
			stop = r.id
			break
		}
	}

	excluded, excludedDay := map[string]bool{}, map[time.Time]bool{}
	s.clocks.eachDate(s.master.event, ical.PropExceptionDates, func(at occurrenceDate, _ string, _ *ical.Prop) {
		if at.date && !s.anchor.date {
			excludedDay[at.wall] = true
			return
		}
		if !at.date && !at.absolute && s.anchor.absolute {
			at = s.clock.resolve(at.wall)
		}
		excluded[at.key()] = true
	})
	var next occurrenceDate
	consider := func(at occurrenceDate) bool {
		if at.at.After(s.pivot.at) && (!stop.valid || at.at.Before(stop.at)) &&
			!excluded[at.key()] && !excludedDay[dateFloor(at.wall)] && overrides[at.key()].event.Component == nil {
			if !next.valid || at.at.Before(next.at) {
				next = at
			}
			return true
		}
		return false
	}
	consider(s.anchor)
	s.clocks.eachDate(s.master.event, ical.PropRecurrenceDates, func(at occurrenceDate, _ string, _ *ical.Prop) {
		consider(at)
	})
	budget := maxCandidates
	for _, rule := range s.master.event.Props.Values(ical.PropRecurrenceRule) {
		through := time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)
		if stop.valid {
			through = stop.wall.AddDate(0, 0, 2)
		}
		if next.valid {
			through = next.wall.AddDate(0, 0, 2)
		}
		stopped := false
		if !walkRule(ctx, rule.Value, s.anchor, s.clock, through, &budget, func(at occurrenceDate) bool {
			stopped = consider(at)
			return !stopped
		}) && !stopped {
			if err := ctx.Err(); err != nil {
				return "", err
			}
			return "", ErrSeriesSplit
		}
	}

	if !next.valid {
		return "", nil
	}
	if cancelled(active.event) {
		// A cancellation range can legally omit DTSTART. No shifted time
		// needs to be carried when extending a cancellation.
		line, err := s.identity(ical.PropRecurrenceID, next)
		if err != nil {
			return "", err
		}
		return editComponent(rangeComponent.event, rangeComponent.raw, map[string]contentEdit{
			ical.PropRecurrenceID: {lines: []string{rangeIDLine(line)}},
		}), nil
	}
	start := active.clock.resolve(next.wall.Add(active.shift))
	end := active.duration.apply(start, active.clock)
	if fields.Start != nil {
		value, err := rebaseWallField(*fields.Start, s.start, start)
		if err != nil {
			return "", err
		}
		fields.Start = &value
	}
	if fields.End != nil && *fields.End != "" {
		value, err := rebaseWallField(*fields.End, s.end, end)
		if err != nil {
			return "", err
		}
		fields.End = &value
	}
	return s.rangeContinuation(rangeComponent, next, start, end, fields)
}
