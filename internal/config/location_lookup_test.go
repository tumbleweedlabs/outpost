package config_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestLocationLookupSchemaDefaultsAndDocs(t *testing.T) {
	t.Parallel()

	if config.LocationLookupAPIKeyRecordID != "instance_location_lookup" {
		t.Fatalf("LocationLookupAPIKeyRecordID = %q, want instance_location_lookup", config.LocationLookupAPIKeyRecordID)
	}

	want := map[string]struct {
		env       string
		typ       config.ValueType
		def       any
		sensitive bool
	}{
		config.LocationLookupEnabledKey:       {env: "OUTPOST_LOCATION_LOOKUP_ENABLED", typ: config.TypeBool, def: false},
		config.LocationLookupProviderKey:      {env: "OUTPOST_LOCATION_LOOKUP_PROVIDER", typ: config.TypeString, def: "photon_public"},
		config.LocationLookupSelfHostedURLKey: {env: "OUTPOST_LOCATION_LOOKUP_SELF_HOSTED_URL", typ: config.TypeString, def: ""},
		config.LocationLookupAPIKeyKey:        {env: "OUTPOST_LOCATION_LOOKUP_API_KEY", typ: config.TypeString, def: "", sensitive: true},
	}

	found := map[string]bool{}
	for _, spec := range config.Schema() {
		w, ok := want[spec.Key]
		if !ok {
			continue
		}
		found[spec.Key] = true
		if spec.EnvVar != w.env || spec.Type != w.typ || spec.Default != w.def || spec.Scope != config.ScopeRuntime || spec.RestartRequired || spec.Sensitive != w.sensitive {
			t.Fatalf("schema %s = %+v, want %+v", spec.Key, spec, w)
		}
	}
	if len(found) != len(want) {
		t.Fatalf("found %d location_lookup schema keys, want %d", len(found), len(want))
	}

	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("Resolve default: %v", err)
	}
	if cfg.LocationLookup.Enabled {
		t.Fatal("LocationLookup.Enabled default = true, want false (Off by default)")
	}
	if cfg.LocationLookup.Provider != config.LocationLookupProviderPhotonPublic {
		t.Fatalf("LocationLookup.Provider default = %q, want photon_public", cfg.LocationLookup.Provider)
	}
	if cfg.LocationLookup.SelfHostedURL != "" || cfg.LocationLookup.APIKey != "" {
		t.Fatalf("unexpected default self_hosted_url=%q api_key=%q", cfg.LocationLookup.SelfHostedURL, cfg.LocationLookup.APIKey)
	}

	docs := config.RenderDocsMarkdown()
	if !strings.Contains(docs, "## Location Lookup") {
		t.Fatal("RenderDocsMarkdown missing '## Location Lookup' section")
	}
	for key, w := range want {
		if !strings.Contains(docs, "`"+key+"`") || !strings.Contains(docs, "`"+w.env+"`") {
			t.Errorf("docs missing %s / %s", key, w.env)
		}
	}
}

func TestLocationLookupPrecedenceLocksAndRedaction(t *testing.T) {
	t.Parallel()

	tomlBytes := []byte(`
[location_lookup]
enabled = true
provider = "photon_self_hosted"
self_hosted_url = "http://photon:2322/"
`)
	cfg, err := config.Resolve(config.Input{
		TOMLBytes: tomlBytes,
		Env: map[string]string{
			"OUTPOST_LOCATION_LOOKUP_PROVIDER": "google_places",
			"OUTPOST_LOCATION_LOOKUP_API_KEY":  "AIza-super-secret",
		},
		DBSettings: map[string]string{
			config.LocationLookupEnabledKey:       "false",
			config.LocationLookupProviderKey:      "mapbox",
			config.LocationLookupSelfHostedURLKey: "http://127.0.0.1:2322",
			config.LocationLookupAPIKeyKey:        "db-cipher",
		},
	})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !cfg.LocationLookup.Enabled || cfg.LocationLookup.Provider != config.LocationLookupProviderGooglePlaces ||
		cfg.LocationLookup.SelfHostedURL != "http://photon:2322" || cfg.LocationLookup.APIKey != "AIza-super-secret" {
		t.Fatalf("unexpected resolved LocationLookup: %+v", cfg.LocationLookup)
	}

	checks := map[string]struct {
		src    config.Source
		locked bool
	}{
		config.LocationLookupEnabledKey:       {src: config.SourceTOML, locked: true},
		config.LocationLookupProviderKey:      {src: config.SourceEnv, locked: true},
		config.LocationLookupSelfHostedURLKey: {src: config.SourceTOML, locked: true},
		config.LocationLookupAPIKeyKey:        {src: config.SourceEnv, locked: true},
	}
	for key, want := range checks {
		s, ok := cfg.Setting(key)
		if !ok || s.Source != want.src || s.Locked != want.locked {
			t.Fatalf("Setting(%s) = (%+v, ok=%v), want src=%s locked=%v", key, s, ok, want.src, want.locked)
		}
	}

	// API key is redacted in Redacted() and never returned plaintext.
	keySetting, _ := cfg.Setting(config.LocationLookupAPIKeyKey)
	red, didRedact := keySetting.Redacted()
	if !didRedact || red.Value != config.RedactedValue {
		t.Fatalf("Redacted() = (%v, %v), want (%q, true)", red.Value, didRedact, config.RedactedValue)
	}

	// Operational patch targeting locked key returns ErrSettingLocked.
	if _, err := cfg.WithOperationalSettings(map[string]string{
		config.LocationLookupEnabledKey: "false",
	}); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("WithOperationalSettings locked error = %v, want ErrSettingLocked", err)
	}
}

