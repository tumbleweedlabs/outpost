package calendar

import (
	"context"
	"strings"
	"testing"
)

func TestConferenceURL(t *testing.T) {
	t.Parallel()
	wrap := func(lines ...string) string {
		parts := append([]string{
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT",
			"UID:conf-test@example.test", "DTSTAMP:20260101T000000Z",
			"DTSTART:20270314T150000Z", "DTEND:20270314T160000Z", "SUMMARY:Sync",
		}, lines...)
		parts = append(parts, "END:VEVENT", "END:VCALENDAR", "")
		return strings.Join(parts, "\r\n")
	}

	cases := []struct {
		name  string
		lines []string
		want  string
	}{
		{
			name:  "RFC 7986 video conference",
			lines: []string{"CONFERENCE;VALUE=URI;FEATURE=VIDEO;LABEL=\"Video\":https://video.example.test/room"},
			want:  "https://video.example.test/room",
		},
		{
			name: "prefers video conference over phone and chat",
			lines: []string{
				"CONFERENCE;VALUE=URI;FEATURE=PHONE:tel:+15550100",
				"CONFERENCE;VALUE=URI;FEATURE=CHAT:https://chat.example.test/room",
				"CONFERENCE;VALUE=URI;FEATURE=AUDIO,VIDEO:https://video.example.test/main",
			},
			want: "https://video.example.test/main",
		},
		{
			name:  "Google conference property",
			lines: []string{"X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij"},
			want:  "https://meet.google.com/abc-defg-hij",
		},
		{
			name: "prefers X-GOOGLE-CONFERENCE over chat-only CONFERENCE",
			lines: []string{
				"CONFERENCE;VALUE=URI;FEATURE=CHAT:https://chat.example.test/room",
				"X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
			},
			want: "https://meet.google.com/abc-defg-hij",
		},
		{
			name: "prefers video CONFERENCE over X-GOOGLE-CONFERENCE",
			lines: []string{
				"X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
				"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.example.test/primary",
			},
			want: "https://video.example.test/primary",
		},
		{
			name:  "falls back to unfeatured HTTP(S) CONFERENCE",
			lines: []string{"CONFERENCE;VALUE=URI:https://calls.example.test/123"},
			want:  "https://calls.example.test/123",
		},
		{
			name: "skips chat-only and moderator-only CONFERENCE entries",
			lines: []string{
				"CONFERENCE;VALUE=URI;FEATURE=CHAT:https://chat.example.test/room",
				"CONFERENCE;VALUE=URI;FEATURE=MODERATOR:https://mod.example.test/room",
			},
			want: "",
		},
		{
			name: "rejects non-web schemes, credentials, and malformed URLs",
			lines: []string{
				"CONFERENCE;VALUE=URI;FEATURE=VIDEO:javascript:alert(1)",
				"CONFERENCE;VALUE=URI;FEATURE=VIDEO:tel:+15550100",
				"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://user:pass@video.example.test/room",
				"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https:///missing-host",
				"X-GOOGLE-CONFERENCE:data:text/html,hi",
			},
			want: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			raw := wrap(tc.lines...)
			payload, err := Inspect(raw)
			if err != nil {
				t.Fatalf("Inspect: %v", err)
			}
			if payload.ConferenceURL != tc.want {
				t.Fatalf("ConferenceURL = %q, want %q", payload.ConferenceURL, tc.want)
			}
			if payload.Raw != raw {
				t.Fatal("Inspect modified the raw iCalendar payload")
			}
		})
	}
}

func TestConferenceURLInOccurrences(t *testing.T) {
	t.Parallel()
	raw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:series-conf@example.test", "DTSTAMP:20260101T000000Z",
		"DTSTART:20270314T150000Z", "DTEND:20270314T160000Z",
		"RRULE:FREQ=DAILY;COUNT=2",
		"SUMMARY:Standup",
		"X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:series-conf@example.test", "DTSTAMP:20260101T000000Z",
		"RECURRENCE-ID:20270315T150000Z",
		"DTSTART:20270315T150000Z", "DTEND:20270315T160000Z",
		"SUMMARY:Standup (moved room)",
		"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.example.test/override",
		"END:VEVENT",
		"END:VCALENDAR", "",
	}, "\r\n")
	window, err := NewOccurrenceWindow("2027-03-14", "2027-03-17", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	expansion, err := ExpandOccurrences(context.Background(), raw, window)
	if err != nil {
		t.Fatal(err)
	}
	if len(expansion.Occurrences) != 2 {
		t.Fatalf("got %d occurrences, want 2", len(expansion.Occurrences))
	}
	if expansion.Occurrences[0].ConferenceURL != "https://meet.google.com/abc-defg-hij" {
		t.Fatalf("occurrence[0].ConferenceURL = %q", expansion.Occurrences[0].ConferenceURL)
	}
	if expansion.Occurrences[1].ConferenceURL != "https://video.example.test/override" {
		t.Fatalf("occurrence[1].ConferenceURL = %q", expansion.Occurrences[1].ConferenceURL)
	}
}
