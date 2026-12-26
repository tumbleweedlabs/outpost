package calendar

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/locationlookup"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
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

	// maxRecurringLocationSamples caps how many past occurrences of a single
	// recurring series contribute to its recency-weighted frequency score so a
	// high-frequency daily standup stays bounded and fast.
	maxRecurringLocationSamples = 12
	// futureLocationMaxWeight bounds the weight of any single future event so
	// scheduled upcoming or far-future placeholders never outrank recent real
	// visits or distort past-event decay.
	futureLocationMaxWeight = 0.25
)

var (
	reLocationGCoMeetPath = regexp.MustCompile(`(?i)^/meet(?:/|$)`)
	reLocationDiscordPath = regexp.MustCompile(`(?i)^/(?:invite/[^/]+|channels/[^/]+/[^/]+|events/[^/]+)`)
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
	OutsideRateLimited  bool
	ProviderAttribution *LocationAttribution
}

// LocationRetrieveParams configures RetrieveLocation for two-step outside
// location providers (such as Google Places and Mapbox).
type LocationRetrieveParams struct {
	Provider     string
	PlaceID      string
	SessionToken string
}

// LocationRetrieveResult holds the formatted location returned by
// RetrieveLocation.
type LocationRetrieveResult struct {
	Value               string
	Label               string
	Subtitle            string
	ProviderAttribution *LocationAttribution
}

type pastEventRawRow struct {
	location      string
	startsAt      string
	recurrenceID  string
	recurring     bool
	recurringIcal string
}

