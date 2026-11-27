package config

import (
	"fmt"
	"maps"
	"path/filepath"
	"strings"
)

type WorkspaceLocalRoot struct {
	Path   string
	Source Source
}

// WorkspaceLocalRoots returns the boot-time declarations. Unlike instance-wide
// settings, precedence is applied to each Workspace independently.
func (c *Config) WorkspaceLocalRoots() map[string]WorkspaceLocalRoot {
	return maps.Clone(c.workspaceLocalRoots)
}

func resolveWorkspaceLocalRoots(env string, table any) (map[string]WorkspaceLocalRoot, error) {
	out := make(map[string]WorkspaceLocalRoot)
	if table != nil {
		values, err := coerceTOML(TypeStringMap, table)
		if err != nil {
			return nil, err
		}
		for slug, path := range values.(map[string]string) {
			out[slug] = WorkspaceLocalRoot{Path: path, Source: SourceTOML}
		}
	}
	if env != "" {
		values, err := coerceString(TypeStringMap, env)
		if err != nil {
			return nil, err
		}
		for slug, path := range values.(map[string]string) {
			out[slug] = WorkspaceLocalRoot{Path: path, Source: SourceEnv}
		}
	}
	for slug, rule := range out {
		if !filepath.IsLocal(slug) || slug == "." || strings.ContainsAny(slug, "/\\\x00") {
			return nil, fmt.Errorf("invalid storage slug %q", slug)
		}
		if rule.Path != "" && (!filepath.IsAbs(rule.Path) || strings.ContainsRune(rule.Path, 0)) {
			return nil, fmt.Errorf("storage slug %q requires an absolute directory path", slug)
		}
	}
	return out, nil
}
