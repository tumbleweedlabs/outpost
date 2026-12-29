package syncconn

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestGoogleWriteOptionsForPushOccurrenceJSONAndPreUpgradeFallback(t *testing.T) {
	t.Parallel()

	const (
		apr12 = "2027-04-12T14:00:00Z"
		apr19 = "2027-04-19T14:00:00Z"
	)

	t.Run("parses occurrence_rsvp_json directly and keeps top-level SuppressUpdates false", func(t *testing.T) {
		t.Parallel()
		push := sqlcgen.DavPush{
			ItemKind:     ItemEvent,
			IsDecline:    true,
			Notify:       false,
			Comment:      "Quiet week 1",
			RecurrenceID: apr12,
			OccurrenceRsvpJson: calendar.EncodeOccurrenceRSVP(map[string]calendar.OccurrenceRSVPIntent{
				apr12: {Notify: false, Comment: "Quiet week 1"},
				apr19: {Notify: true, Comment: "Loud week 2"},
			}),
			// Deliberately omit any X-OUTPOST-RSVP-NOTIFY or COMMENT lines from Ical
			// to prove googleWriteOptionsForPush reads occurrence_rsvp_json directly.
			Ical: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n",
		}

		opts := googleWriteOptionsForPush(push)
		if opts.SuppressUpdates {
			t.Fatal("top-level SuppressUpdates = true, want false when OccurrenceOptions is non-empty")
		}
		if opts.AttendeeComment != "" || opts.RecurrenceID != "" {
			t.Fatalf("top-level scalar fields leaked: %+v", opts)
		}
		if len(opts.OccurrenceOptions) != 2 {
			t.Fatalf("OccurrenceOptions len = %d, want 2: %+v", len(opts.OccurrenceOptions), opts.OccurrenceOptions)
		}
		o12 := opts.OccurrenceOptions[apr12]
		if o12.SuppressUpdates == nil || !*o12.SuppressUpdates || o12.AttendeeComment != "Quiet week 1" {
			t.Fatalf("apr12 = %+v, want suppress=true comment='Quiet week 1'", o12)
		}
		o19 := opts.OccurrenceOptions[apr19]
		if o19.SuppressUpdates == nil || *o19.SuppressUpdates || o19.AttendeeComment != "Loud week 2" {
			t.Fatalf("apr19 = %+v, want suppress=false comment='Loud week 2'", o19)
		}
	})

	t.Run("pre-upgrade whole-event decline falls back to scalar options", func(t *testing.T) {
		t.Parallel()
		for _, emptyJSON := range []string{"", "{}"} {
			push := sqlcgen.DavPush{
				ItemKind:           ItemEvent,
				IsDecline:          true,
				Notify:             false,
				Comment:            "  Whole event note  ",
				RecurrenceID:       "",
				OccurrenceRsvpJson: emptyJSON,
				Ical:               "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n",
			}
			opts := googleWriteOptionsForPush(push)
			if !opts.SuppressUpdates || opts.AttendeeComment != "Whole event note" || opts.RecurrenceID != "" {
				t.Fatalf("json=%q opts = %+v, want suppress=true comment='Whole event note'", emptyJSON, opts)
			}
			if len(opts.OccurrenceOptions) != 0 {
				t.Fatalf("json=%q expected empty OccurrenceOptions for whole-event decline, got %+v", emptyJSON, opts.OccurrenceOptions)
			}
		}
	})

	t.Run("pre-upgrade single-occurrence decline builds single-entry OccurrenceOptions with top-level SuppressUpdates false", func(t *testing.T) {
		t.Parallel()
		for _, emptyJSON := range []string{"", "{}"} {
			push := sqlcgen.DavPush{
				ItemKind:           ItemEvent,
				IsDecline:          true,
				Notify:             false,
				Comment:            "Legacy occ note",
				RecurrenceID:       apr12,
				OccurrenceRsvpJson: emptyJSON,
				// Stray legacy X-OUTPOST-RSVP-NOTIFY:1 on another occurrence must NOT
				// be parsed from Ical; fallback uses scalar (notify, comment, recurrence_id).
				Ical: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:u\r\nRECURRENCE-ID:20270419T140000Z\r\nX-OUTPOST-RSVP-NOTIFY:1\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
			}
			opts := googleWriteOptionsForPush(push)
			if opts.SuppressUpdates {
				t.Fatalf("json=%q top-level SuppressUpdates = true, want false", emptyJSON)
			}
			if len(opts.OccurrenceOptions) != 1 {
				t.Fatalf("json=%q OccurrenceOptions = %+v, want single entry for %s", emptyJSON, opts.OccurrenceOptions, apr12)
			}
			o12 := opts.OccurrenceOptions[apr12]
			if o12.SuppressUpdates == nil || !*o12.SuppressUpdates || o12.AttendeeComment != "Legacy occ note" {
				t.Fatalf("json=%q apr12 = %+v, want suppress=true comment='Legacy occ note'", emptyJSON, o12)
			}
		}
	})

	t.Run("non-Trash single-occurrence decline keeps scalar path", func(t *testing.T) {
		t.Parallel()
		push := sqlcgen.DavPush{
			ItemKind:           ItemEvent,
			IsDecline:          false,
			Notify:             false,
			Comment:            "Non-trash note",
			RecurrenceID:       apr12,
			OccurrenceRsvpJson: "{}",
			Ical:               "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n",
		}
		opts := googleWriteOptionsForPush(push)
		if !opts.SuppressUpdates || opts.AttendeeComment != "Non-trash note" || opts.RecurrenceID != apr12 {
			t.Fatalf("opts = %+v, want scalar non-trash options", opts)
		}
		if len(opts.OccurrenceOptions) != 0 {
			t.Fatalf("expected empty OccurrenceOptions for non-Trash decline, got %+v", opts.OccurrenceOptions)
		}
	})
}
