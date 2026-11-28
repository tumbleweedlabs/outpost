package calendar

import (
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

type seriesShift struct {
	from, to occurrenceDate
	clock    occurrenceClock
	wall     time.Duration
}

func (s *seriesSelection) shiftFuture(raw string, part seriesHalf) (*seriesShift, error) {
	anchor, edits := part.anchor, part.edits
	cal, event, _, err := decode(raw)
	if err != nil {
		return nil, err
	}
	start := event.Props.Get(ical.PropDateTimeStart)
	wall, err := recurrenceWall(start)
	if err != nil {
		return nil, err
	}
	if wall.Equal(anchor.wall) && propertyZone(start) == anchor.zone && (start.ValueType() == ical.ValueDate) == anchor.date {
		return nil, nil
	}
	clocks := newOccurrenceClocks(cal, s.clocks.through)
	to, err := clocks.parse(start)
	if err != nil || clocks.incomplete {
		return nil, ErrSeriesSplit
	}
	shift := &seriesShift{from: anchor, to: to, clock: clocks.forProperty(start), wall: wall.Sub(anchor.wall)}

	originalStart := s.master.event.Props.Get(ical.PropDateTimeStart)
	for _, name := range []string{ical.PropRecurrenceRule, "EXRULE"} {
		edit := edits[name]
		if len(edit.lines) == 0 {
			continue
		}
		rule := ruleParts(edit.lines[0])
		// For an editable rule, retain the original builder's behavior,
		// including recalculating the ordinal of a monthly weekday rule.
		if name == ical.PropRecurrenceRule && len(part.exceptions) == 0 &&
			len(edits[ical.PropRecurrenceDates].lines) == 0 &&
			len(edits[ical.PropExceptionDates].lines) == 0 && len(edits["EXRULE"].lines) == 0 {
			if editable := editorRecurrence(s.cal, rule, originalStart); editable != nil {
				value, err := editable.encode(cal, start)
				if err != nil {
					return nil, err
				}
				edit.lines[0] = value
				continue
			}
		}
		if !dateFloor(anchor.wall).Equal(dateFloor(to.wall)) || anchor.date != to.date ||
			strings.Contains("|SECONDLY|MINUTELY|HOURLY|", "|"+rule["FREQ"]+"|") ||
			rule["BYHOUR"] != "" || rule["BYMINUTE"] != "" || rule["BYSECOND"] != "" {
			return nil, ErrSeriesSplit
		}
		if limit := rule["UNTIL"]; limit != "" && len(limit) != 8 {
			at, err := time.Parse(icalDateTime, strings.TrimSuffix(limit, "Z"))
			if err != nil {
				return nil, ErrSeriesSplit
			}
			if strings.HasSuffix(limit, "Z") && anchor.absolute {
				at = s.clock.fromInstant(at).wall
			}
			prop := ical.NewProp(name)
			prop.Value = edit.lines[0]
			edits[name] = replaceRuleLimit(*prop, "UNTIL", recurrenceLimit(shift.clock.resolve(at.Add(shift.wall))))
		}
	}

	for _, name := range []string{ical.PropRecurrenceDates, ical.PropExceptionDates} {
		edit := edits[name]
		edit.lines = nil
		for _, prop := range s.master.event.Props.Values(name) {
			_, future, _, err := s.partitionDates(prop)
			if err != nil {
				return nil, err
			}
			if len(future) == 0 {
				continue
			}
			values, params, err := s.shiftDateList(prop, future, shift)
			if err != nil {
				return nil, err
			}
			prop.Params = params
			edit = addDateList(edit, prop, values)
		}
		edits[name] = edit
	}
	return shift, nil
}

func (s *seriesSelection) shiftIdentity(at occurrenceDate, shift *seriesShift) (occurrenceDate, error) {
	if shift.from.date != shift.to.date || at.date != shift.from.date || at.absolute != shift.from.absolute {
		return occurrenceDate{}, ErrSeriesSplit
	}
	if at.zone != shift.from.zone {
		at = s.clock.fromInstant(at.at)
	}
	return shift.clock.resolve(at.wall.Add(shift.wall)), nil
}

func (s *seriesSelection) shiftOverride(component eventComponent, raw string, shift *seriesShift) (string, error) {
	prop := component.event.Props.Get(ical.PropRecurrenceID)
	at, err := s.clocks.parse(prop)
	if err != nil {
		return "", ErrSeriesSplit
	}
	at, err = s.shiftIdentity(at, shift)
	if err != nil {
		return "", err
	}
	if isRange(component.event) {
		// Changing the anchor behind an imported range would also change its
		// offset. Leave this schedule intact unless explicitly replaced.
		return "", ErrSeriesSplit
	}
	line, err := eventDateLine(ical.PropRecurrenceID, at)
	if err != nil {
		return "", err
	}
	return editComponent(component.event, raw, map[string]contentEdit{ical.PropRecurrenceID: {lines: []string{line}}}), nil
}

func copyDateParams(original ical.Params, omit string) ical.Params {
	params := make(ical.Params, len(original))
	for key, value := range original {
		if key != omit {
			params[key] = value
		}
	}
	return params
}

func (s *seriesSelection) shiftDateList(prop ical.Prop, values []string, shift *seriesShift) ([]string, ical.Params, error) {
	params := copyDateParams(prop.Params, ical.ParamTimezoneID)
	if len(values) == 0 {
		return nil, params, nil
	}
	if prop.ValueType() == ical.ValueDate && !shift.from.date && prop.Name == ical.PropExceptionDates {
		// Some imports exclude an entire day in a timed series.
		if dateFloor(shift.from.wall).Equal(dateFloor(shift.to.wall)) {
			return values, params, nil
		}
		return nil, nil, ErrSeriesSplit
	}
	if shift.to.zone != "" && shift.to.zone != "UTC" {
		params.Set(ical.ParamTimezoneID, shift.to.zone)
	}
	for i, value := range values {
		at, err := s.parseDateListValue(prop, value)
		if err != nil {
			return nil, nil, err
		}
		newAt, err := s.shiftIdentity(at, shift)
		if err != nil {
			return nil, nil, err
		}
		values[i] = dateListValue(newAt)
		if _, period, ok := strings.Cut(value, "/"); ok {
			if !strings.HasPrefix(period, "P") {
				end, err := s.parseDateListValue(prop, period)
				if err != nil {
					return nil, nil, err
				}
				newEnd, err := s.shiftIdentity(end, shift)
				if err != nil {
					return nil, nil, err
				}
				period = dateListValue(newEnd)
			}
			values[i] += "/" + period
		}
	}
	return values, params, nil
}

func dateListValue(at occurrenceDate) string {
	if at.absolute && at.zone != "UTC" {
		return at.wall.Format(icalDateTime)
	}
	return recurrenceLimit(at)
}
