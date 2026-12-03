package httpapi

import (
	"context"
	"net/http"
	"reflect"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/system"
)

// SystemOverview is the OpenAPI-named response body of GET /api/v1/admin/system/overview.
type SystemOverview system.Overview

type getAdminSystemOverviewOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         SystemOverview
}

// AdminSystemLogsResponseBody is the payload of GET /api/v1/admin/system/logs.
type AdminSystemLogsResponseBody struct {
	Entries       []logging.LogEntry `json:"entries" nullable:"false" doc:"Redacted log entries matching the filter in chronological order (oldest to newest)."`
	Subsystems    []string           `json:"subsystems" nullable:"false" doc:"Sorted list of subsystems currently present in the in-memory log tail buffer."`
	Capacity      int                `json:"capacity" doc:"Maximum number of entries retained in the in-memory log tail buffer."`
	TotalBuffered int                `json:"total_buffered" doc:"Total number of entries currently held in the in-memory log tail buffer."`
	LatestSeq     int64              `json:"latest_seq" doc:"Sequence number of the newest recorded log entry, or 0 when empty."`
}

type getAdminSystemLogsInput struct {
	Level     string `query:"level" required:"false" enum:"debug,info,warn,error" doc:"Optional exact log level filter."`
	Subsystem string `query:"subsystem" required:"false" doc:"Optional case-insensitive subsystem filter (e.g. http, auth, drive, mail, sync)."`
	SinceSeq  int64  `query:"since_seq" required:"false" minimum:"0" doc:"Return only entries strictly after this sequence number."`
	Limit     int    `query:"limit" default:"1000" minimum:"1" maximum:"1000" doc:"Maximum number of newest matching entries to return (default 1000, max 1000)."`
}

type getAdminSystemLogsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminSystemLogsResponseBody
}

// registerAdminSystem mounts Admin System routes (overview, monitoring readings,
// log tail, and the Admin event stream).
//
// Mount JSON routes on adminAPI (or adminStepUpAPI when Step-up Re-authentication
// is required). Mount raw streaming routes on adminRoot (already wrapped with
// Admin auth middleware) and document their OpenAPI schemas on api if needed.
func registerAdminSystem(adminRoot chi.Router, api, adminAPI, _ huma.API, deps Dependencies) {
	overviewOp := accountOperation("getAdminSystemOverview", http.MethodGet, "/api/v1/admin/system/overview", "Read live Instance health, storage, media tools, and Storage Backends", adminTag)
	overviewOp.Description = "Returns Instance health, version, uptime, database and backup-folder sizes, free local disk space, detected optional media tools, live Storage Backend reachability, and per-User storage totals by category without exposing any private Workspace names or content."
	overviewOp.Errors = []int{http.StatusServiceUnavailable}
	huma.Register(adminAPI, overviewOp, func(ctx context.Context, _ *struct{}) (*getAdminSystemOverviewOutput, error) {
		var svc *system.Service
		if deps.System != nil {
			svc = deps.System()
		}
		if svc == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "system overview unavailable")
		}
		overview, err := svc.Overview(ctx)
		if err != nil {
			if deps.Logger != nil {
				logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "failed to gather system overview", "error", err)
			}
			p := NewProblem(http.StatusInternalServerError, "internal_error", "failed to gather system overview")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		return &getAdminSystemOverviewOutput{
			CacheControl: "no-store",
			Body:         SystemOverview(overview),
		}, nil
	})

	logsOp := accountOperation("getAdminSystemLogs", http.MethodGet, "/api/v1/admin/system/logs", "Read recent redacted Instance log tail", adminTag)
	logsOp.Description = "Returns redacted log entries held in the 1,000-entry in-memory tail buffer, optionally filtered by level, subsystem, and sequence cursor."
	huma.Register(adminAPI, logsOp, func(_ context.Context, input *getAdminSystemLogsInput) (*getAdminSystemLogsOutput, error) {
		buf := logging.TailBufferFromLogger(deps.Logger)
		if buf == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "log tail unavailable")
		}
		snap := buf.Snapshot(logging.TailFilter{
			Level:     input.Level,
			Subsystem: input.Subsystem,
			SinceSeq:  input.SinceSeq,
			Limit:     input.Limit,
		})
		return &getAdminSystemLogsOutput{
			CacheControl: "no-store",
			Body: AdminSystemLogsResponseBody{
				Entries:       snap.Entries,
				Subsystems:    snap.Subsystems,
				Capacity:      snap.Capacity,
				TotalBuffered: snap.TotalBuffered,
				LatestSeq:     snap.LatestSeq,
			},
		}, nil
	})

	// Dedicated Admin-only SSE stream (separate from the per-User /api/v1/events stream).
	adminRoot.Get("/api/v1/admin/events", func(w http.ResponseWriter, r *http.Request) {
		var hub *adminstream.Hub
		if deps.AdminStream != nil {
			hub = deps.AdminStream()
		}
		if hub == nil {
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "admin event stream unavailable"))
			return
		}
		hub.ServeHTTP(w, r)
	})
	registerAdminStreamOpenAPISchemas(api)
}

