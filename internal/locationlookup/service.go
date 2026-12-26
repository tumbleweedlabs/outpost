package locationlookup

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// minOutsideQueryRunes avoids firing external requests for empty or single-
	// character inputs while still allowing short city/address prefixes.
	minOutsideQueryRunes = 2
	// probeQuery is a fixed, benign public place name used for Admin "Test lookup"
	// probes so no user text is ever involved.
	probeQuery = "Seattle"
)

// Options configures the outside location lookup Service.
type Options struct {
	Config             func() *config.Config
	DecryptAPIKey      func(ctx context.Context, recordID, purpose, encodedEnvelope string) ([]byte, error)
	LoadPrivateOrigins func(context.Context) ([]string, error)
	Clock              clock.Clock
	Logger             *slog.Logger
	Network            outbound.Network
}

// Service manages outside location lookup providers, vetted outbound HTTP
// clients, server-side rate limiting, and Admin probe diagnostics.
type Service struct {
	cfgFn              func() *config.Config
	decryptAPIKey      func(ctx context.Context, recordID, purpose, encodedEnvelope string) ([]byte, error)
	loadPrivateOrigins func(context.Context) ([]string, error)
	clock              clock.Clock
	logger             *slog.Logger
	network            outbound.Network
	publicClient       *http.Client
	selfHostedClient   *http.Client
	limiter            *rateLimiter
}

// NewService constructs an outside location lookup Service with dedicated
// public (HTTPS-only, redirects disabled) and self-hosted (Option B) outbound
// HTTP clients.
func NewService(opts Options) *Service {
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		cfgFn:              opts.Config,
		decryptAPIKey:      opts.DecryptAPIKey,
		loadPrivateOrigins: opts.LoadPrivateOrigins,
		clock:              clk,
		logger:             logger,
		network:            opts.Network,
		publicClient:       outbound.NewLocationPublicClient(opts.Network),
		selfHostedClient:   outbound.NewLocationSelfHostedClient(opts.Network, opts.LoadPrivateOrigins),
		limiter:            newRateLimiter(clk),
	}
}

// Close releases idle keep-alive connections held by outbound HTTP clients.
func (s *Service) Close() {
	if s == nil {
		return
	}
	if s.publicClient != nil {
		s.publicClient.CloseIdleConnections()
	}
	if s.selfHostedClient != nil {
		s.selfHostedClient.CloseIdleConnections()
	}
}

func (s *Service) activeConfig() *config.Config {
	if s == nil || s.cfgFn == nil {
		return nil
	}
	return s.cfgFn()
}

func (s *Service) buildProvider(ctx context.Context, providerID config.LocationLookupProvider, selfHostedURL, apiKey string, timeout time.Duration) (Provider, error) {
	switch providerID {
	case config.LocationLookupProviderPhotonPublic:
		return newPhotonProvider(providerID, PhotonPublicBaseURL, s.publicClient, timeout), nil
	case config.LocationLookupProviderPhotonSelfHosted:
		if strings.TrimSpace(selfHostedURL) == "" {
			return nil, ErrNotConfigured
		}
		return newPhotonProvider(providerID, selfHostedURL, s.selfHostedClient, timeout), nil
	case config.LocationLookupProviderGooglePlaces:
		if strings.TrimSpace(apiKey) == "" {
			return nil, ErrNotConfigured
		}
		return newGooglePlacesProvider(apiKey, s.publicClient, timeout), nil
	case config.LocationLookupProviderMapbox:
		if strings.TrimSpace(apiKey) == "" {
			return nil, ErrNotConfigured
		}
		return newMapboxProvider(apiKey, s.publicClient, timeout), nil
	default:
		return nil, ErrNotConfigured
	}
}

func (s *Service) resolveActiveAPIKey(ctx context.Context, cfg *config.Config) (string, error) {
	if cfg == nil || !cfg.LocationLookup.Provider.RequiresAPIKey() {
		return "", nil
	}
	var decrypt func(recordID, purpose, encodedEnvelope string) ([]byte, error)
	if s.decryptAPIKey != nil {
		decrypt = func(recordID, purpose, encodedEnvelope string) ([]byte, error) {
			return s.decryptAPIKey(ctx, recordID, purpose, encodedEnvelope)
		}
	}
	return cfg.ResolveLocationLookupAPIKey(decrypt)
}

