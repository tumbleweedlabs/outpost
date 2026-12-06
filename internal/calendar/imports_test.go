package calendar_test

import (
	"os/exec"
	"strings"
	"testing"
)

func TestAcyclicPackageImports(t *testing.T) {
	t.Parallel()

	forbidden := []string{
		"github.com/tumbleweedlabs/outpost/internal/mail",
		"github.com/tumbleweedlabs/outpost/internal/httpapi",
		"github.com/tumbleweedlabs/outpost/internal/auth",
		"github.com/tumbleweedlabs/outpost/internal/drive",
		"github.com/tumbleweedlabs/outpost/internal/shares",
		"github.com/tumbleweedlabs/outpost/internal/providersync",
	}

	goBin, err := exec.LookPath("go")
	if err != nil {
		t.Fatalf("find go binary: %v", err)
	}
	cmd := exec.Command(goBin, "list", "-f", "{{range .Deps}}{{println .}}{{end}}", ".")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list deps failed: %v\n%s", err, out)
	}

	for _, dep := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		for _, bad := range forbidden {
			if dep == bad || strings.HasPrefix(dep, bad+"/") {
				t.Errorf("internal/calendar transitively imports forbidden package %q", dep)
			}
		}
	}

	// Verify internal/calendar does not directly import internal/contacts either.
	directCmd := exec.Command(goBin, "list", "-f", "{{range .Imports}}{{println .}}{{end}}", ".")
	directOut, err := directCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list imports failed: %v\n%s", err, directOut)
	}
	for _, imp := range strings.Split(strings.TrimSpace(string(directOut)), "\n") {
		if imp == "github.com/tumbleweedlabs/outpost/internal/contacts" {
			t.Errorf("internal/calendar directly imports forbidden package %q", imp)
		}
	}
}
