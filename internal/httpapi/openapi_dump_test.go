package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestDumpOpenAPIJSONDescribesNoteTagPath(t *testing.T) {
	raw, err := DumpOpenAPIJSON()
	if err != nil {
		t.Fatalf("DumpOpenAPIJSON: %v", err)
	}
	var spec struct {
		Components struct {
			Schemas map[string]struct {
				Properties map[string]struct {
					Description string `json:"description"`
				} `json:"properties"`
			} `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("decode OpenAPI: %v", err)
	}
	got := spec.Components.Schemas["NoteTag"].Properties["path"].Description
	const want = "Normalized tag path without a leading hash."
	if got != want {
		t.Fatalf("NoteTag.path description = %q, want %q", got, want)
	}
}

func TestNewRouterReleasesOpenAPIPathsWhenDocsDisabled(t *testing.T) {
	t.Parallel()

	prodCfg := &config.Config{DevMode: false, PublicURL: "https://outpost.example"}
	prodRouter, err := NewRouter(Dependencies{Config: func() *config.Config { return prodCfg }})
	if err != nil {
		t.Fatalf("NewRouter(prod): %v", err)
	}
	if len(prodRouter.API.OpenAPI().Paths) != 0 {
		t.Fatalf("expected OpenAPI paths to be cleared when docs are disabled, got %d paths", len(prodRouter.API.OpenAPI().Paths))
	}
	if prodRouter.API.OpenAPI().Components == nil || len(prodRouter.API.OpenAPI().Components.Schemas.Map()) == 0 {
		t.Fatal("expected Components.Schemas to remain populated for request validation")
	}

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/meta", nil)
	prodRouter.Handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/meta = %d, want 200", rec.Code)
	}

	devCfg := &config.Config{DevMode: true, PublicURL: "http://127.0.0.1:8080"}
	devRouter, err := NewRouter(Dependencies{Config: func() *config.Config { return devCfg }})
	if err != nil {
		t.Fatalf("NewRouter(dev): %v", err)
	}
	if len(devRouter.API.OpenAPI().Paths) == 0 {
		t.Fatal("expected OpenAPI paths to remain populated when docs are enabled")
	}
}
