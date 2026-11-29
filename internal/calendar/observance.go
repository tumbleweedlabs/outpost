package calendar

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

type zoneTransition struct {
	at, wallAfter time.Time
	from, to      int
}

type observanceZone struct {
	transitions []zoneTransition
}

func (z *observanceZone) resolve(wall time.Time) (time.Time, bool) {
	i, exact := slices.BinarySearchFunc(z.transitions, wall, func(t zoneTransition, wall time.Time) int {
		return t.wallAfter.Compare(wall)
	})
	if exact {
		i++
	}
	offset := z.transitions[0].from
	if i > 0 {
		offset = z.transitions[i-1].to
	}
	gap := false
	if i < len(z.transitions) {
		next := z.transitions[i]
		if next.to > next.from {
			gap = !wall.Before(next.at.Add(time.Duration(next.from) * time.Second))
		}
	}
	return wall.Add(-time.Duration(offset) * time.Second), gap
}

func (z *observanceZone) wall(at time.Time) time.Time {
	i, exact := slices.BinarySearchFunc(z.transitions, at, func(t zoneTransition, at time.Time) int {
		return t.at.Compare(at)
	})
	if exact {
		i++
	}
	offset := z.transitions[0].from
	if i > 0 {
		offset = z.transitions[i-1].to
	}
	return at.Add(time.Duration(offset) * time.Second)
}

func readObservanceZone(ctx context.Context, component *ical.Component, through time.Time) *observanceZone {
	transitions := make(map[time.Time]zoneTransition)
	budget := 20_000
	for _, child := range component.Children {
		start := child.Props.Get(ical.PropDateTimeStart)
		from, fromOK := readUTCOffset(child.Props.Get(ical.PropTimezoneOffsetFrom))
		to, toOK := readUTCOffset(child.Props.Get(ical.PropTimezoneOffsetTo))
		if start == nil || !fromOK || !toOK {
			return nil
		}
		wall, err := recurrenceWall(start)
		if err != nil {
			return nil
		}
		add := func(wall time.Time) {
			at := wall.Add(-time.Duration(from) * time.Second)
			transitions[at] = zoneTransition{at, at.Add(time.Duration(max(from, to)) * time.Second), from, to}
		}
		add(wall)
		for _, prop := range child.Props.Values(ical.PropRecurrenceDates) {
			for _, value := range strings.Split(prop.Value, ",") {
				at, err := time.Parse(icalDateTime, value)
				if err != nil {
					return nil
				}
				add(at)
			}
		}
		for _, prop := range child.Props.Values(ical.PropRecurrenceRule) {
			clock := occurrenceClock{local: time.FixedZone("", from)}
			if !walkRule(ctx, prop.Value, clock.resolve(wall), clock, through.AddDate(1, 0, 0), &budget, func(at occurrenceDate) bool {
				add(at.wall)
				return true
			}) {
				return nil
			}
		}
	}
	result := &observanceZone{transitions: make([]zoneTransition, 0, len(transitions))}
	for _, transition := range transitions {
		result.transitions = append(result.transitions, transition)
	}
	if len(result.transitions) == 0 {
		return nil
	}
	slices.SortFunc(result.transitions, func(a, b zoneTransition) int { return a.at.Compare(b.at) })
	for i := 1; i < len(result.transitions); i++ {
		if !result.transitions[i].wallAfter.After(result.transitions[i-1].wallAfter) {
			return nil
		}
	}
	return result
}

func readUTCOffset(prop *ical.Prop) (int, bool) {
	if prop == nil || (len(prop.Value) != 5 && len(prop.Value) != 7) ||
		(prop.Value[0] != '+' && prop.Value[0] != '-') {
		return 0, false
	}
	value, err := strconv.Atoi(prop.Value[1:])
	if err != nil || value < 0 {
		return 0, false
	}
	seconds := 0
	if len(prop.Value) == 7 {
		seconds = value % 100
		value /= 100
	}
	hours, minutes := value/100, value%100
	if hours >= 24 || minutes >= 60 || seconds >= 60 {
		return 0, false
	}
	offset := hours*3600 + minutes*60 + seconds
	if prop.Value[0] == '-' {
		offset = -offset
	}
	return offset, true
}
