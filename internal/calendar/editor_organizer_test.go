package calendar

import (
	"strings"
	"testing"

	"github.com/emersion/go-ical"
)

func TestEventDetailsProjectsOrganizer(t *testing.T) {
	cal, err := ical.NewDecoder(strings.NewReader(invite)).Decode()
	if err != nil {
		t.Fatal(err)
	}
	details := eventDetails(cal.Events()[0])
	if details.Organizer != "ann@example.test" {
		t.Fatalf("organizer = %q", details.Organizer)
	}
	if len(details.Attendees) != 2 {
		t.Fatalf("attendees = %v", details.Attendees)
	}
	noOrganizer := strings.Replace(invite, "ORGANIZER:mailto:ann@example.test\r\n", "ORGANIZER:urn:uuid:not-an-email\r\n", 1)
	cal, err = ical.NewDecoder(strings.NewReader(noOrganizer)).Decode()
	if err != nil {
		t.Fatal(err)
	}
	if got := eventDetails(cal.Events()[0]).Organizer; got != "" {
		t.Fatalf("non-email organizer = %q", got)
	}
}
