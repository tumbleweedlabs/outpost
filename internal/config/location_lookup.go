package config

import (
	"errors"
	"fmt"
	"strings"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// ErrLocationLookupCryptoUnavailable reports that a DB-stored
// location_lookup.api_key cannot be decrypted because no crypto decryptor is
// available.
var ErrLocationLookupCryptoUnavailable = errors.New("crypto service unavailable to decrypt location_lookup.api_key")

const (
	LocationLookupEnabledKey       = "location_lookup.enabled"
	LocationLookupProviderKey      = "location_lookup.provider"
	LocationLookupSelfHostedURLKey = "location_lookup.self_hosted_url"
	LocationLookupAPIKeyKey        = "location_lookup.api_key"

	// LocationLookupAPIKeyRecordID is the Instance DEK encryption record ID for
	// location_lookup.api_key.
	LocationLookupAPIKeyRecordID = "instance_location_lookup"
)

// LocationLookupProvider identifies the Admin-selected outside location lookup
// provider.
type LocationLookupProvider string

const (
	LocationLookupProviderPhotonPublic     LocationLookupProvider = "photon_public"
	LocationLookupProviderPhotonSelfHosted LocationLookupProvider = "photon_self_hosted"
	LocationLookupProviderGooglePlaces     LocationLookupProvider = "google_places"
	LocationLookupProviderMapbox           LocationLookupProvider = "mapbox"
)

// Valid reports whether p is one of the four supported outside location lookup
// provider identifiers.
func (p LocationLookupProvider) Valid() bool {
	switch p {
	case LocationLookupProviderPhotonPublic,
		LocationLookupProviderPhotonSelfHosted,
		LocationLookupProviderGooglePlaces,
		LocationLookupProviderMapbox:
		return true
	default:
		return false
	}
}

// RequiresAPIKey reports whether p uses an API key or access token.
func (p LocationLookupProvider) RequiresAPIKey() bool {
	return p == LocationLookupProviderGooglePlaces || p == LocationLookupProviderMapbox
}

// LocationLookupAPIKeyPurpose returns the AEAD purpose string binding a
// DB-stored outside location lookup API key to a specific provider so a key
// saved for one provider can never decrypt for another.
func LocationLookupAPIKeyPurpose(provider LocationLookupProvider) string {
	return LocationLookupAPIKeyKey + ":" + string(provider)
}

// LocationLookupSettings holds runtime operational settings for optional,
// Off-by-default Instance-proxied outside location lookup.
type LocationLookupSettings struct {
	Enabled       bool
	Provider      LocationLookupProvider
	SelfHostedURL string
	APIKey        string
}

func locationLookupFields() []FieldSpec {
	return []FieldSpec{
		{
			Key:             LocationLookupEnabledKey,
			EnvVar:          "OUTPOST_LOCATION_LOOKUP_ENABLED",
			Type:            TypeBool,
			Default:         false,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Enable optional Instance-proxied outside location lookup for Calendar addresses and businesses (Off by default). When enabled, typed location text is sent to the selected provider only when external_lookups.enabled and the User's external_lookups_enabled preference are also true.",
		},
		{
			Key:             LocationLookupProviderKey,
			EnvVar:          "OUTPOST_LOCATION_LOOKUP_PROVIDER",
			Type:            TypeString,
			Default:         string(LocationLookupProviderPhotonPublic),
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Outside location lookup provider: photon_public, photon_self_hosted, google_places, or mapbox.",
		},
		{
			Key:             LocationLookupSelfHostedURLKey,
			EnvVar:          "OUTPOST_LOCATION_LOOKUP_SELF_HOSTED_URL",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Base URL of a self-hosted Photon instance when location_lookup.provider is photon_self_hosted (for example http://127.0.0.1:2322, http://photon:2322, or https://photon.example.com). Private LAN and Docker short-name origins must be approved in Admin under Connected Accounts -> Servers on your own network.",
		},
		{
			Key:             LocationLookupAPIKeyKey,
			EnvVar:          "OUTPOST_LOCATION_LOOKUP_API_KEY",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Sensitive:       true,
			Description:     "Write-only API key or access token for google_places or mapbox outside location lookup, encrypted under the Instance DEK when stored in SQLite.",
		},
	}
}

func (s *LocationLookupSettings) assign(key string, val any) bool {
	switch key {
	case LocationLookupEnabledKey:
		s.Enabled = val.(bool)
	case LocationLookupProviderKey:
		s.Provider = LocationLookupProvider(strings.ToLower(strings.TrimSpace(val.(string))))
	case LocationLookupSelfHostedURLKey:
		s.SelfHostedURL = val.(string)
	case LocationLookupAPIKeyKey:
		s.APIKey = val.(string)
	default:
		return false
	}
	return true
}

func (s *LocationLookupSettings) validate(apiKeyFromDB bool) error {
	if !s.Provider.Valid() {
		return fmt.Errorf("config %s must be one of photon_public, photon_self_hosted, google_places, or mapbox", LocationLookupProviderKey)
	}
	if strings.ContainsFunc(s.SelfHostedURL, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", LocationLookupSelfHostedURLKey)
	}
	// Encrypted DB values include JSON envelope and base64 overhead; plaintext
	// control-character and length checks apply to env/TOML inputs here.
	if !apiKeyFromDB {
		if strings.ContainsFunc(s.APIKey, unicode.IsControl) {
			return fmt.Errorf("config %s must not contain control characters", LocationLookupAPIKeyKey)
		}
		if len(s.APIKey) > 4096 {
			return fmt.Errorf("config %s must be at most 4096 bytes", LocationLookupAPIKeyKey)
		}
	}

	s.SelfHostedURL = strings.TrimSpace(s.SelfHostedURL)
	if s.SelfHostedURL != "" {
		u, err := outbound.LocationSelfHostedURL(s.SelfHostedURL)
		if err != nil {
			return fmt.Errorf("config %s: %w", LocationLookupSelfHostedURLKey, err)
		}
		s.SelfHostedURL = strings.TrimRight(u.String(), "/")
	}

	// Missing api_key or self_hosted_url when enabled=true must NOT block
	// Instance boot (for example after Master Key recovery or when an env/TOML
	// override switches provider over an existing SQLite row). Runtime callers
	// check Ready(), and Admin PATCH endpoints enforce ValidateComplete().
	return nil
}

// ValidateComplete verifies that an enabled outside location lookup
// configuration has all required provider fields (self_hosted_url for
// photon_self_hosted, api_key for google_places and mapbox). Admin PATCH
// mutations call this so incomplete enabled configs cannot be saved via API.
func (s LocationLookupSettings) ValidateComplete() error {
	if !s.Enabled {
		return nil
	}
	if s.Provider == LocationLookupProviderPhotonSelfHosted && strings.TrimSpace(s.SelfHostedURL) == "" {
		return fmt.Errorf("config %s is required when %s is %s and %s is true",
			LocationLookupSelfHostedURLKey, LocationLookupProviderKey, LocationLookupProviderPhotonSelfHosted, LocationLookupEnabledKey)
	}
	if s.Provider.RequiresAPIKey() && s.APIKey == "" {
		return fmt.Errorf("config %s is required when %s is %s and %s is true",
			LocationLookupAPIKeyKey, LocationLookupProviderKey, s.Provider, LocationLookupEnabledKey)
	}
	return nil
}

// Ready reports whether outside location lookup is enabled and has the
// provider settings required to execute requests.
func (s LocationLookupSettings) Ready() bool {
	return s.Enabled && s.ValidateComplete() == nil
}

// reconcileLocationLookup ensures a DB-stored location_lookup.api_key is never
// applied when location_lookup.provider is overridden by env or outpost.toml.
func (c *Config) reconcileLocationLookup() {
	providerSetting := c.resolved[LocationLookupProviderKey]
	apiKeySetting := c.resolved[LocationLookupAPIKeyKey]

	if apiKeySetting.Source == SourceDB && (providerSetting.Source == SourceEnv || providerSetting.Source == SourceTOML) {
		c.LocationLookup.APIKey = ""
		apiKeySetting.Value = ""
		apiKeySetting.Source = SourceDefault
		c.resolved[LocationLookupAPIKeyKey] = apiKeySetting
	}
}

// ResolveLocationLookupAPIKey returns the effective API key or access token for
// google_places or mapbox. It invokes decrypt only when location_lookup.api_key
// comes from SQLite (SourceDB) and location_lookup.provider is not overridden
// by env or outpost.toml; env/TOML keys are returned untouched without calling
// decrypt.
func (c *Config) ResolveLocationLookupAPIKey(decrypt func(recordID, purpose, encodedEnvelope string) ([]byte, error)) (string, error) {
	if !c.LocationLookup.Provider.RequiresAPIKey() {
		return "", nil
	}
	raw := c.LocationLookup.APIKey
	if raw == "" {
		return "", nil
	}
	apiKeySetting, _ := c.Setting(LocationLookupAPIKeyKey)
	if apiKeySetting.Source != SourceDB {
		return raw, nil
	}
	providerSetting, _ := c.Setting(LocationLookupProviderKey)
	if providerSetting.Source == SourceEnv || providerSetting.Source == SourceTOML {
		return "", nil
	}
	if decrypt == nil {
		return "", ErrLocationLookupCryptoUnavailable
	}
	plain, err := decrypt(LocationLookupAPIKeyRecordID, LocationLookupAPIKeyPurpose(c.LocationLookup.Provider), raw)
	if err != nil {
		return "", fmt.Errorf("decrypt %s: %w", LocationLookupAPIKeyKey, err)
	}
	return string(plain), nil
}