type pastEventAgg struct {
	normKey          string
	folded           string
	value            string
	valueHasPastTime bool
	valueTime        time.Time
	valueStartsAt    string
	lastPastTime     time.Time
	hasLastPastTime  bool
	lastAnyStartsAt  string
	count            int
	score            float64
	matchTier        int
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

	foldedQuery := fts.FoldSearchText(params.Query)
	queryTokens := fts.FoldSearchTokens(params.Query)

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
		contactRows, err = queryContactAddressesTx(ctx, tx, q, workspaceID, foldedQuery, queryTokens)
		if err != nil {
			return err
		}

		wsToken := fts.WorkspaceToken(workspaceID)
		var ftsTerms []fts.Term
		for _, tok := range queryTokens {
			if sub := fts.Tokenize(tok); len(sub) > 0 {
				ftsTerms = append(ftsTerms, fts.Term{Tokens: sub})
			}
		}
		ftsMatch := fts.Match(wsToken, "{location}", ftsTerms, nil)

		querySQL := `
SELECT calendar_fts.location, calendar_fts.starts_at, calendar_fts.recurrence_id,
    e.recurring,
    CASE WHEN e.recurring = 1 AND calendar_fts.recurrence_id = '' THEN e.ical ELSE '' END
FROM calendar_fts
JOIN calendar_events e ON e.id = calendar_fts.event_id AND e.workspace_id = ?1
WHERE calendar_fts MATCH ?2
  AND trim(calendar_fts.location) <> ''`
		args := []any{workspaceID, ftsMatch}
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
			if err := rows.Scan(&r.location, &r.startsAt, &r.recurrenceID, &r.recurring, &r.recurringIcal); err != nil {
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
			addrTier := locationMatchTier(fts.FoldSearchText(row.FormattedAddress), foldedQuery, queryTokens)
			metaTier := locationMatchTier(row.SearchText, foldedQuery, queryTokens)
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
	//    against Contact addresses. Measure recency strictly against now, and
	//    expand recurring series up to now so ongoing venues reflect recent
	//    occurrences and frequency rather than their original start date.
	now := s.clock.Now().UTC()
	aggs := make(map[string]*pastEventAgg)
	for _, row := range eventRows {
		cleaned := cleanLocationText(row.location)
		if cleaned == "" || IsPureVideoConferenceURL(cleaned) {
			continue
		}
		normKey := fts.NormalizeLocationKey(cleaned)
		if normKey == "" {
			continue
		}
		if _, dupContact := seenContactNorm[normKey]; dupContact {
			continue
		}

		sampleTimes := resolveLocationEventTimes(ctx, row, now)
		agg, ok := aggs[normKey]
		if !ok {
			agg = &pastEventAgg{
				normKey: normKey,
				folded:  fts.FoldSearchText(cleaned),
				value:   cleaned,
			}
			aggs[normKey] = agg
		}

		if len(sampleTimes) == 0 {
			agg.count++
			agg.score += 0.25
			if row.startsAt > agg.lastAnyStartsAt {
				agg.lastAnyStartsAt = row.startsAt
			}
			if !agg.valueHasPastTime && row.startsAt >= agg.valueStartsAt {
				agg.value = cleaned
				agg.valueStartsAt = row.startsAt
			}
			continue
		}

		for _, t := range sampleTimes {
			agg.count++
			isPast := !t.After(now)
			if isPast {
				ageDays := now.Sub(t).Hours() / 24.0
				agg.score += 1.0 / (1.0 + ageDays/30.0)
				if !agg.hasLastPastTime || t.After(agg.lastPastTime) {
					agg.lastPastTime = t
					agg.hasLastPastTime = true
				}
			} else {
				futureDays := t.Sub(now).Hours() / 24.0
				agg.score += futureLocationMaxWeight / (1.0 + futureDays/30.0)
			}
			if ts := t.Format(time.RFC3339); ts > agg.lastAnyStartsAt {
				agg.lastAnyStartsAt = ts
			}
			if shouldPreferLocationCasing(agg, t, isPast) {
				agg.value = cleaned
				agg.valueHasPastTime = isPast
				agg.valueTime = t
				agg.valueStartsAt = t.Format(time.RFC3339)
			}
		}
	}

	pastHits := make([]*pastEventAgg, 0, len(aggs))
	for _, agg := range aggs {
		if foldedQuery != "" {
			tier := locationMatchTier(agg.folded, foldedQuery, queryTokens)
			if tier == 0 {
				continue
			}
			agg.matchTier = tier
		}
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
		if a.hasLastPastTime != b.hasLastPastTime {
			if a.hasLastPastTime {
				return -1
			}
			return 1
		}
		if a.hasLastPastTime && b.hasLastPastTime && !a.lastPastTime.Equal(b.lastPastTime) {
			if a.lastPastTime.After(b.lastPastTime) {
				return -1
			}
			return 1
		}
		if a.count != b.count {
			return b.count - a.count
		}
		if c := strings.Compare(b.lastAnyStartsAt, a.lastAnyStartsAt); c != 0 {
			return c
		}
		return strings.Compare(a.normKey, b.normKey)
	})

	// 3. Check strict Admin + User double-gating for optional outside lookup.
	//    Zero outbound dials when any gate is off or provider is incomplete.
	outsideAllowed, attr := s.outsideLocationAllowed(ctx, workspaceID)
	if !outsideAllowed {
		return LocationSuggestionsResult{
			Items:          selectLocalLocationSuggestions(contactHits, pastHits, limit),
			OutsideEnabled: false,
		}, nil
	}

	result := LocationSuggestionsResult{
		OutsideEnabled:      true,
		ProviderAttribution: attr,
	}

	// Reserve up to min(4, limit/2) slots for outside suggestions when a query is
	// present so a Workspace with 10+ local hits never starves outside results.
	// Any unused reserved slots are backfilled from local hits below.
	totalLocal := len(contactHits) + len(pastHits)
	outsideWant := 0
	if strings.TrimSpace(params.Query) != "" {
		reserve := min(4, limit/2)
		if totalLocal <= limit-reserve {
			outsideWant = limit - totalLocal
		} else {
			outsideWant = reserve
		}
	}

	var outsideAdded []LocationSuggestion
	if outsideWant > 0 {
		outsideHits, _, outsideErr := s.locationLookup.Suggest(ctx, workspaceID, locationlookup.SuggestRequest{
			Query:        params.Query,
			Limit:        outsideWant,
			SessionToken: params.SessionToken,
		})
		if outsideErr != nil {
			// Never log typed query text or API keys; degrade gracefully to local hits.
			reason := classifyOutsideLocationLogReason(outsideErr)
			switch {
			case errors.Is(outsideErr, locationlookup.ErrRateLimited):
				result.OutsideRateLimited = true
				s.logger.DebugContext(ctx, "outside location lookup rate limited; returning local suggestions",
					"provider", attr.Provider,
					"reason", reason,
				)
			case errors.Is(outsideErr, context.Canceled):
				s.logger.DebugContext(ctx, "outside location lookup canceled; returning local suggestions",
					"provider", attr.Provider,
					"reason", reason,
				)
			default:
				s.logger.WarnContext(ctx, "outside location lookup failed; returning local suggestions",
					"provider", attr.Provider,
					"reason", reason,
				)
			}
		} else if len(outsideHits) > 0 {
			// Select guaranteed local hits first, deduplicate outside hits against
			// them, then backfill any remaining slots from local hits before
			// appending the unique outside hits.
			guaranteedLocalCap := limit - outsideWant
			if guaranteedLocalCap < 0 {
				guaranteedLocalCap = 0
			}
			guaranteedLocal := selectLocalLocationSuggestions(contactHits, pastHits, guaranteedLocalCap)
			seenNorm := make(map[string]struct{}, limit)
			for _, loc := range guaranteedLocal {
				if key := fts.NormalizeLocationKey(loc.Value); key != "" {
					seenNorm[key] = struct{}{}
				}
			}
			for _, hit := range outsideHits {
				if len(outsideAdded) >= outsideWant {
					break
				}
				normKey := fts.NormalizeLocationKey(hit.Value)
				if normKey == "" {
					normKey = fts.NormalizeLocationKey(hit.Label)
				}
				if normKey != "" {
					if _, dup := seenNorm[normKey]; dup {
						continue
					}
					seenNorm[normKey] = struct{}{}
				}
				var ret *LocationRetrieve
				if hit.Retrieve != nil {
					ret = &LocationRetrieve{
						Provider:     string(hit.Retrieve.Provider),
						PlaceID:      hit.Retrieve.PlaceID,
						SessionToken: hit.Retrieve.SessionToken,
					}
				}
				outsideAdded = append(outsideAdded, LocationSuggestion{
					Source:   LocationSuggestionSourceOutside,
					Value:    hit.Value,
					Label:    hit.Label,
					Subtitle: hit.Subtitle,
					Retrieve: ret,
				})
			}
		}
	}

	// Build final local list using all remaining slots (backfilling any unused
	// outside slots), deduplicate outside hits against any backfilled local hits,
	// and order strictly Contacts -> Past Events -> Outside.
	localCap := limit - len(outsideAdded)
	localItems := selectLocalLocationSuggestions(contactHits, pastHits, localCap)
	if len(outsideAdded) > 0 && len(localItems) > limit-outsideWant {
		seenLocal := make(map[string]struct{}, len(localItems))
		for _, loc := range localItems {
			if key := fts.NormalizeLocationKey(loc.Value); key != "" {
				seenLocal[key] = struct{}{}
			}
		}
		filteredOutside := outsideAdded[:0]
		for _, out := range outsideAdded {
			normKey := fts.NormalizeLocationKey(out.Value)
			if normKey == "" {
				normKey = fts.NormalizeLocationKey(out.Label)
			}
			if normKey != "" {
				if _, dup := seenLocal[normKey]; dup {
					continue
				}
			}
			filteredOutside = append(filteredOutside, out)
		}
		outsideAdded = filteredOutside
		if len(localItems)+len(outsideAdded) < limit && totalLocal > len(localItems) {
			localItems = selectLocalLocationSuggestions(contactHits, pastHits, limit-len(outsideAdded))
		}
	}

	items := make([]LocationSuggestion, 0, len(localItems)+len(outsideAdded))
	items = append(items, localItems...)
	items = append(items, outsideAdded...)
	result.Items = items
	return result, nil
}