// Suggest queries the active outside location provider for workspaceID. Callers
// MUST enforce Admin + User double-gating before invoking Suggest.
// Never logs or returns typed query text or API keys.
func (s *Service) Suggest(ctx context.Context, workspaceID string, req SuggestRequest) ([]Suggestion, Attribution, error) {
	cfg := s.activeConfig()
	if cfg == nil || !cfg.ExternalLookupsEnabled || !cfg.LocationLookup.Ready() {
		return nil, Attribution{}, nil
	}
	providerID := cfg.LocationLookup.Provider
	attr := AttributionFor(providerID)

	trimmed := strings.TrimSpace(req.Query)
	if utf8.RuneCountInString(trimmed) < minOutsideQueryRunes {
		return nil, attr, nil
	}

	if !s.limiter.Allow(providerID, workspaceID) {
		return nil, attr, ErrRateLimited
	}

	apiKey, err := s.resolveActiveAPIKey(ctx, cfg)
	if err != nil {
		return nil, attr, ErrNotConfigured
	}
	prov, err := s.buildProvider(ctx, providerID, cfg.LocationLookup.SelfHostedURL, apiKey, defaultSuggestTimeout)
	if err != nil {
		return nil, attr, err
	}

	items, err := prov.Suggest(ctx, SuggestRequest{
		Query:        trimmed,
		Limit:        req.Limit,
		SessionToken: sanitizeSessionToken(req.SessionToken),
	})
	if err != nil {
		return nil, attr, err
	}
	return items, attr, nil
}

// Retrieve resolves a two-step outside place reference for workspaceID using
// the active configured provider. Callers MUST enforce Admin + User
// double-gating before invoking Retrieve.
func (s *Service) Retrieve(ctx context.Context, workspaceID string, requestedProvider config.LocationLookupProvider, req RetrieveRequest) (RetrieveResult, error) {
	cfg := s.activeConfig()
	if cfg == nil || !cfg.ExternalLookupsEnabled || !cfg.LocationLookup.Ready() {
		return RetrieveResult{}, ErrNotConfigured
	}
	activeProvider := cfg.LocationLookup.Provider
	if requestedProvider != activeProvider {
		return RetrieveResult{}, ErrProviderMismatch
	}
	// Short-circuit single-step providers before touching the rate limiter or network.
	if activeProvider == config.LocationLookupProviderPhotonPublic || activeProvider == config.LocationLookupProviderPhotonSelfHosted {
		return RetrieveResult{}, ErrRetrieveNotSupported
	}
	placeID, err := validatePlaceID(req.PlaceID)
	if err != nil {
		return RetrieveResult{}, err
	}
	if !s.limiter.Allow(activeProvider, workspaceID) {
		return RetrieveResult{}, ErrRateLimited
	}

	apiKey, err := s.resolveActiveAPIKey(ctx, cfg)
	if err != nil {
		return RetrieveResult{}, ErrNotConfigured
	}
	prov, err := s.buildProvider(ctx, activeProvider, cfg.LocationLookup.SelfHostedURL, apiKey, defaultSuggestTimeout)
	if err != nil {
		return RetrieveResult{}, err
	}
	return prov.Retrieve(ctx, RetrieveRequest{
		PlaceID:      placeID,
		SessionToken: sanitizeSessionToken(req.SessionToken),
	})
}

