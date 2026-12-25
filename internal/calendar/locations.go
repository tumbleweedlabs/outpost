package calendar

import (
	"context"
	"database/sql"
	"math"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode"

	"golang.org/x/text/unicode/norm"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

const (
	// LocationSuggestionSourceContact identifies a local suggestion backed by a
	// Contact's projected vCard ADR postal address.
	LocationSuggestionSourceContact = "contact"
	// LocationSuggestionSourcePastEvent identifies a local suggestion backed by
	// a previously saved Calendar event location in the Workspace.
	LocationSuggestionSourcePastEvent = "past_event"
	// LocationSuggestionSourceOutside identifies a suggestion returned by an
	// Admin-enabled outside location provider.
	LocationSuggestionSourceOutside = "outside"

	defaultLocationSuggestionLimit = 10
	maxLocationSuggestionLimit     = 50
)

// LocationSuggestionsParams configures SuggestLocations.
type LocationSuggestionsParams struct {
	Query        string
	CalendarID   string
	Limit        int
	SessionToken string
}

// LocationAttribution describes the active outside provider for dropdown
// attribution when outside lookup is enabled.
type LocationAttribution struct {
	Provider string
	Label    string
}

// LocationRetrieve carries provider metadata needed to resolve a two-step
// outside suggestion into a formatted address on selection.
type LocationRetrieve struct {
	Provider     string
	PlaceID      string
	SessionToken string
}

// LocationSuggestion is one local or outside Calendar location autocomplete hit.
type LocationSuggestion struct {
	Source       string
	Value        string
	Label        string
	Subtitle     string
	ContactName  string
	AddressLabel string
	ContactID    string
	Retrieve     *LocationRetrieve
}

// LocationSuggestionsResult holds ranked local (and optional outside) location
// suggestions for a Workspace.
type LocationSuggestionsResult struct {
	Items               []LocationSuggestion
	OutsideEnabled      bool
	ProviderAttribution *LocationAttribution
}

type pastEventRawRow struct {
	location string
	startsAt string
}

type pastEventAgg struct {
	normKey      string
	folded       string
	value        string
	lastStartsAt string
	lastTime     time.Time
	hasLastTime  bool
	times        []time.Time
	count        int
	score        float64
	matchTier    int
}

type scoredContactHit struct {
	suggestion LocationSuggestion
	contactKey string
	position   int64
	matchTier  int
}

// SuggestLocations returns ranked local location suggestions (Contacts ADR
// postal addresses first, followed by distinct non-empty past Calendar event
// locations ranked by recency and frequency) with zero external network calls.
func (s *Service) SuggestLocations(ctx context.Context, workspaceID string, params LocationSuggestionsParams) (LocationSuggestionsResult, error) {
	limit := params.Limit
	if limit <= 0 {
		limit = defaultLocationSuggestionLimit
	}
	if limit > maxLocationSuggestionLimit {
		limit = maxLocationSuggestionLimit
	}

	foldedQuery := foldLocationSearch(params.Query)
	var contactRows []sqlcgen.ListWorkspaceContactAddressesRow
	var eventRows []pastEventRawRow

	err := s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		if params.CalendarID != "" {
			if _, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{
				WorkspaceID: workspaceID,
				ID:          params.CalendarID,
			}); err != nil {
				return err
			}
		}

		var err error
		contactRows, err = q.ListWorkspaceContactAddresses(ctx, workspaceID)
		if err != nil {
			return err
		}

		wsMatch := "{ws_token}:" + fts.WorkspaceToken(workspaceID)
		querySQL := `
SELECT calendar_fts.location, calendar_fts.starts_at
FROM calendar_fts
JOIN calendar_events e ON e.id = calendar_fts.event_id AND e.workspace_id = ?1
WHERE calendar_fts MATCH ?2
  AND trim(calendar_fts.location) <> ''`
		args := []any{workspaceID, wsMatch}
		if params.CalendarID != "" {
			querySQL += ` AND e.calendar_id = ?3`
			args = append(args, params.CalendarID)
		}

		rows, err := tx.QueryContext(ctx, querySQL, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r pastEventRawRow
			if err := rows.Scan(&r.location, &r.startsAt); err != nil {
				return err
			}
			eventRows = append(eventRows, r)
		}
		return rows.Err()
	})
	if err != nil {
		return LocationSuggestionsResult{}, MapError(err)
	}

	// 1. Score and filter Contact ADR addresses. Track every matching Contact's
	//    normalized street address so duplicate past Calendar event locations
	//    are deduplicated case-insensitively in favor of the Contact entry.
	seenContactNorm := make(map[string]struct{}, len(contactRows))
	contactHits := make([]scoredContactHit, 0, len(contactRows))
	for _, row := range contactRows {
		tier := 0
		if foldedQuery != "" {
			addrTier := locationMatchTier(foldLocationSearch(row.FormattedAddress), foldedQuery)
			metaTier := locationMatchTier(row.SearchText, foldedQuery)
			tier = bestMatchTier(addrTier, metaTier)
			if tier == 0 {
				continue
			}
		}
		seenContactNorm[row.NormalizedAddress] = struct{}{}
		contactHits = append(contactHits, scoredContactHit{
			suggestion: LocationSuggestion{
				Source:       LocationSuggestionSourceContact,
				Value:        row.FormattedAddress,
				Label:        row.FormattedAddress,
				Subtitle:     formatContactSubtitle(row.ContactName, row.Label),
				ContactName:  row.ContactName,
				AddressLabel: row.Label,
				ContactID:    row.ContactID,
			},
			contactKey: strings.ToLower(row.ContactName),
			position:   row.Position,
			matchTier:  tier,
		})
	}
	slices.SortFunc(contactHits, func(a, b scoredContactHit) int {
		if a.matchTier != b.matchTier {
			return b.matchTier - a.matchTier
		}
		if c := strings.Compare(a.contactKey, b.contactKey); c != 0 {
			return c
		}
		if c := strings.Compare(a.suggestion.ContactID, b.suggestion.ContactID); c != 0 {
			return c
		}
		if a.position < b.position {
			return -1
		}
		if a.position > b.position {
			return 1
		}
		return strings.Compare(a.suggestion.Value, b.suggestion.Value)
	})

	// 2. Aggregate distinct non-empty past Calendar event locations, excluding
	//    pure video-conference URLs and deduplicating case-insensitively
	//    against Contact addresses.
	now := s.clock.Now().UTC()
	refTime := now
	aggs := make(map[string]*pastEventAgg)
	for _, row := range eventRows {
		cleaned := cleanLocationText(row.location)
		if cleaned == "" || IsPureVideoConferenceURL(cleaned) {
			continue
		}
		normKey := normalizeLocationKey(cleaned)
		if normKey == "" {
			continue
		}
		if _, dupContact := seenContactNorm[normKey]; dupContact {
			continue
		}
		t, hasTime := parseLocationEventStart(row.startsAt)
		if hasTime && t.After(refTime) {
			refTime = t
		}
		agg, ok := aggs[normKey]
		if !ok {
			agg = &pastEventAgg{
				normKey:      normKey,
				folded:       foldLocationSearch(cleaned),
				value:        cleaned,
				lastStartsAt: row.startsAt,
				lastTime:     t,
				hasLastTime:  hasTime,
			}
			aggs[normKey] = agg
		} else {
			isNewer := false
			switch {
			case hasTime && agg.hasLastTime:
				isNewer = t.After(agg.lastTime)
			case hasTime && !agg.hasLastTime:
				isNewer = true
			case !hasTime && !agg.hasLastTime:
				isNewer = row.startsAt > agg.lastStartsAt
			}
			if isNewer {
				agg.value = cleaned
				agg.lastStartsAt = row.startsAt
				agg.lastTime = t
				agg.hasLastTime = hasTime
			}
		}
		agg.count++
		if hasTime {
			agg.times = append(agg.times, t)
		}
	}

	pastHits := make([]*pastEventAgg, 0, len(aggs))
	for _, agg := range aggs {
		if foldedQuery != "" {
			tier := locationMatchTier(agg.folded, foldedQuery)
			if tier == 0 {
				continue
			}
			agg.matchTier = tier
		}
		var score float64
		for _, t := range agg.times {
			ageDays := refTime.Sub(t).Hours() / 24.0
			if ageDays < 0 {
				ageDays = 0
			}
			score += 1.0 / (1.0 + ageDays/30.0)
		}
		// Unparsed starts_at occurrences still contribute modest frequency weight.
		if missing := agg.count - len(agg.times); missing > 0 {
			score += float64(missing) * 0.25
		}
		agg.score = score
		pastHits = append(pastHits, agg)
	}

	slices.SortFunc(pastHits, func(a, b *pastEventAgg) int {
		if a.matchTier != b.matchTier {
			return b.matchTier - a.matchTier
		}
		if diff := math.Abs(a.score - b.score); diff > 1e-9 {
			if a.score > b.score {
				return -1
			}
			return 1
		}
		if a.hasLastTime && b.hasLastTime && !a.lastTime.Equal(b.lastTime) {
			if a.lastTime.After(b.lastTime) {
				return -1
			}
			return 1
		}
		if c := strings.Compare(b.lastStartsAt, a.lastStartsAt); c != 0 {
			return c
		}
		if a.count != b.count {
			return b.count - a.count
		}
		return strings.Compare(a.normKey, b.normKey)
	})

	// 3. Combine local hits grouped Contacts first, then Past Calendar events,
	//    keeping both groups represented when limit is smaller than the total.
	contactCap := len(contactHits)
	if len(contactHits)+len(pastHits) > limit {
		minContactShare := (limit + 1) / 2
		remainingForContacts := limit - len(pastHits)
		if remainingForContacts < minContactShare {
			remainingForContacts = minContactShare
		}
		if contactCap > remainingForContacts {
			contactCap = remainingForContacts
		}
	}
	if contactCap > limit {
		contactCap = limit
	}
	pastCap := limit - contactCap
	if pastCap > len(pastHits) {
		pastCap = len(pastHits)
	}

	items := make([]LocationSuggestion, 0, contactCap+pastCap)
	for i := 0; i < contactCap; i++ {
		items = append(items, contactHits[i].suggestion)
	}
	for i := 0; i < pastCap; i++ {
		items = append(items, LocationSuggestion{
			Source: LocationSuggestionSourcePastEvent,
			Value:  pastHits[i].value,
			Label:  pastHits[i].value,
		})
	}

	return LocationSuggestionsResult{
		Items:          items,
		OutsideEnabled: false,
	}, nil
}

