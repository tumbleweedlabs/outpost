package updates_test

import (
	"os/exec"
	"strings"
	"testing"
)

const outpostModulePrefix = "github.com/tumbleweedlabs/outpost/"

func goListDeps(t *testing.T, pkg string) []string {
	t.Helper()
	cmd := exec.Command("go", "list", "-deps", pkg)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list -deps %s failed: %v\n%s", pkg, err, string(out))
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	deps := make([]string, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line != "" {
			deps = append(deps, line)
		}
	}
	return deps
}

func TestUpdatesImportBoundaries(t *testing.T) {
	t.Parallel()

	t.Run("internal/updates only imports Go stdlib", func(t *testing.T) {
		t.Parallel()
		self := outpostModulePrefix + "internal/updates"
		deps := goListDeps(t, self)
		for _, dep := range deps {
			if dep == self {
				continue
			}
			// Stdlib packages never contain a dot in their first path element.
			first, _, _ := strings.Cut(dep, "/")
			if strings.Contains(first, ".") {
				t.Errorf("internal/updates must only import Go stdlib, found %s", dep)
			}
		}
	})

	t.Run("cmd/outpost-updates only imports Go stdlib and internal/updates", func(t *testing.T) {
		t.Parallel()
		self := outpostModulePrefix + "cmd/outpost-updates"
		allowed := outpostModulePrefix + "internal/updates"
		deps := goListDeps(t, self)
		for _, dep := range deps {
			if dep == self || dep == allowed {
				continue
			}
			first, _, _ := strings.Cut(dep, "/")
			if strings.Contains(first, ".") {
				t.Errorf("cmd/outpost-updates must only import Go stdlib and internal/updates, found %s", dep)
			}
		}
	})

	t.Run("cmd/outpost never imports internal/updates", func(t *testing.T) {
		t.Parallel()
		deps := goListDeps(t, outpostModulePrefix+"cmd/outpost")
		for _, dep := range deps {
			if dep == outpostModulePrefix+"internal/updates" {
				t.Errorf("cmd/outpost must never import %s", dep)
			}
		}
	})
}
