package settings

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// LocationLookupFieldMeta reports the precedence source and config-lock status
// for one location_lookup.* setting.
type LocationLookupFieldMeta struct {
	Source          config.Source `json:"source" enum:"env,toml,db,default" doc:"Precedence layer providing the effective value."`
	Locked          bool          `json:"locked" doc:"True when overridden by an environment variable or outpost.toml and locked against live Admin edits."`
	ManagedByConfig bool          `json:"managed_by_config" doc:"True when overridden by an environment variable or outpost.toml."`
}

// LocationLookupSources groups per-field config source and lock metadata for
// outside location lookup settings.
type LocationLookupSources struct {
	Enabled       LocationLookupFieldMeta `json:"enabled"`
	Provider      LocationLookupFieldMeta `json:"provider"`
	SelfHostedURL LocationLookupFieldMeta `json:"self_hosted_url"`
	APIKey        LocationLookupFieldMeta `json:"api_key"`
}

// LocationLookupSettingsView is the Admin-visible view of effective outside
// location lookup configuration. The plaintext API key is never returned.
type LocationLookupSettingsView struct {
	Enabled       bool                          `json:"enabled" doc:"True when Instance-proxied outside location lookup is enabled (Off by default)."`
	Provider      config.LocationLookupProvider `json:"provider" enum:"photon_public,photon_self_hosted,google_places,mapbox" doc:"Selected outside location lookup provider."`
	SelfHostedURL string                        `json:"self_hosted_url" doc:"Base URL for self-hosted Photon when provider is photon_self_hosted."`
	APIKeySet     bool                          `json:"api_key_set" doc:"True when an API key or access token is configured. The plaintext key is never returned."`
	Sources       LocationLookupSources         `json:"sources" doc:"Per-field configuration source and lock status."`
	ManagedFields []string                      `json:"managed_fields" nullable:"false" doc:"Field names overridden by OUTPOST_LOCATION_LOOKUP_* environment variables or outpost.toml."`
}

// LocationLookupPatch is the partial update payload for
// PATCH /api/v1/admin/settings/location-lookup.
type LocationLookupPatch struct {
	Enabled       *bool                          `json:"enabled,omitempty" doc:"Enable or disable outside location lookup Instance-wide."`
	Provider      *config.LocationLookupProvider `json:"provider,omitempty" enum:"photon_public,photon_self_hosted,google_places,mapbox" doc:"Outside location lookup provider."`
	SelfHostedURL *string                        `json:"self_hosted_url,omitempty" maxLength:"2048" doc:"Base URL of a self-hosted Photon instance (for photon_self_hosted)."`
	APIKey        *string                        `json:"api_key,omitempty" maxLength:"4096" writeOnly:"true" doc:"Write-only API key or access token (for google_places or mapbox). Encrypted under the Instance DEK when saved."`
	ClearAPIKey   bool                           `json:"clear_api_key,omitempty" doc:"When true, removes any DB-stored outside location lookup API key."`
}

// LocationLookupTestRequest is the payload for
// POST /api/v1/admin/settings/location-lookup/test.
type LocationLookupTestRequest struct {
	Provider      *config.LocationLookupProvider `json:"provider,omitempty" enum:"photon_public,photon_self_hosted,google_places,mapbox" doc:"Provider to probe. Defaults to the currently configured provider when omitted."`
	SelfHostedURL *string                        `json:"self_hosted_url,omitempty" maxLength:"2048" doc:"Self-hosted Photon base URL to probe. Defaults to the saved self_hosted_url when omitted."`
	APIKey        *string                        `json:"api_key,omitempty" maxLength:"4096" writeOnly:"true" doc:"Optional API key or access token for this probe (never persisted or logged)."`
	ClearAPIKey   bool                           `json:"clear_api_key,omitempty" doc:"When true, probes without sending any saved API key."`
}

