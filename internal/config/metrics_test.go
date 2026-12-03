package config_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestMetricsSettingsDefaultsAndPrecedence(t *testing.T) {
	t.Parallel()

	// Defaults: disabled, bound to loopback 127.0.0.1:9090, infra-scoped and locked.
	def, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("Resolve(default) error = %v", err)
	}
	if def.Metrics.Enabled {
		t.Fatalf("default Metrics.Enabled = true, want false")
	}
	if def.Metrics.ListenAddr != config.DefaultMetricsListenAddr {
		t.Fatalf("default Metrics.ListenAddr = %q, want %q", def.Metrics.ListenAddr, config.DefaultMetricsListenAddr)
	}
	for _, key := range []string{config.MetricsEnabledKey, config.MetricsListenAddrKey} {
		s, ok := def.Setting(key)
		if !ok {
			t.Fatalf("missing setting %q in schema", key)
		}
		if s.Scope != config.ScopeInfra || !s.Locked || !s.RestartRequired || s.Source != config.SourceDefault {
			t.Fatalf("setting %q = %+v, want scope=infra locked=true restart=true source=default", key, s)
		}
	}

	// DB settings must never override infra-scoped metrics settings.
	fromDB, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.MetricsEnabledKey:    "true",
			config.MetricsListenAddrKey: "0.0.0.0:9091",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(db) error = %v", err)
	}
	if fromDB.Metrics.Enabled || fromDB.Metrics.ListenAddr != config.DefaultMetricsListenAddr {
		t.Fatalf("DB overrode infra metrics settings: %+v", fromDB.Metrics)
	}

	// TOML enables and sets custom address; env overrides TOML.
	tomlBytes := []byte(`
[metrics]
enabled = true
listen_addr = "127.0.0.1:9191"
`)
	fromTOML, err := config.Resolve(config.Input{TOMLBytes: tomlBytes})
	if err != nil {
		t.Fatalf("Resolve(toml) error = %v", err)
	}
	if !fromTOML.Metrics.Enabled || fromTOML.Metrics.ListenAddr != "127.0.0.1:9191" {
		t.Fatalf("TOML metrics = %+v, want enabled=true listen_addr=127.0.0.1:9191", fromTOML.Metrics)
	}
	if s, _ := fromTOML.Setting(config.MetricsEnabledKey); s.Source != config.SourceTOML {
		t.Fatalf("TOML metrics.enabled source = %q, want toml", s.Source)
	}

	fromEnv, err := config.Resolve(config.Input{
		TOMLBytes: tomlBytes,
		Env: map[string]string{
			"OUTPOST_METRICS_ENABLED":     "false",
			"OUTPOST_METRICS_LISTEN_ADDR": "127.0.0.1:0",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(env) error = %v", err)
	}
	if fromEnv.Metrics.Enabled || fromEnv.Metrics.ListenAddr != "127.0.0.1:0" {
		t.Fatalf("env metrics = %+v, want enabled=false listen_addr=127.0.0.1:0", fromEnv.Metrics)
	}
	if s, _ := fromEnv.Setting(config.MetricsListenAddrKey); s.Source != config.SourceEnv {
		t.Fatalf("env metrics.listen_addr source = %q, want env", s.Source)
	}
}

func TestMetricsSettingsValidation(t *testing.T) {
	t.Parallel()

	validAddrs := []string{
		"127.0.0.1:9090",
		"127.0.0.1:0",
		"[::1]:9090",
		":9090",
		"localhost:9090",
	}
	for _, addr := range validAddrs {
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{
				"OUTPOST_METRICS_ENABLED":     "true",
				"OUTPOST_METRICS_LISTEN_ADDR": addr,
			},
		})
		if err != nil {
			t.Fatalf("valid addr %q rejected: %v", addr, err)
		}
		if cfg.Metrics.ListenAddr != addr {
			t.Fatalf("ListenAddr = %q, want %q", cfg.Metrics.ListenAddr, addr)
		}
	}

	invalidInputs := []config.Input{
		{Env: map[string]string{"OUTPOST_METRICS_ENABLED": "notabool"}},
		{Env: map[string]string{"OUTPOST_METRICS_LISTEN_ADDR": "9090"}},
		{Env: map[string]string{"OUTPOST_METRICS_LISTEN_ADDR": "127.0.0.1:"}},
		{Env: map[string]string{"OUTPOST_METRICS_LISTEN_ADDR": "127.0.0.1:abc"}},
		{Env: map[string]string{"OUTPOST_METRICS_LISTEN_ADDR": "127.0.0.1:-1"}},
		{Env: map[string]string{"OUTPOST_METRICS_LISTEN_ADDR": "127.0.0.1:70000"}},
		{TOMLBytes: []byte("[metrics]\nlisten_addr = \"\"\n")},
		{TOMLBytes: []byte("[metrics]\nlisten_addr = \"   \"\n")},
	}
	for i, in := range invalidInputs {
		if _, err := config.Resolve(in); err == nil {
			t.Fatalf("invalid case %d unexpectedly succeeded", i)
		}
	}
}
