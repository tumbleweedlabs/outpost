package virtualdav_test

import (
	"os/exec"
	"strings"
	"testing"
)

// TestLeafPackageImports ensures internal/virtualdav stays a pure leaf package
// importing only stdlib, internal/db/sqlcgen, and (if ever needed) go-ical,
// so settings, contacts, tasks, and dav can import it with zero cycles.
func TestLeafPackageImports(t *testing.T) {
	t.Parallel()

	goBin, err := exec.LookPath("go")
	if err != nil {
		t.Fatalf("find go binary: %v", err)
	}
	cmd := exec.Command(goBin, "list", "-f", "{{range .Imports}}{{println .}}{{end}}", ".")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list imports failed: %v\n%s", err, out)
	}

	const repoPrefix = "github.com/tumbleweedlabs/outpost/"
	allowedRepo := map[string]bool{
		"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen": true,
	}
	for _, imp := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if imp == "" {
			continue
		}
		if strings.HasPrefix(imp, repoPrefix) && !allowedRepo[imp] {
			t.Errorf("internal/virtualdav imports disallowed repo package %q", imp)
		}
	}
}
