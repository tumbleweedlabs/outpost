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

// StorageWarningPercent is how full a Workspace is, as a share of its storage
// threshold, when Outpost starts warning about it.
const StorageWarningPercent = 85

// How a Workspace's storage compares to its threshold.
const (
	StorageUnlimited = "unlimited"
	StorageNormal    = "normal"
	StorageWarning   = "warning"
	StorageExceeded  = "exceeded"
)

// StorageStatus compares total bytes with a storage threshold. A threshold of
// zero or less is unlimited. Warning starts at StorageWarningPercent of the
// threshold, rounded up to the next whole byte.
func StorageStatus(total, threshold int64) string {
	switch {
	case threshold <= 0:
		return StorageUnlimited
	case total >= threshold:
		return StorageExceeded
	case total >= (threshold*StorageWarningPercent+99)/100:
		return StorageWarning
	default:
		return StorageNormal
	}
}

// EffectiveStorageThreshold returns a Workspace's storage threshold and where
// it is set: a managed setting for its storage slug first, then the
// Workspace's own override, then the Instance default. A nil Config has only
// the override.
func (c *Config) EffectiveStorageThreshold(slug string, override int64, hasOverride bool) (int64, Source) {
	if c != nil {
		if managed, ok := c.WorkspaceStorageThreshold(slug); ok {
			return managed.Bytes, managed.Source
		}
	}
	if hasOverride {
		return override, SourceDB
	}
	if c != nil {
		return c.StorageThresholdBytes, SourceDefault
	}
	return 0, SourceDefault
}