func TestLocationLookupValidationAndAPIKeySafety(t *testing.T) {
	t.Parallel()

	// Invalid provider rejected.
	if _, err := config.Resolve(config.Input{
		Env: map[string]string{"OUTPOST_LOCATION_LOOKUP_PROVIDER": "nominatim"},
	}); err == nil {
		t.Fatal("expected error for invalid provider nominatim")
	}

	// Enabled photon_self_hosted without self_hosted_url MUST NOT block boot
	// (config.Resolve succeeds), but Ready() is false and ValidateComplete() fails.
	incompleteSelfHosted, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.LocationLookupEnabledKey:  "true",
			config.LocationLookupProviderKey: "photon_self_hosted",
		},
	})
	if err != nil {
		t.Fatalf("incomplete photon_self_hosted blocked boot: %v", err)
	}
	if incompleteSelfHosted.LocationLookup.Ready() || incompleteSelfHosted.LocationLookup.ValidateComplete() == nil {
		t.Fatalf("expected incomplete photon_self_hosted to report Ready=false and ValidateComplete error")
	}

	// Invalid/private-IP/metadata self_hosted_url rejected even when disabled.
	for _, badURL := range []string{
		"http://192.168.1.10:2322",
		"http://169.254.169.254/",
		"http://user:pass@127.0.0.1:2322",
		"https://photon.example.com/api?q=foo",
	} {
		if _, err := config.Resolve(config.Input{
			DBSettings: map[string]string{config.LocationLookupSelfHostedURLKey: badURL},
		}); err == nil {
			t.Errorf("expected error for invalid self_hosted_url %q", badURL)
		}
	}

	// Enabled google_places / mapbox without api_key MUST NOT block boot,
	// while Ready() is false and ValidateComplete() rejects Admin PATCH saves.
	for _, prov := range []string{"google_places", "mapbox"} {
		incompleteKey, err := config.Resolve(config.Input{
			DBSettings: map[string]string{
				config.LocationLookupEnabledKey:  "true",
				config.LocationLookupProviderKey: prov,
			},
		})
		if err != nil {
			t.Fatalf("incomplete %s blocked boot: %v", prov, err)
		}
		if incompleteKey.LocationLookup.Ready() || incompleteKey.LocationLookup.ValidateComplete() == nil {
			t.Errorf("expected incomplete %s to report Ready=false and ValidateComplete error", prov)
		}
	}

	// Env-managed provider or enabled=true over an existing SQLite row without a
	// matching key/URL resolves cleanly so startup never fails.
	cfgEnvProviderEnabled, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_LOCATION_LOOKUP_ENABLED":  "true",
			"OUTPOST_LOCATION_LOOKUP_PROVIDER": "mapbox",
		},
		DBSettings: map[string]string{
			config.LocationLookupEnabledKey:  "true",
			config.LocationLookupProviderKey: "google_places",
			config.LocationLookupAPIKeyKey:   "db-google-ciphertext",
		},
	})
	if err != nil {
		t.Fatalf("env provider override over SQLite row blocked boot: %v", err)
	}
	if cfgEnvProviderEnabled.LocationLookup.APIKey != "" || cfgEnvProviderEnabled.LocationLookup.Ready() {
		t.Fatalf("expected stripped DB key and Ready=false, got %+v", cfgEnvProviderEnabled.LocationLookup)
	}

	// Cross-layer safety: DB-stored API key is ignored when provider is overridden by env/toml.
	cfgEnvProvider, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_LOCATION_LOOKUP_PROVIDER": "mapbox",
		},
		DBSettings: map[string]string{
			config.LocationLookupAPIKeyKey: "db-google-ciphertext",
		},
	})
	if err != nil {
		t.Fatalf("Resolve with env provider + stale DB key: %v", err)
	}
	if cfgEnvProvider.LocationLookup.APIKey != "" {
		t.Fatalf("stale DB api_key leaked across env provider override: %q", cfgEnvProvider.LocationLookup.APIKey)
	}

	// ResolveLocationLookupAPIKey decrypts DB keys with provider-bound purpose and returns env keys directly.
	cfgDB, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.LocationLookupEnabledKey:  "true",
			config.LocationLookupProviderKey: "google_places",
			config.LocationLookupAPIKeyKey:   "encrypted-envelope",
		},
	})
	if err != nil {
		t.Fatalf("Resolve DB google_places: %v", err)
	}
	var gotRecordID, gotPurpose, gotCipher string
	plain, err := cfgDB.ResolveLocationLookupAPIKey(func(recordID, purpose, encodedEnvelope string) ([]byte, error) {
		gotRecordID, gotPurpose, gotCipher = recordID, purpose, encodedEnvelope
		return []byte("decrypted-key"), nil
	})
	if err != nil {
		t.Fatalf("ResolveLocationLookupAPIKey: %v", err)
	}
	if plain != "decrypted-key" ||
		gotRecordID != config.LocationLookupAPIKeyRecordID ||
		gotPurpose != config.LocationLookupAPIKeyPurpose(config.LocationLookupProviderGooglePlaces) ||
		gotCipher != "encrypted-envelope" {
		t.Fatalf("ResolveLocationLookupAPIKey got (%q, %q, %q, %q)", plain, gotRecordID, gotPurpose, gotCipher)
	}
}
