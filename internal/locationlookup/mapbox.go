package locationlookup

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

const (
	// MapboxSearchBoxBaseURL is the fixed HTTPS endpoint for Mapbox Search Box API.
	// Production code never accepts a test-only URL override or policy bypass.
	MapboxSearchBoxBaseURL = "https://api.mapbox.com"

	// Mapbox Search Box /suggest caps limit at 10 and queries at 256 characters.
	mapboxMaxLimit      = 10
	mapboxMaxQueryRunes = 256
	// Restrict suggestions to concrete places/addresses so generic category rows
	// (such as "Coffee") are excluded at the API level as well as defensively.
	mapboxSuggestTypes = "poi,address,place,locality,neighborhood,street,postcode"
)

type mapboxProvider struct {
	accessToken string
	client      *http.Client
	timeout     time.Duration
}

func newMapboxProvider(accessToken string, client *http.Client, timeout time.Duration) *mapboxProvider {
	if timeout <= 0 {
		timeout = defaultSuggestTimeout
	}
	return &mapboxProvider{
		accessToken: accessToken,
		client:      client,
		timeout:     timeout,
	}
}

func (p *mapboxProvider) ID() config.LocationLookupProvider {
	return config.LocationLookupProviderMapbox
}

func (p *mapboxProvider) Attribution() Attribution {
	return AttributionFor(config.LocationLookupProviderMapbox)
}

type mapboxSuggestResponse struct {
	Suggestions []struct {
		MapboxID       string `json:"mapbox_id"`
		Name           string `json:"name"`
		Address        string `json:"address"`
		FullAddress    string `json:"full_address"`
		PlaceFormatted string `json:"place_formatted"`
		FeatureType    string `json:"feature_type"`
	} `json:"suggestions"`
}

type mapboxRetrieveResponse struct {
	Features []struct {
		Properties struct {
			Name           string `json:"name"`
			Address        string `json:"address"`
			FullAddress    string `json:"full_address"`
			PlaceFormatted string `json:"place_formatted"`
			FeatureType    string `json:"feature_type"`
		} `json:"properties"`
	} `json:"features"`
}

