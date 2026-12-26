package locationlookup_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/locationlookup"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func TestGooglePlacesAdapterSuggestRetrieveRedirectRedactionAndProbe(t *testing.T) {
	t.Parallel()

	const (
		apiKey       = "AIza-test-places-secret-key-8842"
		sessionToken = "550e8400-e29b-41d4-a716-446655440000"
		secretQuery  = "Tamarind secret-places-query-9911"
	)

	var (
		mu                  sync.Mutex
		mode                = "ok"
		lastSuggestMethod   string
		lastSuggestPath     string
		lastSuggestHeaders  http.Header
		lastSuggestBody     map[string]any
		lastRetrieveMethod  string
		lastRetrievePath    string
		lastRetrieveQuery   string
		lastRetrieveHeaders http.Header
		providerHits        atomic.Int32
		evilHits            atomic.Int32
		dialFail            atomic.Bool
	)

	googleHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		providerHits.Add(1)
		mu.Lock()
		curMode := mode
		mu.Unlock()

		switch curMode {
		case "redirect":
			http.Redirect(w, r, "https://evil.example.com/steal", http.StatusFound)
			return
		case "unauthorized":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("forbidden for " + apiKey + " and " + secretQuery))
			return
		case "api_key_invalid_400":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":400,"message":"API key not valid: ` + apiKey + `","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}`))
			return
		case "rate_limited":
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte("rate limited " + apiKey))
			return
		case "error_echo":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("upstream exploded for " + apiKey + " query=" + secretQuery))
			return
		}

		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/places:autocomplete":
			raw, _ := io.ReadAll(r.Body)
			var parsed map[string]any
			_ = json.Unmarshal(raw, &parsed)
			mu.Lock()
			lastSuggestMethod = r.Method
			lastSuggestPath = r.URL.Path
			lastSuggestHeaders = r.Header.Clone()
			lastSuggestBody = parsed
			mu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"suggestions": []map[string]any{
					{
						"placePrediction": map[string]any{
							"placeId": "ChIJ_Tamarind_1",
							"text":    map[string]any{"text": "Tamarind Tree, South Jackson Street, Seattle, WA, USA"},
							"structuredFormat": map[string]any{
								"mainText":      map[string]any{"text": "Tamarind Tree"},
								"secondaryText": map[string]any{"text": "South Jackson Street, Seattle, WA, USA"},
							},
						},
					},
					{
						"placePrediction": map[string]any{
							"placeId": "ChIJ_Street_2",
							"text":    map[string]any{"text": "1600 Pennsylvania Ave NW, Washington, DC, USA"},
						},
					},
				},
			})

		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/places/"):
			mu.Lock()
			lastRetrieveMethod = r.Method
			lastRetrievePath = r.URL.Path
			lastRetrieveQuery = r.URL.RawQuery
			lastRetrieveHeaders = r.Header.Clone()
			mu.Unlock()

			placeID := strings.TrimPrefix(r.URL.Path, "/v1/places/")
			w.Header().Set("Content-Type", "application/json")
			switch placeID {
			case "ChIJ_Tamarind_1":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"displayName":      map[string]any{"text": "Tamarind Tree", "languageCode": "en"},
					"formattedAddress": "1036 S Jackson St, Seattle, WA 98104, USA",
				})
			case "ChIJ_Street_2":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"displayName":      map[string]any{"text": "1600 Pennsylvania Ave NW"},
					"formattedAddress": "1600 Pennsylvania Ave NW, Washington, DC 20500, USA",
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	evilHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHits.Add(1)
		w.WriteHeader(http.StatusOK)
	})

	googleSrv, googleRoots := newCertTLSServer(t, []string{"places.googleapis.com"}, googleHandler)
	evilSrv, _ := newCertTLSServer(t, []string{"evil.example.com"}, evilHandler)

	netHook := outbound.Network{
		RootCAs: googleRoots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "places.googleapis.com.":
				return []netip.Addr{netip.MustParseAddr("142.250.72.202")}, nil
			case "evil.example.com.":
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			default:
				return nil, errors.New("unexpected host: " + host)
			}
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			if dialFail.Load() {
				return nil, errors.New("simulated network dial failure")
			}
			host, _, _ := net.SplitHostPort(address)
			if host == "93.184.216.34" {
				return (&net.Dialer{}).DialContext(ctx, network, evilSrv.Listener.Addr().String())
			}
			return (&net.Dialer{}).DialContext(ctx, network, googleSrv.Listener.Addr().String())
		},
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	fakeClock := clock.NewFake(time.Date(2027, 5, 1, 12, 0, 0, 0, time.UTC))

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_LOCATION_LOOKUP_ENABLED":  "true",
			"OUTPOST_LOCATION_LOOKUP_PROVIDER": "google_places",
			"OUTPOST_LOCATION_LOOKUP_API_KEY":  apiKey,
		},
	})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}

	svc := locationlookup.NewService(locationlookup.Options{
		Config:  func() *config.Config { return cfg },
		Clock:   fakeClock,
		Logger:  logger,
		Network: netHook,
	})
	t.Cleanup(svc.Close)

	// 1. Suggest sends typed text + sessionToken only, X-Goog-Api-Key, lean field mask, no Referer.
	items, attr, err := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{
		Query:        secretQuery,
		Limit:        5,
		SessionToken: sessionToken,
	})
	if err != nil {
		t.Fatalf("Google Suggest error = %v", err)
	}
	if attr.Provider != config.LocationLookupProviderGooglePlaces || attr.Label != "Suggestions from Google" {
		t.Fatalf("attribution = %+v", attr)
	}
	if len(items) != 2 {
		t.Fatalf("got %d items (%+v), want 2", len(items), items)
	}
	if items[0].Label != "Tamarind Tree" ||
		items[0].Subtitle != "South Jackson Street, Seattle, WA, USA" ||
		items[0].Value != "Tamarind Tree, South Jackson Street, Seattle, WA, USA" ||
		items[0].Retrieve == nil ||
		items[0].Retrieve.Provider != config.LocationLookupProviderGooglePlaces ||
		items[0].Retrieve.PlaceID != "ChIJ_Tamarind_1" ||
		items[0].Retrieve.SessionToken != sessionToken {
		t.Fatalf("google item[0] = %+v", items[0])
	}
	if items[1].Value != "1600 Pennsylvania Ave NW, Washington, DC, USA" ||
		items[1].Retrieve == nil ||
		items[1].Retrieve.PlaceID != "ChIJ_Street_2" {
		t.Fatalf("google item[1] = %+v", items[1])
	}

	mu.Lock()
	sMethod, sPath, sHdr, sBody := lastSuggestMethod, lastSuggestPath, lastSuggestHeaders.Clone(), lastSuggestBody
	mu.Unlock()
	if sMethod != http.MethodPost || sPath != "/v1/places:autocomplete" {
		t.Fatalf("suggest request = %s %s", sMethod, sPath)
	}
	if sHdr.Get("X-Goog-Api-Key") != apiKey {
		t.Fatalf("X-Goog-Api-Key = %q, want configured key", sHdr.Get("X-Goog-Api-Key"))
	}
	if sHdr.Get("X-Goog-FieldMask") == "" || strings.Contains(sHdr.Get("X-Goog-FieldMask"), "*") {
		t.Fatalf("X-Goog-FieldMask must be explicit and lean, got %q", sHdr.Get("X-Goog-FieldMask"))
	}
	if sHdr.Get("Referer") != "" || sHdr.Get("X-Forwarded-For") != "" {
		t.Fatalf("unexpected privacy-leaking headers: Referer=%q XFF=%q", sHdr.Get("Referer"), sHdr.Get("X-Forwarded-For"))
	}
	if len(sBody) != 2 || sBody["input"] != secretQuery || sBody["sessionToken"] != sessionToken {
		t.Fatalf("suggest body = %+v, want strictly input + sessionToken (zero coordinates/bias)", sBody)
	}

	// 1b. Non-matching Google session tokens (invalid chars or >36 bytes) are omitted
	// rather than sent upstream (preventing INVALID_ARGUMENT / 502).
	for _, badTok := range []string{"bad token!@#", strings.Repeat("a", 37), "has/slash"} {
		badItems, _, err := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{
			Query:        "Tamarind Tree",
			Limit:        5,
			SessionToken: badTok,
		})
		if err != nil {
			t.Fatalf("Suggest with invalid session token %q error = %v", badTok, err)
		}
		mu.Lock()
		gotBadBody := lastSuggestBody
		mu.Unlock()
		if _, present := gotBadBody["sessionToken"]; present {
			t.Fatalf("invalid Google sessionToken %q was forwarded upstream: %+v", badTok, gotBadBody)
		}
		if len(badItems) == 0 || badItems[0].Retrieve == nil || badItems[0].Retrieve.SessionToken != "" {
			t.Fatalf("invalid Google sessionToken %q leaked into RetrieveRef: %+v", badTok, badItems)
		}

		if _, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderGooglePlaces, locationlookup.RetrieveRequest{
			PlaceID:      "ChIJ_Tamarind_1",
			SessionToken: badTok,
		}); err != nil {
			t.Fatalf("Retrieve with invalid session token %q error = %v", badTok, err)
		}
		mu.Lock()
		gotBadRetQuery := lastRetrieveQuery
		mu.Unlock()
		if gotBadRetQuery != "" {
			t.Fatalf("invalid Google sessionToken %q was sent on Retrieve query string: %q", badTok, gotBadRetQuery)
		}
	}

	// 2. Retrieve resolves Place Details with sessionToken, tight field mask, and "Name, Street Address" formatting.
	ret, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderGooglePlaces, locationlookup.RetrieveRequest{
		PlaceID:      "ChIJ_Tamarind_1",
		SessionToken: sessionToken,
	})
	if err != nil {
		t.Fatalf("Google Retrieve business error = %v", err)
	}
	if ret.Value != "Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104, USA" ||
		ret.Label != "Tamarind Tree" ||
		ret.Subtitle != "1036 S Jackson St, Seattle, WA 98104, USA" ||
		ret.Attribution.Provider != config.LocationLookupProviderGooglePlaces ||
		ret.Attribution.Label != "Suggestions from Google" {
		t.Fatalf("retrieve business = %+v", ret)
	}

	mu.Lock()
	rMethod, rPath, rQuery, rHdr := lastRetrieveMethod, lastRetrievePath, lastRetrieveQuery, lastRetrieveHeaders.Clone()
	mu.Unlock()
	if rMethod != http.MethodGet || rPath != "/v1/places/ChIJ_Tamarind_1" || rQuery != "sessionToken="+sessionToken {
		t.Fatalf("retrieve request = %s %s?%s", rMethod, rPath, rQuery)
	}
	if rHdr.Get("X-Goog-Api-Key") != apiKey {
		t.Fatalf("retrieve X-Goog-Api-Key = %q", rHdr.Get("X-Goog-Api-Key"))
	}
	if rHdr.Get("X-Goog-FieldMask") != "displayName,formattedAddress" {
		t.Fatalf("retrieve X-Goog-FieldMask = %q, want displayName,formattedAddress", rHdr.Get("X-Goog-FieldMask"))
	}

	// Street-only place detail avoids duplicating address prefix.
	retStreet, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderGooglePlaces, locationlookup.RetrieveRequest{
		PlaceID:      "ChIJ_Street_2",
		SessionToken: sessionToken,
	})
	if err != nil {
		t.Fatalf("Google Retrieve street error = %v", err)
	}
	if retStreet.Value != "1600 Pennsylvania Ave NW, Washington, DC 20500, USA" {
		t.Fatalf("retrieve street = %+v (must not duplicate address)", retStreet)
	}

	// 3. Invalid place_id rejected with zero network dials.
	beforeBadID := providerHits.Load()
	for _, badID := range []string{"", "../other", "a/b", "id?key=1", "id#frag"} {
		if _, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderGooglePlaces, locationlookup.RetrieveRequest{PlaceID: badID}); !errors.Is(err, locationlookup.ErrInvalidPlaceID) {
			t.Fatalf("Retrieve(%q) error = %v, want ErrInvalidPlaceID", badID, err)
		}
	}
	if providerHits.Load() != beforeBadID {
		t.Fatalf("invalid place_id triggered %d dials, want 0", providerHits.Load()-beforeBadID)
	}

	// 4. Redirects strictly rejected on BOTH Suggest and Retrieve with ZERO requests to redirect target.
	mu.Lock()
	mode = "redirect"
	mu.Unlock()
	fakeClock.Advance(5 * time.Second)
	if _, _, err := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: secretQuery, Limit: 5, SessionToken: sessionToken}); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("redirect Suggest error = %v, want ErrDestination", err)
	}
	if _, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderGooglePlaces, locationlookup.RetrieveRequest{PlaceID: "ChIJ_Tamarind_1", SessionToken: sessionToken}); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("redirect Retrieve error = %v, want ErrDestination", err)
	}
	if evilHits.Load() != 0 {
		t.Fatalf("redirect target received %d requests, want 0 (credentials must never leak across redirects)", evilHits.Load())
	}

	// 5. Error redaction across 403, 400 API_KEY_INVALID, 429, 502, and transport errors.
	errCases := []struct {
		mode string
		want error
	}{
		{"unauthorized", locationlookup.ErrUnauthorized},
		{"api_key_invalid_400", locationlookup.ErrUnauthorized},
		{"rate_limited", locationlookup.ErrRateLimited},
		{"error_echo", locationlookup.ErrEndpointStatus},
	}
	for _, ec := range errCases {
		mu.Lock()
		mode = ec.mode
		mu.Unlock()
		fakeClock.Advance(5 * time.Second)
		_, _, sErr := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: secretQuery, Limit: 5})
		if !errors.Is(sErr, ec.want) {
			t.Fatalf("Suggest mode=%s error = %v, want %v", ec.mode, sErr, ec.want)
		}
		if strings.Contains(sErr.Error(), apiKey) || strings.Contains(sErr.Error(), secretQuery) {
			t.Fatalf("Suggest mode=%s error leaked secret: %q", ec.mode, sErr.Error())
		}
		_, rErr := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderGooglePlaces, locationlookup.RetrieveRequest{PlaceID: "ChIJ_Tamarind_1", SessionToken: sessionToken})
		if !errors.Is(rErr, ec.want) {
			t.Fatalf("Retrieve mode=%s error = %v, want %v", ec.mode, rErr, ec.want)
		}
		if strings.Contains(rErr.Error(), apiKey) || strings.Contains(rErr.Error(), secretQuery) {
			t.Fatalf("Retrieve mode=%s error leaked secret: %q", ec.mode, rErr.Error())
		}
	}

	svc.Close()
	dialFail.Store(true)
	fakeClock.Advance(5 * time.Second)
	_, _, dErr := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: secretQuery, Limit: 5})
	if !errors.Is(dErr, locationlookup.ErrRequestFailed) {
		t.Fatalf("dial failure Suggest error = %v, want ErrRequestFailed", dErr)
	}
	if strings.Contains(dErr.Error(), apiKey) || strings.Contains(dErr.Error(), secretQuery) {
		t.Fatalf("dial failure error leaked secret: %q", dErr.Error())
	}
	dialFail.Store(false)

	// 6. Probe checks: ok, missing key, unauthorized, external_lookups.enabled=false.
	mu.Lock()
	mode = "ok"
	mu.Unlock()
	okProbe := svc.Probe(t.Context(), config.LocationLookupProviderGooglePlaces, "", apiKey)
	if !okProbe.OK || okProbe.ResultCount != 2 || okProbe.SampleLocation != "Tamarind Tree, South Jackson Street, Seattle, WA, USA" {
		t.Fatalf("google_places Probe = %+v", okProbe)
	}

	beforeEmpty := providerHits.Load()
	noKeyProbe := svc.Probe(t.Context(), config.LocationLookupProviderGooglePlaces, "", "")
	if noKeyProbe.OK || noKeyProbe.ErrorCode != "not_configured" || providerHits.Load() != beforeEmpty {
		t.Fatalf("empty key Probe = %+v (dials=%d)", noKeyProbe, providerHits.Load()-beforeEmpty)
	}

	mu.Lock()
	mode = "api_key_invalid_400"
	mu.Unlock()
	unauthProbe := svc.Probe(t.Context(), config.LocationLookupProviderGooglePlaces, "", apiKey)
	if unauthProbe.OK || unauthProbe.ErrorCode != "unauthorized" || strings.Contains(unauthProbe.Error, apiKey) {
		t.Fatalf("unauthorized Probe = %+v", unauthProbe)
	}

	// Logs must never contain the API key or typed query string.
	if logs := logBuf.String(); strings.Contains(logs, apiKey) || strings.Contains(logs, secretQuery) {
		t.Fatalf("logs leaked sensitive data: %s", logs)
	}
}

func TestMapboxAdapterSuggestRetrieveRedirectRedactionAndProbe(t *testing.T) {
	t.Parallel()

	const (
		accessToken  = "pk.eyJ1IjoidGVzdC1tYXBib3gtc2VjcmV0LXRva2VuLTc3MzEifQ.fake"
		sessionToken = "6ba7b810-9dad-11d1-80b4-00c04fd430c8"
		secretQuery  = "Tamarind secret-mapbox-query-4422"
	)

	var (
		mu                  sync.Mutex
		mode                = "ok"
		lastSuggestPath     string
		lastSuggestParams   url.Values
		lastSuggestHeaders  http.Header
		lastRetrievePath    string
		lastRetrieveParams  url.Values
		lastRetrieveHeaders http.Header
		providerHits        atomic.Int32
		evilHits            atomic.Int32
		dialFail            atomic.Bool
	)

	mapboxHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		providerHits.Add(1)
		mu.Lock()
		curMode := mode
		mu.Unlock()

		switch curMode {
		case "redirect":
			http.Redirect(w, r, "https://evil.example.com/steal", http.StatusFound)
			return
		case "unauthorized":
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte("invalid access_token=" + accessToken + " q=" + secretQuery))
			return
		case "forbidden":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("forbidden token " + accessToken))
			return
		case "rate_limited":
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte("rate limited " + accessToken))
			return
		case "error_echo":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("mapbox 502 token=" + accessToken + " q=" + secretQuery))
			return
		}

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/search/searchbox/v1/suggest":
			mu.Lock()
			lastSuggestPath = r.URL.Path
			lastSuggestParams = r.URL.Query()
			lastSuggestHeaders = r.Header.Clone()
			mu.Unlock()

			// Mapbox Search Box requires session_token on every /suggest call.
			if r.URL.Query().Get("session_token") == "" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"message":"session_token is required"}`))
				return
			}

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"suggestions": []map[string]any{
					{
						// Non-place category rows (e.g. "Coffee") must be skipped defensively.
						"mapbox_id":    "category_coffee",
						"name":         "Coffee",
						"feature_type": "category",
					},
					{
						"mapbox_id":       "dXJuOm1ieHBvaTp0YW1hcmluZA",
						"name":            "Tamarind Tree",
						"address":         "1036 S Jackson St",
						"full_address":    "1036 S Jackson St, Seattle, WA 98104, United States",
						"place_formatted": "Seattle, WA 98104, United States",
						"feature_type":    "poi",
					},
					{
						"mapbox_id":       "dXJuOm1ieHBvaTp2aWN0cm9sYQ",
						"name":            "Victrola Coffee",
						"address":         "411 15th Ave E",
						"place_formatted": "Seattle, WA 98112",
						"feature_type":    "poi",
					},
					{
						"mapbox_id":       "dXJuOm1ieGFkcjoxNjAw",
						"name":            "1600 Pennsylvania Ave NW",
						"full_address":    "1600 Pennsylvania Ave NW, Washington, DC 20500, United States",
						"place_formatted": "Washington, DC 20500, United States",
						"feature_type":    "address",
					},
				},
			})

		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/search/searchbox/v1/retrieve/"):
			mu.Lock()
			lastRetrievePath = r.URL.Path
			lastRetrieveParams = r.URL.Query()
			lastRetrieveHeaders = r.Header.Clone()
			mu.Unlock()

			if r.URL.Query().Get("session_token") == "" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"message":"session_token is required"}`))
				return
			}

			mapboxID := strings.TrimPrefix(r.URL.Path, "/search/searchbox/v1/retrieve/")
			w.Header().Set("Content-Type", "application/json")
			switch mapboxID {
			case "dXJuOm1ieHBvaTp0YW1hcmluZA":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"type": "FeatureCollection",
					"features": []map[string]any{
						{
							"type": "Feature",
							"properties": map[string]any{
								"name":            "Tamarind Tree",
								"address":         "1036 S Jackson St",
								"full_address":    "1036 S Jackson St, Seattle, WA 98104, United States",
								"place_formatted": "Seattle, WA 98104, United States",
								"feature_type":    "poi",
							},
						},
					},
				})
			case "dXJuOm1ieHBvaTp2aWN0cm9sYQ":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"type": "FeatureCollection",
					"features": []map[string]any{
						{
							"type": "Feature",
							"properties": map[string]any{
								"name":            "Victrola Coffee",
								"address":         "411 15th Ave E",
								"place_formatted": "Seattle, WA 98112",
								"feature_type":    "poi",
							},
						},
					},
				})
			case "dXJuOm1ieGFkcjoxNjAw":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"type": "FeatureCollection",
					"features": []map[string]any{
						{
							"type": "Feature",
							"properties": map[string]any{
								"name":            "1600 Pennsylvania Ave NW",
								"full_address":    "1600 Pennsylvania Ave NW, Washington, DC 20500, United States",
								"place_formatted": "Washington, DC 20500, United States",
								"feature_type":    "address",
							},
						},
					},
				})
			case "dXJuOm1ieHBvaTpicm9hZHdheQ":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"type": "FeatureCollection",
					"features": []map[string]any{
						{
							"type": "Feature",
							"properties": map[string]any{
								"name":         "Broadway",
								"full_address": "123 Broadway, New York, NY 10006",
								"feature_type": "poi",
							},
						},
					},
				})
			case "empty_features":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"type":     "FeatureCollection",
					"features": []any{},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	evilHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHits.Add(1)
		w.WriteHeader(http.StatusOK)
	})

	mapboxSrv, mapboxRoots := newCertTLSServer(t, []string{"api.mapbox.com"}, mapboxHandler)
	evilSrv, _ := newCertTLSServer(t, []string{"evil.example.com"}, evilHandler)

	netHook := outbound.Network{
		RootCAs: mapboxRoots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "api.mapbox.com.":
				return []netip.Addr{netip.MustParseAddr("104.18.10.20")}, nil
			case "evil.example.com.":
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			default:
				return nil, errors.New("unexpected host: " + host)
			}
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			if dialFail.Load() {
				return nil, errors.New("simulated network dial failure")
			}
			host, _, _ := net.SplitHostPort(address)
			if host == "93.184.216.34" {
				return (&net.Dialer{}).DialContext(ctx, network, evilSrv.Listener.Addr().String())
			}
			return (&net.Dialer{}).DialContext(ctx, network, mapboxSrv.Listener.Addr().String())
		},
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	fakeClock := clock.NewFake(time.Date(2027, 5, 1, 12, 0, 0, 0, time.UTC))

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_LOCATION_LOOKUP_ENABLED":  "true",
			"OUTPOST_LOCATION_LOOKUP_PROVIDER": "mapbox",
			"OUTPOST_LOCATION_LOOKUP_API_KEY":  accessToken,
		},
	})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}

	svc := locationlookup.NewService(locationlookup.Options{
		Config:  func() *config.Config { return cfg },
		Clock:   fakeClock,
		Logger:  logger,
		Network: netHook,
	})
	t.Cleanup(svc.Close)

	// 1. Suggest sends typed text + session_token + access_token + limit (capped at 10) ONLY.
	items, attr, err := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{
		Query:        secretQuery,
		Limit:        15,
		SessionToken: sessionToken,
	})
	if err != nil {
		t.Fatalf("Mapbox Suggest error = %v", err)
	}
	if attr.Provider != config.LocationLookupProviderMapbox || attr.Label != "Suggestions from Mapbox" {
		t.Fatalf("attribution = %+v", attr)
	}
	if len(items) != 3 {
		t.Fatalf("got %d items (%+v), want 3", len(items), items)
	}
	if items[0].Label != "Tamarind Tree" ||
		items[0].Value != "Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104, United States" ||
		items[0].Subtitle != "1036 S Jackson St, Seattle, WA 98104, United States" ||
		items[0].Retrieve == nil ||
		items[0].Retrieve.Provider != config.LocationLookupProviderMapbox ||
		items[0].Retrieve.PlaceID != "dXJuOm1ieHBvaTp0YW1hcmluZA" ||
		items[0].Retrieve.SessionToken != sessionToken {
		t.Fatalf("mapbox item[0] = %+v", items[0])
	}
	if items[1].Value != "Victrola Coffee, 411 15th Ave E, Seattle, WA 98112" {
		t.Fatalf("mapbox fallback address item[1] = %+v", items[1])
	}
	if items[2].Value != "1600 Pennsylvania Ave NW, Washington, DC 20500, United States" {
		t.Fatalf("mapbox street item[2] = %+v (must not duplicate street)", items[2])
	}

	mu.Lock()
	sPath, sParams, sHdr := lastSuggestPath, lastSuggestParams, lastSuggestHeaders.Clone()
	mu.Unlock()
	if sPath != "/search/searchbox/v1/suggest" {
		t.Fatalf("suggest path = %q", sPath)
	}
	if sParams.Get("q") != secretQuery ||
		sParams.Get("types") != "poi,address,place,locality,neighborhood,street,postcode" ||
		sParams.Get("access_token") != accessToken ||
		sParams.Get("session_token") != sessionToken ||
		sParams.Get("limit") != "10" {
		t.Fatalf("suggest params = %v", sParams)
	}
	for k := range sParams {
		switch k {
		case "q", "types", "access_token", "session_token", "limit":
		default:
			t.Fatalf("unexpected query param %q sent to Mapbox (must be typed text only)", k)
		}
	}
	if sHdr.Get("Referer") != "" || sHdr.Get("X-Forwarded-For") != "" {
		t.Fatalf("unexpected privacy-leaking headers: Referer=%q XFF=%q", sHdr.Get("Referer"), sHdr.Get("X-Forwarded-For"))
	}

	// 1a. Oversize Mapbox query (>256 runes, including multi-byte UTF-8) is clamped cleanly to 256 runes.
	longQuery := strings.Repeat("é", 270)
	if _, _, err := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{
		Query:        longQuery,
		Limit:        5,
		SessionToken: sessionToken,
	}); err != nil {
		t.Fatalf("Mapbox Suggest long query error = %v", err)
	}
	mu.Lock()
	clampedQ := lastSuggestParams.Get("q")
	mu.Unlock()
	if !utf8.ValidString(clampedQ) || utf8.RuneCountInString(clampedQ) != 256 {
		t.Fatalf("clamped Mapbox query runes = %d (valid=%v), want 256", utf8.RuneCountInString(clampedQ), utf8.ValidString(clampedQ))
	}

	// 1b. When client omits session_token, Mapbox generates a fallback session_token and echoes it in Retrieve.
	noTokItems, _, err := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{
		Query: "Tamarind Tree",
		Limit: 5,
	})
	if err != nil {
		t.Fatalf("Mapbox Suggest without session_token error = %v", err)
	}
	if len(noTokItems) == 0 || noTokItems[0].Retrieve == nil || noTokItems[0].Retrieve.SessionToken == "" {
		t.Fatalf("expected auto-generated session_token echoed in RetrieveRef, got %+v", noTokItems)
	}

	// 2. Retrieve resolves full details and formats cleanly via FormatBusinessLocation.
	ret, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderMapbox, locationlookup.RetrieveRequest{
		PlaceID:      "dXJuOm1ieHBvaTp0YW1hcmluZA",
		SessionToken: sessionToken,
	})
	if err != nil {
		t.Fatalf("Mapbox Retrieve business error = %v", err)
	}
	if ret.Value != "Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104, United States" ||
		ret.Label != "Tamarind Tree" ||
		ret.Subtitle != "1036 S Jackson St, Seattle, WA 98104, United States" ||
		ret.Attribution.Provider != config.LocationLookupProviderMapbox ||
		ret.Attribution.Label != "Suggestions from Mapbox" {
		t.Fatalf("retrieve business = %+v", ret)
	}
	mu.Lock()
	rPath, rParams, rHdr := lastRetrievePath, lastRetrieveParams, lastRetrieveHeaders.Clone()
	mu.Unlock()
	if rPath != "/search/searchbox/v1/retrieve/dXJuOm1ieHBvaTp0YW1hcmluZA" ||
		rParams.Get("access_token") != accessToken ||
		rParams.Get("session_token") != sessionToken ||
		len(rParams) != 2 {
		t.Fatalf("retrieve request = %s params=%v", rPath, rParams)
	}
	if rHdr.Get("Referer") != "" {
		t.Fatalf("retrieve Referer = %q, want empty", rHdr.Get("Referer"))
	}

	retFallback, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderMapbox, locationlookup.RetrieveRequest{
		PlaceID:      "dXJuOm1ieHBvaTp2aWN0cm9sYQ",
		SessionToken: sessionToken,
	})
	if err != nil || retFallback.Value != "Victrola Coffee, 411 15th Ave E, Seattle, WA 98112" {
		t.Fatalf("retrieve fallback = (%+v, %v)", retFallback, err)
	}

	retStreet, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderMapbox, locationlookup.RetrieveRequest{
		PlaceID:      "dXJuOm1ieGFkcjoxNjAw",
		SessionToken: sessionToken,
	})
	if err != nil || retStreet.Value != "1600 Pennsylvania Ave NW, Washington, DC 20500, United States" {
		t.Fatalf("retrieve street = (%+v, %v)", retStreet, err)
	}

	retBroadway, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderMapbox, locationlookup.RetrieveRequest{
		PlaceID:      "dXJuOm1ieHBvaTpicm9hZHdheQ",
		SessionToken: sessionToken,
	})
	if err != nil || retBroadway.Value != "Broadway, 123 Broadway, New York, NY 10006" {
		t.Fatalf("retrieve Broadway = (%+v, %v)", retBroadway, err)
	}

	if _, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderMapbox, locationlookup.RetrieveRequest{
		PlaceID:      "empty_features",
		SessionToken: sessionToken,
	}); !errors.Is(err, locationlookup.ErrInvalidResponse) {
		t.Fatalf("empty features Retrieve error = %v, want ErrInvalidResponse", err)
	}

	// 3. Invalid place_id rejected with zero network dials.
	beforeBadID := providerHits.Load()
	for _, badID := range []string{"", "../other", "a/b", "id?access_token=x", "id#frag"} {
		if _, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderMapbox, locationlookup.RetrieveRequest{PlaceID: badID}); !errors.Is(err, locationlookup.ErrInvalidPlaceID) {
			t.Fatalf("Retrieve(%q) error = %v, want ErrInvalidPlaceID", badID, err)
		}
	}
	if providerHits.Load() != beforeBadID {
		t.Fatalf("invalid place_id triggered %d dials, want 0", providerHits.Load()-beforeBadID)
	}

	// 4. Redirects strictly rejected on BOTH Suggest and Retrieve with ZERO requests to redirect target
	// (access_token query param MUST NEVER leak across redirects).
	mu.Lock()
	mode = "redirect"
	mu.Unlock()
	fakeClock.Advance(5 * time.Second)
	if _, _, err := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: secretQuery, Limit: 5, SessionToken: sessionToken}); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("redirect Suggest error = %v, want ErrDestination", err)
	}
	if _, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderMapbox, locationlookup.RetrieveRequest{PlaceID: "dXJuOm1ieHBvaTp0YW1hcmluZA", SessionToken: sessionToken}); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("redirect Retrieve error = %v, want ErrDestination", err)
	}
	if evilHits.Load() != 0 {
		t.Fatalf("redirect target received %d requests, want 0 (access_token must never leak across redirects)", evilHits.Load())
	}

	// 5. Error redaction across 401, 403, 429, 502, and transport (*url.Error with ?access_token=...) failures.
	errCases := []struct {
		mode string
		want error
	}{
		{"unauthorized", locationlookup.ErrUnauthorized},
		{"forbidden", locationlookup.ErrUnauthorized},
		{"rate_limited", locationlookup.ErrRateLimited},
		{"error_echo", locationlookup.ErrEndpointStatus},
	}
	for _, ec := range errCases {
		mu.Lock()
		mode = ec.mode
		mu.Unlock()
		fakeClock.Advance(5 * time.Second)
		_, _, sErr := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: secretQuery, Limit: 5, SessionToken: sessionToken})
		if !errors.Is(sErr, ec.want) {
			t.Fatalf("Suggest mode=%s error = %v, want %v", ec.mode, sErr, ec.want)
		}
		if strings.Contains(sErr.Error(), accessToken) || strings.Contains(sErr.Error(), secretQuery) {
			t.Fatalf("Suggest mode=%s error leaked secret: %q", ec.mode, sErr.Error())
		}
		_, rErr := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderMapbox, locationlookup.RetrieveRequest{PlaceID: "dXJuOm1ieHBvaTp0YW1hcmluZA", SessionToken: sessionToken})
		if !errors.Is(rErr, ec.want) {
			t.Fatalf("Retrieve mode=%s error = %v, want %v", ec.mode, rErr, ec.want)
		}
		if strings.Contains(rErr.Error(), accessToken) || strings.Contains(rErr.Error(), secretQuery) {
			t.Fatalf("Retrieve mode=%s error leaked secret: %q", ec.mode, rErr.Error())
		}
	}

	svc.Close()
	dialFail.Store(true)
	fakeClock.Advance(5 * time.Second)
	_, _, dErr := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: secretQuery, Limit: 5, SessionToken: sessionToken})
	if !errors.Is(dErr, locationlookup.ErrRequestFailed) {
		t.Fatalf("dial failure Suggest error = %v, want ErrRequestFailed", dErr)
	}
	if strings.Contains(dErr.Error(), accessToken) || strings.Contains(dErr.Error(), secretQuery) {
		t.Fatalf("dial failure Suggest error leaked access_token or query: %q", dErr.Error())
	}
	_, dRetErr := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderMapbox, locationlookup.RetrieveRequest{PlaceID: "dXJuOm1ieHBvaTp0YW1hcmluZA", SessionToken: sessionToken})
	if !errors.Is(dRetErr, locationlookup.ErrRequestFailed) {
		t.Fatalf("dial failure Retrieve error = %v, want ErrRequestFailed", dRetErr)
	}
	if strings.Contains(dRetErr.Error(), accessToken) {
		t.Fatalf("dial failure Retrieve error leaked access_token: %q", dRetErr.Error())
	}
	dialFail.Store(false)

	// 6. Probe checks: ok, missing key, unauthorized, external_lookups.enabled=false.
	mu.Lock()
	mode = "ok"
	mu.Unlock()
	okProbe := svc.Probe(t.Context(), config.LocationLookupProviderMapbox, "", accessToken)
	if !okProbe.OK || okProbe.ResultCount != 3 || okProbe.SampleLocation != "Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104, United States" {
		t.Fatalf("mapbox Probe = %+v", okProbe)
	}

	beforeEmpty := providerHits.Load()
	noKeyProbe := svc.Probe(t.Context(), config.LocationLookupProviderMapbox, "", "")
	if noKeyProbe.OK || noKeyProbe.ErrorCode != "not_configured" || providerHits.Load() != beforeEmpty {
		t.Fatalf("empty key Probe = %+v (dials=%d)", noKeyProbe, providerHits.Load()-beforeEmpty)
	}

	mu.Lock()
	mode = "unauthorized"
	mu.Unlock()
	unauthProbe := svc.Probe(t.Context(), config.LocationLookupProviderMapbox, "", accessToken)
	if unauthProbe.OK || unauthProbe.ErrorCode != "unauthorized" || strings.Contains(unauthProbe.Error, accessToken) {
		t.Fatalf("unauthorized Probe = %+v", unauthProbe)
	}

	disabledCfg, err := config.Resolve(config.Input{
		DBSettings: map[string]string{config.ExternalLookupsEnabledKey: "false"},
	})
	if err != nil {
		t.Fatalf("Resolve disabled: %v", err)
	}
	disabledSvc := locationlookup.NewService(locationlookup.Options{
		Config:  func() *config.Config { return disabledCfg },
		Clock:   fakeClock,
		Logger:  logger,
		Network: netHook,
	})
	t.Cleanup(disabledSvc.Close)
	beforeDisabled := providerHits.Load()
	disabledProbe := disabledSvc.Probe(t.Context(), config.LocationLookupProviderMapbox, "", accessToken)
	if disabledProbe.OK || disabledProbe.ErrorCode != "external_lookups_disabled" || providerHits.Load() != beforeDisabled {
		t.Fatalf("disabled Probe = %+v (dials=%d)", disabledProbe, providerHits.Load()-beforeDisabled)
	}

	// Logs must never contain the access token or typed query string.
	if logs := logBuf.String(); strings.Contains(logs, accessToken) || strings.Contains(logs, secretQuery) {
		t.Fatalf("logs leaked sensitive data: %s", logs)
	}
}
