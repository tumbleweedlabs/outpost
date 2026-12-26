// Package locationlookup implements Instance-proxied outside location lookup
// providers (Photon Public, Photon Self-hosted, Google Places, and Mapbox),
// formatting, server-side rate limiting, and Admin probe diagnostics under
// Outpost's outbound HTTP policies.
package locationlookup

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	providerUserAgent     = "Outpost"
	maxResponseBytes      = 1 << 20 // 1 MiB
	defaultSuggestTimeout = 4 * time.Second
	defaultProbeTimeout   = 8 * time.Second
	defaultSuggestLimit   = 8
	maxSuggestLimit       = 15
	maxPlaceIDBytes       = 512
)

var (
	// ErrNotConfigured reports that a provider is missing required settings
	// (such as self_hosted_url or api_key).
	ErrNotConfigured = errors.New("outside location provider is not configured")
	// ErrUnauthorized reports HTTP 401/403 from the upstream provider.
	ErrUnauthorized = errors.New("outside location provider rejected credentials")
	// ErrRateLimited reports local or upstream rate limiting.
	ErrRateLimited = errors.New("outside location lookup rate limited")
	// ErrEndpointStatus reports an unexpected non-2xx HTTP status from upstream.
	ErrEndpointStatus = errors.New("outside location provider returned an error status")
	// ErrInvalidResponse reports malformed or unexpected upstream JSON.
	ErrInvalidResponse = errors.New("outside location provider returned an unexpected response")
	// ErrInvalidPlaceID reports an empty or unsafe provider place identifier
	// rejected before making an upstream HTTP request.
	ErrInvalidPlaceID = errors.New("invalid outside location place_id")
	// ErrRequestFailed reports a transport/network failure without echoing any
	// URL, query string, or credential.
	ErrRequestFailed = errors.New("outside location provider request failed")
	// ErrRetrieveNotSupported reports that the active provider is single-step
	// (such as Photon) and does not use the place-retrieve endpoint.
	ErrRetrieveNotSupported = errors.New("this location provider returns full addresses directly and does not require place retrieval")
	// ErrProviderNotImplemented reports a configured provider whose adapter has
	// not been registered yet.
	ErrProviderNotImplemented = errors.New("this outside location provider is not yet available on this server")
	// ErrProviderMismatch reports that a retrieve request named a provider that
	// does not match the Instance's active configured provider.
	ErrProviderMismatch = errors.New("requested location provider does not match the active Instance configuration")
)

// Attribution describes the active outside location provider for dropdown
// attribution when outside lookup is active.
type Attribution struct {
	Provider config.LocationLookupProvider
	Label    string
}

// AttributionFor returns the user-facing attribution metadata for provider.
func AttributionFor(provider config.LocationLookupProvider) Attribution {
	switch provider {
	case config.LocationLookupProviderPhotonPublic, config.LocationLookupProviderPhotonSelfHosted:
		return Attribution{Provider: provider, Label: "Suggestions from Photon"}
	case config.LocationLookupProviderGooglePlaces:
		return Attribution{Provider: provider, Label: "Suggestions from Google"}
	case config.LocationLookupProviderMapbox:
		return Attribution{Provider: provider, Label: "Suggestions from Mapbox"}
	default:
		return Attribution{}
	}
}

// RetrieveRef carries two-step provider metadata needed to resolve a picked
// outside suggestion into a formatted address via POST /api/v1/calendar/locations/retrieve.
type RetrieveRef struct {
	Provider     config.LocationLookupProvider
	PlaceID      string
	SessionToken string
}

// Suggestion is one outside location autocomplete hit.
type Suggestion struct {
	Value    string
	Label    string
	Subtitle string
	Retrieve *RetrieveRef
}

// SuggestRequest holds parameters for an outside autocomplete request.
// Only typed text (Query) is ever sent upstream — never GPS or device
// coordinates.
type SuggestRequest struct {
	Query        string
	Limit        int
	SessionToken string
}

// RetrieveRequest holds parameters for resolving a two-step outside place ID.
type RetrieveRequest struct {
	PlaceID      string
	SessionToken string
}

// RetrieveResult is the formatted address returned by a two-step place retrieve.
type RetrieveResult struct {
	Value       string
	Label       string
	Subtitle    string
	Attribution Attribution
}

// ProbeResult reports the outcome of an Admin "Test lookup" probe.
type ProbeResult struct {
	OK                   bool
	Provider             config.LocationLookupProvider
	LatencyMS            int64
	ResultCount          int
	SampleLocation       string
	Host                 string
	PrivateOrigin        string
	PrivateOriginBlocked bool
	ErrorCode            string
	Error                string
}

// Provider is the narrow seam implemented by each outside location adapter.
type Provider interface {
	ID() config.LocationLookupProvider
	Attribution() Attribution
	Suggest(ctx context.Context, req SuggestRequest) ([]Suggestion, error)
	Retrieve(ctx context.Context, req RetrieveRequest) (RetrieveResult, error)
}

// AdapterParams provides vetted outbound HTTP clients and credentials to
// provider adapter constructors (shared by Photon, Google Places, and Mapbox).
type AdapterParams struct {
	Provider         config.LocationLookupProvider
	SelfHostedURL    string
	APIKey           string
	PublicClient     *http.Client
	SelfHostedClient *http.Client
}

// SanitizeHTTPError maps transport and policy errors to safe sentinel errors
// without ever preserving Go's *url.Error string (which contains full query
// strings such as ?q=... or ?access_token=...).
func SanitizeHTTPError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, outbound.ErrDestination):
		return outbound.ErrDestination
	case errors.Is(err, context.Canceled):
		return context.Canceled
	case errors.Is(err, context.DeadlineExceeded):
		return context.DeadlineExceeded
	default:
		return ErrRequestFailed
	}
}

// validatePlaceID trims and vets an opaque provider place identifier before
// embedding it in an upstream URL path segment, rejecting path separators,
// traversal segments, query/fragment delimiters, whitespace, and control chars.
func validatePlaceID(raw string) (string, error) {
	id := strings.TrimSpace(raw)
	if id == "" || len(id) > maxPlaceIDBytes || id == "." || id == ".." {
		return "", ErrInvalidPlaceID
	}
	for _, r := range id {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return "", ErrInvalidPlaceID
		}
		switch r {
		case '/', '\\', '?', '#':
			return "", ErrInvalidPlaceID
		}
	}
	return id, nil
}

// sanitizeSessionToken trims an optional opaque client session token and drops
// malformed values (control characters or oversize strings).
func sanitizeSessionToken(raw string) string {
	tok := strings.TrimSpace(raw)
	if tok == "" || len(tok) > 128 || strings.ContainsFunc(tok, unicode.IsControl) {
		return ""
	}
	return tok
}
