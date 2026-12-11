package calendar

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

// RecurrenceRule is the supported editor subset of RFC 5545. Imported rules
// outside this subset retain their original content lines.
type RecurrenceRule struct {
	Frequency string   `json:"frequency" enum:"none,daily,weekly,monthly,yearly"`
	Interval  int      `json:"interval,omitempty" minimum:"0" maximum:"999" doc:"Defaults to one."`
	Weekdays  []string `json:"weekdays,omitempty" maxItems:"7" doc:"Two-letter weekdays such as MO and FR, for daily or weekly rules."`
	MonthlyBy string   `json:"monthly_by,omitempty" enum:"date,weekday"`
	Count     int      `json:"count,omitempty" minimum:"0" maximum:"10000"`
	Until     string   `json:"until,omitempty" doc:"Inclusive date in the event's time zone, as YYYY-MM-DD. Mutually exclusive with count."`
}

var recurrenceProperties = []string{"RRULE", "RDATE", "EXRULE", "EXDATE"}
var weekdayCodes = [...]string{"SU", "MO", "TU", "WE", "TH", "FR", "SA"}

func recurrenceWall(prop *ical.Prop) (time.Time, error) {
	if prop.ValueType() == ical.ValueDate {
		return time.Parse("20060102", prop.Value)
	}
	return time.Parse("20060102T150405", strings.TrimSuffix(prop.Value, "Z"))
}

// ValidateRecurrenceRuleShape checks a RecurrenceRule's frequency, interval,
// weekdays, monthly mode, count, and until format without requiring a start
// date. Used when saving drafts before the full series is built.
func ValidateRecurrenceRuleShape(r RecurrenceRule) error {
	invalid := errors.New("enter a valid recurrence interval, pattern, and end")
	if r.Interval < 0 || r.Interval > 999 || r.Count < 0 || r.Count > 10000 ||
		(r.Count > 0 && r.Until != "") {
		return invalid
	}
	frequency := strings.ToUpper(strings.TrimSpace(r.Frequency))
	switch frequency {
	case "NONE":
		if r.Interval != 0 || len(r.Weekdays) != 0 || r.MonthlyBy != "" || r.Count != 0 || r.Until != "" {
			return invalid
		}
		return nil
	case "DAILY", "WEEKLY", "MONTHLY", "YEARLY":
	default:
		return invalid
	}
	if len(r.Weekdays) > 0 {
		if frequency != "DAILY" && frequency != "WEEKLY" {
			return invalid
		}
		days := make(map[string]bool, len(r.Weekdays))
		for _, day := range r.Weekdays {
			if !slices.Contains(weekdayCodes[:], day) || days[day] {
				return invalid
			}
			days[day] = true
		}
	}
	if r.MonthlyBy != "" && (frequency != "MONTHLY" || (r.MonthlyBy != "date" && r.MonthlyBy != "weekday")) {
		return invalid
	}
	if r.Until != "" {
		last, err := time.Parse(time.DateOnly, r.Until)
		if err != nil || last.Year() < 1 {
			return errors.New("enter a valid recurrence end date (YYYY-MM-DD)")
		}
	}
	return nil
}

