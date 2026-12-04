package auth

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const oidcSecretKey = "auth.oidc.client_secret"

type OIDCSettingsPatch struct {
	LoginMode         *string   `json:"login_mode,omitempty" enum:"built_in,hybrid,oidc_only"`
	Issuer            *string   `json:"issuer,omitempty"`
	ClientID          *string   `json:"client_id,omitempty"`
	ClientSecret      *string   `json:"client_secret,omitempty" writeOnly:"true"`
	DisplayName       *string   `json:"display_name,omitempty"`
	AutoLinkEmail     *bool     `json:"auto_link_email,omitempty"`
	JITProvisioning   *bool     `json:"jit_provisioning,omitempty"`
	AllowedGroups     *[]string `json:"allowed_groups,omitempty"`
	AdminGroups       *[]string `json:"admin_groups,omitempty"`
	SyncAdminGroups   *bool     `json:"sync_admin_groups,omitempty"`
	RPInitiatedLogout *bool     `json:"rp_initiated_logout,omitempty"`
}

type OIDCSettingsView struct {
	LoginMode         string   `json:"login_mode"`
	Issuer            string   `json:"issuer"`
	ClientID          string   `json:"client_id"`
	ClientSecretSet   bool     `json:"client_secret_set"`
	DisplayName       string   `json:"display_name"`
	AutoLinkEmail     bool     `json:"auto_link_email"`
	JITProvisioning   bool     `json:"jit_provisioning"`
	AllowedGroups     []string `json:"allowed_groups"`
	AdminGroups       []string `json:"admin_groups"`
	SyncAdminGroups   bool     `json:"sync_admin_groups"`
	RPInitiatedLogout bool     `json:"rp_initiated_logout"`
	ManagedFields     []string `json:"managed_fields"`
	RedirectURI       string   `json:"redirect_uri"`
	AwaitingTest      bool     `json:"awaiting_test" doc:"The provider changed in Admin since the last successful Admin test sign-in. Until a test passes, the sign-in page shows no single sign-on button, unless passwords are off (oidc_only)."`
}

func OIDCSettings(cfg *config.Config) OIDCSettingsView {
	o := cfg.OIDC
	managed := []string{}
	for _, setting := range cfg.AllSettings() {
		if !setting.Locked {
			continue
		}
		if name, ok := strings.CutPrefix(setting.Key, "auth.oidc."); ok {
			managed = append(managed, name)
		} else if setting.Key == "auth.login_mode" {
			managed = append(managed, "login_mode")
		}
	}
	return OIDCSettingsView{
		LoginMode: cfg.AuthLoginMode, Issuer: o.Issuer, ClientID: o.ClientID, ClientSecretSet: o.ClientSecret != "",
		DisplayName: o.DisplayName, AutoLinkEmail: o.AutoLinkEmail, JITProvisioning: o.JITProvisioning,
		AllowedGroups: append([]string{}, o.AllowedGroups...), AdminGroups: append([]string{}, o.AdminGroups...),
		SyncAdminGroups: o.SyncAdminGroups, RPInitiatedLogout: o.RPInitiatedLogout, ManagedFields: managed,
		RedirectURI: cfg.PublicURL + OIDCCallbackPath, AwaitingTest: cfg.OIDCAwaitingTest(),
	}
}