// selectLocalLocationSuggestions combines ranked Contact ADR and past Calendar
// event hits up to limit, grouping Contacts first while keeping both groups
// represented when limit is smaller than the total.
func selectLocalLocationSuggestions(contactHits []scoredContactHit, pastHits []*pastEventAgg, limit int) []LocationSuggestion {
	if limit <= 0 {
		return []LocationSuggestion{}
	}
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
		val := pastHits[i].value
		items = append(items, LocationSuggestion{
			Source: LocationSuggestionSourcePastEvent,
			Value:  val,
			Label:  val,
		})
	}
	return items
}

// RetrieveLocation resolves a two-step outside location suggestion into a clean
// formatted address using the active configured provider. Enforces strict
// Admin + User double-gating with zero outbound dials when disabled.
func (s *Service) RetrieveLocation(ctx context.Context, workspaceID string, params LocationRetrieveParams) (LocationRetrieveResult, error) {
	outsideAllowed, _ := s.outsideLocationAllowed(ctx, workspaceID)
	if !outsideAllowed {
		return LocationRetrieveResult{}, httpx.NewProblem(403, "outside_location_lookup_disabled", "Outside location lookup is disabled.")
	}

	prov := config.LocationLookupProvider(strings.ToLower(strings.TrimSpace(params.Provider)))
	if !prov.Valid() {
		return LocationRetrieveResult{}, httpx.NewProblem(422, "invalid_location_provider", "Supply a valid outside location provider.")
	}
	placeID := strings.TrimSpace(params.PlaceID)
	if placeID == "" || strings.ContainsFunc(placeID, unicode.IsControl) {
		return LocationRetrieveResult{}, httpx.NewProblem(422, "invalid_place_id", "Supply a valid place_id.")
	}
	sessionToken := strings.TrimSpace(params.SessionToken)
	if strings.ContainsFunc(sessionToken, unicode.IsControl) {
		return LocationRetrieveResult{}, httpx.NewProblem(422, "invalid_session_token", "Supply a valid session_token.")
	}

	res, err := s.locationLookup.Retrieve(ctx, workspaceID, prov, locationlookup.RetrieveRequest{
		PlaceID:      placeID,
		SessionToken: sessionToken,
	})
	if err != nil {
		switch {
		case errors.Is(err, locationlookup.ErrInvalidPlaceID):
			return LocationRetrieveResult{}, httpx.NewProblem(422, "invalid_place_id", "Supply a valid place_id.")
		case errors.Is(err, locationlookup.ErrProviderMismatch):
			return LocationRetrieveResult{}, httpx.NewProblem(422, "location_provider_mismatch", err.Error())
		case errors.Is(err, locationlookup.ErrRetrieveNotSupported):
			return LocationRetrieveResult{}, httpx.NewProblem(422, "location_retrieve_not_supported", err.Error())
		case errors.Is(err, locationlookup.ErrProviderNotImplemented):
			return LocationRetrieveResult{}, httpx.NewProblem(501, "provider_not_supported", err.Error())
		case errors.Is(err, locationlookup.ErrRateLimited):
			return LocationRetrieveResult{}, httpx.NewProblem(429, "rate_limited", "Too many outside location lookups. Try again shortly.")
		case errors.Is(err, context.Canceled):
			return LocationRetrieveResult{}, err
		default:
			s.logger.WarnContext(ctx, "outside location retrieve failed",
				"provider", string(prov),
				"reason", classifyOutsideLocationLogReason(err),
			)
			return LocationRetrieveResult{}, httpx.NewProblem(502, "outside_location_unavailable", "Could not retrieve place details from the outside location provider.")
		}
	}

	var attr *LocationAttribution
	if res.Attribution.Provider != "" {
		attr = &LocationAttribution{
			Provider: string(res.Attribution.Provider),
			Label:    res.Attribution.Label,
		}
	}
	return LocationRetrieveResult{
		Value:               res.Value,
		Label:               res.Label,
		Subtitle:            res.Subtitle,
		ProviderAttribution: attr,
	}, nil
}

