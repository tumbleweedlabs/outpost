package config_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestStorageStatus(t *testing.T) {
	t.Parallel()
	max := int64(config.MaxStorageThresholdBytes)
	warnAtMax := (max*config.StorageWarningPercent + 99) / 100
	for _, tc := range []struct {
		name             string
		total, threshold int64
		want             string
	}{
		{"unlimited", 1000, 0, config.StorageUnlimited},
		{"negative threshold is unlimited", 1000, -1, config.StorageUnlimited},
		{"20B at 16B (80%)", 16, 20, config.StorageNormal},
		{"20B at 17B (85%)", 17, 20, config.StorageWarning},
		{"20B at 19B (95%)", 19, 20, config.StorageWarning},
		{"20B at 20B", 20, 20, config.StorageExceeded},
		{"20B at 25B", 25, 20, config.StorageExceeded},
		{"1B at 0B", 0, 1, config.StorageNormal},
		{"1B at 1B", 1, 1, config.StorageExceeded},
		{"100B at 84B", 84, 100, config.StorageNormal},
		{"100B at 85B", 85, 100, config.StorageWarning},
		{"100B at 99B", 99, 100, config.StorageWarning},
		{"100B at 100B", 100, 100, config.StorageExceeded},
		{"max threshold below 85%", warnAtMax - 1, max, config.StorageNormal},
		{"max threshold at 85%", warnAtMax, max, config.StorageWarning},
		{"max threshold at 100%", max, max, config.StorageExceeded},
	} {
		if got := config.StorageStatus(tc.total, tc.threshold); got != tc.want {
			t.Errorf("%s: StorageStatus(%d, %d) = %q, want %q", tc.name, tc.total, tc.threshold, got, tc.want)
		}
	}
}

func TestEffectiveStorageThreshold(t *testing.T) {
	t.Parallel()
	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_STORAGE_DEFAULT_THRESHOLD_BYTES":   "1000",
		"OUTPOST_STORAGE_WORKSPACE_THRESHOLD_BYTES": `{"managed":61}`,
	}})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name        string
		cfg         *config.Config
		slug        string
		override    int64
		hasOverride bool
		want        int64
		wantSource  config.Source
	}{
		{"managed setting wins over the override", cfg, "managed", 5, true, 61, config.SourceEnv},
		{"Workspace override", cfg, "alice", 5, true, 5, config.SourceDB},
		{"override of zero means unlimited", cfg, "alice", 0, true, 0, config.SourceDB},
		{"Instance default", cfg, "alice", 0, false, 1000, config.SourceDefault},
		{"no config, override", nil, "alice", 5, true, 5, config.SourceDB},
		{"no config, nothing set", nil, "alice", 0, false, 0, config.SourceDefault},
	} {
		got, source := tc.cfg.EffectiveStorageThreshold(tc.slug, tc.override, tc.hasOverride)
		if got != tc.want || source != tc.wantSource {
			t.Errorf("%s: EffectiveStorageThreshold = %d, %q; want %d, %q", tc.name, got, source, tc.want, tc.wantSource)
		}
	}
}
