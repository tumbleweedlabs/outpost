package app

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/dav"
)

func TestDAVScopeMatchesAuth(t *testing.T) {
	t.Parallel()
	if dav.ScopeDAV != auth.ScopeDAV {
		t.Fatalf("dav.ScopeDAV (%q) != auth.ScopeDAV (%q)", dav.ScopeDAV, auth.ScopeDAV)
	}
}