func (s *Service) outsideLocationAllowed(ctx context.Context, workspaceID string) (bool, *LocationAttribution) {
	if s.cfgFn == nil || s.locationLookup == nil || s.userExternalLookups == nil {
		return false, nil
	}
	cfg := s.cfgFn()
	if cfg == nil || !cfg.ExternalLookupsEnabled || !cfg.LocationLookup.Ready() {
		return false, nil
	}
	userAllowed, err := s.userExternalLookups(ctx, workspaceID)
	if err != nil || !userAllowed {
		return false, nil
	}
	attr := locationlookup.AttributionFor(cfg.LocationLookup.Provider)
	return true, &LocationAttribution{
		Provider: string(attr.Provider),
		Label:    attr.Label,
	}
}

func classifyOutsideLocationLogReason(err error) string {
	switch {
	case errors.Is(err, outbound.ErrDestination):
		return "outbound_blocked"
	case errors.Is(err, locationlookup.ErrRateLimited):
		return "rate_limited"
	case errors.Is(err, locationlookup.ErrUnauthorized):
		return "unauthorized"
	case errors.Is(err, locationlookup.ErrEndpointStatus):
		return "endpoint_error"
	case errors.Is(err, locationlookup.ErrInvalidPlaceID):
		return "invalid_place_id"
	case errors.Is(err, locationlookup.ErrInvalidResponse):
		return "invalid_response"
	case errors.Is(err, locationlookup.ErrNotConfigured):
		return "not_configured"
	case errors.Is(err, locationlookup.ErrProviderNotImplemented):
		return "provider_not_supported"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "canceled"
	default:
		return "request_failed"
	}
}

