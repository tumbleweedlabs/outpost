package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	agenda "github.com/tumbleweedlabs/outpost/internal/calendar"
)

const (
	calendarLocationSuggestionsPath = "/api/v1/calendar/locations/suggestions"
	calendarLocationRetrievePath    = "/api/v1/calendar/locations/retrieve"
)

type calendarLocationSuggestionsInput struct {
	Query        string `query:"q" maxLength:"512" doc:"Typed location query used to filter local Contacts postal addresses, past Calendar event locations, and (when enabled) outside suggestions."`
	CalendarID   string `query:"calendar_id" maxLength:"64" doc:"Optional Calendar ID restricting past Calendar event location suggestions to that Calendar."`
	Limit        int    `query:"limit" minimum:"1" maximum:"50" default:"10" doc:"Maximum total location suggestions to return (default 10, max 50)."`
	SessionToken string `query:"session_token" maxLength:"128" doc:"Optional opaque client-generated session token forwarded to two-step outside providers (such as Google Places or Mapbox) when outside lookup is enabled."`
}

// CalendarLocationAttribution describes the active outside provider for
// dropdown attribution when outside location lookup is enabled.
type CalendarLocationAttribution struct {
	Provider string `json:"provider" enum:"photon_public,photon_self_hosted,google_places,mapbox" doc:"Active outside location provider identifier."`
	Label    string `json:"label" doc:"Human-readable attribution text to display in the dropdown footer (for example, 'Suggestions from Photon')."`
}

// CalendarLocationRetrieve carries metadata needed to resolve a two-step
// outside suggestion into a clean formatted address upon selection.
type CalendarLocationRetrieve struct {
	Provider     string `json:"provider" enum:"photon_public,photon_self_hosted,google_places,mapbox" doc:"Outside provider that issued this place reference."`
	PlaceID      string `json:"place_id" doc:"Opaque provider place identifier passed to the place-retrieve endpoint on selection."`
	SessionToken string `json:"session_token,omitempty" doc:"Session token to echo back to the place-retrieve endpoint for billed autocomplete sessions."`
}

// CalendarLocationSuggestion is one local or outside Calendar location hit.
type CalendarLocationSuggestion struct {
	Source       string                    `json:"source" enum:"contact,past_event,outside" doc:"Origin of this suggestion: local Contact ADR address, past Calendar event location, or enabled outside provider."`
	Value        string                    `json:"value" doc:"Clean formatted street address or location text to insert into the event LOCATION field. For contact suggestions, contains only the formatted postal address and never private Contact names or labels."`
	Label        string                    `json:"label" doc:"Primary display line shown in the suggestion dropdown."`
	Subtitle     string                    `json:"subtitle,omitempty" doc:"Optional secondary display context shown in the dropdown (for example, Contact name and address label, or outside place address)."`
	ContactName  string                    `json:"contact_name,omitempty" doc:"Dropdown-only Contact display name context for contact suggestions (never included in value)."`
	AddressLabel string                    `json:"address_label,omitempty" doc:"Dropdown-only vCard ADR label (such as Home or Work) for contact suggestions (never included in value)."`
	ContactID    string                    `json:"contact_id,omitempty" doc:"Owning Contact ID for contact suggestions."`
	Retrieve     *CalendarLocationRetrieve `json:"retrieve,omitempty" doc:"Present on two-step outside suggestions that must be resolved via the place-retrieve endpoint before inserting into LOCATION."`
}

// CalendarLocationSuggestionsResponse is the response body of
// GET /api/v1/calendar/locations/suggestions.
type CalendarLocationSuggestionsResponse struct {
	Items               []CalendarLocationSuggestion `json:"items" nullable:"false" doc:"Ranked location suggestions with local hits (Contacts and past Calendar events) always ordered before any outside suggestions."`
	OutsideEnabled      bool                         `json:"outside_enabled" doc:"True when outside location lookup is active for this Workspace and User."`
	OutsideRateLimited  bool                         `json:"outside_rate_limited,omitempty" doc:"True when outside location lookup was temporarily skipped due to server-side or upstream rate limiting."`
	ProviderAttribution *CalendarLocationAttribution `json:"provider_attribution,omitempty" doc:"Provider attribution metadata to display in the dropdown footer when outside lookup is active."`
}

type calendarLocationSuggestionsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         CalendarLocationSuggestionsResponse
}

// CalendarLocationRetrieveRequest is the payload for
// POST /api/v1/calendar/locations/retrieve.
type CalendarLocationRetrieveRequest struct {
	Provider     string `json:"provider" enum:"photon_public,photon_self_hosted,google_places,mapbox" doc:"Outside location provider that issued place_id."`
	PlaceID      string `json:"place_id" minLength:"1" maxLength:"512" doc:"Opaque provider place identifier returned in a suggestion's retrieve metadata."`
	SessionToken string `json:"session_token,omitempty" maxLength:"128" doc:"Optional opaque client-generated session token matching the autocomplete session for billed two-step providers."`
}

