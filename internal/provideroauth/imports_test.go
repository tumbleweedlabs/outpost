package provideroauth_test

import (
	"os/exec"
	"strings"
	"testing"
)

func TestNoForbiddenImports(t *testing.T) {
	t.Parallel()

	forbidden := []string{
		"github.com/tumbleweedlabs/outpost/internal/app",
		"github.com/tumbleweedlabs/outpost/internal/auth",
		"github.com/tumbleweedlabs/outpost/internal/httpapi",
		"github.com/tumbleweedlabs/outpost/internal/mail",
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
				t.Errorf("internal/provideroauth transitively imports forbidden package %q", dep)
			}
		}
	}
}
