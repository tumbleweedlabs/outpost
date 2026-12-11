package calendar

import (
	"context"
	"strings"
	"testing"
	"time"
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

func TestConferenceURLEditing(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 3, 14, 12, 0, 0, 0, time.UTC)
	str := func(s string) *string { return &s }

	t.Run("create writes RFC 7986 video CONFERENCE independently of URL", func(t *testing.T) {
		t.Parallel()
		created, err := Create("", "conf-create@example.test", Fields{
			Summary:       str("Design review"),
			Start:         str("2027-03-14T15:00:00"),
			End:           str("2027-03-14T16:00:00"),
			Timezone:      str("UTC"),
			URL:           str("https://docs.example.test/agenda"),
			ConferenceURL: str("  https://video.example.test/room-1  "),
		}, now)
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		if created.ConferenceURL != "https://video.example.test/room-1" {
			t.Fatalf("ConferenceURL = %q, want %q", created.ConferenceURL, "https://video.example.test/room-1")
		}
		if created.URL != "https://docs.example.test/agenda" {
			t.Fatalf("URL = %q, want %q", created.URL, "https://docs.example.test/agenda")
		}
		if !strings.Contains(created.Raw, "CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.example.test/room-1\r\n") {
			t.Fatalf("missing RFC 7986 CONFERENCE property:\n%s", created.Raw)
		}
		if !strings.Contains(created.Raw, "URL:https://docs.example.test/agenda\r\n") {
			t.Fatalf("missing URL property:\n%s", created.Raw)
		}
	})

	t.Run("create with blank ConferenceURL writes no CONFERENCE property", func(t *testing.T) {
		t.Parallel()
		created, err := Create("", "conf-blank@example.test", Fields{
			Summary:       str("Coffee chat"),
			Start:         str("2027-03-14T15:00:00"),
			End:           str("2027-03-14T16:00:00"),
			Timezone:      str("UTC"),
			ConferenceURL: str("   "),
		}, now)
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		if created.ConferenceURL != "" {
			t.Fatalf("ConferenceURL = %q, want empty", created.ConferenceURL)
		}
		if strings.Contains(created.Raw, "CONFERENCE") {
			t.Fatalf("unexpected CONFERENCE in raw:\n%s", created.Raw)
		}
	})

	t.Run("create rejects raw iCalendar combined with ConferenceURL", func(t *testing.T) {
		t.Parallel()
		raw := strings.Join([]string{
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT",
			"UID:conf-both@example.test", "DTSTAMP:20260101T000000Z",
			"DTSTART:20270314T150000Z", "DTEND:20270314T160000Z", "SUMMARY:Sync",
			"END:VEVENT", "END:VCALENDAR", "",
		}, "\r\n")
		if _, err := Create(raw, "ignored", Fields{ConferenceURL: str("https://video.example.test/room")}, now); err == nil {
			t.Fatal("expected error when both raw iCalendar and ConferenceURL are provided")
		}
	})

	t.Run("edit replaces video CONFERENCE and X-GOOGLE-CONFERENCE while preserving unrelated CONFERENCE and URL", func(t *testing.T) {
		t.Parallel()
		raw := strings.Join([]string{
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT",
			"UID:conf-edit@example.test", "DTSTAMP:20260101T000000Z",
			"DTSTART:20270314T150000Z", "DTEND:20270314T160000Z", "SUMMARY:Standup",
			"URL:https://docs.example.test/standup",
			"CONFERENCE;VALUE=URI;FEATURE=PHONE;LABEL=\"Dial-in;Video\":tel:+15550100",
			"CONFERENCE;VALUE=URI;FEATURE=CHAT:https://chat.example.test/standup",
			"CONFERENCE;VALUE=URI;FEATURE=MODERATOR:https://mod.example.test/standup",
			"CONFERENCE;VALUE=URI;FEATURE=AUDIO:tel:+15550199",
			"CONFERENCE;VALUE=URI;FEATURE=AUDIO:https://audio-web.example.test/standup",
			"CONFERENCE;VALUE=URI;FEATURE=AUDIO,VIDEO:https://old-video.example.test/room",
			"CONFERENCE;VALUE=URI:https://unfeatured.example.test/room",
			"CONFERENCE;VALUE=URI:tel:+15550155",
			"X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
			"BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Reminder", "TRIGGER:-PT10M", "END:VALARM",
			"END:VEVENT", "END:VCALENDAR", "",
		}, "\r\n")

		edited, err := Patch(raw, Fields{ConferenceURL: str("https://new-video.example.test/standup")}, false)
		if err != nil {
			t.Fatalf("Patch edit: %v", err)
		}
		if edited.ConferenceURL != "https://new-video.example.test/standup" {
			t.Fatalf("ConferenceURL = %q, want %q", edited.ConferenceURL, "https://new-video.example.test/standup")
		}
		if edited.URL != "https://docs.example.test/standup" {
			t.Fatalf("URL changed to %q", edited.URL)
		}
		for _, wantLine := range []string{
			"URL:https://docs.example.test/standup\r\n",
			"CONFERENCE;VALUE=URI;FEATURE=PHONE;LABEL=\"Dial-in;Video\":tel:+15550100\r\n",
			"CONFERENCE;VALUE=URI;FEATURE=CHAT:https://chat.example.test/standup\r\n",
			"CONFERENCE;VALUE=URI;FEATURE=MODERATOR:https://mod.example.test/standup\r\n",
			"CONFERENCE;VALUE=URI;FEATURE=AUDIO:tel:+15550199\r\n",
			"CONFERENCE;VALUE=URI:tel:+15550155\r\n",
			"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://new-video.example.test/standup\r\n",
		} {
			if !strings.Contains(edited.Raw, wantLine) {
				t.Fatalf("missing expected line %q in:\n%s", wantLine, edited.Raw)
			}
		}
		for _, unwanted := range []string{
			"old-video.example.test",
			"audio-web.example.test",
			"unfeatured.example.test",
			"X-GOOGLE-CONFERENCE",
		} {
			if strings.Contains(edited.Raw, unwanted) {
				t.Fatalf("unexpected stale property %q remained in:\n%s", unwanted, edited.Raw)
			}
		}
		// New CONFERENCE property must appear before nested VALARM.
		confIdx := strings.Index(edited.Raw, "CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://new-video.example.test/standup")
		alarmIdx := strings.Index(edited.Raw, "BEGIN:VALARM")
		if confIdx < 0 || alarmIdx < 0 || confIdx > alarmIdx {
			t.Fatalf("new CONFERENCE must precede BEGIN:VALARM:\n%s", edited.Raw)
		}

		// Clear ConferenceURL: removes video CONFERENCE, keeps unrelated CONFERENCE & URL.
		cleared, err := Patch(edited.Raw, Fields{ConferenceURL: str("")}, false)
		if err != nil {
			t.Fatalf("Patch clear: %v", err)
		}
		if cleared.ConferenceURL != "" {
			t.Fatalf("cleared ConferenceURL = %q, want empty", cleared.ConferenceURL)
		}
		if cleared.URL != "https://docs.example.test/standup" {
			t.Fatalf("cleared URL = %q, want preserved", cleared.URL)
		}
		if strings.Contains(cleared.Raw, "new-video.example.test") {
			t.Fatalf("cleared raw still contains old video URL:\n%s", cleared.Raw)
		}
		for _, preserved := range []string{
			"CONFERENCE;VALUE=URI;FEATURE=PHONE;LABEL=\"Dial-in;Video\":tel:+15550100\r\n",
			"CONFERENCE;VALUE=URI;FEATURE=CHAT:https://chat.example.test/standup\r\n",
			"CONFERENCE;VALUE=URI;FEATURE=MODERATOR:https://mod.example.test/standup\r\n",
			"CONFERENCE;VALUE=URI;FEATURE=AUDIO:tel:+15550199\r\n",
			"CONFERENCE;VALUE=URI:tel:+15550155\r\n",
		} {
			if !strings.Contains(cleared.Raw, preserved) {
				t.Fatalf("clear dropped unrelated CONFERENCE line %q:\n%s", preserved, cleared.Raw)
			}
		}
	})

	t.Run("clearing removes an audio web conference URL while keeping tel audio", func(t *testing.T) {
		t.Parallel()
		raw := strings.Join([]string{
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT",
			"UID:conf-audio-web@example.test", "DTSTAMP:20260101T000000Z",
			"DTSTART:20270314T150000Z", "DTEND:20270314T160000Z", "SUMMARY:Call",
			"CONFERENCE;VALUE=URI;FEATURE=AUDIO:https://dial.example.test/j/123",
			"CONFERENCE;VALUE=URI;FEATURE=AUDIO:tel:+15550199",
			"END:VEVENT", "END:VCALENDAR", "",
		}, "\r\n")
		before, err := Inspect(raw)
		if err != nil {
			t.Fatalf("Inspect: %v", err)
		}
		if before.ConferenceURL != "https://dial.example.test/j/123" {
			t.Fatalf("before ConferenceURL = %q", before.ConferenceURL)
		}
		cleared, err := Patch(raw, Fields{ConferenceURL: str("")}, false)
		if err != nil {
			t.Fatalf("Patch clear: %v", err)
		}
		if cleared.ConferenceURL != "" {
			t.Fatalf("cleared ConferenceURL = %q, want empty", cleared.ConferenceURL)
		}
		if strings.Contains(cleared.Raw, "dial.example.test") {
			t.Fatalf("cleared raw still contains audio web link:\n%s", cleared.Raw)
		}
		if !strings.Contains(cleared.Raw, "CONFERENCE;VALUE=URI;FEATURE=AUDIO:tel:+15550199\r\n") {
			t.Fatalf("clear dropped tel audio CONFERENCE:\n%s", cleared.Raw)
		}
	})

	t.Run("editing URL alone preserves CONFERENCE and X-GOOGLE-CONFERENCE", func(t *testing.T) {
		t.Parallel()
		raw := strings.Join([]string{
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT",
			"UID:conf-keep@example.test", "DTSTAMP:20260101T000000Z",
			"DTSTART:20270314T150000Z", "DTEND:20270314T160000Z", "SUMMARY:Sync",
			"URL:https://docs.example.test/v1",
			"X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
			"END:VEVENT", "END:VCALENDAR", "",
		}, "\r\n")
		edited, err := Patch(raw, Fields{URL: str("https://docs.example.test/v2")}, false)
		if err != nil {
			t.Fatalf("Patch URL: %v", err)
		}
		if edited.URL != "https://docs.example.test/v2" {
			t.Fatalf("URL = %q", edited.URL)
		}
		if edited.ConferenceURL != "https://meet.google.com/abc-defg-hij" {
			t.Fatalf("ConferenceURL = %q, want preserved", edited.ConferenceURL)
		}
		if !strings.Contains(edited.Raw, "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij\r\n") {
			t.Fatalf("X-GOOGLE-CONFERENCE was modified:\n%s", edited.Raw)
		}
	})

	t.Run("rejects invalid schemes, embedded credentials, missing host, and control chars", func(t *testing.T) {
		t.Parallel()
		base, err := Create("", "conf-invalid@example.test", Fields{
			Summary:  str("Sync"),
			Start:    str("2027-03-14T15:00:00"),
			End:      str("2027-03-14T16:00:00"),
			Timezone: str("UTC"),
		}, now)
		if err != nil {
			t.Fatalf("Create base: %v", err)
		}
		badValues := []string{
			"javascript:alert(1)",
			"data:text/html,hi",
			"ftp://files.example.test/room",
			"tel:+15550100",
			"https://user:pass@video.example.test/room",
			"https://user@video.example.test/room",
			"https:///missing-host",
			"https://./room",
			"https://../room",
			"https://video.example.test/room with space",
			"https://video.example.test/room\r\nSUMMARY:Injected",
			"https://video.example.test/room\x00",
			"not-a-url",
		}
		for _, bad := range badValues {
			if _, err := Create("", "conf-bad@example.test", Fields{
				Summary:       str("Sync"),
				Start:         str("2027-03-14T15:00:00"),
				Timezone:      str("UTC"),
				ConferenceURL: str(bad),
			}, now); err == nil {
				t.Fatalf("Create accepted invalid ConferenceURL %q", bad)
			}
			if _, err := Patch(base.Raw, Fields{ConferenceURL: str(bad)}, false); err == nil {
				t.Fatalf("Patch accepted invalid ConferenceURL %q", bad)
			}
		}
	})

	t.Run("changing ConferenceURL is a significant organizer update", func(t *testing.T) {
		t.Parallel()
		before, err := Create("", "conf-org@example.test", Fields{
			Summary:   str("Team call"),
			Start:     str("2027-03-14T15:00:00"),
			End:       str("2027-03-14T16:00:00"),
			Timezone:  str("UTC"),
			Attendees: []string{"bob@example.test"},
		}, now)
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		after, err := Patch(before.Raw, Fields{ConferenceURL: str("https://video.example.test/team")}, false)
		if err != nil {
			t.Fatalf("Patch: %v", err)
		}
		update, err := Organize(before.Raw, after.Raw, &Party{Address: "alice@example.test"}, now.Add(time.Minute))
		if err != nil {
			t.Fatalf("Organize: %v", err)
		}
		if !update.Significant || len(update.Update) != 1 || update.Update[0] != "bob@example.test" {
			t.Fatalf("expected significant attendee update for ConferenceURL change, got %+v", update)
		}
	})
}
