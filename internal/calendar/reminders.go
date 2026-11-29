package calendar

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

// Reminder is projected from an occurrence without changing its iCalendar data.
type Reminder struct {
	Summary      string      `json:"summary"`
	Date         string      `json:"date" doc:"Occurrence start date in the requested Calendar time zone."`
	RecurrenceID string      `json:"recurrence_id,omitempty"`
	DueAt        []time.Time `json:"due_at"`
}

type ReminderWindow struct {
	From, Through time.Time
	Zone          *time.Location
}

// SourceDateBounds includes the furthest supported trigger offset and
// allowances for DST and for the dates stored in the Agenda index.
func (w ReminderWindow) SourceDateBounds() (earliest, latest string) {
	const padding = MaxAlarmOffsetDays + 4
	return w.From.In(w.Zone).AddDate(0, 0, -padding).Format(time.DateOnly),
		w.Through.In(w.Zone).AddDate(0, 0, padding).Format(time.DateOnly)
}

// DueReminders uses the effective event for each occurrence, including moved
// exceptions and cancellations. Imported trigger forms the web app cannot
// deliver stay in the canonical iCalendar for native clients.
func DueReminders(ctx context.Context, raw string, w ReminderWindow) ([]Reminder, error) {
	cal, master, payload, err := decode(raw)
	if err != nil {
		return nil, err
	}

	triggers := make(map[*ical.Component][]alarmTrigger)
	var shortest, longest time.Duration
	for _, event := range cal.Events() {
		for _, alarm := range event.Children {
			if alarm.Name != ical.CompAlarm {
				continue
			}
			if trigger, ok := displayTrigger(alarm); ok {
				triggers[event.Component] = append(triggers[event.Component], trigger)
				delta := time.Duration(trigger.days)*24*time.Hour + trigger.exact
				shortest = min(shortest, delta)
				longest = max(longest, delta)
			}
		}
	}
	if len(triggers) == 0 {
		return nil, nil
	}

	start := w.From.Add(-longest).In(w.Zone).AddDate(0, 0, -2).Format(time.DateOnly)
	end := w.Through.Add(-shortest).In(w.Zone).AddDate(0, 0, 3).Format(time.DateOnly)
	window, err := NewOccurrenceWindow(start, end, w.Zone.String())
	if err != nil {
		return nil, err
	}
	clocks := clocksForExpansion(ctx, cal, window)
	due := make(map[string][]time.Time)
	match := func(event ical.Event, start, end occurrenceDate, key string) bool {
		var times []time.Time
		for _, trigger := range triggers[event.Component] {
			anchor := start
			if trigger.end {
				anchor = end
			}
			at, ok := trigger.timeAt(anchor, w.Zone, clocks.cache)
			if ok && at.After(w.From) && !at.After(w.Through) {
				times = append(times, at.UTC())
			}
		}
		if len(times) == 0 {
			return false
		}
		slices.SortFunc(times, time.Time.Compare)
		due[key] = slices.Compact(times)
		return true
	}

	expansion, err := expandCalendar(ctx, cal, master, payload.Recurring, &clocks, window, match)
	if err != nil {
		return nil, err
	}
	reminders := make([]Reminder, 0, len(expansion.Occurrences))
	for _, occurrence := range expansion.Occurrences {
		date := occurrence.Start[:10]
		if at, err := time.Parse(time.RFC3339, occurrence.Start); err == nil {
			date = at.In(w.Zone).Format(time.DateOnly)
		}
		reminders = append(reminders, Reminder{
			Summary: occurrence.Summary, RecurrenceID: occurrence.RecurrenceID, Date: date,
			DueAt: due[occurrence.RecurrenceID],
		})
	}
	return reminders, nil
}

func (trigger alarmTrigger) timeAt(anchor occurrenceDate, viewer *time.Location, clocks map[string]occurrenceClock) (time.Time, bool) {
	wall := anchor.wall.AddDate(0, 0, trigger.days)
	if !anchor.absolute {
		if anchor.zone != "" {
			return time.Time{}, false
		}
		return zonedStart(wall, viewer).Add(trigger.exact), true
	}
	at := anchor.at
	if trigger.days != 0 {
		if strings.EqualFold(anchor.zone, "UTC") {
			at = wall
		} else {
			at = clocks[anchor.zone].resolve(wall).at
		}
	}
	return at.Add(trigger.exact), true
}
