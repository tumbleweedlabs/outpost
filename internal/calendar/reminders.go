package calendar

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-ical"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// Reminder is projected from an occurrence without changing its iCalendar data.
type Reminder struct {
	Summary      string      `json:"summary"`
	Date         string      `json:"date" doc:"Occurrence start date in the requested Calendar time zone."`
	RecurrenceID string      `json:"recurrence_id,omitempty"`
	DueAt        []time.Time `json:"due_at"`
}

// WorkspaceReminder pairs a stored Calendar event ID with a due Reminder.
type WorkspaceReminder struct {
	EventID string
	Reminder
}

// ResolveReminderZone parses an IANA time zone name for reminder evaluation,
// falling back to UTC when empty, "Local", or unrecognized.
func ResolveReminderZone(name string) *time.Location {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == "Local" {
		return time.UTC
	}
	loc, err := time.LoadLocation(trimmed)
	if err != nil {
		return time.UTC
	}
	return loc
}

// ListWorkspaceDueReminders returns all due Calendar reminders for workspaceID
// within window, reusing the same source query and recurrence/time-zone logic
// as the HTTP reminders endpoint.
func ListWorkspaceDueReminders(ctx context.Context, q *sqlcgen.Queries, workspaceID string, window ReminderWindow) ([]WorkspaceReminder, error) {
	if window.Zone == nil {
		window.Zone = time.UTC
	}
	if !window.From.Before(window.Through) {
		return nil, nil
	}
	const batchSize = 200
	earliest, latest := window.SourceDateBounds()
	var afterID string
	var out []WorkspaceReminder
	for {
		rows, err := q.ListCalendarReminderSources(ctx, sqlcgen.ListCalendarReminderSourcesParams{
			WorkspaceID:  workspaceID,
			AfterID:      afterID,
			ResumeSeries: false,
			LatestStart:  latest,
			EarliestEnd:  earliest,
			PageSize:     batchSize,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			reminders, err := DueReminders(ctx, row.Ical, window)
			if err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				// Skip malformed stored iCalendar payloads the same way HTTP projection does.
				afterID = row.ID
				continue
			}
			for _, r := range reminders {
				out = append(out, WorkspaceReminder{EventID: row.ID, Reminder: r})
			}
			afterID = row.ID
		}
		if len(rows) < batchSize {
			break
		}
	}
	return out, nil
}

// ReminderDetailForOccurrence resolves the effective summary and start date in
// zone for an event occurrence, respecting detached recurring exceptions.
func ReminderDetailForOccurrence(raw, recurrenceID string, zone *time.Location) (summary, date string, ok bool) {
	if zone == nil {
		zone = time.UTC
	}
	cal, master, _, err := decode(raw)
	if err != nil || master.Component == nil {
		return "", "", false
	}
	occ := strings.TrimSpace(recurrenceID)
	comp := savedComponent(cal, occ)
	if comp == nil {
		comp = master.Component
	}
	if s, err := comp.Props.Text(ical.PropSummary); err == nil {
		summary = strings.TrimSpace(s)
	}
	if summary == "" && comp != master.Component {
		if s, err := master.Props.Text(ical.PropSummary); err == nil {
			summary = strings.TrimSpace(s)
		}
	}
	// When a detached exception overrides this occurrence, use its moved DTSTART;
	// otherwise format the occurrence key (or master DTSTART for single events).
	if comp != master.Component || comp.Props.Get(ical.PropRecurrenceID) != nil {
		if startProp := comp.Props.Get(ical.PropDateTimeStart); startProp != nil {
			if projected, _, perr := projectDateTime(startProp); perr == nil {
				date = projectedDateInZone(projected, zone)
			}
		}
	}
	if date == "" && occ != "" {
		date = projectedDateInZone(occ, zone)
	}
	if date == "" {
		if startProp := master.Props.Get(ical.PropDateTimeStart); startProp != nil {
			if projected, _, perr := projectDateTime(startProp); perr == nil {
				date = projectedDateInZone(projected, zone)
			}
		}
	}
	return summary, date, true
}

func projectedDateInZone(value string, zone *time.Location) string {
	s := strings.TrimSpace(value)
	if s == "" {
		return ""
	}
	if len(s) == 10 && s[4] == '-' && s[7] == '-' {
		if _, err := time.Parse(time.DateOnly, s); err == nil {
			return s
		}
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "20060102T150405Z", "2006-01-02T15:04:05"} {
		if t, err := time.Parse(layout, s); err == nil {
			if layout == "2006-01-02T15:04:05" {
				return t.Format(time.DateOnly)
			}
			return t.In(zone).Format(time.DateOnly)
		}
	}
	return ""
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
