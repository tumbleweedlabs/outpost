package calendar_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
)

func TestExtractLocationFromTitle(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name      string
		title     string
		wantLoc   string
		wantMatch bool
	}{
		// Basic at / @ extraction
		{
			name:      "at venue",
			title:     "Lunch at Tamarind Tree",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "at symbol with space",
			title:     "Coffee @ Victrola",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "at symbol without space before capitalized venue",
			title:     "Coffee @Victrola",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "multi-word venue with leading article",
			title:     "Dinner at The Pink Door",
			wantLoc:   "The Pink Door",
			wantMatch: true,
		},
		{
			name:      "venue with accented unicode characters",
			title:     "Brunch at Café Flora",
			wantLoc:   "Café Flora",
			wantMatch: true,
		},
		{
			name:      "venue with apostrophe and ampersand",
			title:     "Team lunch at St. John's Bar & Grill",
			wantLoc:   "St. John's Bar & Grill",
			wantMatch: true,
		},
		{
			name:      "street address after at",
			title:     "Meeting at 123 Pine St, Seattle, WA 98101",
			wantLoc:   "123 Pine St, Seattle, WA 98101",
			wantMatch: true,
		},
		{
			name:      "mail reply prefix before title",
			title:     "Re: Fwd: Lunch at Tamarind Tree",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},

		// Trailing time / date / companion stripping
		{
			name:      "strips trailing at 24h clock time",
			title:     "Lunch at Tamarind Tree at 12:30",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing at 12h clock time",
			title:     "Dinner at The Pink Door at 7pm",
			wantLoc:   "The Pink Door",
			wantMatch: true,
		},
		{
			name:      "strips trailing @ clock time",
			title:     "Coffee @ Victrola @ 9:30 AM",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "strips trailing at noon",
			title:     "Lunch at Tamarind Tree at noon",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing time range",
			title:     "Workshop at Studio 5 from 2:00-3:30 PM",
			wantLoc:   "Studio 5",
			wantMatch: true,
		},
		{
			name:      "strips trailing on weekday",
			title:     "Coffee @ Victrola on Tuesday",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "strips trailing date and time",
			title:     "Dinner at 123 Pine St, Seattle on Dec 15 at 7pm",
			wantLoc:   "123 Pine St, Seattle",
			wantMatch: true,
		},
		{
			name:      "strips trailing parenthetical clock time",
			title:     "Lunch at Tamarind Tree (12:30)",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing dash time",
			title:     "Coffee @ Victrola - 10:00 AM",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "strips trailing companion with clause",
			title:     "Lunch at Tamarind Tree with Maya",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "skips earlier clock time to find later venue",
			title:     "Meeting at 3pm at Blue Bottle Coffee",
			wantLoc:   "Blue Bottle Coffee",
			wantMatch: true,
		},
		{
			name:      "skips earlier clock time to find later @ venue",
			title:     "Standup at 10am @ Conference Room B",
			wantLoc:   "Conference Room B",
			wantMatch: true,
		},

		// Bounded unambiguous in / near patterns
		{
			name:      "in proper noun neighborhood",
			title:     "Dinner in Ballard",
			wantLoc:   "Ballard",
			wantMatch: true,
		},
		{
			name:      "in city with state",
			title:     "Offsite in Portland, OR",
			wantLoc:   "Portland, OR",
			wantMatch: true,
		},
		{
			name:      "in explicit room lowercase",
			title:     "Standup in room 4B",
			wantLoc:   "room 4B",
			wantMatch: true,
		},
		{
			name:      "in conference room with trailing time",
			title:     "Design review in Conference Room A at 2pm",
			wantLoc:   "Conference Room A",
			wantMatch: true,
		},
		{
			name:      "near landmark",
			title:     "Drinks near Pike Place Market",
			wantLoc:   "Pike Place Market",
			wantMatch: true,
		},
		{
			name:      "near airport with hyphenated name",
			title:     "Stay near Sea-Tac Airport",
			wantLoc:   "Sea-Tac Airport",
			wantMatch: true,
		},
		{
			name:      "prefers specific at venue over broader in area",
			title:     "Lunch in Chinatown at Tamarind Tree",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},

		// Rejections: clock times
		{
			name:      "rejects at 3pm",
			title:     "Call at 3pm",
			wantMatch: false,
		},
		{
			name:      "rejects at noon",
			title:     "Lunch at noon",
			wantMatch: false,
		},
		{
			name:      "rejects at midnight",
			title:     "Deploy at midnight",
			wantMatch: false,
		},
		{
			name:      "rejects at 14:30",
			title:     "Sync at 14:30",
			wantMatch: false,
		},
		{
			name:      "rejects @ 9:30 AM PT",
			title:     "1:1 @ 9:30 AM PT",
			wantMatch: false,
		},
		{
			name:      "rejects bare hour after at",
			title:     "Meet at 3",
			wantMatch: false,
		},

		// Rejections: email addresses and chat handles
		{
			name:      "rejects email address after at",
			title:     "Follow up at alice@example.com",
			wantMatch: false,
		},
		{
			name:      "rejects standalone email address",
			title:     "Email alice@example.com about invoice",
			wantMatch: false,
		},
		{
			name:      "rejects lowercase handle mention",
			title:     "Sync with @alice",
			wantMatch: false,
		},
		{
			name:      "rejects capitalized handle after with",
			title:     "1:1 with @Sarah",
			wantMatch: false,
		},

		// Rejections: URLs
		{
			name:      "rejects https URL after at",
			title:     "Join at https://zoom.us/j/123456789",
			wantMatch: false,
		},
		{
			name:      "rejects www URL after at",
			title:     "Agenda at www.example.com/q4",
			wantMatch: false,
		},
		{
			name:      "rejects bare domain URL after at",
			title:     "Docs at docs.example.com/plan",
			wantMatch: false,
		},

		// Rejections: dates and weekdays
		{
			name:      "rejects on Tuesday",
			title:     "Team sync on Tuesday",
			wantMatch: false,
		},
		{
			name:      "rejects in January",
			title:     "Planning in January",
			wantMatch: false,
		},
		{
			name:      "rejects in 2026",
			title:     "Roadmap in 2026",
			wantMatch: false,
		},
		{
			name:      "rejects in Q4",
			title:     "Goals in Q4",
			wantMatch: false,
		},
		{
			name:      "rejects in 10 minutes",
			title:     "Call back in 10 minutes",
			wantMatch: false,
		},

		// Rejections: common non-place idioms
		{
			name:      "rejects at risk",
			title:     "Accounts at risk review",
			wantMatch: false,
		},
		{
			name:      "rejects at length",
			title:     "Discuss budget at length",
			wantMatch: false,
		},
		{
			name:      "rejects at all",
			title:     "No meeting at all",
			wantMatch: false,
		},
		{
			name:      "rejects look at idiom",
			title:     "Look at Q4 budget",
			wantMatch: false,
		},
		{
			name:      "rejects taking a look at idiom",
			title:     "Take a look at Design System",
			wantMatch: false,
		},
		{
			name:      "rejects look at with trailing time",
			title:     "Look at Q4 budget at 3pm",
			wantMatch: false,
		},
		{
			name:      "rejects at once / at scale / at capacity",
			title:     "Testing at scale",
			wantMatch: false,
		},
		{
			name:      "rejects at the moment / at the end",
			title:     "Status at the moment",
			wantMatch: false,
		},
		{
			name:      "rejects in progress / in person / in detail / in touch",
			title:     "Meet in person",
			wantMatch: false,
		},
		{
			name:      "rejects check in phrasal verb",
			title:     "Check in Q4 Roadmap",
			wantMatch: false,
		},
		{
			name:      "rejects sign in phrasal verb",
			title:     "Sign in Security Review",
			wantMatch: false,
		},
		{
			name:      "rejects changes in abstract noun",
			title:     "Changes in Billing Service",
			wantMatch: false,
		},
		{
			name:      "rejects near term / near future / near miss",
			title:     "Roadmap near term priorities",
			wantMatch: false,
		},
		{
			name:      "rejects metric and price after at",
			title:     "Pricing at $50",
			wantMatch: false,
		},
		{
			name:      "rejects empty and whitespace-only titles",
			title:     "   ",
			wantMatch: false,
		},
		{
			name:      "rejects bare hour followed by time-of-day phrase",
			title:     "Meet at 3 in the afternoon",
			wantMatch: false,
		},
		{
			name:      "rejects bare hour range with or",
			title:     "Call at 10 or 11",
			wantMatch: false,
		},
		{
			name:      "rejects ordinal date without street",
			title:     "Review at 15th of May",
			wantMatch: false,
		},
		{
			name:      "extracts ordinal street venue",
			title:     "Coffee at 5th Ave Cafe",
			wantLoc:   "5th Ave Cafe",
			wantMatch: true,
		},
		{
			name:      "preserves neighborhood parenthetical",
			title:     "Lunch at Tamarind Tree (Capitol Hill)",
			wantLoc:   "Tamarind Tree (Capitol Hill)",
			wantMatch: true,
		},
		{
			name:      "strips status parenthetical",
			title:     "Coffee at Victrola (tentative)",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "skips earlier time to find later in room",
			title:     "Meeting at 12:30 in Conference Room B",
			wantLoc:   "Conference Room B",
			wantMatch: true,
		},
		{
			name:      "keeps street abbreviation period and trims sentence period",
			title:     "Meet at 123 Pine St.",
			wantLoc:   "123 Pine St.",
			wantMatch: true,
		},
		{
			name:      "trims trailing sentence period",
			title:     "Dinner at Tamarind Tree.",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "rejects leading in person idiom",
			title:     "In person sync",
			wantMatch: false,
		},
		{
			name:      "rejects programming language after in",
			title:     "Workshop in Rust",
			wantMatch: false,
		},
		{
			name:      "rejects Re: prefix before at risk idiom",
			title:     "Re: At Risk Accounts",
			wantMatch: false,
		},
		{
			name:      "in neighborhood with trailing clock time",
			title:     "Lunch in Chinatown, Seattle at 12:30",
			wantLoc:   "Chinatown, Seattle",
			wantMatch: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotLoc, gotMatch := calendar.ExtractLocationFromTitle(tc.title)
			if gotMatch != tc.wantMatch || gotLoc != tc.wantLoc {
				t.Fatalf("ExtractLocationFromTitle(%q) = (%q, %v), want (%q, %v)",
					tc.title, gotLoc, gotMatch, tc.wantLoc, tc.wantMatch)
			}
		})
	}
}
