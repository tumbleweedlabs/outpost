package calendar

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

const MaxAlarmOffsetDays = 30

// AlarmOffset identifies an editable start-relative DISPLAY alarm by its
// position among the event's alarms. New alarms omit the position.
type AlarmOffset struct {
	Position      int `json:"position,omitempty" minimum:"1" doc:"Position in the current event document. Omit when adding an alarm."`
	MinutesBefore int `json:"minutes_before" minimum:"0" maximum:"43200"`
}

type alarmTrigger struct {
	days  int
	exact time.Duration
	end   bool
}

func displayTrigger(alarm *ical.Component) (alarmTrigger, bool) {
	if action := alarm.Props.Get("ACTION"); action == nil || !strings.EqualFold(action.Value, "DISPLAY") {
		return alarmTrigger{}, false
	}
	if alarm.Props.Get("REPEAT") != nil || alarm.Props.Get(ical.PropDuration) != nil {
		return alarmTrigger{}, false
	}
	if len(alarm.Props.Values(ical.PropTrigger)) != 1 {
		return alarmTrigger{}, false
	}
	prop := alarm.Props.Get(ical.PropTrigger)
	if relation := strings.ToUpper(prop.Params.Get("RELATED")); relation != "" && relation != "START" && relation != "END" {
		return alarmTrigger{}, false
	}
	duration, err := prop.Duration()
	if err != nil || duration < -MaxAlarmOffsetDays*24*time.Hour || duration > MaxAlarmOffsetDays*24*time.Hour {
		return alarmTrigger{}, false
	}
	signedDays := 0
	wholeDays, _, _ := strings.Cut(strings.ToUpper(prop.Value), "T")
	if strings.TrimLeft(wholeDays, "+-") != "P" {
		part := *prop
		part.Value = wholeDays
		dayDuration, err := part.Duration()
		if err != nil || dayDuration%(24*time.Hour) != 0 || dayDuration < -MaxAlarmOffsetDays*24*time.Hour || dayDuration > MaxAlarmOffsetDays*24*time.Hour {
			return alarmTrigger{}, false
		}
		signedDays = int(dayDuration / (24 * time.Hour))
	}
	return alarmTrigger{
		days: signedDays, exact: duration - time.Duration(signedDays)*24*time.Hour,
		end: strings.EqualFold(prop.Params.Get("RELATED"), "END"),
	}, true
}

func editableAlarm(alarm *ical.Component) (int, bool) {
	trigger, ok := displayTrigger(alarm)
	// Nominal days and elapsed minutes can differ at a daylight-saving change.
	return int(-trigger.exact / time.Minute), ok && !trigger.end && trigger.days == 0 && trigger.exact <= 0 && trigger.exact%time.Minute == 0
}

func projectAlarmOffsets(event ical.Event) (offsets []AlarmOffset, other int) {
	offsets = []AlarmOffset{}
	position := 0
	for _, alarm := range event.Children {
		if alarm.Name != ical.CompAlarm {
			continue
		}
		position++
		if minutes, ok := editableAlarm(alarm); ok {
			offsets = append(offsets, AlarmOffset{Position: position, MinutesBefore: minutes})
		} else {
			other++
		}
	}
	return offsets, other
}

// editAlarmOffsets changes only the selected master VEVENT's alarms. Keep
// unrelated and unsupported blocks verbatim, including folded content lines.
func editAlarmOffsets(raw string, event ical.Event, offsets []AlarmOffset) (string, error) {
	existing, _ := projectAlarmOffsets(event)
	old := make(map[int]int, len(existing))
	for _, alarm := range existing {
		old[alarm.Position] = alarm.MinutesBefore
	}
	wanted := make(map[int]int, len(offsets))
	var added strings.Builder
	description, _ := event.Props.Text(ical.PropSummary)
	if description == "" {
		description = "Event reminder"
	}
	desc := ical.NewProp(ical.PropDescription)
	desc.SetText(description)
	for _, offset := range offsets {
		if offset.MinutesBefore < 0 || offset.MinutesBefore > MaxAlarmOffsetDays*24*60 {
			return "", errors.New("enter a reminder offset of 0 to 43200 minutes before the event")
		}
		if offset.Position == 0 {
			writeContentLine(&added, "BEGIN:VALARM")
			writeContentLine(&added, "ACTION:DISPLAY")
			writeContentLine(&added, "TRIGGER:"+alarmDuration(offset.MinutesBefore))
			writeContentLine(&added, "DESCRIPTION:"+desc.Value)
			writeContentLine(&added, "END:VALARM")
			continue
		}
		if _, ok := old[offset.Position]; !ok {
			return "", errors.New("invalid alarm position")
		}
		if _, duplicate := wanted[offset.Position]; duplicate {
			return "", errors.New("duplicate alarm position")
		}
		wanted[offset.Position] = offset.MinutesBefore
	}
	exceptions := exceptionComponents(raw)
	var out strings.Builder
	depth, position := 0, 0
	inMaster, inAlarm, drop := false, false, false
	walkCalendarLines(raw, func(line string, first, last int) {
		upper := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(upper, "BEGIN:"):
			if depth == 1 && upper == "BEGIN:VEVENT" {
				inMaster = exceptions[first] == 0
			}
			if inMaster && depth == 2 && upper == "BEGIN:VALARM" {
				position++
				inAlarm = true
				_, editable := old[position]
				_, keep := wanted[position]
				drop = editable && !keep
			}
			depth++
		case strings.HasPrefix(upper, "END:"):
			depth--
			if inAlarm && depth == 2 {
				inAlarm = false
				if drop {
					drop = false
					return
				}
			}
			if inMaster && depth == 1 {
				out.WriteString(added.String())
				inMaster = false
			}
		default:
			if inAlarm && depth == 3 && !drop {
				if nameEnd := strings.IndexAny(line, ";:"); nameEnd >= 0 && upper[:nameEnd] == "TRIGGER" {
					if minutes, edit := wanted[position]; edit && minutes != old[position] {
						writeContentLine(&out, line[:propertyDelimiter(line, nameEnd)+1]+alarmDuration(minutes))
						return
					}
				}
			}
		}
		if !drop {
			out.WriteString(raw[first:last])
		}
	})
	return out.String(), nil
}

func alarmDuration(minutes int) string {
	if minutes == 0 {
		return "PT0M"
	}
	return fmt.Sprintf("-PT%dM", minutes)
}
