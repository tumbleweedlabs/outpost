package httpapi

import (
	"context"
	"encoding/json"
	"io/fs"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/version"
	"github.com/tumbleweedlabs/outpost/web"
)

// Dependencies supplies runtime collaborators to the HTTP router without
// coupling routing to globals or a running database.
type Dependencies struct {
	Config        func() *config.Config
	Logger        *slog.Logger
	Clock         clock.Clock
	IsReady       func(ctx context.Context) bool
	IsInitialized func(ctx context.Context) bool
	StaticFS      fs.FS
}

// Router wraps the root chi HTTP handler and the Huma OpenAPI 3.1 API instance.
type Router struct {
	Handler http.Handler
	API     huma.API
}

// OAuthMeta advertises OAuth 2.0 Authorization Code + PKCE endpoints for clients.
type OAuthMeta struct {
	AuthorizationEndpoint string `json:"authorization_endpoint" doc:"OAuth 2.0 PKCE authorization endpoint."`
	TokenEndpoint         string `json:"token_endpoint" doc:"OAuth 2.0 token exchange and refresh endpoint."`
	RevocationEndpoint    string `json:"revocation_endpoint" doc:"OAuth 2.0 token revocation endpoint."`
}

// MetaResponseBody is the payload of unauthenticated GET /api/v1/meta.
type MetaResponseBody struct {
	InstanceName        string    `json:"instance_name" doc:"Human-readable display name of the Instance."`
	ServerVersion       string    `json:"server_version" doc:"Running Outpost server version."`
	APIVersion          string    `json:"api_version" doc:"Current major HTTP API version."`
	MinClientAPIVersion string    `json:"min_client_api_version" doc:"Minimum client API version supported by this Instance."`
	Initialized         bool      `json:"initialized" doc:"True once initial Admin setup has been completed."`
	LoginModes          []string  `json:"login_modes" doc:"Enabled login modes (built_in, oidc)."`
	OAuth               OAuthMeta `json:"oauth" doc:"OAuth 2.0 PKCE discovery endpoints."`
	InsecureHTTPWarning bool      `json:"insecure_http_warning" doc:"True when OUTPOST_PUBLIC_URL uses http:// on a non-loopback host."`
}

type metaOutput struct {
	Body MetaResponseBody
}

type healthPayload struct {
	Status string `json:"status"`
}