func formatContactSubtitle(contactName, addressLabel string) string {
	name := strings.TrimSpace(contactName)
	label := strings.TrimSpace(addressLabel)
	switch {
	case name != "" && label != "":
		return name + " · " + label
	case name != "":
		return name
	default:
		return label
	}
}

func cleanLocationText(raw string) string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	raw = strings.ReplaceAll(raw, "\r", "\n")
	lines := strings.Split(raw, "\n")
	parts := make([]string, 0, len(lines))
	for _, line := range lines {
		if fields := strings.Fields(line); len(fields) > 0 {
			parts = append(parts, strings.Join(fields, " "))
		}
	}
	return strings.Join(parts, ", ")
}

func normalizeLocationKey(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(s)), " "))
}

func foldLocationSearch(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	lastSpace := true
	for _, r := range norm.NFKD.String(s) {
		if unicode.Is(unicode.Mn, r) {
			continue
		}
		if unicode.IsSpace(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(unicode.ToLower(r))
		lastSpace = false
	}
	return strings.TrimSpace(b.String())
}

// locationMatchTier scores how closely haystack matches foldedQuery:
// 3 = prefix of haystack, 2 = prefix of a word inside haystack, 1 = substring,
// 0 = no match.
func locationMatchTier(haystack, foldedQuery string) int {
	if foldedQuery == "" {
		return 1
	}
	if strings.HasPrefix(haystack, foldedQuery) {
		return 3
	}
	idx := strings.Index(haystack, foldedQuery)
	if idx < 0 {
		return 0
	}
	// Check whether any occurrence begins on a word boundary.
	offset := 0
	for {
		pos := strings.Index(haystack[offset:], foldedQuery)
		if pos < 0 {
			break
		}
		abs := offset + pos
		if abs == 0 {
			return 3
		}
		prev := haystack[abs-1]
		if prev == ' ' || prev == ',' || prev == '-' || prev == '/' || prev == '(' {
			return 2
		}
		offset = abs + 1
	}
	return 1
}

func bestMatchTier(a, b int) int {
	if a >= b {
		return a
	}
	return b
}

func parseLocationEventStart(raw string) (time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02T15:04:05",
		time.DateOnly,
	} {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

// IsPureVideoConferenceURL reports whether raw consists solely of a single
// video-conference URL (optionally wrapped in angle brackets), which should be
// excluded from physical past-location suggestions.
func IsPureVideoConferenceURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	if strings.HasPrefix(trimmed, "<") && strings.HasSuffix(trimmed, ">") {
		trimmed = strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	}
	if trimmed == "" || strings.ContainsFunc(trimmed, unicode.IsSpace) {
		return false
	}
	candidate := trimmed
	lower := strings.ToLower(candidate)
	if !strings.HasPrefix(lower, "https://") && !strings.HasPrefix(lower, "http://") {
		// Only treat scheme-less values as URLs when they have a domain + path.
		if !strings.Contains(candidate, ".") || !strings.Contains(candidate, "/") {
			return false
		}
		candidate = "https://" + candidate
	}
	parsed, err := url.Parse(candidate)
	if err != nil || parsed.Host == "" {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return false
	}
	return isVideoConferenceHostPath(host, strings.ToLower(parsed.Path))
}

func isVideoConferenceHostPath(host, path string) bool {
	switch host {
	case "meet.google.com",
		"teams.microsoft.com",
		"teams.live.com",
		"meet.jit.si",
		"whereby.com",
		"gotomeet.me",
		"meet.goto.com",
		"bluejeans.com",
		"chime.aws",
		"facetime.apple.com",
		"join.skype.com",
		"meet.skype.com",
		"meet.ringcentral.com",
		"meetings.ringcentral.com",
		"8x8.vc",
		"meet.zoho.com",
		"meet.proton.me",
		"talk.brave.com",
		"around.co",
		"app.gather.town",
		"zoom.us",
		"zoom.com",
		"zoomgov.com",
		"webex.com":
		return true
	case "app.slack.com":
		return strings.HasPrefix(path, "/huddle")
	case "cal.com":
		return strings.HasPrefix(path, "/video")
	}
	for _, suffix := range []string{
		".zoom.us",
		".zoom.com",
		".zoomgov.com",
		".webex.com",
		".gotomeeting.com",
		".bluejeans.com",
		".whereby.com",
		".daily.co",
	} {
		if strings.HasSuffix(host, suffix) {
			return true
		}
	}
	return false
}
