package config_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestOIDCAwaitingTestOnlyHoldsBackAdminSavedProviders(t *testing.T) {
	t.Parallel()
	provider := map[string]string{"auth.login_mode": "hybrid", "auth.oidc.issuer": "https://id.example.test",
		"auth.oidc.client_id": "outpost", config.OIDCAwaitingTestKey: "true"}

	saved, err := config.Resolve(config.Input{DBSettings: provider})
	if err != nil {
		t.Fatal(err)
	}
	if !saved.OIDCAwaitingTest() || saved.OIDCEnabled() {
		t.Fatalf("Admin-saved provider: awaiting %v, enabled %v; want awaiting and hidden", saved.OIDCAwaitingTest(), saved.OIDCEnabled())
	}

	managed, err := config.Resolve(config.Input{DBSettings: provider, Env: map[string]string{
		"OUTPOST_OIDC_ISSUER": "https://sso.example.test", "OUTPOST_OIDC_CLIENT_ID": "outpost",
		"OUTPOST_OIDC_CLIENT_SECRET": "fixture-only-secret",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if managed.OIDCAwaitingTest() || !managed.OIDCEnabled() {
		t.Fatalf("env-managed provider: awaiting %v, enabled %v; want a leftover record ignored", managed.OIDCAwaitingTest(), managed.OIDCEnabled())
	}
}
