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

// TestWithOIDCAwaitingTestFollowsResolve: marking a provider as waiting for a
// test does nothing to one set wholly in env, as Resolve would after a restart.
func TestWithOIDCAwaitingTestFollowsResolve(t *testing.T) {
	t.Parallel()
	saved, err := config.Resolve(config.Input{DBSettings: map[string]string{"auth.login_mode": "hybrid",
		"auth.oidc.issuer": "https://id.example.test", "auth.oidc.client_id": "outpost"}})
	if err != nil {
		t.Fatal(err)
	}
	if !saved.WithOIDCAwaitingTest(true).OIDCAwaitingTest() {
		t.Fatal("an Admin-saved provider did not wait for a test")
	}
	managed, err := config.Resolve(config.Input{Env: map[string]string{"OUTPOST_AUTH_LOGIN_MODE": "hybrid",
		"OUTPOST_OIDC_ISSUER": "https://sso.example.test", "OUTPOST_OIDC_CLIENT_ID": "outpost"}})
	if err != nil {
		t.Fatal(err)
	}
	if next := managed.WithOIDCAwaitingTest(true); next.OIDCAwaitingTest() || !next.OIDCEnabled() {
		t.Fatalf("env-managed provider: awaiting %v, enabled %v; want neither hidden nor waiting", next.OIDCAwaitingTest(), next.OIDCEnabled())
	}
}