// LocationLookupTestResult reports the outcome of
// POST /api/v1/admin/settings/location-lookup/test.
type LocationLookupTestResult struct {
	OK                   bool                          `json:"ok" doc:"True when the outside location lookup probe succeeded."`
	Provider             config.LocationLookupProvider `json:"provider" enum:"photon_public,photon_self_hosted,google_places,mapbox" doc:"Provider that was probed."`
	LatencyMS            int64                         `json:"latency_ms" doc:"Round-trip probe latency in milliseconds."`
	ResultCount          int                           `json:"result_count" doc:"Number of sample suggestions returned by the probe."`
	SampleLocation       string                        `json:"sample_location,omitempty" doc:"First formatted sample location returned by the probe."`
	Host                 string                        `json:"host,omitempty" doc:"Target hostname for self-hosted diagnostics."`
	PrivateOrigin        string                        `json:"private_origin,omitempty" doc:"Normalized origin (scheme://host[:port]) to approve in Connected accounts -> Servers on your own network when private_origin_blocked is true."`
	PrivateOriginBlocked bool                          `json:"private_origin_blocked" doc:"True when Option B outbound policy blocked an unapproved private LAN or Docker origin."`
	ErrorCode            string                        `json:"error_code,omitempty" doc:"Machine-readable error code when ok is false."`
	Error                string                        `json:"error,omitempty" doc:"Plain-English failure summary when ok is false (never contains API keys or user query text)."`
}

// LocationLookupSettings projects effective outside location lookup settings
// and per-field config lock metadata without ever returning the API key.
func LocationLookupSettings(cfg *config.Config) LocationLookupSettingsView {
	managed := []string{}
	fieldMeta := func(key string) LocationLookupFieldMeta {
		if cfg == nil {
			return LocationLookupFieldMeta{Source: config.SourceDefault}
		}
		s, ok := cfg.Setting(key)
		if !ok {
			return LocationLookupFieldMeta{Source: config.SourceDefault}
		}
		managedByConfig := s.Source == config.SourceEnv || s.Source == config.SourceTOML
		if s.Locked {
			if name, cut := strings.CutPrefix(key, "location_lookup."); cut {
				managed = append(managed, name)
			}
		}
		return LocationLookupFieldMeta{
			Source:          s.Source,
			Locked:          s.Locked,
			ManagedByConfig: managedByConfig,
		}
	}

	sources := LocationLookupSources{
		Enabled:       fieldMeta(config.LocationLookupEnabledKey),
		Provider:      fieldMeta(config.LocationLookupProviderKey),
		SelfHostedURL: fieldMeta(config.LocationLookupSelfHostedURLKey),
		APIKey:        fieldMeta(config.LocationLookupAPIKeyKey),
	}

	if cfg == nil {
		return LocationLookupSettingsView{
			Enabled:       false,
			Provider:      config.LocationLookupProviderPhotonPublic,
			Sources:       sources,
			ManagedFields: managed,
		}
	}

	ll := cfg.LocationLookup
	return LocationLookupSettingsView{
		Enabled:       ll.Enabled,
		Provider:      ll.Provider,
		SelfHostedURL: ll.SelfHostedURL,
		APIKeySet:     ll.APIKey != "",
		Sources:       sources,
		ManagedFields: managed,
	}
}

// GetLocationLookupSettings returns the effective Admin outside location lookup
// settings snapshot.
func (s *Service) GetLocationLookupSettings() LocationLookupSettingsView {
	return LocationLookupSettings(s.cfgFn())
}

