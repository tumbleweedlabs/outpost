package app_test

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// adminAccessRoute identifies an Admin HTTP route checked by
// TestOpenAPIAdminAccess.
type adminAccessRoute struct {
	method string
	path   string
}

type adminAccessSpec struct {
	route            adminAccessRoute
	hasRequestBody   bool
	pathParamSamples map[string]string
}

// adminRouteRegistry holds Admin routes that are not automatically discovered
// from api/openapi.json (for example, raw streaming endpoints such as the Admin
// event stream, or Admin-only endpoints outside /api/v1/admin and the
// Administration tag).
type adminRouteRegistry map[adminAccessRoute]struct{}

var extraAdminAccessRoutes = adminRouteRegistry{}

// registerAdminAccessRoutes adds non-OpenAPI (or non-/api/v1/admin) Admin
// routes to TestOpenAPIAdminAccess. Call this from init() in the feature's own
// *_test.go file, for example:
//
//	func init() {
//		registerAdminAccessRoutes(adminAccessRoute{
//			method: http.MethodGet,
//			path:   "/api/v1/admin/events",
//		})
//	}
//
// Duplicate or empty registrations panic.
func registerAdminAccessRoutes(routes ...adminAccessRoute) {
	extraAdminAccessRoutes.register(routes...)
}

func (r adminRouteRegistry) register(routes ...adminAccessRoute) {
	for _, route := range routes {
		route.method = strings.ToUpper(strings.TrimSpace(route.method))
		route.path = strings.TrimSpace(route.path)
		if route.method == "" || route.path == "" {
			panic(fmt.Sprintf("invalid extra admin access route: %q %q", route.method, route.path))
		}
		if _, exists := r[route]; exists {
			panic(fmt.Sprintf("duplicate extra admin access route for %s %s", route.method, route.path))
		}
		r[route] = struct{}{}
	}
}

// Cover the existing Admin-only OIDC Master Key download step-up route, which
// lives under /api/v1/auth/ and is tagged Auth, and exercise the
// registerAdminAccessRoutes hook end-to-end.
func init() {
	registerAdminAccessRoutes(adminAccessRoute{
		method: http.MethodPost,
		path:   "/api/v1/auth/oidc/step-up/master-key-download",
	})
}

var pathPlaceholderPattern = regexp.MustCompile(`\{([^/}]+)\}`)

func isAdminOpenAPIPath(path string) bool {
	return path == "/api/v1/admin" || strings.HasPrefix(path, "/api/v1/admin/")
}

