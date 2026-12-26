package locationlookup

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

const (
	// PhotonPublicBaseURL is the fixed HTTPS endpoint for Photon (Public).
	// Production code never accepts a test-only URL override or policy bypass.
	PhotonPublicBaseURL = "https://photon.komoot.io"

	photonMaxResponseBytes = 1 << 20 // 1 MiB
	photonSuggestTimeout   = 4 * time.Second
	photonProbeTimeout     = 8 * time.Second
	photonDefaultLimit     = 8
	photonMaxLimit         = 15
	photonUserAgent        = "Outpost"
)

type photonProvider struct {
	id      config.LocationLookupProvider
	baseURL string
	client  *http.Client
	timeout time.Duration
}

func newPhotonProvider(id config.LocationLookupProvider, baseURL string, client *http.Client, timeout time.Duration) *photonProvider {
	if timeout <= 0 {
		timeout = photonSuggestTimeout
	}
	return &photonProvider{
		id:      id,
		baseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		client:  client,
		timeout: timeout,
	}
}

func (p *photonProvider) ID() config.LocationLookupProvider {
	return p.id
}

func (p *photonProvider) Attribution() Attribution {
	return AttributionFor(p.id)
}

func (p *photonProvider) buildSuggestURL(query string, limit int) (string, error) {
	u, err := url.Parse(p.baseURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", ErrNotConfigured
	}
	if !strings.HasSuffix(strings.TrimRight(u.Path, "/"), "/api") {
		u.Path = strings.TrimRight(u.Path, "/") + "/api"
	}
	// Send typed text only (q + limit). Never attach GPS coordinates, lat/lon,
	// bounding boxes, or client IP headers.
	params := url.Values{}
	params.Set("q", query)
	params.Set("limit", strconv.Itoa(limit))
	u.RawQuery = params.Encode()
	return u.String(), nil
}

type photonFeatureCollection struct {
	Features []struct {
		Properties photonProperties `json:"properties"`
	} `json:"features"`
}

func (p *photonProvider) Suggest(ctx context.Context, req SuggestRequest) ([]Suggestion, error) {
	query := strings.TrimSpace(req.Query)
	if query == "" {
		return nil, nil
	}
	limit := req.Limit
	if limit <= 0 {
		limit = photonDefaultLimit
	}
	if limit > photonMaxLimit {
		limit = photonMaxLimit
	}

	targetURL, err := p.buildSuggestURL(query, limit)
	if err != nil {
		return nil, err
	}

	reqCtx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, ErrRequestFailed
	}
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("User-Agent", photonUserAgent)

	resp, err := p.client.Do(httpReq)
	if err != nil {
		return nil, SanitizeHTTPError(err)
	}
	defer resp.Body.Close()

	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, ErrUnauthorized
	case resp.StatusCode == http.StatusTooManyRequests:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, ErrRateLimited
	case resp.StatusCode < 200 || resp.StatusCode >= 300:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("%w (HTTP %d)", ErrEndpointStatus, resp.StatusCode)
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, photonMaxResponseBytes+1))
	if err != nil {
		return nil, ErrRequestFailed
	}
	if len(raw) > photonMaxResponseBytes {
		return nil, ErrInvalidResponse
	}

	var fc photonFeatureCollection
	if err := json.Unmarshal(raw, &fc); err != nil {
		return nil, ErrInvalidResponse
	}

	seen := make(map[string]struct{}, len(fc.Features))
	out := make([]Suggestion, 0, len(fc.Features))
	for _, feat := range fc.Features {
		val, label, subtitle := formatPhotonProperties(feat.Properties)
		if val == "" {
			continue
		}
		key := fts.NormalizeLocationKey(val)
		if key == "" {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, Suggestion{
			Value:    val,
			Label:    label,
			Subtitle: subtitle,
		})
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (p *photonProvider) Retrieve(_ context.Context, _ RetrieveRequest) (RetrieveResult, error) {
	return RetrieveResult{}, ErrRetrieveNotSupported
}