func (r RecurrenceRule) encode(cal *ical.Calendar, start *ical.Prop) (string, error) {
	invalid := errors.New("enter a valid recurrence interval, pattern, and end")
	wall, err := recurrenceWall(start)
	if err != nil || r.Interval < 0 || r.Interval > 999 || r.Count < 0 || r.Count > 10000 ||
		(r.Count > 0 && r.Until != "") {
		return "", invalid
	}
	frequency := strings.ToUpper(r.Frequency)
	switch frequency {
	case "NONE":
		if r.Interval != 0 || len(r.Weekdays) != 0 || r.MonthlyBy != "" || r.Count != 0 || r.Until != "" {
			return "", invalid
		}
		return "", nil
	case "DAILY", "WEEKLY", "MONTHLY", "YEARLY":
	default:
		return "", invalid
	}
	parts := []string{"FREQ=" + frequency}
	if r.Interval > 1 {
		parts = append(parts, "INTERVAL="+strconv.Itoa(r.Interval))
	}
	if len(r.Weekdays) > 0 {
		if frequency != "DAILY" && frequency != "WEEKLY" {
			return "", invalid
		}
		days := make(map[string]bool)
		for _, day := range r.Weekdays {
			if !slices.Contains(weekdayCodes[:], day) || days[day] {
				return "", invalid
			}
			days[day] = true
		}
		if !days[weekdayCodes[wall.Weekday()]] {
			return "", errors.New("choose a start on an existing repeat weekday or add the new weekday in Repeat")
		}
		parts = append(parts, "BYDAY="+strings.Join(r.Weekdays, ","))
	}
	if r.MonthlyBy != "" && (frequency != "MONTHLY" || (r.MonthlyBy != "date" && r.MonthlyBy != "weekday")) {
		return "", invalid
	}
	if r.MonthlyBy == "weekday" {
		parts = append(parts, fmt.Sprintf("BYDAY=%d%s", weekdayOrdinal(wall), weekdayCodes[wall.Weekday()]))
	}
	if r.Count > 0 {
		parts = append(parts, "COUNT="+strconv.Itoa(r.Count))
	}
	if r.Until != "" {
		last, err := time.Parse(time.DateOnly, r.Until)
		if err != nil || last.Year() < 1 || r.Until < wall.Format(time.DateOnly) {
			return "", errors.New("repeat until must be on or after the series start")
		}
		value := last.Format("20060102")
		if start.ValueType() != ical.ValueDate {
			end := last.AddDate(0, 0, 1).Add(-time.Second)
			value = end.Format("20060102T150405")
			if propertyZone(start) != "" {
				clocks := newOccurrenceClocks(cal, end)
				resolved := clocks.forProperty(start).resolve(end)
				if !resolved.absolute || clocks.incomplete {
					return "", errors.New("choose a time zone Outpost can resolve for the recurrence end")
				}
				value = resolved.at.Format("20060102T150405Z")
				if len(value) != len("20060102T150405Z") {
					return "", invalid
				}
			}
		}
		parts = append(parts, "UNTIL="+value)
	}
	return strings.Join(parts, ";"), nil
}

func projectRecurrence(cal *ical.Calendar, event ical.Event, start *ical.Prop, recurring, overrides bool) (*RecurrenceRule, string) {
	if !recurring {
		return nil, ""
	}
	rules := event.Props.Values(ical.PropRecurrenceRule)
	var recurrence map[string]string
	if len(rules) == 1 {
		recurrence = ruleParts(rules[0].Value)
		if !overrides && event.Props.Get("EXRULE") == nil && event.Props.Get(ical.PropRecurrenceDates) == nil &&
			event.Props.Get(ical.PropExceptionDates) == nil && len(rules[0].Params) == 0 {
			if rule := editorRecurrence(cal, recurrence, start); rule != nil {
				return rule, rule.summary()
			}
		}
	}
	labels := []string{"Advanced recurrence"}
	frequency := strings.ToLower(recurrence["FREQ"])
	if slices.Contains([]string{"daily", "weekly", "monthly", "yearly", "hourly", "minutely"}, frequency) {
		labels = append(labels, frequency)
	}
	if recurrence["FREQ"] == "MONTHLY" && recurrence["BYDAY"] == "MO,TU,WE,TH,FR" {
		switch recurrence["BYSETPOS"] {
		case "1":
			labels[len(labels)-1] = "first weekday of the month"
		case "-1":
			labels[len(labels)-1] = "last weekday of the month"
		}
	}
	if count, err := strconv.Atoi(recurrence["COUNT"]); err == nil && count > 0 {
		labels = append(labels, fmt.Sprintf("%d occurrences", count))
	}
	if event.Props.Get(ical.PropRecurrenceDates) != nil {
		labels = append(labels, "additional dates")
	}
	if overrides || event.Props.Get(ical.PropExceptionDates) != nil || event.Props.Get("EXRULE") != nil {
		labels = append(labels, "exceptions")
	}
	return nil, strings.Join(labels, " · ")
}

func ruleParts(value string) map[string]string {
	parts := map[string]string{}
	for _, part := range strings.Split(strings.TrimRight(strings.ToUpper(value), ";"), ";") {
		name, value, ok := strings.Cut(part, "=")
		if !ok || value == "" || parts[name] != "" {
			return nil
		}
		parts[name] = value
	}
	return parts
}

