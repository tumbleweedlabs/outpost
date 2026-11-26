package httpapi

import (
	"reflect"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/sse"
)

var authenticatedSecurity = []map[string][]string{
	{"sessionCookie": {}},
	{"oauthBearer": {}},
}

func registerSecuritySchemes(oas *huma.OpenAPI) {
	if oas.Components == nil {
		oas.Components = &huma.Components{}
	}
	if oas.Components.SecuritySchemes == nil {
		oas.Components.SecuritySchemes = make(map[string]*huma.SecurityScheme)
	}
	oas.Components.SecuritySchemes["sessionCookie"] = &huma.SecurityScheme{
		Type:        "apiKey",
		In:          "cookie",
		Name:        "outpost_session",
		Description: "Server-side revocable Outpost web session cookie.",
	}
	oas.Components.SecuritySchemes["oauthBearer"] = &huma.SecurityScheme{
		Type:        "http",
		Scheme:      "bearer",
		Description: "Opaque OAuth 2.0 access token issued via Authorization Code + PKCE.",
	}
}

func registerNamedSchema[T any](reg huma.Registry, name string) *huma.Schema {
	s := reg.Schema(reflect.TypeFor[T](), false, name)
	reg.Map()[name] = s
	return &huma.Schema{Ref: "#/components/schemas/" + name}
}

// registerSSEOpenAPISchemas documents GET /api/v1/events and all SSE event
// envelope schemas in the Huma OpenAPI 3.1 contract so `outpost openapi dump`
// exports typed schemas for web and native clients.
func registerSSEOpenAPISchemas(api huma.API) {
	oas := api.OpenAPI()
	if oas.Components == nil {
		oas.Components = &huma.Components{}
	}
	reg := oas.Components.Schemas

	itemChangedRef := registerNamedSchema[sse.ItemChangedEvent](reg, "SSEItemChangedEvent")
	jobUpdatedRef := registerNamedSchema[sse.JobUpdatedEvent](reg, "SSEJobUpdatedEvent")
	syncStatusRef := registerNamedSchema[sse.SyncStatusEvent](reg, "SSESyncStatusEvent")
	authExpiredRef := registerNamedSchema[sse.AuthExpiredEvent](reg, "SSEAuthExpiredEvent")
	resyncRequiredRef := registerNamedSchema[sse.ResyncRequiredEvent](reg, "SSEResyncRequiredEvent")
	problemRef := reg.Schema(reflect.TypeFor[Problem](), true, "Problem")

	// Register a top-level union schema describing all SSE event data payloads.
	reg.Map()["SSEEventEnvelope"] = &huma.Schema{
		Title:       "SSEEventEnvelope",
		Description: "Union of JSON event data payloads emitted on GET /api/v1/events (event: item.changed, job.updated, sync.status, auth.expired, resync.required).",
		OneOf: []*huma.Schema{
			itemChangedRef,
			jobUpdatedRef,
			syncStatusRef,
			authExpiredRef,
			resyncRequiredRef,
		},
	}

	if oas.Paths == nil {
		oas.Paths = make(map[string]*huma.PathItem)
	}
	oas.Paths["/api/v1/events"] = &huma.PathItem{
		Get: &huma.Operation{
			OperationID: "streamEvents",
			Summary:     "Stream live Workspace events via Server-Sent Events",
			Description: "Authenticated per-User thin-signal SSE stream emitting item.changed (with monotonic seq as SSE id), job.updated, sync.status, auth.expired, and resync.required events plus ': ping' keepalives every 25s.",
			Tags:        []string{"Events"},
			Security:    authenticatedSecurity,
			Parameters: []*huma.Param{
				{
					Name:        "pillars",
					In:          "query",
					Description: "Optional comma-separated list of pillars to filter item.changed events (e.g. mail,notes).",
					Schema:      &huma.Schema{Type: huma.TypeString},
				},
				{
					Name:        "Last-Event-ID",
					In:          "header",
					Description: "Last received workspace_changes sequence number for short-gap replay (<=200 events) or resync.required signaling.",
					Schema:      &huma.Schema{Type: huma.TypeString},
				},
			},
			Responses: map[string]*huma.Response{
				"200": {
					Description: "Server-Sent Events stream (text/event-stream).",
					Headers: map[string]*huma.Header{
						"Cache-Control":     {Description: "Always no-cache.", Schema: &huma.Schema{Type: huma.TypeString}},
						"X-Accel-Buffering": {Description: "Always no to disable reverse-proxy buffering.", Schema: &huma.Schema{Type: huma.TypeString}},
					},
					Content: map[string]*huma.MediaType{
						"text/event-stream": {
							Schema: &huma.Schema{Ref: "#/components/schemas/SSEEventEnvelope"},
						},
					},
				},
				"401": {
					Description: "Authentication required (RFC 9457 Problem Details).",
					Content: map[string]*huma.MediaType{
						ProblemContentType: {Schema: problemRef},
					},
				},
			},
		},
	}
}
