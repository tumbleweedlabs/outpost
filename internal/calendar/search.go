package calendar

import (
	"context"
	"maps"
	"slices"
	"strings"

	"github.com/emersion/go-ical"
)

// SearchDocument represents a master or an exception whose searchable text
// differs from it. Generated occurrences and exceptions that only move an
// instance are resolved at read time, so a series uses one row however many
// instances are dragged around.
type SearchDocument struct {
	Source, Start                             string
	Summary, Location, Attendees, Description string
}

// SearchDocuments projects canonical iCalendar for both backfill and writes.
// Rows whose legacy payload cannot be decoded have no searchable projection.
func SearchDocuments(raw string) []SearchDocument {
	cal, master, payload, err := decode(raw)
	if err != nil {
		return nil
	}
	if master.Component == nil || master.Props.Get(ical.PropRecurrenceID) != nil {
		clocks := clocksForExpansion(context.Background(), cal, OccurrenceWindow{})
		overrides, _ := readOverrides(cal, &clocks)
		var docs []SearchDocument
		for _, key := range slices.Sorted(maps.Keys(overrides)) {
			override := overrides[key]
			if override.valid && !cancelled(override.event) {
				docs = append(docs, searchDocument(override.event, key, override.start.value()))
			}
		}
		return docs
	}
	if cancelled(master) {
		return nil
	}
	base := searchDocument(master, "", payload.Start)
	docs := []SearchDocument{base}
	if !payload.Recurring {
		return docs
	}
	clocks := clocksForExpansion(context.Background(), cal, OccurrenceWindow{})
	overrides, _ := readOverrides(cal, &clocks)
	for _, key := range slices.Sorted(maps.Keys(overrides)) {
		override := overrides[key]
		if override.valid && !cancelled(override.event) {
			if doc := searchDocument(override.event, key, override.start.value()); !doc.sameText(base) {
				docs = append(docs, doc)
			}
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

func (d SearchDocument) sameText(other SearchDocument) bool {
	return d.Summary == other.Summary && d.Location == other.Location &&
		d.Attendees == other.Attendees && d.Description == other.Description
}

// searchSources names the indexed document whose text each exception shows.
// An exception with the master's text has no row of its own and maps to "".
func searchSources(master ical.Event, overrides map[string]overrideOccurrence) map[string]string {
	base := searchDocument(master, "", "")
	sources := make(map[string]string, len(overrides))
	for key, override := range overrides {
		if !searchDocument(override.event, key, "").sameText(base) {
			sources[key] = key
		}
	}
	return sources
}