func editorRecurrence(cal *ical.Calendar, parts map[string]string, start *ical.Prop) *RecurrenceRule {
	r := RecurrenceRule{Frequency: strings.ToLower(parts["FREQ"])}
	if r.Frequency == "none" {
		return nil
	}
	r.Interval, _ = strconv.Atoi(parts["INTERVAL"])
	r.Count, _ = strconv.Atoi(parts["COUNT"])
	if day := parts["BYDAY"]; day != "" {
		if r.Frequency == "monthly" {
			r.MonthlyBy = "weekday"
		} else {
			r.Weekdays = strings.Split(day, ",")
		}
	}
	if value := parts["UNTIL"]; value != "" {
		prop := ical.NewProp(ical.PropDateTimeStart)
		prop.Value = value
		if start.ValueType() == ical.ValueDate {
			prop.Params.Set(ical.ParamValue, string(ical.ValueDate))
		}
		end, err := recurrenceWall(prop)
		if err != nil {
			return nil
		}
		if strings.HasSuffix(value, "Z") && propertyZone(start) != "" {
			clocks := newOccurrenceClocks(cal, end)
			end = clocks.forProperty(start).fromInstant(end).wall
			if clocks.incomplete {
				return nil
			}
		}
		r.Until = end.Format(time.DateOnly)
	}
	// Compare rule parts rather than rewriting imported ordering and casing.
	rendered, err := r.encode(cal, start)
	renderedParts := ruleParts(rendered)
	if err != nil || len(renderedParts) != len(parts) {
		return nil
	}
	for name, value := range parts {
		if renderedParts[name] != value {
			return nil
		}
	}
	return &r
}

func (r RecurrenceRule) summary() string {
	unit := map[string]string{"daily": "day", "weekly": "week", "monthly": "month", "yearly": "year"}[r.Frequency]
	label := "Every " + unit
	if r.Interval > 1 {
		label = fmt.Sprintf("Every %d %ss", r.Interval, unit)
	}
	if len(r.Weekdays) > 0 {
		names := make([]string, 0, len(r.Weekdays))
		for _, day := range r.Weekdays {
			names = append(names, time.Weekday(slices.Index(weekdayCodes[:], day)).String()[:3])
		}
		label += " on " + strings.Join(names, ", ")
	}
	if r.Frequency == "monthly" {
		if r.MonthlyBy == "weekday" {
			label += " on the same ordinal weekday"
		} else {
			label += " on the same date"
		}
	}
	if r.Count > 0 {
		label += fmt.Sprintf(" · %d occurrences", r.Count)
	}
	if r.Until != "" {
		label += " · through " + r.Until
	}
	return label
}

func replaceRecurrence(cal *ical.Calendar, master ical.Event, raw string, rule RecurrenceRule) (string, error) {
	value, err := rule.encode(cal, master.Props.Get(ical.PropDateTimeStart))
	if err != nil {
		return "", err
	}
	edits := make(map[string]contentEdit, len(recurrenceProperties))
	for _, property := range recurrenceProperties {
		edits[property] = contentEdit{}
	}
	if value != "" {
		edits["RRULE"] = contentEdit{lines: []string{"RRULE:" + value}}
	}
	return applyContentEdits(master, removeExceptionComponents(raw), edits), nil
}

func exceptionComponents(raw string) map[int]int {
	exceptions := map[int]int{}
	depth, eventStart, isException := 0, -1, false
	walkCalendarLines(raw, func(line string, first, last int) {
		upper := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(upper, "BEGIN:"):
			if depth == 1 && upper == "BEGIN:VEVENT" {
				eventStart, isException = first, false
			}
			depth++
		case strings.HasPrefix(upper, "END:"):
			depth--
			if depth == 1 && upper == "END:VEVENT" && isException {
				exceptions[eventStart] = last
			}
		case depth == 2 && (strings.HasPrefix(upper, "RECURRENCE-ID:") || strings.HasPrefix(upper, "RECURRENCE-ID;")):
			isException = true
		}
	})
	return exceptions
}

func removeExceptionComponents(raw string) string {
	exceptions := exceptionComponents(raw)
	var out strings.Builder
	copied := 0
	for _, start := range slices.Sorted(maps.Keys(exceptions)) {
		out.WriteString(raw[copied:start])
		copied = exceptions[start]
	}
	out.WriteString(raw[copied:])
	return out.String()
}