// CalendarLocationRetrieveResponse is the response body of
// POST /api/v1/calendar/locations/retrieve.
type CalendarLocationRetrieveResponse struct {
	Value               string                       `json:"value" doc:"Clean formatted location string to insert into the event LOCATION field (for businesses: 'Name, Street Address')."`
	Label               string                       `json:"label" doc:"Primary place label or business name."`
	Subtitle            string                       `json:"subtitle,omitempty" doc:"Optional secondary street address or locality context."`
	ProviderAttribution *CalendarLocationAttribution `json:"provider_attribution,omitempty" doc:"Provider attribution metadata for the provider that resolved this place."`
}

type calendarLocationRetrieveInput struct {
	Body CalendarLocationRetrieveRequest
}

type calendarLocationRetrieveOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         CalendarLocationRetrieveResponse
}

func registerCalendarLocations(api huma.API, deps Dependencies) {
	op := calendarOperation("suggestCalendarLocations", http.MethodGet, calendarLocationSuggestionsPath, "Suggest Calendar event locations")
	op.Description = "Returns local Smart Location suggestions from the Workspace's Contacts postal addresses (vCard ADR) and past Calendar event locations first, followed by optional outside suggestions when enabled by both the Instance Admin and the User."
	huma.Register(api, op, func(ctx context.Context, in *calendarLocationSuggestionsInput) (*calendarLocationSuggestionsOutput, error) {
		svc, principal, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.SuggestLocations(ctx, principal.WorkspaceID, agenda.LocationSuggestionsParams{
			Query:        in.Query,
			CalendarID:   in.CalendarID,
			Limit:        in.Limit,
			SessionToken: in.SessionToken,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &calendarLocationSuggestionsOutput{
			CacheControl: privateCalendar,
			Body:         calendarLocationSuggestionsFromDomain(res),
		}, nil
	})

	retrieveOp := calendarOperation("retrieveCalendarLocation", http.MethodPost, calendarLocationRetrievePath, "Retrieve formatted address for a two-step outside location suggestion")
	retrieveOp.Description = "Resolves a two-step outside location suggestion (such as Google Places or Mapbox) into a clean formatted address using the active configured provider and optional session token. Enforces Admin and User external lookup gating."
	retrieveOp.Errors = []int{400, 401, 403, 422, 429, 500, 501, 502, 503}
	huma.Register(api, retrieveOp, func(ctx context.Context, in *calendarLocationRetrieveInput) (*calendarLocationRetrieveOutput, error) {
		svc, principal, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.RetrieveLocation(ctx, principal.WorkspaceID, agenda.LocationRetrieveParams{
			Provider:     in.Body.Provider,
			PlaceID:      in.Body.PlaceID,
			SessionToken: in.Body.SessionToken,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		var attr *CalendarLocationAttribution
		if res.ProviderAttribution != nil {
			attr = &CalendarLocationAttribution{
				Provider: res.ProviderAttribution.Provider,
				Label:    res.ProviderAttribution.Label,
			}
		}
		return &calendarLocationRetrieveOutput{
			CacheControl: privateCalendar,
			Body: CalendarLocationRetrieveResponse{
				Value:               res.Value,
				Label:               res.Label,
				Subtitle:            res.Subtitle,
				ProviderAttribution: attr,
			},
		}, nil
	})
}

func calendarLocationSuggestionsFromDomain(res agenda.LocationSuggestionsResult) CalendarLocationSuggestionsResponse {
	items := make([]CalendarLocationSuggestion, 0, len(res.Items))
	for _, item := range res.Items {
		var retrieve *CalendarLocationRetrieve
		if item.Retrieve != nil {
			retrieve = &CalendarLocationRetrieve{
				Provider:     item.Retrieve.Provider,
				PlaceID:      item.Retrieve.PlaceID,
				SessionToken: item.Retrieve.SessionToken,
			}
		}
		items = append(items, CalendarLocationSuggestion{
			Source:       item.Source,
			Value:        item.Value,
			Label:        item.Label,
			Subtitle:     item.Subtitle,
			ContactName:  item.ContactName,
			AddressLabel: item.AddressLabel,
			ContactID:    item.ContactID,
			Retrieve:     retrieve,
		})
	}
	var attribution *CalendarLocationAttribution
	if res.ProviderAttribution != nil {
		attribution = &CalendarLocationAttribution{
			Provider: res.ProviderAttribution.Provider,
			Label:    res.ProviderAttribution.Label,
		}
	}
	return CalendarLocationSuggestionsResponse{
		Items:               items,
		OutsideEnabled:      res.OutsideEnabled,
		OutsideRateLimited:  res.OutsideRateLimited,
		ProviderAttribution: attribution,
	}
}