// NewRouter constructs the complete Outpost HTTP surface: health probes,
// versioned /api/v1 Huma routes, RFC 9457 error handling, and embedded SPA.
func NewRouter(deps Dependencies) (*Router, error) {
	configureHumaErrors()

	if deps.Config == nil {
		defaultCfg, err := config.Resolve(config.Input{})
		if err != nil {
			return nil, err
		}
		deps.Config = func() *config.Config { return defaultCfg }
	}
	if deps.Clock == nil {
		deps.Clock = clock.RealClock{}
	}
	if deps.StaticFS == nil {
		deps.StaticFS = web.DistFS()
	}

	root := chi.NewRouter()
	root.Use(logging.RequestIDMiddleware(deps.Logger, func() time.Time { return deps.Clock.Now() }))
	root.Use(TrustedProxyMiddleware(func() []netip.Prefix {
		if cfg := deps.Config(); cfg != nil {
			return cfg.TrustedProxyPrefixes()
		}
		return nil
	}))
	root.Use(recoverMiddleware(deps.Logger))

	// Unauthenticated health probes with minimal JSON and zero internal details.
	root.Get("/healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, healthPayload{Status: "ok"})
	})
	root.Get("/readyz", func(w http.ResponseWriter, r *http.Request) {
		if deps.IsReady != nil && deps.IsReady(r.Context()) {
			writeJSON(w, http.StatusOK, healthPayload{Status: "ok"})
			return
		}
		writeJSON(w, http.StatusServiceUnavailable, healthPayload{Status: "not_ready"})
	})

	humaCfg := huma.DefaultConfig("Outpost API", version.ServerVersion)
	humaCfg.OpenAPI.OpenAPI = "3.1.0"
	humaCfg.OpenAPI.Info.Description = "Outpost personal workspace and productivity suite HTTP API."

	cfg := deps.Config()
	if cfg != nil && cfg.DocsEnabled() {
		humaCfg.OpenAPIPath = "/api/v1/openapi"
		humaCfg.DocsPath = "/api/v1/docs"
		humaCfg.SchemasPath = "/api/v1/schemas"
	} else {
		// Disabled by default in production; spec remains available via `outpost openapi dump`.
		humaCfg.OpenAPIPath = ""
		humaCfg.DocsPath = ""
		humaCfg.SchemasPath = ""
	}

	api := humachi.New(root, humaCfg)

	huma.Register(api, huma.Operation{
		OperationID: "getMeta",
		Method:      http.MethodGet,
		Path:        "/api/v1/meta",
		Summary:     "Discover Instance metadata and capabilities",
		Description: "Returns unauthenticated Instance version, display name, login modes, OAuth 2.0 PKCE endpoints, and insecure HTTP warning state.",
		Tags:        []string{"Discovery"},
	}, func(ctx context.Context, _ *struct{}) (*metaOutput, error) {
		cur := deps.Config()
		baseURL := ""
		if cur != nil {
			baseURL = cur.PublicURL
		}
		initialized := false
		if deps.IsInitialized != nil {
			initialized = deps.IsInitialized(ctx)
		}
		instanceName := "Outpost"
		insecureWarn := false
		if cur != nil {
			instanceName = cur.InstanceName
			insecureWarn = cur.IsNonLoopbackHTTP()
		}
		return &metaOutput{
			Body: MetaResponseBody{
				InstanceName:        instanceName,
				ServerVersion:       version.ServerVersion,
				APIVersion:          version.APIVersion,
				MinClientAPIVersion: version.MinClientAPIVersion,
				Initialized:         initialized,
				LoginModes:          []string{"built_in"},
				OAuth: OAuthMeta{
					AuthorizationEndpoint: baseURL + "/api/v1/oauth/authorize",
					TokenEndpoint:         baseURL + "/api/v1/oauth/token",
					RevocationEndpoint:    baseURL + "/api/v1/oauth/revoke",
				},
				InsecureHTTPWarning: insecureWarn,
			},
		}, nil
	})

	// Return RFC 9457 Problem Details for wrong HTTP methods on /api/* routes.
	root.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
			WriteProblem(w, r, NewProblem(http.StatusMethodNotAllowed, "method_not_allowed", "HTTP method not allowed for this endpoint"))
			return
		}
		http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
	})

	// Embedded SPA fallback for all non-API, non-DAV routes.
	// SPAHandler also guarantees unmatched /api/* paths return RFC 9457 404 JSON.
	spa := SPAHandler(deps.StaticFS)
	root.NotFound(spa.ServeHTTP)
	root.Get("/", spa.ServeHTTP)
	root.Head("/", spa.ServeHTTP)

	return &Router{
		Handler: root,
		API:     api,
	}, nil
}

// DumpOpenAPIJSON constructs the Huma API without requiring a database and
// returns the formatted OpenAPI 3.1 JSON document.
func DumpOpenAPIJSON() ([]byte, error) {
	r, err := NewRouter(Dependencies{})
	if err != nil {
		return nil, err
	}
	return json.MarshalIndent(r.API.OpenAPI(), "", "  ")
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func recoverMiddleware(logger *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if rec := recover(); rec != nil {
					if logger != nil {
						logging.FromContext(r.Context(), logger).Error("http handler panic recovered", "panic", rec)
					}
					WriteProblem(w, r, NewProblem(http.StatusInternalServerError, "internal_error", "an internal error occurred"))
				}
			}()
			next.ServeHTTP(w, r)
		})
	}
}
