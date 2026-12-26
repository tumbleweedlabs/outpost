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
			name:      "street address with Drive suffix",
			title:     "Dinner at 123 Oak Dr.",
			wantLoc:   "123 Oak Dr.",
			wantMatch: true,
		},
		{
			name:      "ordinal street venue",
			title:     "Coffee at 5th Ave Cafe",
			wantLoc:   "5th Ave Cafe",
			wantMatch: true,
		},
		{
			name:      "mail reply prefix before title",
			title:     "Re: Fwd: Lunch at Tamarind Tree",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "handles curly quotes around preposition and venue",
			title:     "Meeting “at Victrola”",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "handles curly quotes around venue",
			title:     "Dinner at “The Pink Door”",
			wantLoc:   "The Pink Door",
			wantMatch: true,
		},
		{
			name:      "keeps curly apostrophe inside venue name",
			title:     "Drinks at Joe’s Bar",
			wantLoc:   "Joe’s Bar",
			wantMatch: true,
		},

		// Venues starting with words that appear in exact idioms or date/number lists (Finding 3 & 4)
		{
			name:      "extracts Best Western",
			title:     "Stay at Best Western",
			wantLoc:   "Best Western",
			wantMatch: true,
		},
		{
			name:      "extracts First Hill Cafe",
			title:     "Coffee at First Hill Cafe",
			wantLoc:   "First Hill Cafe",
			wantMatch: true,
		},
		{
			name:      "extracts Liberty Hall",
			title:     "Concert at Liberty Hall",
			wantLoc:   "Liberty Hall",
			wantMatch: true,
		},
		{
			name:      "extracts Last Exit",
			title:     "Drinks at Last Exit",
			wantLoc:   "Last Exit",
			wantMatch: true,
		},
		{
			name:      "extracts Peak Brewing",
			title:     "Happy hour at Peak Brewing",
			wantLoc:   "Peak Brewing",
			wantMatch: true,
		},
		{
			name:      "extracts Full Moon Cafe",
			title:     "Lunch at Full Moon Cafe",
			wantLoc:   "Full Moon Cafe",
			wantMatch: true,
		},
		{
			name:      "extracts Top Pot Doughnuts",
			title:     "Breakfast at Top Pot Doughnuts",
			wantLoc:   "Top Pot Doughnuts",
			wantMatch: true,
		},
		{
			name:      "extracts Sun Sushi",
			title:     "Dinner at Sun Sushi",
			wantLoc:   "Sun Sushi",
			wantMatch: true,
		},
		{
			name:      "extracts March Bakery",
			title:     "Coffee at March Bakery",
			wantLoc:   "March Bakery",
			wantMatch: true,
		},
		{
			name:      "extracts Mon Ami Gabi",
			title:     "Dinner at Mon Ami Gabi",
			wantLoc:   "Mon Ami Gabi",
			wantMatch: true,
		},
		{
			name:      "extracts Private Dining Room after in",
			title:     "Dinner in Private Dining Room",
			wantLoc:   "Private Dining Room",
			wantMatch: true,
		},
		{
			name:      "extracts Seven Hills despite number head word",
			title:     "Dinner at Seven Hills",
			wantLoc:   "Seven Hills",
			wantMatch: true,
		},
		{
			name:      "extracts Friday Harbor without stripping Friday",
			title:     "Weekend at Friday Harbor",
			wantLoc:   "Friday Harbor",
			wantMatch: true,
		},

		// Preceding start/end/drive words (Finding 8)
		{
			name:      "party starting at venue",
			title:     "Party starting at Joe's Bar",
			wantLoc:   "Joe's Bar",
			wantMatch: true,
		},
		{
			name:      "kickoff starts at venue",
			title:     "Kickoff starts at Studio 5",
			wantLoc:   "Studio 5",
			wantMatch: true,
		},
		{
			name:      "event ends at venue",
			title:     "Event ends at Pier 57",
			wantLoc:   "Pier 57",
			wantMatch: true,
		},
		{
			name:      "driving at venue",
			title:     "Driving at Pacific Raceway",
			wantLoc:   "Pacific Raceway",
			wantMatch: true,
		},

		// Trailing time / date / companion / URL / email stripping (Findings 1, 2, 10)
		{
			name:      "strips trailing at 24h clock time",
			title:     "Lunch at Tamarind Tree at 12:30",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing attached @12:30",
			title:     "Lunch at Tamarind Tree @12:30",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing attached @9:30 after @Victrola",
			title:     "Coffee @Victrola @9:30",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "strips trailing attached @noon",
			title:     "Lunch at Tamarind Tree @noon",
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
			name:      "strips trailing from time range",
			title:     "Workshop at Studio 5 from 2:00-3:30 PM",
			wantLoc:   "Studio 5",
			wantMatch: true,
		},
		{
			name:      "strips trailing from single time",
			title:     "Drinks at Cannon from 6pm",
			wantLoc:   "Cannon",
			wantMatch: true,
		},
		{
			name:      "strips trailing around time",
			title:     "Dinner at The Pink Door around 7pm",
			wantLoc:   "The Pink Door",
			wantMatch: true,
		},
		{
			name:      "strips trailing by time",
			title:     "Dropoff at Pike Place by 5pm",
			wantLoc:   "Pike Place",
			wantMatch: true,
		},
		{
			name:      "strips trailing until time",
			title:     "Coworking at Victrola until 4pm",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "strips trailing starting time",
			title:     "Reception at Liberty Hall starting 6:30pm",
			wantLoc:   "Liberty Hall",
			wantMatch: true,
		},
		{
			name:      "strips trailing 6 to 8pm range",
			title:     "Happy hour at Cannon 6 to 8pm",
			wantLoc:   "Cannon",
			wantMatch: true,
		},
		{
			name:      "strips trailing comma time range",
			title:     "Dinner at The Pink Door, 7pm-9pm",
			wantLoc:   "The Pink Door",
			wantMatch: true,
		},
		{
			name:      "strips trailing bare weekday",
			title:     "Lunch at Tamarind Tree Friday",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing weekday plus time",
			title:     "Lunch at Tamarind Tree Friday 12:30",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing time plus weekday",
			title:     "Dinner at The Pink Door 7pm Friday",
			wantLoc:   "The Pink Door",
			wantMatch: true,
		},
		{
			name:      "strips trailing on weekday",
			title:     "Coffee @ Victrola on Tuesday",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "strips trailing on the 15th",
			title:     "Dinner at The Pink Door on the 15th",
			wantLoc:   "The Pink Door",
			wantMatch: true,
		},
		{
			name:      "strips trailing on day-month",
			title:     "Dinner at The Pink Door on 15 Dec",
			wantLoc:   "The Pink Door",
			wantMatch: true,
		},
		{
			name:      "strips trailing Month Day",
			title:     "Dinner at The Pink Door Dec 15",
			wantLoc:   "The Pink Door",
			wantMatch: true,
		},
		{
			name:      "strips trailing slash date",
			title:     "Lunch at Tamarind Tree 12/15",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing ISO date",
			title:     "Lunch at Tamarind Tree 2026-12-15",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing this evening",
			title:     "Drinks at Cannon this evening",
			wantLoc:   "Cannon",
			wantMatch: true,
		},
		{
			name:      "strips trailing this morning",
			title:     "Coffee @ Victrola this morning",
			wantLoc:   "Victrola",
			wantMatch: true,
		},
		{
			name:      "strips trailing this afternoon",
			title:     "Meet at Blue Bottle this afternoon",
			wantLoc:   "Blue Bottle",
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
			name:      "truncates trailing URL instead of discarding venue",
			title:     "Lunch at Tamarind Tree https://maps.example.com/x",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "strips trailing parenthesized email instead of discarding venue",
			title:     "Lunch at Tamarind Tree (alice@example.com)",
			wantLoc:   "Tamarind Tree",
			wantMatch: true,
		},
		{
			name:      "keeps street abbreviation period",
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
		{
			name:      "skips earlier time to find later in room",
			title:     "Meeting at 12:30 in Conference Room B",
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
			name:      "in neighborhood with city and trailing clock time",
			title:     "Lunch in Chinatown, Seattle at 12:30",
			wantLoc:   "Chinatown, Seattle",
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
			name:      "workshop in explicit room still matches room",
			title:     "Workshop in Room 4B",
			wantLoc:   "Room 4B",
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

		// Rejections: clock times, approximate times, spelled-out times (Finding 4 & 5)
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
			name:      "rejects starting at 3pm",
			title:     "Starting at 3pm",
			wantMatch: false,
		},
		{
			name:      "rejects at around 3pm",
			title:     "Call at around 3pm",
			wantMatch: false,
		},
		{
			name:      "rejects at approximately 3pm",
			title:     "Call at approximately 3pm",
			wantMatch: false,
		},
		{
			name:      "rejects at exactly 5pm",
			title:     "Deploy at exactly 5pm",
			wantMatch: false,
		},
		{
			name:      "rejects at about noon",
			title:     "Lunch at about noon",
			wantMatch: false,
		},
		{
			name:      "rejects spelled-out hour at seven",
			title:     "Dinner at seven",
			wantMatch: false,
		},
		{
			name:      "rejects spelled-out time at six thirty",
			title:     "Meet at six thirty",
			wantMatch: false,
		},
		{
			name:      "rejects spelled-out time at quarter to eight",
			title:     "Call at quarter to eight",
			wantMatch: false,
		},
		{
			name:      "rejects bare hour plus Pacific timezone",
			title:     "Call at 9 Pacific",
			wantMatch: false,
		},
		{
			name:      "rejects bare hour plus AEST timezone",
			title:     "Call at 9 AEST",
			wantMatch: false,
		},
		{
			name:      "rejects bare hour plus person name",
			title:     "Meet at 3 Bob",
			wantMatch: false,
		},
		{
			name:      "rejects bare hour plus Zoom",
			title:     "Call at 11 Zoom",
			wantMatch: false,
		},
		{
			name:      "rejects bare hour plus Dr. Smith",
			title:     "Call at 2 Dr. Smith",
			wantMatch: false,
		},

		// Rejections: bare lone facility words left after stripping (Finding 11)
		{
			name:      "suppresses bare Gate left after stripping time range",
			title:     "Tour at Gate 3-5pm",
			wantMatch: false,
		},
		{
			name:      "suppresses bare Building left after stripping time range",
			title:     "Meet at Building 2-4pm",
			wantMatch: false,
		},
		{
			name:      "suppresses bare Studio left after stripping time range",
			title:     "Session at Studio 3-5pm",
			wantMatch: false,
		},

		// Rejections: email addresses and @Name mentions (Finding 9)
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
		{
			name:      "rejects title-leading @Name mention",
			title:     "@Sarah check this doc",
			wantMatch: false,
		},
		{
			name:      "rejects Review @Bob's PR mention",
			title:     "Review @Bob's PR",
			wantMatch: false,
		},
		{
			name:      "rejects Hey @Sarah mention sentence",
			title:     "Hey @Sarah can you review the doc",
			wantMatch: false,
		},
		{
			name:      "rejects Sync @Sarah mention",
			title:     "Sync @Sarah",
			wantMatch: false,
		},

		// Rejections: URLs and video-call apps (Finding 7)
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
		{
			name:      "rejects Meet at Zoom",
			title:     "Meet at Zoom",
			wantMatch: false,
		},
		{
			name:      "rejects Join at Teams",
			title:     "Join at Teams",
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
			name:      "rejects in March 2026",
			title:     "Launch in March 2026",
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
		{
			name:      "rejects ordinal date without street",
			title:     "Review at 15th of May",
			wantMatch: false,
		},

		// Rejections: bounded in non-places (Finding 6)
		{
			name:      "rejects Workshop in Machine Learning",
			title:     "Workshop in Machine Learning",
			wantMatch: false,
		},
		{
			name:      "rejects Course in Data Science",
			title:     "Course in Data Science",
			wantMatch: false,
		},
		{
			name:      "rejects Training in First Aid",
			title:     "Training in First Aid",
			wantMatch: false,
		},
		{
			name:      "rejects Class in Excel",
			title:     "Class in Excel",
			wantMatch: false,
		},
		{
			name:      "rejects Demo in Figma",
			title:     "Demo in Figma",
			wantMatch: false,
		},
		{
			name:      "rejects Payment in EUR",
			title:     "Payment in EUR",
			wantMatch: false,
		},
		{
			name:      "rejects New login in Chrome",
			title:     "New login in Chrome",
			wantMatch: false,
		},
		{
			name:      "rejects Fix crash in Settings Page",
			title:     "Fix crash in Settings Page",
			wantMatch: false,
		},
		{
			name:      "rejects All in One Meeting",
			title:     "All in One Meeting",
			wantMatch: false,
		},
		{
			name:      "rejects Workshop in Rust",
			title:     "Workshop in Rust",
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

		// Rejections: common non-place idioms (split per idiom per Finding 15, plus Finding 7)
		{
			name:      "rejects at risk",
			title:     "Accounts at risk review",
			wantMatch: false,
		},
		{
			name:      "rejects Re: prefix before at risk idiom",
			title:     "Re: At Risk Accounts",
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
			name:      "rejects look closely at idiom with adverb",
			title:     "Look closely at Q4 budget",
			wantMatch: false,
		},
		{
			name:      "rejects look again at idiom with adverb",
			title:     "Look again at Roadmap",
			wantMatch: false,
		},
		{
			name:      "rejects look back at idiom with adverb",
			title:     "Look back at 2026 goals",
			wantMatch: false,
		},
		{
			name:      "rejects look at with trailing time",
			title:     "Look at Q4 budget at 3pm",
			wantMatch: false,
		},
		{
			name:      "rejects at your earliest convenience",
			title:     "Reply at your earliest convenience",
			wantMatch: false,
		},
		{
			name:      "rejects arrive at a decision",
			title:     "Arrive at a decision",
			wantMatch: false,
		},
		{
			name:      "rejects at some point",
			title:     "Catch up at some point",
			wantMatch: false,
		},
		{
			name:      "rejects at this rate",
			title:     "Burn rate at this rate",
			wantMatch: false,
		},
		{
			name:      "rejects at the request of",
			title:     "Review at the request of Legal",
			wantMatch: false,
		},
		{
			name:      "rejects at once",
			title:     "Ship everything at once",
			wantMatch: false,
		},
		{
			name:      "rejects at scale",
			title:     "Testing at scale",
			wantMatch: false,
		},
		{
			name:      "rejects at capacity",
			title:     "Team at capacity",
			wantMatch: false,
		},
		{
			name:      "rejects at the moment",
			title:     "Status at the moment",
			wantMatch: false,
		},
		{
			name:      "rejects at the end",
			title:     "Wrap up at the end",
			wantMatch: false,
		},
		{
			name:      "rejects in person",
			title:     "Meet in person",
			wantMatch: false,
		},
		{
			name:      "rejects leading in person idiom",
			title:     "In person sync",
			wantMatch: false,
		},
		{
			name:      "rejects in progress",
			title:     "Work in progress",
			wantMatch: false,
		},
		{
			name:      "rejects in detail",
			title:     "Discuss roadmap in detail",
			wantMatch: false,
		},
		{
			name:      "rejects in touch",
			title:     "Keep in touch",
			wantMatch: false,
		},
		{
			name:      "rejects near term",
			title:     "Roadmap near term priorities",
			wantMatch: false,
		},
		{
			name:      "rejects near future",
			title:     "Plans for the near future",
			wantMatch: false,
		},
		{
			name:      "rejects near miss",
			title:     "Incident near miss review",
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