func (p *mapboxProvider) Suggest(ctx context.Context, req SuggestRequest) ([]Suggestion, error) {
	query := clampMapboxQuery(req.Query)
	if query == "" {
		return nil, nil
	}
	limit := req.Limit
	if limit <= 0 {
		limit = defaultSuggestLimit
	}
	if limit > mapboxMaxLimit {
		limit = mapboxMaxLimit
	}

	// Mapbox Search Box requires session_token on every /suggest and /retrieve
	// request. Use the client-supplied token when present, or generate a UUIDv4
	// and echo it back in RetrieveRef so the follow-up /retrieve shares the
	// same billing session.
	sessionToken := strings.TrimSpace(req.SessionToken)
	if sessionToken == "" {
		sessionToken = uuid.NewString()
	}

	targetURL, err := url.Parse(MapboxSearchBoxBaseURL + "/search/searchbox/v1/suggest")
	if err != nil {
		return nil, ErrRequestFailed
	}
	// Send typed text + types + session_token + access_token + limit only.
	// Never attach GPS coordinates, proximity, bbox, or user IP headers
	// (upstream may still apply default server egress-IP bias).
	params := url.Values{}
	params.Set("q", query)
	params.Set("types", mapboxSuggestTypes)
	params.Set("session_token", sessionToken)
	params.Set("access_token", p.accessToken)
	params.Set("limit", strconv.Itoa(limit))
	targetURL.RawQuery = params.Encode()

	reqCtx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodGet, targetURL.String(), nil)
	if err != nil {
		return nil, ErrRequestFailed
	}
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("User-Agent", providerUserAgent)

	resp, err := p.client.Do(httpReq)
	if err != nil {
		return nil, SanitizeHTTPError(err)
	}
	defer resp.Body.Close()

	if err := checkMapboxHTTPStatus(resp); err != nil {
		return nil, err
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, ErrRequestFailed
	}
	if len(raw) > maxResponseBytes {
		return nil, ErrInvalidResponse
	}

	var decoded mapboxSuggestResponse
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, ErrInvalidResponse
	}

	seen := make(map[string]struct{}, len(decoded.Suggestions))
	out := make([]Suggestion, 0, len(decoded.Suggestions))
	for _, s := range decoded.Suggestions {
		if strings.EqualFold(strings.TrimSpace(s.FeatureType), "category") {
			continue
		}
		mapboxID, idErr := validatePlaceID(s.MapboxID)
		if idErr != nil {
			continue
		}
		addr := formatMapboxAddress(s.Address, s.FullAddress, s.PlaceFormatted)
		val, label, subtitle := FormatBusinessLocation(s.Name, addr)
		if val == "" {
			continue
		}
		key := fts.NormalizeLocationKey(val)
		if key == "" {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}

		out = append(out, Suggestion{
			Value:    val,
			Label:    label,
			Subtitle: subtitle,
			Retrieve: &RetrieveRef{
				Provider:     config.LocationLookupProviderMapbox,
				PlaceID:      mapboxID,
				SessionToken: sessionToken,
			},
		})
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (p *mapboxProvider) Retrieve(ctx context.Context, req RetrieveRequest) (RetrieveResult, error) {
	mapboxID, err := validatePlaceID(req.PlaceID)
	if err != nil {
		return RetrieveResult{}, err
	}

	sessionToken := strings.TrimSpace(req.SessionToken)
	if sessionToken == "" {
		sessionToken = uuid.NewString()
	}

	targetURL, err := url.Parse(MapboxSearchBoxBaseURL + "/search/searchbox/v1/retrieve/" + url.PathEscape(mapboxID))
	if err != nil {
		return RetrieveResult{}, ErrRequestFailed
	}
	params := url.Values{}
	params.Set("session_token", sessionToken)
	params.Set("access_token", p.accessToken)
	targetURL.RawQuery = params.Encode()

	reqCtx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodGet, targetURL.String(), nil)
	if err != nil {
		return RetrieveResult{}, ErrRequestFailed
	}
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("User-Agent", providerUserAgent)

	resp, err := p.client.Do(httpReq)
	if err != nil {
		return RetrieveResult{}, SanitizeHTTPError(err)
	}
	defer resp.Body.Close()

	if err := checkMapboxHTTPStatus(resp); err != nil {
		return RetrieveResult{}, err
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return RetrieveResult{}, ErrRequestFailed
	}
	if len(raw) > maxResponseBytes {
		return RetrieveResult{}, ErrInvalidResponse
	}

	var decoded mapboxRetrieveResponse
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return RetrieveResult{}, ErrInvalidResponse
	}
	if len(decoded.Features) == 0 {
		return RetrieveResult{}, ErrInvalidResponse
	}

	props := decoded.Features[0].Properties
	addr := formatMapboxAddress(props.Address, props.FullAddress, props.PlaceFormatted)
	val, label, subtitle := FormatBusinessLocation(props.Name, addr)
	if val == "" {
		return RetrieveResult{}, ErrInvalidResponse
	}

	return RetrieveResult{
		Value:       val,
		Label:       label,
		Subtitle:    subtitle,
		Attribution: p.Attribution(),
	}, nil
}

func clampMapboxQuery(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if utf8.RuneCountInString(trimmed) <= mapboxMaxQueryRunes {
		return trimmed
	}
	var count int
	for idx := range trimmed {
		if count == mapboxMaxQueryRunes {
			return strings.TrimSpace(trimmed[:idx])
		}
		count++
	}
	return trimmed
}

func formatMapboxAddress(address, fullAddress, placeFormatted string) string {
	if cleanFull := sanitizeLocationPart(fullAddress); cleanFull != "" {
		return cleanFull
	}
	cleanAddr := sanitizeLocationPart(address)
	cleanPlace := sanitizeLocationPart(placeFormatted)
	switch {
	case cleanAddr != "" && cleanPlace != "":
		normAddr := fts.NormalizeLocationKey(cleanAddr)
		normPlace := fts.NormalizeLocationKey(cleanPlace)
		if normPlace == normAddr || strings.HasPrefix(normPlace, normAddr+",") {
			return cleanPlace
		}
		return cleanAddr + ", " + cleanPlace
	case cleanAddr != "":
		return cleanAddr
	default:
		return cleanPlace
	}
}

func checkMapboxHTTPStatus(resp *http.Response) error {
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return nil
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return ErrUnauthorized
	case resp.StatusCode == http.StatusTooManyRequests:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return ErrRateLimited
	default:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("%w (HTTP %d)", ErrEndpointStatus, resp.StatusCode)
	}
}