func (s *Service) UpdateOIDCSettings(ctx context.Context, p *authctx.Principal, patch OIDCSettingsPatch, clientIP string) (OIDCSettingsView, error) {
	if s.applyConfig == nil {
		return OIDCSettingsView{}, errors.New("auth: runtime configuration updates are unavailable")
	}
	changes, err := patch.changes()
	if err != nil {
		return OIDCSettingsView{}, err
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	if err := s.AuthorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
		return OIDCSettingsView{}, err
	}
	current := s.cfgFn()
	for key := range changes {
		if field, _ := current.Setting(key); field.Locked {
			return OIDCSettingsView{}, fmt.Errorf("%w: %s", config.ErrSettingLocked, key)
		}
	}
	if patch.ClientSecret != nil && *patch.ClientSecret != "" {
		changes[oidcSecretKey], err = s.crypto.EncryptForInstance(ctx, "oidc_provider", oidcSecretKey, []byte(*patch.ClientSecret))
		if err != nil {
			return OIDCSettingsView{}, err
		}
	}
	next, err := current.WithOperationalSettings(changes)
	if err != nil {
		return OIDCSettingsView{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}
	if current.OIDC.ClientSecret != "" && patch.ClientSecret == nil &&
		(current.OIDC.Issuer != next.OIDC.Issuer || current.OIDC.ClientID != next.OIDC.ClientID) {
		return OIDCSettingsView{}, fmt.Errorf("%w: explicitly replace or clear the client secret when changing its issuer or client ID", ErrValidation)
	}
	if next.AuthLoginMode != "built_in" && !next.OIDCConfigured() {
		return OIDCSettingsView{}, fmt.Errorf("%w: an issuer and client ID are required to enable OIDC", ErrValidation)
	}
	// A new provider, or turning single sign-on on, waits for an Admin test
	// sign-in before anyone sees the button.
	awaitTest := next.OIDCConfigured() && (oidcProviderChanged(current, next, patch) ||
		(current.AuthLoginMode == "built_in" && next.AuthLoginMode != "built_in"))
	if awaitTest {
		next = next.WithOIDCAwaitingTest(true)
		// A provider set wholly in env or TOML never waits (see config).
		awaitTest = next.OIDCAwaitingTest()
	}
	if next.AuthLoginMode == "oidc_only" && current.AuthLoginMode != "oidc_only" && next.OIDCAwaitingTest() {
		return OIDCSettingsView{}, fmt.Errorf("%w: a test sign-in must pass before password sign-in can be turned off", ErrValidation)
	}
	// Untested, oidc_only keeps the button so nobody is locked out; hybrid
	// would hide it from people who sign in only with the provider.
	if next.AuthLoginMode == "hybrid" && current.AuthLoginMode == "oidc_only" && next.OIDCAwaitingTest() {
		return OIDCSettingsView{}, fmt.Errorf("%w: a test sign-in must pass before password sign-in is turned back on, or the single sign-on button would be hidden", ErrValidation)
	}
	if next.OIDCConfigured() && (!current.OIDCConfigured() || current.OIDC.Issuer != next.OIDC.Issuer) {
		if _, err := s.discoverOIDC(ctx, next.OIDC.Issuer); err != nil {
			return OIDCSettingsView{}, err
		}
	}
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		if next.AuthLoginMode == "oidc_only" && (current.AuthLoginMode != "oidc_only" || current.OIDC.Issuer != next.OIDC.Issuer) {
			linked, err := q.HasLinkedOIDCAdmin(ctx, next.OIDC.Issuer)
			if err != nil {
				return err
			}
			if !linked {
				return fmt.Errorf("%w: link an active Admin to this issuer before enabling OIDC-only login", ErrValidation)
			}
		}
		if len(changes) == 0 {
			return nil
		}
		now := db.FormatTime(s.clock.Now())
		if awaitTest {
			if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{Key: config.OIDCAwaitingTestKey, Value: "true", UpdatedAt: now}); err != nil {
				return err
			}
		}
		for key, value := range changes {
			if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{Key: key, Value: value, UpdatedAt: now}); err != nil {
				return err
			}
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID, ClientIP: clientIP,
			Action: "admin.oidc_settings_updated", TargetType: "instance",
		})
	})
	if err != nil {
		return OIDCSettingsView{}, err
	}
	s.applyConfig(next)
	return OIDCSettings(next), nil
}

// oidcProviderChanged reports whether a patch changes what decides that the
// provider works: its issuer, client ID or client secret.
func oidcProviderChanged(current, next *config.Config, patch OIDCSettingsPatch) bool {
	return current.OIDC.Issuer != next.OIDC.Issuer || current.OIDC.ClientID != next.OIDC.ClientID ||
		(patch.ClientSecret != nil && (*patch.ClientSecret != "" || current.OIDC.ClientSecret != ""))
}

func (p OIDCSettingsPatch) changes() (map[string]string, error) {
	changes := make(map[string]string)
	for key, value := range map[string]*string{
		"auth.login_mode": p.LoginMode, "auth.oidc.issuer": p.Issuer, "auth.oidc.client_id": p.ClientID,
		"auth.oidc.display_name": p.DisplayName,
	} {
		if value != nil {
			changes[key] = *value
		}
	}
	if p.ClientSecret != nil {
		if len(*p.ClientSecret) > 4096 {
			return nil, fmt.Errorf("%w: client secret is too long", ErrValidation)
		}
		// Reserve the key for lock checking. Store only ciphertext or empty.
		changes[oidcSecretKey] = ""
	}
	for key, value := range map[string]*bool{
		"auth.oidc.auto_link_email": p.AutoLinkEmail, "auth.oidc.jit_provisioning": p.JITProvisioning,
		"auth.oidc.sync_admin_groups": p.SyncAdminGroups, "auth.oidc.rp_initiated_logout": p.RPInitiatedLogout,
	} {
		if value != nil {
			changes[key] = strconv.FormatBool(*value)
		}
	}
	for key, values := range map[string]*[]string{"auth.oidc.allowed_groups": p.AllowedGroups, "auth.oidc.admin_groups": p.AdminGroups} {
		if values == nil {
			continue
		}
		for _, group := range *values {
			if group == "" || strings.TrimSpace(group) != group || strings.Contains(group, ",") {
				return nil, fmt.Errorf("%w: group names must be nonempty, comma-free, and without surrounding whitespace", ErrValidation)
			}
		}
		changes[key] = strings.Join(*values, ",")
	}
	return changes, nil
}

func (s *Service) oidcClientSecret(ctx context.Context, cfg *config.Config) (string, error) {
	setting, _ := cfg.Setting(oidcSecretKey)
	if setting.Source != config.SourceDB || cfg.OIDC.ClientSecret == "" {
		return cfg.OIDC.ClientSecret, nil
	}
	secret, err := s.crypto.DecryptForInstance(ctx, "oidc_provider", oidcSecretKey, cfg.OIDC.ClientSecret)
	return string(secret), err
}
