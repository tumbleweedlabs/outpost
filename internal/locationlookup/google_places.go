package locationlookup

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

const (
	// GooglePlacesBaseURL is the fixed HTTPS endpoint for Google Places API (New).
	// Production code never accepts a test-only URL override or policy bypass.
	GooglePlacesBaseURL = "https://places.googleapis.com"

	// Request only the prediction and place fields needed for autocomplete rows
	// and "Name, Street Address" formatting (displayName + formattedAddress).
	googlePlacesAutocompleteFieldMask = "suggestions.placePrediction.placeId,suggestions.placePrediction.text.text,suggestions.placePrediction.structuredFormat.mainText.text,suggestions.placePrediction.structuredFormat.secondaryText.text"
	googlePlacesDetailsFieldMask      = "displayName,formattedAddress"

	googlePlacesMaxSessionTokenLen = 36
)

type googlePlacesProvider struct {
	apiKey  string
	client  *http.Client
	timeout time.Duration
}

func newGooglePlacesProvider(apiKey string, client *http.Client, timeout time.Duration) *googlePlacesProvider {
	if timeout <= 0 {
		timeout = defaultSuggestTimeout
	}
	return &googlePlacesProvider{
		apiKey:  apiKey,
		client:  client,
		timeout: timeout,
	}
}

func (p *googlePlacesProvider) ID() config.LocationLookupProvider {
	return config.LocationLookupProviderGooglePlaces
}

func (p *googlePlacesProvider) Attribution() Attribution {
	return AttributionFor(config.LocationLookupProviderGooglePlaces)
}

type googleAutocompleteRequest struct {
	Input        string `json:"input"`
	SessionToken string `json:"sessionToken,omitempty"`
}

type googleAutocompleteResponse struct {
	Suggestions []struct {
		PlacePrediction *struct {
			PlaceID string `json:"placeId"`
			Text    struct {
				Text string `json:"text"`
			} `json:"text"`
			StructuredFormat *struct {
				MainText struct {
					Text string `json:"text"`
				} `json:"mainText"`
				SecondaryText struct {
					Text string `json:"text"`
				} `json:"secondaryText"`
			} `json:"structuredFormat"`
		} `json:"placePrediction"`
	} `json:"suggestions"`
}

type googlePlaceDetailsResponse struct {
	DisplayName struct {
		Text string `json:"text"`
	} `json:"displayName"`
	FormattedAddress string `json:"formattedAddress"`
}

type googleAPIErrorEnvelope struct {
	Error struct {
		Details []struct {
			Reason string `json:"reason"`
		} `json:"details"`
	} `json:"error"`
}