func queryContactAddressesTx(
	ctx context.Context,
	tx *sql.Tx,
	q *sqlcgen.Queries,
	workspaceID string,
	foldedQuery string,
	queryTokens []string,
) ([]sqlcgen.ListWorkspaceContactAddressesRow, error) {
	if foldedQuery == "" {
		return q.ListWorkspaceContactAddresses(ctx, workspaceID)
	}
	terms := queryTokens
	if len(terms) == 0 {
		terms = []string{foldedQuery}
	}
	var b strings.Builder
	b.WriteString(`SELECT contact_id, position, contact_name, label, formatted_address, normalized_address, search_text
FROM contact_addresses
WHERE workspace_id = ?1`)
	args := make([]any, 0, 1+len(terms))
	args = append(args, workspaceID)
	for i, term := range terms {
		fmt.Fprintf(&b, ` AND search_text LIKE ?%d ESCAPE '\'`, i+2)
		args = append(args, "%"+fts.EscapeLikePattern(term)+"%")
	}
	b.WriteString(` ORDER BY contact_name COLLATE NOCASE ASC, contact_id ASC, position ASC`)

	rows, err := tx.QueryContext(ctx, b.String(), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]sqlcgen.ListWorkspaceContactAddressesRow, 0)
	for rows.Next() {
		var r sqlcgen.ListWorkspaceContactAddressesRow
		if err := rows.Scan(
			&r.ContactID,
			&r.Position,
			&r.ContactName,
			&r.Label,
			&r.FormattedAddress,
			&r.NormalizedAddress,
			&r.SearchText,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// resolveLocationEventTimes returns the timestamps that should contribute to a
// location's recency and frequency score. For recurring master rows, it
// expands occurrences over the trailing year up to now and keeps up to
// maxRecurringLocationSamples most recent past occurrences so long-running
// series reflect their actual recency and cadence.
func resolveLocationEventTimes(ctx context.Context, row pastEventRawRow, now time.Time) []time.Time {
	if row.recurring && row.recurrenceID == "" && row.recurringIcal != "" {
		day := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
		from := day.AddDate(-1, 0, 0)
		to := day.AddDate(0, 0, 2)
		window := OccurrenceWindow{
			Start:       from,
			End:         to,
			fromInstant: from,
			toInstant:   to,
		}
		expansion, err := ExpandOccurrences(ctx, row.recurringIcal, window)
		if err == nil && len(expansion.Occurrences) > 0 {
			past := make([]time.Time, 0, len(expansion.Occurrences))
			for _, occ := range expansion.Occurrences {
				if occ.SearchSource != "" {
					continue
				}
				t, ok := parseLocationEventStart(occ.Start)
				if !ok || t.After(now) {
					continue
				}
				past = append(past, t)
			}
			if len(past) > 0 {
				slices.SortFunc(past, func(a, b time.Time) int {
					if a.Before(b) {
						return -1
					}
					if a.After(b) {
						return 1
					}
					return 0
				})
				if len(past) > maxRecurringLocationSamples {
					past = past[len(past)-maxRecurringLocationSamples:]
				}
				return past
			}
		}
	}
	if t, ok := parseLocationEventStart(row.startsAt); ok {
		return []time.Time{t}
	}
	return nil
}

func shouldPreferLocationCasing(agg *pastEventAgg, t time.Time, isPast bool) bool {
	if agg.valueStartsAt == "" {
		return true
	}
	if isPast && !agg.valueHasPastTime {
		return true
	}
	if !isPast && agg.valueHasPastTime {
		return false
	}
	return t.After(agg.valueTime)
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

// locationMatchTier scores how closely haystack matches a query:
// 3 = starts with full folded query (or starts with first token and all tokens match word boundaries),
// 2 = every token matches on a word boundary,
// 1 = every token matches as a substring,
// 0 = no match.
func locationMatchTier(haystack, foldedQuery string, queryTokens []string) int {
	if foldedQuery == "" {
		return 1
	}
	if len(queryTokens) == 0 {
		return singleTermMatchTier(haystack, foldedQuery)
	}
	minTier := 3
	for i, tok := range queryTokens {
		tier := singleTermMatchTier(haystack, tok)
		if tier == 0 {
			return 0
		}
		if i > 0 && tier == 3 {
			tier = 2
		}
		if tier < minTier {
			minTier = tier
		}
	}
	if strings.HasPrefix(haystack, foldedQuery) {
		return 3
	}
	if minTier == 2 && strings.HasPrefix(haystack, queryTokens[0]) {
		return 3
	}
	return minTier
}

func singleTermMatchTier(haystack, term string) int {
	if strings.HasPrefix(haystack, term) {
		return 3
	}
	if !strings.Contains(haystack, term) {
		return 0
	}
	offset := 0
	for {
		pos := strings.Index(haystack[offset:], term)
		if pos < 0 {
			break
		}
		abs := offset + pos
		if abs == 0 {
			return 3
		}
		prev := haystack[abs-1]
		if prev == ' ' || prev == ',' || prev == '-' || prev == '/' || prev == '(' || prev == '.' {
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
// excluded from physical past-location suggestions. Host/path coverage is
// aligned with Mail's conferencing detector and Calendar's meeting-link parser.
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
	host := strings.TrimSuffix(strings.ToLower(parsed.Hostname()), ".")
	if host == "" {
		return false
	}
	return isVideoConferenceHostPath(host, parsed.Path)
}

func locationHostMatchesDomain(host, domain string) bool {
	return host == domain || strings.HasSuffix(host, "."+domain)
}

func isVideoConferenceHostPath(host, path string) bool {
	lowerPath := strings.ToLower(path)
	switch {
	case locationHostMatchesDomain(host, "zoom.us"),
		locationHostMatchesDomain(host, "zoom.com"),
		locationHostMatchesDomain(host, "zoomgov.com"),
		locationHostMatchesDomain(host, "webex.com"),
		locationHostMatchesDomain(host, "jit.si"),
		locationHostMatchesDomain(host, "whereby.com"),
		locationHostMatchesDomain(host, "gotomeeting.com"),
		locationHostMatchesDomain(host, "bluejeans.com"),
		locationHostMatchesDomain(host, "daily.co"),
		locationHostMatchesDomain(host, "teams.microsoft.us"),
		locationHostMatchesDomain(host, "discord.gg"):
		return true
	case host == "g.co":
		return reLocationGCoMeetPath.MatchString(path)
	case locationHostMatchesDomain(host, "discord.com"),
		locationHostMatchesDomain(host, "discordapp.com"):
		return reLocationDiscordPath.MatchString(path)
	case host == "app.slack.com":
		return strings.HasPrefix(lowerPath, "/huddle")
	case host == "cal.com":
		return strings.HasPrefix(lowerPath, "/video")
	}

	switch host {
	case "meet.google.com",
		"teams.microsoft.com",
		"teams.live.com",
		"teams.cloud.microsoft",
		"gotomeet.me",
		"meet.goto.com",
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
		"app.gather.town":
		return true
	}
	return false
}