// UpdateLocationLookupSettings validates, encrypts (for location_lookup.api_key
// under the Instance DEK), persists, and atomically applies outside location
// lookup settings under WithOperationalSettingsLock, writing redacted Admin
// audit log entries. Requires Admin role and fresh Step-up Re-authentication.
func (s *Service) UpdateLocationLookupSettings(ctx context.Context, p *authctx.Principal, patch LocationLookupPatch, clientIP string) (LocationLookupSettingsView, error) {
	if s.applyConfig == nil {
		return LocationLookupSettingsView{}, errors.New("settings: runtime configuration updates are unavailable")
	}
	if err := validateLocationLookupPatchSyntax(patch); err != nil {
		return LocationLookupSettingsView{}, err
	}

	var resolved *config.Config
	err := s.WithOperationalSettingsLock(func() error {
		return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
				return err
			}

			current := s.cfgFn()
			changes := make(map[string]string, 4)

			targetProvider := current.LocationLookup.Provider
			if patch.Provider != nil {
				targetProvider = config.LocationLookupProvider(strings.ToLower(strings.TrimSpace(string(*patch.Provider))))
				changes[config.LocationLookupProviderKey] = string(targetProvider)
			}
			if patch.Enabled != nil {
				changes[config.LocationLookupEnabledKey] = strconv.FormatBool(*patch.Enabled)
			}
			if patch.SelfHostedURL != nil {
				changes[config.LocationLookupSelfHostedURLKey] = strings.TrimSpace(*patch.SelfHostedURL)
			}

			hasNewAPIKey := patch.APIKey != nil && *patch.APIKey != ""
			clearAPIKey := patch.ClearAPIKey || (patch.APIKey != nil && *patch.APIKey == "")
			apiKeyChanged := hasNewAPIKey || clearAPIKey

			if hasNewAPIKey && !targetProvider.RequiresAPIKey() {
				return fmt.Errorf("%w: api_key is only supported for google_places or mapbox", ErrValidation)
			}

			apiKeyField, _ := current.Setting(config.LocationLookupAPIKeyKey)
			providerChanged := targetProvider != current.LocationLookup.Provider

			// Never carry a DB-stored or config-locked API key across a switch
			// between API-key providers (e.g. google_places <-> mapbox).
			if providerChanged && current.LocationLookup.APIKey != "" {
				if apiKeyField.Locked && current.LocationLookup.Provider.RequiresAPIKey() && targetProvider.RequiresAPIKey() {
					return fmt.Errorf("%w: cannot switch to %s while %s is managed by config", ErrValidation, targetProvider, config.LocationLookupAPIKeyKey)
				}
				if apiKeyField.Source == config.SourceDB && !apiKeyChanged {
					if targetProvider.RequiresAPIKey() {
						return fmt.Errorf("%w: explicitly provide a new api_key or set clear_api_key when switching location lookup providers", ErrValidation)
					}
					// Switching to Photon: clear any unlocked DB API key so api_key_set stays accurate.
					if !apiKeyField.Locked {
						changes[config.LocationLookupAPIKeyKey] = ""
					}
				}
			}

			if apiKeyChanged {
				changes[config.LocationLookupAPIKeyKey] = ""
			}

			// Enforce config locks before encrypting or mutating.
			for key := range changes {
				if field, _ := current.Setting(key); field.Locked {
					return fmt.Errorf("%w: %s", config.ErrSettingLocked, key)
				}
			}

			if hasNewAPIKey {
				enc, err := s.crypto.EncryptForInstance(
					ctx,
					config.LocationLookupAPIKeyRecordID,
					config.LocationLookupAPIKeyPurpose(targetProvider),
					[]byte(*patch.APIKey),
				)
				if err != nil {
					return err
				}
				changes[config.LocationLookupAPIKeyKey] = enc
			}

			next, err := current.WithOperationalSettings(changes)
			if err != nil {
				if errors.Is(err, config.ErrSettingLocked) {
					return err
				}
				return fmt.Errorf("%w: %v", ErrValidation, err)
			}
			if err := next.LocationLookup.ValidateComplete(); err != nil {
				return fmt.Errorf("%w: %v", ErrValidation, err)
			}

			// If retaining a DB-stored API key for a key-using provider while enabled,
			// verify it decrypts cleanly before committing.
			if next.LocationLookup.Enabled && next.LocationLookup.Provider.RequiresAPIKey() &&
				next.LocationLookup.APIKey != "" && !apiKeyChanged {
				if _, err := next.ResolveLocationLookupAPIKey(func(recordID, purpose, encodedEnvelope string) ([]byte, error) {
					return s.crypto.DecryptForInstance(ctx, recordID, purpose, encodedEnvelope)
				}); err != nil {
					return fmt.Errorf("%w: stored location_lookup.api_key could not be decrypted; supply a new api_key or set clear_api_key", ErrValidation)
				}
			}

			resolved = next
			if len(changes) == 0 {
				return nil
			}

			now := db.FormatTime(s.clock.Now())
			for key, value := range changes {
				if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
					Key:       key,
					Value:     value,
					UpdatedAt: now,
				}); err != nil {
					return err
				}
			}

			changedFields := make([]string, 0, len(changes))
			for key := range changes {
				changedFields = append(changedFields, strings.TrimPrefix(key, "location_lookup."))
			}
			slices.Sort(changedFields)

			if next.LocationLookup.Enabled != current.LocationLookup.Enabled {
				action := "admin.location_lookup_disabled"
				if next.LocationLookup.Enabled {
					action = "admin.location_lookup_enabled"
				}
				if err := insertAuditLog(ctx, q, now, auditEntry{
					WorkspaceID: p.WorkspaceID,
					ActorType:   "user",
					ActorID:     p.UserID,
					ClientIP:    clientIP,
					Action:      action,
					TargetType:  "instance",
					Metadata: map[string]any{
						"location_lookup_enabled": next.LocationLookup.Enabled,
						"provider":                string(next.LocationLookup.Provider),
					},
				}); err != nil {
					return err
				}
			}

			// Redacted audit metadata: NEVER record the API key or user queries.
			return insertAuditLog(ctx, q, now, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				ClientIP:    clientIP,
				Action:      "admin.location_lookup_settings_updated",
				TargetType:  "instance",
				Metadata: map[string]any{
					"enabled":         next.LocationLookup.Enabled,
					"provider":        string(next.LocationLookup.Provider),
					"self_hosted_url": next.LocationLookup.SelfHostedURL,
					"api_key_set":     next.LocationLookup.APIKey != "",
					"changed_fields":  changedFields,
				},
			})
		})
	})
	if err != nil {
		return LocationLookupSettingsView{}, err
	}
	s.applyConfig(resolved)
	return LocationLookupSettings(resolved), nil
}