func registerAdminStreamOpenAPISchemas(api huma.API) {
	oas := api.OpenAPI()
	if oas.Components == nil {
		oas.Components = &huma.Components{}
	}
	reg := oas.Components.Schemas

	logEntryRef := reg.Schema(reflect.TypeFor[logging.LogEntry](), true, "LogEntry")
	authExpiredRef := registerNamedSchema[adminstream.AdminAuthExpiredEvent](reg, "AdminAuthExpiredEvent")
	problemRef := reg.Schema(reflect.TypeFor[Problem](), true, "Problem")

	reg.Map()["AdminEventEnvelope"] = &huma.Schema{
		Title:       "AdminEventEnvelope",
		Description: "Union of JSON event data payloads emitted on GET /api/v1/admin/events (event: log.entry, auth.expired; extended by later System and Jobs tickets with system.overview, system.reading, and job.updated).",
		OneOf: []*huma.Schema{
			logEntryRef,
			authExpiredRef,
		},
	}

	if oas.Paths == nil {
		oas.Paths = make(map[string]*huma.PathItem)
	}
	oas.Paths["/api/v1/admin/events"] = &huma.PathItem{
		Get: &huma.Operation{
			OperationID: "streamAdminEvents",
			Summary:     "Stream live Admin telemetry and log events via Server-Sent Events",
			Description: "Dedicated Admin-only SSE stream separate from the per-User Workspace stream. Emits redacted log.entry records (and Instance telemetry/job events) plus ': ping' keepalives every 25s.",
			Tags:        []string{adminTag},
			Security:    authenticatedSecurity,
			Responses: map[string]*huma.Response{
				"200": {
					Description: "Admin Server-Sent Events stream (text/event-stream).",
					Headers: map[string]*huma.Header{
						"Cache-Control":     {Description: "Always no-cache.", Schema: &huma.Schema{Type: huma.TypeString}},
						"X-Accel-Buffering": {Description: "Always no to disable reverse-proxy buffering.", Schema: &huma.Schema{Type: huma.TypeString}},
					},
					Content: map[string]*huma.MediaType{
						"text/event-stream": {
							Schema: &huma.Schema{Ref: "#/components/schemas/AdminEventEnvelope"},
						},
					},
				},
				"401": {
					Description: "Authentication required (RFC 9457 Problem Details).",
					Content: map[string]*huma.MediaType{
						ProblemContentType: {Schema: problemRef},
					},
				},
				"403": {
					Description: "Admin role required (RFC 9457 Problem Details).",
					Content: map[string]*huma.MediaType{
						ProblemContentType: {Schema: problemRef},
					},
				},
			},
		},
	}
}
