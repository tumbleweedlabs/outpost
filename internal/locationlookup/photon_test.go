package locationlookup_test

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
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/locationlookup"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func newCertTLSServer(t *testing.T, dnsNames []string, handler http.Handler) (*httptest.Server, *x509.CertPool) {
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

func TestPhotonPublicSuggestFormatRedirectRateLimitAndRedaction(t *testing.T) {
	t.Parallel()

	var (
		mu             sync.Mutex
		lastQuery      string
		lastParamKeys  []string
		lastHeaders    http.Header
		mode           string
		requestCounter atomic.Int32
	)
	mode = "ok"

	photonHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestCounter.Add(1)
		mu.Lock()
		curMode := mode
		lastQuery = r.URL.Query().Get("q")
		lastParamKeys = lastParamKeys[:0]
		for k := range r.URL.Query() {
			lastParamKeys = append(lastParamKeys, k)
		}
		lastHeaders = r.Header.Clone()
		mu.Unlock()

		switch curMode {
		case "redirect":
			http.Redirect(w, r, "https://evil.example.com/leak", http.StatusFound)
			return
		case "error_echo":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("upstream failed for secret-query-marker-xyz and secret-key-marker"))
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
						"country":     "United States",
					},
				},
				{
					"type": "Feature",
					"properties": map[string]any{
						"housenumber": "1600",
						"street":      "Pennsylvania Ave NW",
						"city":        "Washington",
						"state":       "DC",
						"postcode":    "20500",
					},
				},
				{
					"type": "Feature",
					"properties": map[string]any{
						"name":    "Seattle",
						"city":    "Seattle",
						"state":   "Washington",
						"country": "United States",
					},
				},
				{
					// Business whose name matches its street name (with a house number)
					// must retain both business name and full street line.
					"type": "Feature",
					"properties": map[string]any{
						"name":        "Broadway",
						"housenumber": "123",
						"street":      "Broadway",
						"city":        "New York",
						"state":       "NY",
					},
				},
				{
					// Street-only feature with no house number and name == street
					// must NOT duplicate "Broadway, Broadway".
					"type": "Feature",
					"properties": map[string]any{
						"name":   "Broadway",
						"street": "Broadway",
						"city":   "New York",
						"state":  "NY",
					},
				},
			},
		})
	})

	tlsSrv, roots := newCertTLSServer(t, []string{"photon.komoot.io"}, photonHandler)
	var dials atomic.Int32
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
			return (&net.Dialer{}).DialContext(ctx, network, tlsSrv.Listener.Addr().String())
		},
	}

	fakeClock := clock.NewFake(time.Date(2027, 5, 1, 12, 0, 0, 0, time.UTC))
	cfg, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.LocationLookupEnabledKey:  "true",
			config.LocationLookupProviderKey: "photon_public",
		},
	})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}

	svc := locationlookup.NewService(locationlookup.Options{
		Config:  func() *config.Config { return cfg },
		Clock:   fakeClock,
		Network: netHook,
	})
	t.Cleanup(svc.Close)

	// 1. Short (<2 char) query makes zero outbound dials.
	items, attr, err := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: "T", Limit: 5})
	if err != nil {
		t.Fatalf("short query Suggest error = %v", err)
	}
	if len(items) != 0 || attr.Label != "Suggestions from Photon" || dials.Load() != 0 {
		t.Fatalf("short query got items=%d attr=%+v dials=%d", len(items), attr, dials.Load())
	}

	// 2. Normal suggest sends typed text only (q + limit, zero lat/lon/coords/Referer)
	// and formats businesses as "Name, Street Address".
	items, attr, err = svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: "Tamarind Tree", Limit: 8})
	if err != nil {
		t.Fatalf("Suggest error = %v", err)
	}
	if attr.Provider != config.LocationLookupProviderPhotonPublic || attr.Label != "Suggestions from Photon" {
		t.Fatalf("attribution = %+v", attr)
	}
	if len(items) != 5 {
		t.Fatalf("got %d items (%+v), want 5", len(items), items)
	}
	if items[0].Label != "Tamarind Tree" ||
		items[0].Value != "Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104, United States" ||
		items[0].Subtitle != "1036 S Jackson St, Seattle, WA 98104, United States" ||
		items[0].Retrieve != nil {
		t.Fatalf("business item[0] = %+v", items[0])
	}
	if items[1].Label != "1600 Pennsylvania Ave NW" ||
		items[1].Value != "1600 Pennsylvania Ave NW, Washington, DC 20500" {
		t.Fatalf("street item[1] = %+v", items[1])
	}
	if items[2].Label != "Seattle" ||
		items[2].Value != "Seattle, Washington, United States" {
		t.Fatalf("city item[2] = %+v (must not duplicate Seattle)", items[2])
	}
	if items[3].Label != "Broadway" ||
		items[3].Value != "Broadway, 123 Broadway, New York, NY" ||
		items[3].Subtitle != "123 Broadway, New York, NY" {
		t.Fatalf("business matching street name item[3] = %+v", items[3])
	}
	if items[4].Label != "Broadway" ||
		items[4].Value != "Broadway, New York, NY" ||
		items[4].Subtitle != "New York, NY" {
		t.Fatalf("street-only item[4] = %+v (must not duplicate Broadway)", items[4])
	}

	mu.Lock()
	gotQ := lastQuery
	gotKeys := append([]string(nil), lastParamKeys...)
	gotHdr := lastHeaders.Clone()
	mu.Unlock()
	if gotQ != "Tamarind Tree" {
		t.Fatalf("sent q = %q, want Tamarind Tree", gotQ)
	}
	for _, k := range gotKeys {
		if k != "q" && k != "limit" {
			t.Fatalf("unexpected query param %q sent to Photon (must be typed text only)", k)
		}
	}
	if gotHdr.Get("Referer") != "" || gotHdr.Get("X-Forwarded-For") != "" {
		t.Fatalf("unexpected privacy-leaking headers: Referer=%q XFF=%q", gotHdr.Get("Referer"), gotHdr.Get("X-Forwarded-For"))
	}

	// 3. Retrieve on single-step Photon returns ErrRetrieveNotSupported with zero extra requests.
	beforeRetrieve := requestCounter.Load()
	if _, err := svc.Retrieve(t.Context(), "ws_1", config.LocationLookupProviderPhotonPublic, locationlookup.RetrieveRequest{PlaceID: "abc"}); !errors.Is(err, locationlookup.ErrRetrieveNotSupported) {
		t.Fatalf("Retrieve error = %v, want ErrRetrieveNotSupported", err)
	}
	if requestCounter.Load() != beforeRetrieve {
		t.Fatalf("Retrieve on Photon triggered %d requests, want 0", requestCounter.Load()-beforeRetrieve)
	}

	// 4. Redirect is strictly blocked with ErrDestination.
	mu.Lock()
	mode = "redirect"
	mu.Unlock()
	if _, _, err := svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: "Redirect Test", Limit: 5}); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("redirect Suggest error = %v, want ErrDestination", err)
	}

	// 5. Upstream error never echoes query string or response body into error text.
	mu.Lock()
	mode = "error_echo"
	mu.Unlock()
	_, _, err = svc.Suggest(t.Context(), "ws_1", locationlookup.SuggestRequest{Query: "secret-query-marker-xyz", Limit: 5})
	if !errors.Is(err, locationlookup.ErrEndpointStatus) {
		t.Fatalf("upstream 502 error = %v, want ErrEndpointStatus", err)
	}
	if strings.Contains(err.Error(), "secret-query-marker-xyz") || strings.Contains(err.Error(), "secret-key-marker") {
		t.Fatalf("error leaked sensitive query or upstream body: %q", err.Error())
	}

	// 6. Server-side rate limiting on photon_public enforces exact burst (3 per workspace) without time.Sleep.
	mu.Lock()
	mode = "ok"
	mu.Unlock()
	fakeClock.Advance(10 * time.Second) // refill buckets completely
	beforeBurst := requestCounter.Load()
	var rateLimited int
	for i := 0; i < 6; i++ {
		_, _, err := svc.Suggest(t.Context(), "ws_rl", locationlookup.SuggestRequest{Query: "Seattle", Limit: 3})
		if errors.Is(err, locationlookup.ErrRateLimited) {
			rateLimited++
		} else if err != nil {
			t.Fatalf("burst call %d unexpected error = %v", i, err)
		}
	}
	if got := requestCounter.Load() - beforeBurst; got != 3 || rateLimited != 3 {
		t.Fatalf("6-call burst upstream hits=%d rateLimited=%d, want (3, 3)", got, rateLimited)
	}
	// Advancing the fake clock refills the bucket and allows the next call through.
	fakeClock.Advance(2 * time.Second)
	if _, _, err := svc.Suggest(t.Context(), "ws_rl", locationlookup.SuggestRequest{Query: "Seattle", Limit: 3}); err != nil {
		t.Fatalf("post-refill Suggest error = %v", err)
	}

	// 7. photon_public Probe applies the instance-global burst limit (4) under the fake clock.
	fakeClock.Advance(10 * time.Second)
	beforeProbeBurst := requestCounter.Load()
	var probeRateLimited int
	for i := 0; i < 6; i++ {
		pr := svc.Probe(t.Context(), config.LocationLookupProviderPhotonPublic, "", "")
		if pr.OK {
			continue
		}
		if pr.ErrorCode == "rate_limited" {
			probeRateLimited++
		} else {
			t.Fatalf("probe burst call %d unexpected failure: %+v", i, pr)
		}
	}
	if got := requestCounter.Load() - beforeProbeBurst; got != 4 || probeRateLimited != 2 {
		t.Fatalf("photon_public probe burst upstream hits=%d rateLimited=%d, want (4, 2)", got, probeRateLimited)
	}

	// 8. Probe refuses when top-level external_lookups.enabled == false with zero dials.
	disabledCfg, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.ExternalLookupsEnabledKey: "false",
		},
	})
	if err != nil {
		t.Fatalf("Resolve disabled: %v", err)
	}
	disabledSvc := locationlookup.NewService(locationlookup.Options{
		Config:  func() *config.Config { return disabledCfg },
		Clock:   fakeClock,
		Network: netHook,
	})
	t.Cleanup(disabledSvc.Close)
	beforeDisabled := requestCounter.Load()
	disabledProbe := disabledSvc.Probe(t.Context(), config.LocationLookupProviderPhotonPublic, "", "")
	if disabledProbe.OK || disabledProbe.ErrorCode != "external_lookups_disabled" {
		t.Fatalf("Probe when external_lookups.enabled=false = %+v, want external_lookups_disabled", disabledProbe)
	}
	if requestCounter.Load() != beforeDisabled {
		t.Fatalf("Probe made %d upstream requests while external_lookups.enabled=false, want 0", requestCounter.Load()-beforeDisabled)
	}
}