func (p *googlePlacesProvider) Suggest(ctx context.Context, req SuggestRequest) ([]Suggestion, error) {
	query := strings.TrimSpace(req.Query)
	if query == "" {
		return nil, nil
	}
	limit := req.Limit
	if limit <= 0 {
		limit = defaultSuggestLimit
	}
	if limit > maxSuggestLimit {
		limit = maxSuggestLimit
	}

	// Send typed text + optional validated client session token only. Never
	// attach GPS coordinates, explicit locationBias/locationRestriction/origin
	// parameters, or user IP headers (upstream may still apply default egress-IP bias).
	sessionToken := sanitizeGoogleSessionToken(req.SessionToken)
	payload, err := json.Marshal(googleAutocompleteRequest{
		Input:        query,
		SessionToken: sessionToken,
	})
	if err != nil {
		return nil, ErrRequestFailed
	}

	reqCtx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, GooglePlacesBaseURL+"/v1/places:autocomplete", bytes.NewReader(payload))
	if err != nil {
		return nil, ErrRequestFailed
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("User-Agent", providerUserAgent)
	httpReq.Header.Set("X-Goog-Api-Key", p.apiKey)
	httpReq.Header.Set("X-Goog-FieldMask", googlePlacesAutocompleteFieldMask)

	resp, err := p.client.Do(httpReq)
	if err != nil {
		return nil, SanitizeHTTPError(err)
	}
	defer resp.Body.Close()

	if err := checkGooglePlacesHTTPStatus(resp); err != nil {
		return nil, err
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, ErrRequestFailed
	}
	if len(raw) > maxResponseBytes {
		return nil, ErrInvalidResponse
	}

	var decoded googleAutocompleteResponse
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, ErrInvalidResponse
	}

	seen := make(map[string]struct{}, len(decoded.Suggestions))
	out := make([]Suggestion, 0, len(decoded.Suggestions))
	for _, s := range decoded.Suggestions {
		pred := s.PlacePrediction
		if pred == nil {
			continue
		}
		placeID, idErr := validatePlaceID(pred.PlaceID)
		if idErr != nil {
			continue
		}

		var mainText, secondaryText string
		if pred.StructuredFormat != nil {
			mainText = pred.StructuredFormat.MainText.Text
			secondaryText = pred.StructuredFormat.SecondaryText.Text
		}
		var val, label, subtitle string
		switch {
		case strings.TrimSpace(mainText) != "":
			val, label, subtitle = FormatBusinessLocation(mainText, secondaryText)
		default:
			val, label, subtitle = FormatBusinessLocation("", pred.Text.Text)
		}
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
				Provider:     config.LocationLookupProviderGooglePlaces,
				PlaceID:      placeID,
				SessionToken: sessionToken,
			},
		})
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (p *googlePlacesProvider) Retrieve(ctx context.Context, req RetrieveRequest) (RetrieveResult, error) {
	placeID, err := validatePlaceID(req.PlaceID)
	if err != nil {
		return RetrieveResult{}, err
	}

	targetURL, err := url.Parse(GooglePlacesBaseURL + "/v1/places/" + url.PathEscape(placeID))
	if err != nil {
		return RetrieveResult{}, ErrRequestFailed
	}
	if sessionToken := sanitizeGoogleSessionToken(req.SessionToken); sessionToken != "" {
		params := url.Values{}
		params.Set("sessionToken", sessionToken)
		targetURL.RawQuery = params.Encode()
	}

	reqCtx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodGet, targetURL.String(), nil)
	if err != nil {
		return RetrieveResult{}, ErrRequestFailed
	}
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("User-Agent", providerUserAgent)
	httpReq.Header.Set("X-Goog-Api-Key", p.apiKey)
	httpReq.Header.Set("X-Goog-FieldMask", googlePlacesDetailsFieldMask)

	resp, err := p.client.Do(httpReq)
	if err != nil {
		return RetrieveResult{}, SanitizeHTTPError(err)
	}
	defer resp.Body.Close()

	if err := checkGooglePlacesHTTPStatus(resp); err != nil {
		return RetrieveResult{}, err
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return RetrieveResult{}, ErrRequestFailed
	}
	if len(raw) > maxResponseBytes {
		return RetrieveResult{}, ErrInvalidResponse
	}

	var details googlePlaceDetailsResponse
	if err := json.Unmarshal(raw, &details); err != nil {
		return RetrieveResult{}, ErrInvalidResponse
	}

	val, label, subtitle := FormatBusinessLocation(details.DisplayName.Text, details.FormattedAddress)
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

// sanitizeGoogleSessionToken restricts Google Places (New) session tokens to
// ASCII URL-safe base64 / UUID characters ([A-Za-z0-9_-]) of length <= 36.
// Non-matching tokens are omitted rather than forwarded so malformed client
// values cannot trigger upstream INVALID_ARGUMENT errors.
func sanitizeGoogleSessionToken(raw string) string {
	tok := strings.TrimSpace(raw)
	if tok == "" || len(tok) > googlePlacesMaxSessionTokenLen {
		return ""
	}
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '-' && c != '_' {
			return ""
		}
	}
	return tok
}

// checkGooglePlacesHTTPStatus maps upstream error statuses to safe sentinel
// errors without ever preserving upstream response text (which could echo
// keys or user input). Google Places API (New) returns HTTP 400 with
// error.details[].reason == "API_KEY_INVALID" for invalid API keys in addition
// to HTTP 401/403.
func checkGooglePlacesHTTPStatus(resp *http.Response) error {
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return nil
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return ErrUnauthorized
	case resp.StatusCode == http.StatusTooManyRequests:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return ErrRateLimited
	case resp.StatusCode == http.StatusBadRequest:
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		var env googleAPIErrorEnvelope
		if json.Unmarshal(snippet, &env) == nil {
			for _, d := range env.Error.Details {
				if d.Reason == "API_KEY_INVALID" || d.Reason == "API_KEY_SERVICE_BLOCKED" {
					return ErrUnauthorized
				}
			}
		}
		return fmt.Errorf("%w (HTTP %d)", ErrEndpointStatus, resp.StatusCode)
	default:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("%w (HTTP %d)", ErrEndpointStatus, resp.StatusCode)
	}
}