// Probe runs an Admin "Test lookup" connectivity check against targetProvider
// using a fixed benign public query ("Seattle") without persisting any settings
// or logging API keys.
func (s *Service) Probe(ctx context.Context, targetProvider config.LocationLookupProvider, selfHostedURL, apiKey string) ProbeResult {
	start := time.Now()
	result := ProbeResult{
		Provider: targetProvider,
	}

	if cfg := s.activeConfig(); cfg != nil && !cfg.ExternalLookupsEnabled {
		result.LatencyMS = time.Since(start).Milliseconds()
		result.ErrorCode = "external_lookups_disabled"
		result.Error = "Optional external lookups are disabled for this Instance. Enable them before testing outside location lookup."
		return result
	}

	normalizedURL := strings.TrimSpace(selfHostedURL)
	if targetProvider == config.LocationLookupProviderPhotonSelfHosted {
		if normalizedURL == "" {
			result.LatencyMS = time.Since(start).Milliseconds()
			result.ErrorCode = "not_configured"
			result.Error = "Enter a self-hosted Photon URL before testing."
			return result
		}
		parsed, err := outbound.LocationSelfHostedURL(normalizedURL)
		if err != nil {
			result.LatencyMS = time.Since(start).Milliseconds()
			if errors.Is(err, outbound.ErrDestination) {
				result.ErrorCode = "destination_blocked"
				result.Error = outbound.ErrDestination.Error()
			} else {
				result.ErrorCode = "invalid_url"
				result.Error = outbound.ErrURL.Error()
			}
			return result
		}
		normalizedURL = strings.TrimRight(parsed.String(), "/")
		result.Host = parsed.Hostname()
	}

	prov, err := s.buildProvider(ctx, targetProvider, normalizedURL, apiKey, defaultProbeTimeout)
	if err != nil {
		result.LatencyMS = time.Since(start).Milliseconds()
		switch {
		case errors.Is(err, ErrProviderNotImplemented):
			result.ErrorCode = "provider_not_supported"
			result.Error = "This outside location provider is not yet available on this server."
		default:
			result.ErrorCode = "not_configured"
			if targetProvider.RequiresAPIKey() {
				result.Error = "Enter an API key or access token before testing."
			} else {
				result.Error = "Configure the required provider settings before testing."
			}
		}
		return result
	}

	if targetProvider == config.LocationLookupProviderPhotonPublic && !s.limiter.Allow(targetProvider, "") {
		result.LatencyMS = time.Since(start).Milliseconds()
		result.ErrorCode = "rate_limited"
		result.Error = "Too many test lookups to Photon (Public). Wait a moment and try again."
		return result
	}

	items, probeErr := prov.Suggest(ctx, SuggestRequest{
		Query: probeQuery,
		Limit: 3,
	})
	result.LatencyMS = time.Since(start).Milliseconds()
	if probeErr == nil {
		result.OK = true
		result.ResultCount = len(items)
		if len(items) > 0 {
			result.SampleLocation = items[0].Value
		}
		return result
	}

	s.classifyProbeError(ctx, &result, probeErr, normalizedURL)
	return result
}

func (s *Service) classifyProbeError(ctx context.Context, result *ProbeResult, probeErr error, normalizedSelfHostedURL string) {
	switch {
	case errors.Is(probeErr, outbound.ErrDestination):
		if result.Provider == config.LocationLookupProviderPhotonSelfHosted && normalizedSelfHostedURL != "" {
			var origins []string
			if s.loadPrivateOrigins != nil {
				origins, _ = s.loadPrivateOrigins(ctx)
			}
			policy := outbound.Policy{
				PrivateOrigins: origins,
				Network:        s.network,
			}
			privBlocked, insecureHTTP, privOrigin := outbound.ClassifyLocationSelfHostedBlock(ctx, normalizedSelfHostedURL, policy)
			if privBlocked {
				result.PrivateOriginBlocked = true
				result.PrivateOrigin = privOrigin
				result.ErrorCode = "private_origin_blocked"
				result.Error = fmt.Sprintf(
					"This private or Docker origin (%s) is blocked by the outbound policy. Approve it in Connected accounts -> Servers on your own network.",
					privOrigin,
				)
				return
			}
			if insecureHTTP {
				result.ErrorCode = "insecure_http"
				result.Error = "Public self-hosted Photon endpoints must use HTTPS."
				return
			}
		}
		result.ErrorCode = "destination_blocked"
		result.Error = outbound.ErrDestination.Error()
	case errors.Is(probeErr, ErrUnauthorized):
		result.ErrorCode = "unauthorized"
		result.Error = "The outside location provider rejected the API key (HTTP 401/403)."
	case errors.Is(probeErr, ErrRateLimited):
		result.ErrorCode = "rate_limited"
		result.Error = "The outside location provider rate-limited the probe request (HTTP 429)."
	case errors.Is(probeErr, ErrEndpointStatus):
		result.ErrorCode = "endpoint_error"
		result.Error = probeErr.Error()
	case errors.Is(probeErr, ErrInvalidResponse):
		result.ErrorCode = "invalid_response"
		result.Error = "The outside location provider returned an unexpected response format."
	case errors.Is(probeErr, context.DeadlineExceeded):
		result.ErrorCode = "timeout"
		result.Error = "The outside location provider timed out before responding."
	default:
		result.ErrorCode = "connection_failed"
		result.Error = "Could not connect to the outside location provider."
	}
}
