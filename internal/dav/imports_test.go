package dav_test

import (
	"os/exec"
	"strings"
	"testing"
)

func TestAcyclicPackageImports(t *testing.T) {
	t.Parallel()

	forbidden := []string{
		"github.com/tumbleweedlabs/outpost/internal/auth",
		"github.com/tumbleweedlabs/outpost/internal/httpapi",
		"github.com/tumbleweedlabs/outpost/internal/mail",
		"github.com/tumbleweedlabs/outpost/internal/drive",
		"github.com/tumbleweedlabs/outpost/internal/shares",
		"github.com/tumbleweedlabs/outpost/internal/providersync",
		"github.com/tumbleweedlabs/outpost/internal/settings",
		"github.com/tumbleweedlabs/outpost/internal/sse",
		"github.com/tumbleweedlabs/outpost/internal/provideroauth",
		"github.com/tumbleweedlabs/outpost/internal/mailer",
		"github.com/tumbleweedlabs/outpost/internal/adminstream",
		"github.com/tumbleweedlabs/outpost/internal/backup",
		"github.com/tumbleweedlabs/outpost/internal/system",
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
				t.Errorf("internal/dav transitively imports forbidden package %q", dep)
			}
		}
	}
}