func TestPhotonSelfHostedOptionBAndProbe(t *testing.T) {
	t.Parallel()

	var lastPath atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastPath.Store(r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type": "FeatureCollection",
			"features": []map[string]any{
				{
					"type": "Feature",
					"properties": map[string]any{
						"name":        "Victrola Coffee Roasters",
						"housenumber": "411",
						"street":      "15th Ave E",
						"city":        "Seattle",
						"state":       "WA",
					},
				},
			},
		})
	}))
	t.Cleanup(srv.Close)

	var originsMu sync.Mutex
	var origins []string
	setOrigins := func(o []string) {
		originsMu.Lock()
		origins = append([]string(nil), o...)
		originsMu.Unlock()
	}
	loadOrigins := func(context.Context) ([]string, error) {
		originsMu.Lock()
		defer originsMu.Unlock()
		return append([]string(nil), origins...), nil
	}

	netHook := outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if host == "photon" {
				return []netip.Addr{netip.MustParseAddr("172.18.0.22")}, nil
			}
			return nil, errors.New("unknown host: " + host)
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}

	svc := locationlookup.NewService(locationlookup.Options{
		LoadPrivateOrigins: loadOrigins,
		Network:            netHook,
	})
	t.Cleanup(svc.Close)

	// 1. Loopback probe succeeds and avoids doubling /api when base URL already ends with /api.
	probe := svc.Probe(t.Context(), config.LocationLookupProviderPhotonSelfHosted, srv.URL+"/api", "")
	if !probe.OK || probe.ResultCount != 1 || probe.SampleLocation != "Victrola Coffee Roasters, 411 15th Ave E, Seattle, WA" {
		t.Fatalf("loopback probe = %+v", probe)
	}
	if got, _ := lastPath.Load().(string); got != "/api" {
		t.Fatalf("request path = %q, want /api (no /api/api)", got)
	}

	// 2. Unapproved Docker origin reports PrivateOriginBlocked=true with normalized origin.
	blockedProbe := svc.Probe(t.Context(), config.LocationLookupProviderPhotonSelfHosted, "http://photon:2322", "")
	if blockedProbe.OK || !blockedProbe.PrivateOriginBlocked || blockedProbe.PrivateOrigin != "http://photon:2322" || blockedProbe.ErrorCode != "private_origin_blocked" {
		t.Fatalf("unapproved Docker probe = %+v", blockedProbe)
	}

	// 3. Approving PrivateOrigin makes the probe succeed immediately.
	setOrigins([]string{"http://photon:2322"})
	okProbe := svc.Probe(t.Context(), config.LocationLookupProviderPhotonSelfHosted, "http://photon:2322", "")
	if !okProbe.OK || okProbe.ResultCount != 1 {
		t.Fatalf("approved Docker probe = %+v", okProbe)
	}
}
