package calendar

import (
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

// SearchDocument represents a master or an explicit exception. Generated
// occurrences are resolved at read time, so an infinite series uses one row.
type SearchDocument struct {
	Source, Start                             string
	Summary, Location, Attendees, Description string
}

// SearchDocuments projects canonical iCalendar for both backfill and writes.
// Rows whose legacy payload cannot be decoded have no searchable projection.
func SearchDocuments(raw string) []SearchDocument {
	cal, master, payload, err := decode(raw)
	if err != nil || cancelled(master) {
		return nil
	}
	docs := []SearchDocument{searchDocument(master, "", payload.Start)}
	if !payload.Recurring {
		return docs
	}
	clocks := clocksForExpansion(cal, time.Time{})
	overrides, _ := readOverrides(cal, &clocks)
	for _, key := range slices.Sorted(maps.Keys(overrides)) {
		override := overrides[key]
		if override.valid && !cancelled(override.event) {
			docs = append(docs, searchDocument(override.event, key, override.start.value()))
		}
	}
	return docs
}

func searchDocument(event ical.Event, source, start string) SearchDocument {
	summary, _ := event.Props.Text(ical.PropSummary)
	location, _ := event.Props.Text(ical.PropLocation)
	description, _ := event.Props.Text(ical.PropDescription)
	var attendees []string
	for _, prop := range event.Props.Values(ical.PropAttendee) {
		address, ok := attendeeEmail(prop.Value)
		if !ok {
			address = prop.Value
		}
		attendees = append(attendees, prop.Params.Get(ical.ParamCommonName), address)
	}
	return SearchDocument{source, start, summary, location, strings.Join(attendees, "\n"), description}
}
