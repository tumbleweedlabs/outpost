package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

func TestGetMetaIsInitializedErrorFailsClosedWith503(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		err  error
	}{
		{name: "context canceled", err: context.Canceled},
		{name: "closed db connection", err: sql.ErrConnDone},
		{name: "sqlite busy", err: errors.New("database is locked (SQLITE_BUSY)")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			cfg := &config.Config{InstanceName: "Prod Outpost", PublicURL: "https://outpost.example"}
			router, err := NewRouter(Dependencies{
				Config: func() *config.Config { return cfg },
				IsInitialized: func(context.Context) (bool, error) {
					return false, tc.err
				},
			})
			if err != nil {
				t.Fatalf("NewRouter: %v", err)
			}

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/api/v1/meta", nil)
			router.Handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("GET /api/v1/meta status = %d, want 503; body=%s", rec.Code, rec.Body.String())
			}
			if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/problem+json") {
				t.Fatalf("Content-Type = %q, want application/problem+json", ct)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			var problem struct {
				Status int    `json:"status"`
				Code   string `json:"code"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
				t.Fatalf("decode problem: %v (body=%s)", err, rec.Body.String())
			}
			if problem.Status != http.StatusServiceUnavailable || problem.Code != "service_unavailable" {
				t.Fatalf("problem = %+v, want status=503 code=service_unavailable", problem)
			}
		})
	}
}

func TestGetMetaIsInitializedTrueAndFalse(t *testing.T) {
	t.Parallel()

	for _, wantInit := range []bool{false, true} {
		name := "uninitialized"
		if wantInit {
			name = "initialized"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			cfg := &config.Config{InstanceName: "Prod Outpost", PublicURL: "https://outpost.example"}
			router, err := NewRouter(Dependencies{
				Config: func() *config.Config { return cfg },
				IsInitialized: func(context.Context) (bool, error) {
					return wantInit, nil
				},
			})
			if err != nil {
				t.Fatalf("NewRouter: %v", err)
			}

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/api/v1/meta", nil)
			router.Handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("GET /api/v1/meta status = %d, want 200; body=%s", rec.Code, rec.Body.String())
			}
			var meta MetaResponseBody
			if err := json.Unmarshal(rec.Body.Bytes(), &meta); err != nil {
				t.Fatalf("decode meta: %v", err)
			}
			if meta.Initialized != wantInit {
				t.Fatalf("meta.Initialized = %v, want %v", meta.Initialized, wantInit)
			}
		})
	}
}

// Mobile clients gate Wave 3 features on these names, and both discovery
// endpoints return this list, so it must stay sorted and free of duplicates.
func TestInstanceCapabilitiesSortedUniqueAndAdvertiseWave3(t *testing.T) {
	t.Parallel()
	caps := instanceCapabilities()
	if !slices.IsSorted(caps) {
		t.Fatalf("instanceCapabilities() = %v, want sorted", caps)
	}
	if compact := slices.Compact(slices.Clone(caps)); len(compact) != len(caps) {
		t.Fatalf("instanceCapabilities() = %v, has duplicates", caps)
	}
	for _, want := range []string{"address_book_trash", "calendar_guest_status", "calendar_location_suggestions", "calendar_occurrence_batch", "calendar_response_idempotency", "calendar_rsvp_v2", "calendar_trash", "drive_content_sha256", "drive_device_attribution", "drive_folder_summary", "drive_mutation_preconditions", "drive_oauth", "drive_recursive_list", "drive_write_etag", "external_lookups_preference", "mail_html_inline_cid", "mail_view_summaries", "mobile_push", "notes_batch_content", "notes_recent_view", "pop3_trash_usage", "scratchpad_append", "task_waiting_on_email"} {
		if !slices.Contains(caps, want) {
			t.Fatalf("instanceCapabilities() = %v, missing %q", caps, want)
		}
	}
	if version.MobileProtocolRevision != 1 {
		t.Fatalf("MobileProtocolRevision = %d, want 1", version.MobileProtocolRevision)
	}
	if version.DriveProtocolRevision != 1 {
		t.Fatalf("DriveProtocolRevision = %d, want 1", version.DriveProtocolRevision)
	}
}
