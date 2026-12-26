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
