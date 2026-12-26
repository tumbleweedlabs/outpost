package app_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	adminLocationLookupPath          = "/api/v1/admin/settings/location-lookup"
	adminLocationLookupTestPath      = "/api/v1/admin/settings/location-lookup/test"
	calendarLocationSuggestionsRoute = "/api/v1/calendar/locations/suggestions"
	calendarLocationRetrieveRoute    = "/api/v1/calendar/locations/retrieve"
)

func init() {
	registerAdminContentCheck("admin_location_lookup_settings", func(t *testing.T, f adminContentFixture) []byte {
		getBody := f.getAdmin(t, adminLocationLookupPath)
		var view settings.LocationLookupSettingsView
		if err := json.Unmarshal(getBody, &view); err != nil {
			t.Fatalf("decode GET %s: %v", adminLocationLookupPath, err)
		}
		if view.Enabled || view.Provider != config.LocationLookupProviderPhotonPublic || view.APIKeySet {
			t.Fatalf("unexpected default location lookup settings: %+v", view)
		}

		t.Cleanup(func() {
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
				"enabled":         false,
				"provider":        "photon_public",
				"self_hosted_url": "",
				"clear_api_key":   true,
			}, f.adminCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusOK, "")
		})

		patchResp, patchBody := doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
			"enabled":  true,
			"provider": "photon_public",
		}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, patchResp, patchBody, http.StatusOK, "")

		out := make([]byte, 0, len(getBody)+1+len(patchBody))
		out = append(out, getBody...)
		out = append(out, '\n')
		out = append(out, patchBody...)
		return out
	})
}