// TestLocationLookup probes connectivity for the requested (or saved) outside
// location lookup provider without persisting changes or logging API keys.
// Requires Admin role and fresh Step-up Re-authentication.
func (s *Service) TestLocationLookup(ctx context.Context, p *authctx.Principal, req LocationLookupTestRequest, clientIP string) (LocationLookupTestResult, error) {
	if s.locationLookup == nil {
		return LocationLookupTestResult{}, fmt.Errorf("%w: outside location lookup service unavailable", ErrServiceUnavailable)
	}
	if err := s.authorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
		return LocationLookupTestResult{}, err
	}

	if req.ClearAPIKey && req.APIKey != nil && *req.APIKey != "" {
		return LocationLookupTestResult{}, fmt.Errorf("%w: cannot both set api_key and clear_api_key", ErrValidation)
	}
	if req.APIKey != nil && *req.APIKey != "" {
		if len(*req.APIKey) > 4096 {
			return LocationLookupTestResult{}, fmt.Errorf("%w: api_key must be at most 4096 bytes", ErrValidation)
		}
		if strings.ContainsFunc(*req.APIKey, unicode.IsControl) {
			return LocationLookupTestResult{}, fmt.Errorf("%w: api_key must not contain control characters", ErrValidation)
		}
	}
	if req.SelfHostedURL != nil && strings.ContainsFunc(*req.SelfHostedURL, unicode.IsControl) {
		return LocationLookupTestResult{}, fmt.Errorf("%w: self_hosted_url must not contain control characters", ErrValidation)
	}

	current := s.cfgFn()
	targetProvider := current.LocationLookup.Provider
	if req.Provider != nil {
		targetProvider = config.LocationLookupProvider(strings.ToLower(strings.TrimSpace(string(*req.Provider))))
	}
	if !targetProvider.Valid() {
		return LocationLookupTestResult{}, fmt.Errorf("%w: unsupported provider %q", ErrValidation, targetProvider)
	}

	targetURL := current.LocationLookup.SelfHostedURL
	if req.SelfHostedURL != nil {
		targetURL = strings.TrimSpace(*req.SelfHostedURL)
	}

	apiKey, err := s.resolveTestLocationLookupAPIKey(ctx, current, req, targetProvider)
	if err != nil {
		return LocationLookupTestResult{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}

	probe := s.locationLookup.Probe(ctx, targetProvider, targetURL, apiKey)
	result := LocationLookupTestResult{
		OK:                   probe.OK,
		Provider:             probe.Provider,
		LatencyMS:            probe.LatencyMS,
		ResultCount:          probe.ResultCount,
		SampleLocation:       probe.SampleLocation,
		Host:                 probe.Host,
		PrivateOrigin:        probe.PrivateOrigin,
		PrivateOriginBlocked: probe.PrivateOriginBlocked,
		ErrorCode:            probe.ErrorCode,
		Error:                probe.Error,
	}

	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := db.FormatTime(s.clock.Now())
		return insertAuditLog(ctx, q, now, auditEntry{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			ClientIP:    clientIP,
			Action:      "admin.location_lookup_tested",
			TargetType:  "instance",
			Metadata: map[string]any{
				"provider":               string(result.Provider),
				"host":                   result.Host,
				"ok":                     result.OK,
				"result_count":           result.ResultCount,
				"private_origin_blocked": result.PrivateOriginBlocked,
				"error_code":             result.ErrorCode,
			},
		})
	}); err != nil {
		return LocationLookupTestResult{}, err
	}

	return result, nil
}

