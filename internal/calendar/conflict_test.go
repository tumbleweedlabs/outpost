package calendar

import (
	"reflect"
	"testing"
)

func conflictEvent(lines string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:conflict@example.test\r\n" +
		"DTSTAMP:20261101T000000Z\r\n" + lines + "END:VEVENT\r\nEND:VCALENDAR\r\n"
}

func TestChangedFieldsListsOnlyTheFieldsThatDiffer(t *testing.T) {
	remote := conflictEvent("SUMMARY:Board review\r\nDTSTART;TZID=Europe/Oslo:20261130T090000\r\n" +
		"DTEND;TZID=Europe/Oslo:20261130T100000\r\nLOCATION:Room 4\r\n")
	local := conflictEvent("SUMMARY:Board review\r\nDTSTART;TZID=Europe/Oslo:20261130T093000\r\n" +
		"DTEND;TZID=Europe/Oslo:20261130T100000\r\nLOCATION:Room 7\r\nTRANSP:TRANSPARENT\r\n")
	got := ChangedFields(remote, local)
	want := []FieldChange{
		{Field: "start", Label: "Start", Remote: "2026-11-30 09:00", Local: "2026-11-30 09:30"},
		{Field: "location", Label: "Location", Remote: "Room 4", Local: "Room 7"},
		{Field: "availability", Label: "Availability", Remote: "Busy", Local: "Free"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("changes = %#v, want %#v", got, want)
	}
}

func TestChangedFieldsAgainstADeletedCopy(t *testing.T) {
	local := conflictEvent("SUMMARY:Lunch\r\nDTSTART;VALUE=DATE:20261201\r\n")
	got := ChangedFields("", local)
	want := []FieldChange{
		{Field: "summary", Label: "Title", Local: "Lunch"},
		{Field: "start", Label: "Start", Local: "2026-12-01"},
		{Field: "availability", Label: "Availability", Local: "Busy"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("changes = %#v, want %#v", got, want)
	}
}

func TestChangedFieldsReportsHiddenDifferences(t *testing.T) {
	remote := conflictEvent("SUMMARY:Lunch\r\nDTSTART:20261201T120000Z\r\nCATEGORIES:Work\r\n")
	local := conflictEvent("SUMMARY:Lunch\r\nDTSTART:20261201T120000Z\r\nCATEGORIES:Home\r\n")
	got := ChangedFields(remote, local)
	if len(got) != 1 || got[0].Field != "other" {
		t.Fatalf("changes = %#v, want one other change", got)
	}
	if same := ChangedFields(remote, remote); len(same) != 0 {
		t.Fatalf("identical copies report %#v", same)
	}
}