func newLocationCertTLSServer(t *testing.T, dnsNames []string, handler http.Handler) (*httptest.Server, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: dnsNames[0]},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		DNSNames:              dnsNames,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("create cert: %v", err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("parse cert: %v", err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)

	srv := httptest.NewUnstartedServer(handler)
	srv.TLS = &tls.Config{
		Certificates: []tls.Certificate{{
			Certificate: [][]byte{der},
			PrivateKey:  key,
		}},
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv, pool
}

func newCountingPhotonStub(t *testing.T, handler http.Handler) (*httptest.Server, *atomic.Int32, outbound.Network) {
	t.Helper()
	var dials atomic.Int32
	if handler == nil {
		handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"name":"Tamarind Tree","housenumber":"1036","street":"S Jackson St","city":"Seattle","state":"WA","postcode":"98104"}}]}`))
		})
	}
	srv, roots := newLocationCertTLSServer(t, []string{"photon.komoot.io"}, handler)
	netHook := outbound.Network{
		RootCAs: roots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if host == "photon.komoot.io." {
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			}
			return nil, errors.New("unexpected host: " + host)
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			dials.Add(1)
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}
	return srv, &dials, netHook
}

func TestCalendarOutsideLocationLookupGatingHTTP(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name              string
		extraOpts         []testutil.Option
		setup             func(t *testing.T, f isolationFixture)
		expectPatchLocked bool
	}{
		{
			name: "admin_off_user_on_default",
		},
		{
			name: "admin_on_user_external_lookups_off",
			setup: func(t *testing.T, f isolationFixture) {
				stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
				resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
					"enabled":  true,
					"provider": "photon_public",
				}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusOK, "")

				resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
					"external_lookups_enabled": false,
				}, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusOK, "")
			},
		},
		{
			name: "admin_top_level_external_lookups_off",
			setup: func(t *testing.T, f isolationFixture) {
				stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
				resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
					"enabled":  true,
					"provider": "photon_public",
				}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusOK, "")

				resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
					"external_lookups_enabled": false,
				}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusOK, "")
			},
		},
		{
			name: "admin_one_click_disable",
			setup: func(t *testing.T, f isolationFixture) {
				stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
				resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
					"enabled":  true,
					"provider": "photon_public",
				}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusOK, "")

				resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
					"disable_optional_external_calls": true,
				}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusOK, "")
			},
		},
		{
			name: "env_config_lock_false",
			extraOpts: []testutil.Option{
				testutil.WithEnv(map[string]string{
					"OUTPOST_LOCATION_LOOKUP_ENABLED": "false",
				}),
			},
			expectPatchLocked: true,
		},
		{
			name: "toml_config_lock_false",
			extraOpts: []testutil.Option{
				testutil.WithTOMLBytes([]byte("[location_lookup]\nenabled = false\n")),
			},
			expectPatchLocked: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, dials, netHook := newCountingPhotonStub(t, nil)
			opts := append([]testutil.Option{testutil.WithProviderNetwork(netHook)}, tc.extraOpts...)
			f := newIsolationFixture(t, opts...)

			// Seed one local Calendar event so local suggestions still return cleanly.
			cal := createCalendarHTTP(t, f)
			_ = createCalendarEventHTTP(t, f, map[string]any{
				"calendar_id": cal.ID,
				"summary":     "Lunch",
				"location":    "Tamarind Cafe Local",
				"start":       "2027-04-01T12:00:00",
				"end":         "2027-04-01T13:00:00",
			}, "")

			if tc.setup != nil {
				tc.setup(t, f)
			}

			if tc.expectPatchLocked {
				stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
				resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
					"enabled": true,
				}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusConflict, "managed_by_config")
			}

			// GET suggestions returns local hits only, outside_enabled=false, no attribution, ZERO dials.
			resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarLocationSuggestionsRoute+"?q="+url.QueryEscape("Tamarind"), nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			got := decodeIsolation[httpapi.CalendarLocationSuggestionsResponse](t, body)
			if got.OutsideEnabled || got.ProviderAttribution != nil {
				t.Fatalf("gated suggestions = (outside=%v attr=%+v), want (false, nil)", got.OutsideEnabled, got.ProviderAttribution)
			}
			if len(got.Items) != 1 || got.Items[0].Source != "past_event" || got.Items[0].Value != "Tamarind Cafe Local" {
				t.Fatalf("gated items = %+v, want only local past_event", got.Items)
			}

			// POST retrieve is refused with 403 outside_location_lookup_disabled and ZERO dials.
			resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarLocationRetrieveRoute, map[string]any{
				"provider":      "google_places",
				"place_id":      "ChIJ123",
				"session_token": "tok-1",
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusForbidden, "outside_location_lookup_disabled")

			if dials.Load() != 0 {
				t.Fatalf("case %q made %d outbound dials, want 0", tc.name, dials.Load())
			}
		})
	}
}

func TestCalendarOutsideLocationPhotonPublicAndSelfHostedHTTP(t *testing.T) {
	t.Parallel()

	var (
		mu          sync.Mutex
		publicMode  = "ok"
		publicQuery string
		publicParam []string
		publicHits  atomic.Int32
	)
	publicHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		publicHits.Add(1)
		mu.Lock()
		mode := publicMode
		publicQuery = r.URL.Query().Get("q")
		publicParam = publicParam[:0]
		for k := range r.URL.Query() {
			publicParam = append(publicParam, k)
		}
		mu.Unlock()

		if mode == "redirect" {
			http.Redirect(w, r, "https://evil.example.com/leak", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type": "FeatureCollection",
			"features": []map[string]any{
				{
					"type": "Feature",
					"properties": map[string]any{
						"name":        "Tamarind Tree",
						"housenumber": "1036",
						"street":      "S Jackson St",
						"city":        "Seattle",
						"state":       "WA",
						"postcode":    "98104",
					},
				},
				{
					// Duplicate of Alice's local past event (different casing) -> must deduplicate.
					"type": "Feature",
					"properties": map[string]any{
						"name": "tamarind local",
					},
				},
			},
		})
	})

	selfHostedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type": "FeatureCollection",
			"features": []map[string]any{
				{
					"type": "Feature",
					"properties": map[string]any{
						"name":        "Victrola Coffee",
						"housenumber": "411",
						"street":      "15th Ave E",
						"city":        "Seattle",
						"state":       "WA",
					},
				},
			},
		})
	}))
	t.Cleanup(selfHostedSrv.Close)

	publicTLSSrv, roots := newLocationCertTLSServer(t, []string{"photon.komoot.io"}, publicHandler)
	netHook := outbound.Network{
		RootCAs: roots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "photon.komoot.io.":
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			case "photon":
				return []netip.Addr{netip.MustParseAddr("172.18.0.22")}, nil
			default:
				return nil, errors.New("unexpected host: " + host)
			}
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, _, _ := net.SplitHostPort(address)
			if host == "93.184.216.34" {
				return (&net.Dialer{}).DialContext(ctx, network, publicTLSSrv.Listener.Addr().String())
			}
			return (&net.Dialer{}).DialContext(ctx, network, selfHostedSrv.Listener.Addr().String())
		},
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(netHook))
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)

	// Seed a local past Calendar event for Alice.
	cal := createCalendarHTTP(t, f)
	_ = createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Lunch",
		"location":    "Tamarind Local",
		"start":       "2027-04-01T12:00:00",
		"end":         "2027-04-01T13:00:00",
	}, "")

	// 1. Admin enables photon_public and runs "Test lookup" probe.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminLocationLookupTestPath, map[string]any{
		"provider": "photon_public",
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	probeRes := decodeIsolation[settings.LocationLookupTestResult](t, body)
	if !probeRes.OK || probeRes.Provider != config.LocationLookupProviderPhotonPublic ||
		probeRes.ResultCount != 2 || probeRes.SampleLocation != "Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104" {
		t.Fatalf("photon_public probe = %+v", probeRes)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"enabled":  true,
		"provider": "photon_public",
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 2. Alice queries suggestions: local hit comes FIRST, outside hit appended, duplicate suppressed, attribution set.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarLocationSuggestionsRoute+"?q="+url.QueryEscape("Tamarind secret-q-9988"), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	sugg := decodeIsolation[httpapi.CalendarLocationSuggestionsResponse](t, body)
	if !sugg.OutsideEnabled || sugg.ProviderAttribution == nil ||
		sugg.ProviderAttribution.Provider != "photon_public" ||
		sugg.ProviderAttribution.Label != "Suggestions from Photon" {
		t.Fatalf("suggestions metadata = (outside=%v attr=%+v)", sugg.OutsideEnabled, sugg.ProviderAttribution)
	}
	if len(sugg.Items) != 2 || sugg.Items[0].Source != "outside" ||
		sugg.Items[0].Value != "Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104" ||
		sugg.Items[0].Label != "Tamarind Tree" {
		t.Fatalf("outside-only match items = %+v", sugg.Items)
	}

	// Query matching BOTH local past event and outside results: local appears first and duplicate is omitted.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarLocationSuggestionsRoute+"?q=Tamarind", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	sugg = decodeIsolation[httpapi.CalendarLocationSuggestionsResponse](t, body)
	if len(sugg.Items) != 2 ||
		sugg.Items[0].Source != "past_event" || sugg.Items[0].Value != "Tamarind Local" ||
		sugg.Items[1].Source != "outside" || sugg.Items[1].Value != "Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104" {
		t.Fatalf("merged local+outside items = %+v", sugg.Items)
	}

	mu.Lock()
	gotQuery := publicQuery
	gotParams := append([]string(nil), publicParam...)
	mu.Unlock()
	if gotQuery != "Tamarind" {
		t.Fatalf("sent q = %q, want Tamarind", gotQuery)
	}
	for _, k := range gotParams {
		if k != "q" && k != "limit" {
			t.Fatalf("unexpected query param %q sent to Photon", k)
		}
	}

	// Retrieve contract checks: single-step Photon returns 422 location_retrieve_not_supported;
	// mismatched provider returns 422 location_provider_mismatch.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarLocationRetrieveRoute, map[string]any{
		"provider": "photon_public",
		"place_id": "abc",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "location_retrieve_not_supported")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarLocationRetrieveRoute, map[string]any{
		"provider": "google_places",
		"place_id": "abc",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "location_provider_mismatch")

	// 3. Redirect from Photon Public is blocked and degrades cleanly to local hits; query never logged.
	mu.Lock()
	publicMode = "redirect"
	mu.Unlock()
	f.ti.Clock.Advance(5 * time.Second)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarLocationSuggestionsRoute+"?q="+url.QueryEscape("Tamarind secret-q-redirect-7766"), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(f.ti.Logs.String(), "secret-q-redirect-7766") || strings.Contains(f.ti.Logs.String(), "secret-q-9988") {
		t.Fatalf("typed location query text leaked into server logs!")
	}

	// 4. Rate limiting on photon_public enforces exact burst (3 per workspace) and reports outside_rate_limited without time.Sleep.
	mu.Lock()
	publicMode = "ok"
	mu.Unlock()
	f.ti.Clock.Advance(10 * time.Second)
	beforeBurst := publicHits.Load()
	var rateLimitedResponses int
	for i := 0; i < 6; i++ {
		r, b := doJSONReq(t, f.ti, http.MethodGet, calendarLocationSuggestionsRoute+"?q=Tamarind", nil, f.aliceCookie, nil)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		res := decodeIsolation[httpapi.CalendarLocationSuggestionsResponse](t, b)
		if res.OutsideRateLimited {
			rateLimitedResponses++
		}
	}
	if got := publicHits.Load() - beforeBurst; got != 3 || rateLimitedResponses != 3 {
		t.Fatalf("photon_public 6-call burst upstream hits=%d rateLimitedResponses=%d, want (3, 3)", got, rateLimitedResponses)
	}

	// 4b. Outside suggestions are NOT starved when 12+ local past events match limit=10.
	for i := 0; i < 12; i++ {
		_ = createCalendarEventHTTP(t, f, map[string]any{
			"calendar_id": cal.ID,
			"summary":     "Venue " + string(rune('A'+i)),
			"location":    "Tamarind Venue " + string(rune('A'+i)),
			"start":       "2027-04-02T12:00:00",
			"end":         "2027-04-02T13:00:00",
		}, "")
	}
	f.ti.Clock.Advance(10 * time.Second)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarLocationSuggestionsRoute+"?q=Tamarind&limit=10", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	unstarved := decodeIsolation[httpapi.CalendarLocationSuggestionsResponse](t, body)
	if len(unstarved.Items) != 10 {
		t.Fatalf("unstarved items len = %d, want 10", len(unstarved.Items))
	}
	if unstarved.Items[0].Source != "past_event" || unstarved.Items[len(unstarved.Items)-1].Source != "outside" {
		t.Fatalf("expected local hits first and outside hit appended even with 12+ local matches: %+v", unstarved.Items)
	}

	// 5. photon_self_hosted Option B: unapproved Docker origin fails probe with private_origin_blocked,
	// then approving http://photon:2322 makes both probe and /suggestions succeed.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminLocationLookupTestPath, map[string]any{
		"provider":        "photon_self_hosted",
		"self_hosted_url": "http://photon:2322",
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	blockedProbe := decodeIsolation[settings.LocationLookupTestResult](t, body)
	if blockedProbe.OK || !blockedProbe.PrivateOriginBlocked || blockedProbe.PrivateOrigin != "http://photon:2322" || blockedProbe.ErrorCode != "private_origin_blocked" {
		t.Fatalf("unapproved Docker probe = %+v", blockedProbe)
	}

	putAdminSyncPrivateOrigins(t, f, []string{"http://photon:2322"})

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminLocationLookupTestPath, map[string]any{
		"provider":        "photon_self_hosted",
		"self_hosted_url": "http://photon:2322",
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	okProbe := decodeIsolation[settings.LocationLookupTestResult](t, body)
	if !okProbe.OK || okProbe.SampleLocation != "Victrola Coffee, 411 15th Ave E, Seattle, WA" {
		t.Fatalf("approved Docker probe = %+v", okProbe)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"enabled":         true,
		"provider":        "photon_self_hosted",
		"self_hosted_url": "http://photon:2322",
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarLocationSuggestionsRoute+"?q=Victrola", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	selfSugg := decodeIsolation[httpapi.CalendarLocationSuggestionsResponse](t, body)
	if !selfSugg.OutsideEnabled || selfSugg.ProviderAttribution == nil ||
		selfSugg.ProviderAttribution.Provider != "photon_self_hosted" ||
		selfSugg.ProviderAttribution.Label != "Suggestions from Photon" ||
		len(selfSugg.Items) != 1 || selfSugg.Items[0].Value != "Victrola Coffee, 411 15th Ave E, Seattle, WA" {
		t.Fatalf("self-hosted Photon suggestions = %+v", selfSugg)
	}
}

func TestAdminLocationLookupSettingsSecurityAndAuditHTTP(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Non-admin rejected with 403 admin_required.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminLocationLookupPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "admin_required")

	// Expired step-up rejected with 403 step_up_required on PATCH and POST /test.
	f.ti.Clock.Advance(auth.StepUpWindow + time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"enabled": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminLocationLookupTestPath, map[string]any{
		"provider": "photon_public",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)

	// Encrypted write-only api_key round-trip for google_places under Instance DEK.
	const secretKey = "AIza-super-secret-places-key-9911"
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"enabled":  true,
		"provider": "google_places",
		"api_key":  secretKey,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), secretKey) {
		t.Fatal("PATCH response echoed plaintext api_key")
	}
	view := decodeIsolation[settings.LocationLookupSettingsView](t, body)
	if !view.Enabled || view.Provider != config.LocationLookupProviderGooglePlaces || !view.APIKeySet {
		t.Fatalf("after google_places save view = %+v", view)
	}

	// GET never echoes plaintext api_key.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminLocationLookupPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), secretKey) {
		t.Fatal("GET response echoed plaintext api_key")
	}

	// SQLite stores an encrypted envelope, never plaintext.
	storedRow, err := f.ti.DB.Queries().GetSetting(t.Context(), config.LocationLookupAPIKeyKey)
	if err != nil {
		t.Fatalf("read stored api_key setting: %v", err)
	}
	storedCipher := storedRow.Value
	if storedCipher == "" || strings.Contains(storedCipher, secretKey) {
		t.Fatalf("SQLite stored unencrypted api_key: %q", storedCipher)
	}
	plain, err := f.ti.Instance.Crypto().DecryptForInstance(
		t.Context(),
		config.LocationLookupAPIKeyRecordID,
		config.LocationLookupAPIKeyPurpose(config.LocationLookupProviderGooglePlaces),
		storedCipher,
	)
	if err != nil || string(plain) != secretKey {
		t.Fatalf("DecryptForInstance = (%q, %v), want (%q, nil)", string(plain), err, secretKey)
	}

	// Switching google_places -> mapbox without supplying a new api_key or clear_api_key is rejected.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"provider": "mapbox",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Clearing API key and disabling succeeds.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"enabled":       false,
		"clear_api_key": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cleared := decodeIsolation[settings.LocationLookupSettingsView](t, body)
	if cleared.Enabled || cleared.APIKeySet {
		t.Fatalf("after clear_api_key view = %+v", cleared)
	}

	// Both Admin PATCH paths reject enabling an incomplete config (missing key or self_hosted_url).
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"enabled":  true,
		"provider": "google_places",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"location_lookup_enabled": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"enabled":         true,
		"provider":        "photon_self_hosted",
		"self_hosted_url": "",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// When external_lookups.enabled == false, "Test lookup" refuses with external_lookups_disabled and zero dials.
	_, disabledDials, disabledNet := newCountingPhotonStub(t, nil)
	fExtOff := newIsolationFixture(t, testutil.WithProviderNetwork(disabledNet))
	stepUpAccount(t, fExtOff.ti, fExtOff.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, fExtOff.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"external_lookups_enabled": false,
	}, fExtOff.adminCookie, sameOriginHeaders(fExtOff.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, fExtOff.ti, http.MethodPost, adminLocationLookupTestPath, map[string]any{
		"provider": "photon_public",
	}, fExtOff.adminCookie, sameOriginHeaders(fExtOff.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	extOffProbe := decodeIsolation[settings.LocationLookupTestResult](t, body)
	if extOffProbe.OK || extOffProbe.ErrorCode != "external_lookups_disabled" || disabledDials.Load() != 0 {
		t.Fatalf("probe when external_lookups.enabled=false = (%+v, dials=%d)", extOffProbe, disabledDials.Load())
	}

	// Env-locked api_key prevents Admin PATCH from switching google_places -> mapbox so
	// a Google key can never silently follow a provider switch to Mapbox.
	fEnvKey := newIsolationFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_LOCATION_LOOKUP_API_KEY": "AIza-env-locked-key",
	}))
	stepUpAccount(t, fEnvKey.ti, fEnvKey.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, fEnvKey.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"enabled":  true,
		"provider": "google_places",
	}, fEnvKey.adminCookie, sameOriginHeaders(fEnvKey.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, fEnvKey.ti, http.MethodPatch, adminLocationLookupPath, map[string]any{
		"provider": "mapbox",
	}, fEnvKey.adminCookie, sameOriginHeaders(fEnvKey.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Verify audit logs recorded redacted entries and NEVER contain secretKey.
	rows, err := f.ti.DB.Reader().QueryContext(t.Context(),
		`SELECT action, metadata_json FROM audit_logs WHERE action LIKE 'admin.location_lookup_%' ORDER BY id ASC`,
	)
	if err != nil {
		t.Fatalf("query audit_logs: %v", err)
	}
	defer rows.Close()
	var seenActions []string
	for rows.Next() {
		var action, meta string
		if err := rows.Scan(&action, &meta); err != nil {
			t.Fatalf("scan audit_logs: %v", err)
		}
		if strings.Contains(meta, secretKey) {
			t.Fatalf("audit log %s leaked plaintext api_key!", action)
		}
		seenActions = append(seenActions, action)
	}
	if len(seenActions) == 0 {
		t.Fatal("expected admin.location_lookup_* audit log entries")
	}
	if strings.Contains(f.ti.Logs.String(), secretKey) {
		t.Fatal("server logs leaked plaintext api_key")
	}
}

func TestOutsideLocationAdaptersWithProviderNetworkHTTP(t *testing.T) {
	t.Parallel()

	type adapterCase struct {
		name                 string
		provider             config.LocationLookupProvider
		host                 string
		apiKey               string
		wantAttributionLabel string
		twoStep              bool
		wantPlaceID          string
		newHandler           func(mode *atomic.Value, hits *atomic.Int32, checkSuggest func(*http.Request, []byte), checkRetrieve func(*http.Request)) http.Handler
		assertSuggestReq     func(t *testing.T, r *http.Request, body []byte, query, sessionToken, apiKey string)
		assertRetrieveReq    func(t *testing.T, r *http.Request, placeID, sessionToken, apiKey string)
	}

	const (
		sessionToken = "f47ac10b-58cc-4372-a567-0e02b2c3d479"
		wantBusiness = "Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104"
	)

	cases := []adapterCase{
		{
			name:                 "photon_public",
			provider:             config.LocationLookupProviderPhotonPublic,
			host:                 "photon.komoot.io",
			wantAttributionLabel: "Suggestions from Photon",
			twoStep:              false,
			newHandler: func(mode *atomic.Value, hits *atomic.Int32, checkSuggest func(*http.Request, []byte), _ func(*http.Request)) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					hits.Add(1)
					if checkSuggest != nil {
						checkSuggest(r, nil)
					}
					switch mode.Load().(string) {
					case "redirect":
						http.Redirect(w, r, "https://evil.example.com/steal", http.StatusFound)
						return
					case "error_echo":
						w.WriteHeader(http.StatusBadGateway)
						_, _ = w.Write([]byte("photon error echo " + r.URL.RawQuery))
						return
					}
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"type": "FeatureCollection",
						"features": []map[string]any{
							{
								"type": "Feature",
								"properties": map[string]any{
									"name":        "Tamarind Tree",
									"housenumber": "1036",
									"street":      "S Jackson St",
									"city":        "Seattle",
									"state":       "WA",
									"postcode":    "98104",
								},
							},
						},
					})
				})
			},
			assertSuggestReq: func(t *testing.T, r *http.Request, _ []byte, query, _, _ string) {
				t.Helper()
				if r.URL.Path != "/api" || r.URL.Query().Get("q") != query {
					t.Fatalf("photon suggest = %s %s?%s", r.Method, r.URL.Path, r.URL.RawQuery)
				}
				for k := range r.URL.Query() {
					if k != "q" && k != "limit" {
						t.Fatalf("photon sent unexpected param %q (must be typed text only)", k)
					}
				}
				if r.Header.Get("Referer") != "" {
					t.Fatalf("photon Referer = %q, want empty", r.Header.Get("Referer"))
				}
			},
		},
		{
			name:                 "google_places",
			provider:             config.LocationLookupProviderGooglePlaces,
			host:                 "places.googleapis.com",
			apiKey:               "AIza-http-table-secret-google-key-5519",
			wantAttributionLabel: "Suggestions from Google",
			twoStep:              true,
			wantPlaceID:          "ChIJ_TamarindTree_Seattle",
			newHandler: func(mode *atomic.Value, hits *atomic.Int32, checkSuggest func(*http.Request, []byte), checkRetrieve func(*http.Request)) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					hits.Add(1)
					body, _ := io.ReadAll(r.Body)
					if r.URL.Path == "/v1/places:autocomplete" && checkSuggest != nil {
						checkSuggest(r, body)
					}
					if strings.HasPrefix(r.URL.Path, "/v1/places/") && checkRetrieve != nil {
						checkRetrieve(r)
					}
					switch mode.Load().(string) {
					case "redirect":
						http.Redirect(w, r, "https://evil.example.com/steal", http.StatusFound)
						return
					case "unauthorized":
						w.WriteHeader(http.StatusForbidden)
						_, _ = w.Write([]byte("denied key=" + r.Header.Get("X-Goog-Api-Key")))
						return
					case "error_echo":
						w.WriteHeader(http.StatusBadGateway)
						_, _ = w.Write([]byte("google error key=" + r.Header.Get("X-Goog-Api-Key") + " body=" + string(body)))
						return
					}
					w.Header().Set("Content-Type", "application/json")
					if r.Method == http.MethodPost && r.URL.Path == "/v1/places:autocomplete" {
						_ = json.NewEncoder(w).Encode(map[string]any{
							"suggestions": []map[string]any{
								{
									"placePrediction": map[string]any{
										"placeId": "ChIJ_TamarindTree_Seattle",
										"text":    map[string]any{"text": "Tamarind Tree, Seattle, WA"},
										"structuredFormat": map[string]any{
											"mainText":      map[string]any{"text": "Tamarind Tree"},
											"secondaryText": map[string]any{"text": "S Jackson St, Seattle, WA"},
										},
									},
								},
							},
						})
						return
					}
					if r.Method == http.MethodGet && r.URL.Path == "/v1/places/ChIJ_TamarindTree_Seattle" {
						_ = json.NewEncoder(w).Encode(map[string]any{
							"displayName":      map[string]any{"text": "Tamarind Tree"},
							"formattedAddress": "1036 S Jackson St, Seattle, WA 98104",
						})
						return
					}
					w.WriteHeader(http.StatusNotFound)
				})
			},
			assertSuggestReq: func(t *testing.T, r *http.Request, body []byte, query, tok, apiKey string) {
				t.Helper()
				if r.Method != http.MethodPost || r.URL.Path != "/v1/places:autocomplete" {
					t.Fatalf("google suggest = %s %s", r.Method, r.URL.Path)
				}
				if r.Header.Get("X-Goog-Api-Key") != apiKey {
					t.Fatalf("google suggest X-Goog-Api-Key mismatch")
				}
				if fm := r.Header.Get("X-Goog-FieldMask"); fm == "" || strings.Contains(fm, "*") {
					t.Fatalf("google suggest X-Goog-FieldMask must be explicit and lean, got %q", fm)
				}
				if r.Header.Get("Referer") != "" {
					t.Fatalf("google suggest Referer = %q, want empty", r.Header.Get("Referer"))
				}
				var parsed map[string]any
				if err := json.Unmarshal(body, &parsed); err != nil {
					t.Fatalf("decode google suggest body: %v", err)
				}
				if len(parsed) != 2 || parsed["input"] != query || parsed["sessionToken"] != tok {
					t.Fatalf("google suggest body = %+v, want strictly input + sessionToken (zero GPS/bias)", parsed)
				}
			},
			assertRetrieveReq: func(t *testing.T, r *http.Request, placeID, tok, apiKey string) {
				t.Helper()
				if r.Method != http.MethodGet || r.URL.Path != "/v1/places/"+placeID || r.URL.RawQuery != "sessionToken="+tok {
					t.Fatalf("google retrieve = %s %s?%s", r.Method, r.URL.Path, r.URL.RawQuery)
				}
				if r.Header.Get("X-Goog-Api-Key") != apiKey {
					t.Fatalf("google retrieve X-Goog-Api-Key mismatch")
				}
				if r.Header.Get("X-Goog-FieldMask") != "displayName,formattedAddress" {
					t.Fatalf("google retrieve X-Goog-FieldMask = %q, want displayName,formattedAddress", r.Header.Get("X-Goog-FieldMask"))
				}
				if r.Header.Get("Referer") != "" {
					t.Fatalf("google retrieve Referer = %q, want empty", r.Header.Get("Referer"))
				}
			},
		},
		{
			name:                 "mapbox",
			provider:             config.LocationLookupProviderMapbox,
			host:                 "api.mapbox.com",
			apiKey:               "pk.eyJ1IjoiaHR0cC10YWJsZS1tYXBib3gtc2VjcmV0LTg4MjEifQ.fake",
			wantAttributionLabel: "Suggestions from Mapbox",
			twoStep:              true,
			wantPlaceID:          "dXJuOm1ieHBvaTp0YW1hcmluZHRyZWU",
			newHandler: func(mode *atomic.Value, hits *atomic.Int32, checkSuggest func(*http.Request, []byte), checkRetrieve func(*http.Request)) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					hits.Add(1)
					if r.URL.Path == "/search/searchbox/v1/suggest" && checkSuggest != nil {
						checkSuggest(r, nil)
					}
					if strings.HasPrefix(r.URL.Path, "/search/searchbox/v1/retrieve/") && checkRetrieve != nil {
						checkRetrieve(r)
					}
					switch mode.Load().(string) {
					case "redirect":
						http.Redirect(w, r, "https://evil.example.com/steal", http.StatusFound)
						return
					case "unauthorized":
						w.WriteHeader(http.StatusUnauthorized)
						_, _ = w.Write([]byte("invalid token=" + r.URL.Query().Get("access_token")))
						return
					case "error_echo":
						w.WriteHeader(http.StatusBadGateway)
						_, _ = w.Write([]byte("mapbox error " + r.URL.RawQuery))
						return
					}
					if r.URL.Query().Get("session_token") == "" {
						w.WriteHeader(http.StatusBadRequest)
						_, _ = w.Write([]byte(`{"message":"session_token is required"}`))
						return
					}
					w.Header().Set("Content-Type", "application/json")
					if r.Method == http.MethodGet && r.URL.Path == "/search/searchbox/v1/suggest" {
						_ = json.NewEncoder(w).Encode(map[string]any{
							"suggestions": []map[string]any{
								{
									"mapbox_id":       "dXJuOm1ieHBvaTp0YW1hcmluZHRyZWU",
									"name":            "Tamarind Tree",
									"address":         "1036 S Jackson St",
									"full_address":    "1036 S Jackson St, Seattle, WA 98104",
									"place_formatted": "Seattle, WA 98104",
									"feature_type":    "poi",
								},
							},
						})
						return
					}
					if r.Method == http.MethodGet && r.URL.Path == "/search/searchbox/v1/retrieve/dXJuOm1ieHBvaTp0YW1hcmluZHRyZWU" {
						_ = json.NewEncoder(w).Encode(map[string]any{
							"type": "FeatureCollection",
							"features": []map[string]any{
								{
									"type": "Feature",
									"properties": map[string]any{
										"name":            "Tamarind Tree",
										"address":         "1036 S Jackson St",
										"full_address":    "1036 S Jackson St, Seattle, WA 98104",
										"place_formatted": "Seattle, WA 98104",
										"feature_type":    "poi",
									},
								},
							},
						})
						return
					}
					w.WriteHeader(http.StatusNotFound)
				})
			},
			assertSuggestReq: func(t *testing.T, r *http.Request, _ []byte, query, tok, apiKey string) {
				t.Helper()
				if r.Method != http.MethodGet || r.URL.Path != "/search/searchbox/v1/suggest" {
					t.Fatalf("mapbox suggest = %s %s", r.Method, r.URL.Path)
				}
				q := r.URL.Query()
				if q.Get("q") != query || q.Get("types") != "poi,address,place,locality,neighborhood,street,postcode" || q.Get("session_token") != tok || q.Get("access_token") != apiKey {
					t.Fatalf("mapbox suggest query = %v", q)
				}
				for k := range q {
					switch k {
					case "q", "types", "session_token", "access_token", "limit":
					default:
						t.Fatalf("mapbox sent unexpected param %q (must be typed text only)", k)
					}
				}
				if r.Header.Get("Referer") != "" {
					t.Fatalf("mapbox suggest Referer = %q, want empty", r.Header.Get("Referer"))
				}
			},
			assertRetrieveReq: func(t *testing.T, r *http.Request, placeID, tok, apiKey string) {
				t.Helper()
				if r.Method != http.MethodGet || r.URL.Path != "/search/searchbox/v1/retrieve/"+placeID {
					t.Fatalf("mapbox retrieve = %s %s", r.Method, r.URL.Path)
				}
				q := r.URL.Query()
				if q.Get("session_token") != tok || q.Get("access_token") != apiKey || len(q) != 2 {
					t.Fatalf("mapbox retrieve query = %v", q)
				}
				if r.Header.Get("Referer") != "" {
					t.Fatalf("mapbox retrieve Referer = %q, want empty", r.Header.Get("Referer"))
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			var (
				mode          atomic.Value
				providerHits  atomic.Int32
				evilHits      atomic.Int32
				reqMu         sync.Mutex
				lastSuggestR  *http.Request
				lastSuggestB  []byte
				lastRetrieveR *http.Request
			)
			mode.Store("ok")

			handler := tc.newHandler(
				&mode,
				&providerHits,
				func(r *http.Request, body []byte) {
					reqMu.Lock()
					lastSuggestR = r.Clone(context.Background())
					lastSuggestB = append([]byte(nil), body...)
					reqMu.Unlock()
				},
				func(r *http.Request) {
					reqMu.Lock()
					lastRetrieveR = r.Clone(context.Background())
					reqMu.Unlock()
				},
			)
			evilHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				evilHits.Add(1)
				w.WriteHeader(http.StatusOK)
			})

			// Issue a single CA/cert trusting both the canonical provider host and
			// evil.example.com so redirect rejection is proven to be policy-enforced,
			// not a TLS verification error.
			providerSrv, roots := newLocationCertTLSServer(t, []string{tc.host, "evil.example.com"}, handler)
			evilSrv := httptest.NewUnstartedServer(evilHandler)
			evilSrv.TLS = providerSrv.TLS.Clone()
			evilSrv.StartTLS()
			t.Cleanup(evilSrv.Close)

			netHook := outbound.Network{
				RootCAs: roots,
				LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
					switch host {
					case tc.host + ".":
						return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
					case "evil.example.com.":
						return []netip.Addr{netip.MustParseAddr("198.51.100.42")}, nil
					default:
						return nil, errors.New("unexpected host: " + host)
					}
				},
				Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
					host, _, _ := net.SplitHostPort(address)
					if host == "198.51.100.42" {
						return (&net.Dialer{}).DialContext(ctx, network, evilSrv.Listener.Addr().String())
					}
					return (&net.Dialer{}).DialContext(ctx, network, providerSrv.Listener.Addr().String())
				},
			}

			f := newIsolationFixture(t, testutil.WithProviderNetwork(netHook))
			stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
			headers := sameOriginHeaders(f.ti)

			// Seed one local Calendar event to verify local-first ordering.
			cal := createCalendarHTTP(t, f)
			_ = createCalendarEventHTTP(t, f, map[string]any{
				"calendar_id": cal.ID,
				"summary":     "Lunch",
				"location":    "Tamarind Local Kitchen",
				"start":       "2027-04-01T12:00:00",
				"end":         "2027-04-01T13:00:00",
			}, "")

			// 1. Save provider + encrypted API key (when applicable).
			patchBody := map[string]any{
				"enabled":  true,
				"provider": string(tc.provider),
			}
			if tc.apiKey != "" {
				patchBody["api_key"] = tc.apiKey
			}
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminLocationLookupPath, patchBody, f.adminCookie, headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if tc.apiKey != "" && strings.Contains(string(body), tc.apiKey) {
				t.Fatalf("PATCH response echoed plaintext api_key")
			}

			// 2. "Test lookup" probe uses the configured encrypted API key (empty request body).
			resp, body = doJSONReq(t, f.ti, http.MethodPost, adminLocationLookupTestPath, map[string]any{}, f.adminCookie, headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			probe := decodeIsolation[settings.LocationLookupTestResult](t, body)
			if !probe.OK || probe.Provider != tc.provider || probe.ResultCount != 1 || probe.SampleLocation == "" {
				t.Fatalf("%s saved-key probe = %+v", tc.name, probe)
			}

			// 2b. Unauthorized probe (for key-using providers) returns unauthorized and never echoes the key.
			if tc.apiKey != "" {
				mode.Store("unauthorized")
				resp, body = doJSONReq(t, f.ti, http.MethodPost, adminLocationLookupTestPath, map[string]any{}, f.adminCookie, headers)
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				badProbe := decodeIsolation[settings.LocationLookupTestResult](t, body)
				if badProbe.OK || badProbe.ErrorCode != "unauthorized" || strings.Contains(string(body), tc.apiKey) {
					t.Fatalf("%s unauthorized probe = %+v", tc.name, badProbe)
				}
				mode.Store("ok")
			}

			// 2c. Top-level external_lookups.enabled = false blocks Probe with zero dials.
			resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
				"external_lookups_enabled": false,
			}, f.adminCookie, headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			beforeDisabledProbe := providerHits.Load()
			resp, body = doJSONReq(t, f.ti, http.MethodPost, adminLocationLookupTestPath, map[string]any{}, f.adminCookie, headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			disabledProbe := decodeIsolation[settings.LocationLookupTestResult](t, body)
			if disabledProbe.OK || disabledProbe.ErrorCode != "external_lookups_disabled" || providerHits.Load() != beforeDisabledProbe {
				t.Fatalf("%s disabled probe = %+v (dials=%d)", tc.name, disabledProbe, providerHits.Load()-beforeDisabledProbe)
			}
			resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
				"external_lookups_enabled": true,
			}, f.adminCookie, headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")

			// 3. Suggest: typed text + session_token, local hit first, outside hit appended with attribution.
			const suggestQuery = "Tamarind"
			suggestURL := calendarLocationSuggestionsRoute + "?q=" + url.QueryEscape(suggestQuery) + "&session_token=" + url.QueryEscape(sessionToken)
			resp, body = doJSONReq(t, f.ti, http.MethodGet, suggestURL, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			sugg := decodeIsolation[httpapi.CalendarLocationSuggestionsResponse](t, body)
			if !sugg.OutsideEnabled || sugg.ProviderAttribution == nil ||
				sugg.ProviderAttribution.Provider != string(tc.provider) ||
				sugg.ProviderAttribution.Label != tc.wantAttributionLabel {
				t.Fatalf("%s suggestions metadata = (outside=%v attr=%+v)", tc.name, sugg.OutsideEnabled, sugg.ProviderAttribution)
			}
			if len(sugg.Items) != 2 || sugg.Items[0].Source != "past_event" || sugg.Items[1].Source != "outside" {
				t.Fatalf("%s items = %+v, want [past_event, outside]", tc.name, sugg.Items)
			}
			reqMu.Lock()
			gotSuggestR, gotSuggestB := lastSuggestR, append([]byte(nil), lastSuggestB...)
			reqMu.Unlock()
			tc.assertSuggestReq(t, gotSuggestR, gotSuggestB, suggestQuery, sessionToken, tc.apiKey)

			// 4. Retrieve contract & clean "Name, Street Address" formatting.
			outsideItem := sugg.Items[1]
			if tc.twoStep {
				if outsideItem.Retrieve == nil ||
					outsideItem.Retrieve.Provider != string(tc.provider) ||
					outsideItem.Retrieve.PlaceID != tc.wantPlaceID ||
					outsideItem.Retrieve.SessionToken != sessionToken {
					t.Fatalf("%s outside retrieve ref = %+v", tc.name, outsideItem.Retrieve)
				}

				resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarLocationRetrieveRoute, map[string]any{
					"provider":      outsideItem.Retrieve.Provider,
					"place_id":      outsideItem.Retrieve.PlaceID,
					"session_token": outsideItem.Retrieve.SessionToken,
				}, f.aliceCookie, headers)
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				ret := decodeIsolation[httpapi.CalendarLocationRetrieveResponse](t, body)
				if ret.Value != wantBusiness || ret.Label != "Tamarind Tree" || ret.Subtitle != "1036 S Jackson St, Seattle, WA 98104" ||
					ret.ProviderAttribution == nil || ret.ProviderAttribution.Provider != string(tc.provider) ||
					ret.ProviderAttribution.Label != tc.wantAttributionLabel {
					t.Fatalf("%s retrieve response = %+v", tc.name, ret)
				}
				reqMu.Lock()
				gotRetrieveR := lastRetrieveR
				reqMu.Unlock()
				tc.assertRetrieveReq(t, gotRetrieveR, tc.wantPlaceID, sessionToken, tc.apiKey)

				// Unsafe place_id rejected with 422 invalid_place_id and zero upstream hits.
				beforeInvalidID := providerHits.Load()
				resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarLocationRetrieveRoute, map[string]any{
					"provider":      string(tc.provider),
					"place_id":      "../etc/passwd",
					"session_token": sessionToken,
				}, f.aliceCookie, headers)
				assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_place_id")
				if providerHits.Load() != beforeInvalidID {
					t.Fatalf("%s invalid place_id triggered %d hits, want 0", tc.name, providerHits.Load()-beforeInvalidID)
				}
			} else {
				if outsideItem.Retrieve != nil || outsideItem.Value != wantBusiness {
					t.Fatalf("%s single-step outside item = %+v", tc.name, outsideItem)
				}
				beforePhotonRet := providerHits.Load()
				resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarLocationRetrieveRoute, map[string]any{
					"provider": string(tc.provider),
					"place_id": "any",
				}, f.aliceCookie, headers)
				assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "location_retrieve_not_supported")
				if providerHits.Load() != beforePhotonRet {
					t.Fatalf("%s single-step retrieve triggered upstream hits", tc.name)
				}
			}

			// 5. Redirect rejection with ZERO requests / ZERO credentials to redirect target.
			mode.Store("redirect")
			f.ti.Clock.Advance(5 * time.Second)
			secretRedirectQuery := "Tamarind secret-redirect-marker-" + tc.name
			resp, body = doJSONReq(t, f.ti, http.MethodGet,
				calendarLocationSuggestionsRoute+"?q="+url.QueryEscape(secretRedirectQuery)+"&session_token="+url.QueryEscape(sessionToken),
				nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			redirSugg := decodeIsolation[httpapi.CalendarLocationSuggestionsResponse](t, body)
			for _, it := range redirSugg.Items {
				if it.Source == "outside" {
					t.Fatalf("%s redirect suggest unexpectedly returned outside hit: %+v", tc.name, it)
				}
			}
			if tc.twoStep {
				resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarLocationRetrieveRoute, map[string]any{
					"provider":      string(tc.provider),
					"place_id":      tc.wantPlaceID,
					"session_token": sessionToken,
				}, f.aliceCookie, headers)
				assertAccountStatus(t, resp, body, http.StatusBadGateway, "outside_location_unavailable")
				if tc.apiKey != "" && strings.Contains(string(body), tc.apiKey) {
					t.Fatalf("%s redirect retrieve error body leaked api_key", tc.name)
				}
			}
			if evilHits.Load() != 0 {
				t.Fatalf("%s redirect target received %d requests, want 0 (credentials must never leak across redirects)", tc.name, evilHits.Load())
			}

			// 6. Upstream 502 error echoing key + query never leaks into HTTP responses, logs, or audit.
			mode.Store("error_echo")
			f.ti.Clock.Advance(5 * time.Second)
			secretErrorQuery := "Tamarind secret-error-marker-" + tc.name
			resp, body = doJSONReq(t, f.ti, http.MethodGet,
				calendarLocationSuggestionsRoute+"?q="+url.QueryEscape(secretErrorQuery)+"&session_token="+url.QueryEscape(sessionToken),
				nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if strings.Contains(string(body), secretErrorQuery) || (tc.apiKey != "" && strings.Contains(string(body), tc.apiKey)) {
				t.Fatalf("%s error suggest body leaked sensitive data", tc.name)
			}
			if tc.twoStep {
				resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarLocationRetrieveRoute, map[string]any{
					"provider":      string(tc.provider),
					"place_id":      tc.wantPlaceID,
					"session_token": sessionToken,
				}, f.aliceCookie, headers)
				assertAccountStatus(t, resp, body, http.StatusBadGateway, "outside_location_unavailable")
				if tc.apiKey != "" && strings.Contains(string(body), tc.apiKey) {
					t.Fatalf("%s error retrieve body leaked api_key", tc.name)
				}
			}

			// 7. Zero API-key and zero-query redaction across server logs and SQLite audit_logs.
			logs := f.ti.Logs.String()
			for _, secret := range []string{tc.apiKey, secretRedirectQuery, secretErrorQuery} {
				if secret == "" {
					continue
				}
				if strings.Contains(logs, secret) {
					t.Fatalf("%s server logs leaked sensitive string %q", tc.name, secret)
				}
			}

			rows, err := f.ti.DB.Reader().QueryContext(t.Context(),
				`SELECT action, metadata_json FROM audit_logs WHERE action LIKE 'admin.location_lookup_%' ORDER BY id ASC`,
			)
			if err != nil {
				t.Fatalf("query audit_logs: %v", err)
			}
			defer rows.Close()
			var auditCount int
			for rows.Next() {
				var action, meta string
				if err := rows.Scan(&action, &meta); err != nil {
					t.Fatalf("scan audit_logs: %v", err)
				}
				auditCount++
				for _, secret := range []string{tc.apiKey, secretRedirectQuery, secretErrorQuery} {
					if secret != "" && strings.Contains(meta, secret) {
						t.Fatalf("%s audit log %s leaked sensitive string %q", tc.name, action, secret)
					}
				}
			}
			if auditCount == 0 {
				t.Fatalf("%s expected admin.location_lookup_* audit log entries", tc.name)
			}
		})
	}
}
