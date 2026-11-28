package config

import (
	"fmt"
	"path/filepath"
	"strings"
)

const workspaceThresholdsKey = "storage.workspace_threshold_bytes"

type WorkspaceThreshold struct {
	Bytes  int64
	Source Source
}

// WorkspaceStorageThreshold returns the managed override for an immutable storage slug.
func (c *Config) WorkspaceStorageThreshold(slug string) (WorkspaceThreshold, bool) {
	threshold, ok := c.workspaceThresholds[slug]
	return threshold, ok
}

func resolveWorkspaceThresholds(env string, table any) (map[string]WorkspaceThreshold, error) {
	out := make(map[string]WorkspaceThreshold)
	if table != nil {
		values, err := coerceTOML(TypeInt64Map, table)
		if err != nil {
			return nil, err
		}
		for slug, bytes := range values.(map[string]int64) {
			out[slug] = WorkspaceThreshold{Bytes: bytes, Source: SourceTOML}
		}
	}
	if env != "" {
		values, err := coerceString(TypeInt64Map, env)
		if err != nil {
			return nil, err
		}
		for slug, bytes := range values.(map[string]int64) {
			out[slug] = WorkspaceThreshold{Bytes: bytes, Source: SourceEnv}
		}
	}
	for slug, threshold := range out {
		if !filepath.IsLocal(slug) || slug == "." || strings.ContainsAny(slug, "/\\\x00") {
			return nil, fmt.Errorf("invalid storage slug %q", slug)
		}
		if threshold.Bytes < 0 || threshold.Bytes > MaxStorageThresholdBytes {
			return nil, fmt.Errorf("threshold for storage slug %q must be between 0 and %d", slug, MaxStorageThresholdBytes)
		}
	}
	return out, nil
}
