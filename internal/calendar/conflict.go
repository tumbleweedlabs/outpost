package calendar

import (
	"fmt"
	"strings"
	"time"
)

// FieldChange is one event field that differs between the provider's copy and
// the local edit of a Sync Conflict.
type FieldChange struct {
	Field  string `json:"field" enum:"summary,start,end,timezone,location,url,description,availability,recurrence,attendees,alarms,other"`
	Label  string `json:"label"`
	Remote string `json:"remote" doc:"The provider's value. Empty when the provider copy does not have it or was deleted."`
	Local  string `json:"local" doc:"The local value. Empty when the local edit does not have it."`
}

// ChangedFields compares two copies of an event and lists only the fields that
// differ. Either copy may be empty, such as when the provider deleted the
// event. A difference the projected fields do not show, such as a changed
// recurrence exception, is reported as "other" so the User knows to look at
// the raw iCalendar.
func ChangedFields(remote, local string) []FieldChange {
	remote, local = stripWireRSVPProps(remote), stripWireRSVPProps(local)
	theirs, ours := conflictFields(remote), conflictFields(local)
	changes := []FieldChange{}
	for i, field := range theirs {
		if field.value != ours[i].value {
			changes = append(changes, FieldChange{Field: field.name, Label: field.label, Remote: field.value, Local: ours[i].value})
		}
	}
	if len(changes) == 0 && remote != "" && local != "" && !SameRemote(remote, local) {
		changes = append(changes, FieldChange{Field: "other", Label: "Other details", Remote: "Different", Local: "Different"})
	}
	return changes
}

type conflictField struct {
	name, label, value string
}

func conflictFields(raw string) []conflictField {
	p := Payload{}
	if raw != "" {
		if inspected, isEvent, err := InspectRemote(raw); err == nil && isEvent {
			p = inspected
		}
	}
	start, end, zone, availability := "", "", "", ""
	if p.UID != "" {
		start, zone, availability = conflictTime(p.WallStart), p.Timezone, "Busy"
		if p.Availability == "free" {
			availability = "Free"
		}
		end = conflictTime(p.WallEnd)
		if end == "" && len(p.Start) == len(time.DateOnly) {
			// An all-day end is exclusive: show the last day, when it is not
			// the first.
			if last, err := time.Parse(time.DateOnly, p.End); err == nil && p.End > p.Start {
				if day := last.AddDate(0, 0, -1).Format(time.DateOnly); day != p.Start {
					end = day
				}
			}
		}
		if p.EndTimezone != "" && p.EndTimezone != p.Timezone && end != "" {
			end += " (" + p.EndTimezone + ")"
		}
	}
	recurrence := p.RecurrenceSummary
	if recurrence == "" && p.Recurring {
		recurrence = "Recurring series"
	}
	alarms := make([]string, 0, len(p.AlarmOffsets)+1)
	for _, alarm := range p.AlarmOffsets {
		if alarm.MinutesBefore == 0 {
			alarms = append(alarms, "At start")
		} else {
			alarms = append(alarms, fmt.Sprintf("%d min before start", alarm.MinutesBefore))
		}
	}
	if p.OtherAlarms > 0 {
		alarms = append(alarms, fmt.Sprintf("%d other", p.OtherAlarms))
	}
	return []conflictField{
		{"summary", "Title", p.Summary},
		{"start", "Start", start},
		{"end", "End", end},
		{"timezone", "Time zone", zone},
		{"location", "Location", p.Location},
		{"url", "Meeting URL", p.URL},
		{"description", "Description", p.Description},
		{"availability", "Availability", availability},
		{"recurrence", "Repeats", recurrence},
		{"attendees", "Attendees", strings.Join(p.Attendees, ", ")},
		{"alarms", "Reminders", strings.Join(alarms, ", ")},
	}
}

// conflictTime shows a wall time without the T separator or zero seconds.
func conflictTime(wall string) string {
	return strings.TrimSuffix(strings.Replace(wall, "T", " ", 1), ":00")
}