func parseAdminOpenAPIOperations(t *testing.T, raw []byte) []adminAccessSpec {
	t.Helper()
	type securityRequirements []map[string][]string
	type parameter struct {
		Name   string `json:"name"`
		In     string `json:"in"`
		Schema struct {
			Enum []any `json:"enum"`
		} `json:"schema"`
	}
	type operation struct {
		Tags        []string             `json:"tags"`
		Security    securityRequirements `json:"security"`
		Parameters  []parameter          `json:"parameters"`
		RequestBody struct {
			Content map[string]json.RawMessage `json:"content"`
		} `json:"requestBody"`
	}
	var spec struct {
		Security securityRequirements                  `json:"security"`
		Paths    map[string]map[string]json.RawMessage `json:"paths"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("decode OpenAPI contract: %v", err)
	}

	methods := []string{"get", "put", "post", "delete", "options", "head", "patch", "trace"}
	var result []adminAccessSpec
	for path, item := range spec.Paths {
		for _, method := range methods {
			data, ok := item[method]
			if !ok {
				continue
			}
			op := decodeIsolation[operation](t, data)
			if !isAdminOpenAPIPath(path) && !slices.Contains(op.Tags, "Administration") {
				continue
			}
			security := op.Security
			if security == nil {
				security = spec.Security
			}
			hasSecurity := false
			for _, scheme := range security {
				if len(scheme) > 0 {
					hasSecurity = true
					break
				}
			}
			if !hasSecurity {
				t.Errorf("%s %s is an Admin operation without an OpenAPI security declaration", strings.ToUpper(method), path)
			}
			samples := make(map[string]string)
			for _, param := range op.Parameters {
				if param.In == "path" && len(param.Schema.Enum) > 0 {
					samples[param.Name] = fmt.Sprint(param.Schema.Enum[0])
				}
			}
			result = append(result, adminAccessSpec{
				route: adminAccessRoute{
					method: strings.ToUpper(method),
					path:   path,
				},
				hasRequestBody:   len(op.RequestBody.Content) > 0,
				pathParamSamples: samples,
			})
		}
	}
	sortAdminAccessSpecs(result)
	return result
}

func mergeAdminAccessSpecs(discovered []adminAccessSpec, extra adminRouteRegistry) []adminAccessSpec {
	seen := make(map[adminAccessRoute]bool, len(discovered)+len(extra))
	merged := make([]adminAccessSpec, 0, len(discovered)+len(extra))
	for _, spec := range discovered {
		if seen[spec.route] {
			continue
		}
		seen[spec.route] = true
		merged = append(merged, spec)
	}
	for route := range extra {
		if seen[route] {
			continue
		}
		seen[route] = true
		merged = append(merged, adminAccessSpec{route: route})
	}
	sortAdminAccessSpecs(merged)
	return merged
}

func sortAdminAccessSpecs(specs []adminAccessSpec) {
	slices.SortFunc(specs, func(a, b adminAccessSpec) int {
		if c := cmp.Compare(a.route.path, b.route.path); c != 0 {
			return c
		}
		return cmp.Compare(a.route.method, b.route.method)
	})
}

func resolveAdminTestPath(t *testing.T, template string, samples map[string]string) string {
	t.Helper()
	resolved := pathPlaceholderPattern.ReplaceAllStringFunc(template, func(match string) string {
		name := match[1 : len(match)-1]
		if sample, ok := samples[name]; ok && sample != "" {
			return sample
		}
		return "placeholder-id"
	})
	if strings.ContainsAny(resolved, "{}") {
		t.Fatalf("unresolved path placeholder in %q -> %q", template, resolved)
	}
	return resolved
}

func TestOpenAPIAdminAccess(t *testing.T) {
	t.Parallel()
	// make check-openapi keeps this committed contract equal to what the
	// binary serves, so the test reads it directly without building the binary.
	raw, err := os.ReadFile("../../api/openapi.json")
	if err != nil {
		t.Fatalf("read OpenAPI contract: %v", err)
	}
	discovered := parseAdminOpenAPIOperations(t, raw)
	if len(discovered) == 0 {
		t.Fatal("expected at least one Admin operation in api/openapi.json")
	}
	specs := mergeAdminAccessSpecs(discovered, extraAdminAccessRoutes)
	t.Logf("admin access suite: %d OpenAPI operations, %d extra routes, %d total", len(discovered), len(extraAdminAccessRoutes), len(specs))

	f := newIsolationFixture(t, testutil.WithProviderNetwork(outbound.Network{
		LookupIP: func(context.Context, string, string) ([]netip.Addr, error) { return nil, nil },
	}))

	headers := sameOriginHeaders(f.ti)
	for _, spec := range specs {
		t.Run(spec.route.method+" "+spec.route.path, func(t *testing.T) {
			path := resolveAdminTestPath(t, spec.route.path, spec.pathParamSamples)
			var payload any
			if spec.hasRequestBody {
				payload = map[string]any{}
			}
			check := func(cookie *http.Cookie, wantStatus int, wantCode string) {
				t.Helper()
				resp, body := doJSONReq(t, f.ti, spec.route.method, path, payload, cookie, headers)
				if spec.route.method == http.MethodHead {
					if len(body) != 0 {
						t.Fatalf("HEAD returned a body: %q", body)
					}
					wantCode = ""
				}
				assertAccountStatus(t, resp, body, wantStatus, wantCode)
			}
			check(nil, http.StatusUnauthorized, "unauthenticated")
			check(f.bobCookie, http.StatusForbidden, "admin_required")
		})
	}
}

func TestAdminOpenAPIOperationDiscovery(t *testing.T) {
	t.Parallel()
	raw := []byte(`{
		"paths": {
			"/api/v1/admin/system": {
				"get": {
					"tags": ["System"],
					"security": [{"sessionCookie": []}]
				}
			},
			"/api/v1/admin/jobs/{id}/retry": {
				"post": {
					"tags": ["Administration"],
					"security": [{"sessionCookie": []}],
					"requestBody": {"content": {"application/json": {}}}
				}
			},
			"/api/v1/admin/audit/export/{format}": {
				"get": {
					"tags": ["Administration"],
					"security": [{"sessionCookie": []}],
					"parameters": [{"name": "format", "in": "path", "schema": {"enum": ["csv", "json"]}}]
				}
			},
			"/api/v1/custom/admin-action": {
				"delete": {
					"tags": ["Administration"],
					"security": [{"sessionCookie": []}]
				}
			},
			"/api/v1/me": {
				"get": {
					"tags": ["Me"],
					"security": [{"sessionCookie": []}]
				}
			}
		}
	}`)
	got := parseAdminOpenAPIOperations(t, raw)
	wantRoutes := []adminAccessRoute{
		{http.MethodGet, "/api/v1/admin/audit/export/{format}"},
		{http.MethodPost, "/api/v1/admin/jobs/{id}/retry"},
		{http.MethodGet, "/api/v1/admin/system"},
		{http.MethodDelete, "/api/v1/custom/admin-action"},
	}
	if len(got) != len(wantRoutes) {
		t.Fatalf("discovered %d operations (%+v), want %d", len(got), got, len(wantRoutes))
	}
	for i, want := range wantRoutes {
		if got[i].route != want {
			t.Fatalf("spec[%d] = %+v, want %+v", i, got[i].route, want)
		}
	}
	if got[0].pathParamSamples["format"] != "csv" {
		t.Fatalf("expected enum sample csv for {format}, got %+v", got[0].pathParamSamples)
	}
	if p := resolveAdminTestPath(t, got[0].route.path, got[0].pathParamSamples); p != "/api/v1/admin/audit/export/csv" {
		t.Fatalf("resolved enum path = %q", p)
	}
	if p := resolveAdminTestPath(t, got[1].route.path, got[1].pathParamSamples); p != "/api/v1/admin/jobs/placeholder-id/retry" {
		t.Fatalf("resolved id path = %q", p)
	}
	if !got[1].hasRequestBody || got[2].hasRequestBody {
		t.Fatalf("unexpected request body flags: retry=%v system=%v", got[1].hasRequestBody, got[2].hasRequestBody)
	}
}

func TestAdminExtraRouteRegistry(t *testing.T) {
	t.Parallel()
	reg := adminRouteRegistry{}
	stream := adminAccessRoute{method: "get", path: "/api/v1/admin/events"}
	reg.register(stream)

	discovered := []adminAccessSpec{
		{route: adminAccessRoute{method: http.MethodGet, path: "/api/v1/admin/users"}},
		{route: adminAccessRoute{method: http.MethodGet, path: "/api/v1/admin/events"}},
	}
	merged := mergeAdminAccessSpecs(discovered, reg)
	if len(merged) != 2 {
		t.Fatalf("expected deduplicated merge of length 2, got %+v", merged)
	}

	assertPanics := func(name string, fn func()) {
		t.Helper()
		defer func() {
			if recover() == nil {
				t.Fatalf("%s: expected panic", name)
			}
		}()
		fn()
	}
	assertPanics("duplicate route", func() {
		reg.register(adminAccessRoute{method: http.MethodGet, path: "/api/v1/admin/events"})
	})
	assertPanics("empty path", func() {
		reg.register(adminAccessRoute{method: http.MethodGet, path: ""})
	})
	assertPanics("empty method", func() {
		reg.register(adminAccessRoute{method: "", path: "/api/v1/admin/other"})
	})
}