// resolveTestLocationLookupAPIKey resolves the API key for POST .../test.
// A saved API key is ONLY reused when targetProvider matches the saved provider
// and requires an API key (never sent to a different provider or to Photon).
func (s *Service) resolveTestLocationLookupAPIKey(ctx context.Context, current *config.Config, req LocationLookupTestRequest, targetProvider config.LocationLookupProvider) (string, error) {
	if !targetProvider.RequiresAPIKey() {
		return "", nil
	}
	if req.ClearAPIKey || (req.APIKey != nil && *req.APIKey == "") {
		return "", nil
	}
	if req.APIKey != nil {
		return *req.APIKey, nil
	}
	if current == nil || current.LocationLookup.APIKey == "" || current.LocationLookup.Provider != targetProvider {
		return "", nil
	}
	return current.ResolveLocationLookupAPIKey(func(recordID, purpose, encodedEnvelope string) ([]byte, error) {
		return s.crypto.DecryptForInstance(ctx, recordID, purpose, encodedEnvelope)
	})
}

func validateLocationLookupPatchSyntax(patch LocationLookupPatch) error {
	if patch.Provider != nil {
		p := config.LocationLookupProvider(strings.ToLower(strings.TrimSpace(string(*patch.Provider))))
		if !p.Valid() {
			return fmt.Errorf("%w: unsupported provider %q", ErrValidation, *patch.Provider)
		}
	}
	if patch.ClearAPIKey && patch.APIKey != nil && *patch.APIKey != "" {
		return fmt.Errorf("%w: cannot both set api_key and clear_api_key", ErrValidation)
	}
	if patch.APIKey != nil && *patch.APIKey != "" {
		if len(*patch.APIKey) > 4096 {
			return fmt.Errorf("%w: api_key must be at most 4096 bytes", ErrValidation)
		}
		if strings.ContainsFunc(*patch.APIKey, unicode.IsControl) {
			return fmt.Errorf("%w: api_key must not contain control characters", ErrValidation)
		}
	}
	if patch.SelfHostedURL != nil && strings.ContainsFunc(*patch.SelfHostedURL, unicode.IsControl) {
		return fmt.Errorf("%w: self_hosted_url must not contain control characters", ErrValidation)
	}
	return nil
}
