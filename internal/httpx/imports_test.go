package httpx_test

import (
	"os/exec"
	"strings"
	"testing"
)

func TestZeroDomainImports(t *testing.T) {
	t.Parallel()

	forbidden := []string{
		"github.com/tumbleweedlabs/outpost/internal/auth",
		"github.com/tumbleweedlabs/outpost/internal/drive",
		"github.com/tumbleweedlabs/outpost/internal/mail",
		"github.com/tumbleweedlabs/outpost/internal/shares",
		"github.com/tumbleweedlabs/outpost/internal/calendar",
		"github.com/tumbleweedlabs/outpost/internal/contacts",
		"github.com/tumbleweedlabs/outpost/internal/httpapi",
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

	deps := strings.Split(strings.TrimSpace(string(out)), "\n")
	for _, dep := range deps {
		for _, bad := range forbidden {
			if dep == bad || strings.HasPrefix(dep, bad+"/") {
				t.Errorf("internal/httpx transitively imports forbidden domain package %q", dep)
			}
		}
	}
}
