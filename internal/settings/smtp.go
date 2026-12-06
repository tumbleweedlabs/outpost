package settings

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// SMTPSettingsPatch is the partial update payload for Instance outbound SMTP settings.
type SMTPSettingsPatch struct {
	Host        *string `json:"host,omitempty" maxLength:"253" doc:"Outbound SMTP hostname or IP address. Send an empty string to disable outbound SMTP."`
	Port        *int    `json:"port,omitempty" minimum:"1" maximum:"65535" doc:"Outbound SMTP TCP port (1 to 65535)."`
	Security    *string `json:"security,omitempty" enum:"tls,starttls,local_bridge" doc:"Connection security mode: tls, starttls, or local_bridge (loopback-only plain TCP)."`
	Username    *string `json:"username,omitempty" maxLength:"320" doc:"Optional SMTP authentication username. Leave empty for unauthenticated relays."`
	Password    *string `json:"password,omitempty" maxLength:"4096" writeOnly:"true" doc:"Optional SMTP authentication password. Send an empty string to clear a stored password."`
	FromAddress *string `json:"from_address,omitempty" maxLength:"254" doc:"Bare email address used as the envelope and header From address."`
}

// SMTPSettingsView is the Admin-visible view of Instance outbound SMTP settings.
// The SMTP password itself is never returned.
type SMTPSettingsView struct {
	Configured    bool     `json:"configured" doc:"True when both host and from_address are set."`
	Host          string   `json:"host" doc:"Effective outbound SMTP hostname or IP address."`
	Port          int      `json:"port" doc:"Effective outbound SMTP TCP port."`
	Security      string   `json:"security" enum:"tls,starttls,local_bridge" doc:"Effective connection security mode."`
	Username      string   `json:"username" doc:"Effective SMTP authentication username."`
	PasswordSet   bool     `json:"password_set" doc:"True when an SMTP password is configured."`
	FromAddress   string   `json:"from_address" doc:"Effective envelope and header From email address."`
	ManagedFields []string `json:"managed_fields" doc:"Field names overridden by OUTPOST_SMTP_* environment variables or outpost.toml."`
}

// SMTPSettings projects the effective outbound SMTP configuration and config
// lock state without ever exposing the password.
func SMTPSettings(cfg *config.Config) SMTPSettingsView {
	managed := []string{}
	if cfg == nil {
		return SMTPSettingsView{
			Port:          587,
			Security:      config.SMTPSecurityStartTLS,
			ManagedFields: managed,
		}
	}
	for _, setting := range cfg.AllSettings() {
		if !setting.Locked {
			continue
		}
		if name, ok := strings.CutPrefix(setting.Key, "smtp."); ok {
			managed = append(managed, name)
		}
	}
	s := cfg.SMTP
	return SMTPSettingsView{
		Configured:    s.Configured(),
		Host:          s.Host,
		Port:          s.Port,
		Security:      s.Security,
		Username:      s.Username,
		PasswordSet:   s.Password != "",
		FromAddress:   s.FromAddress,
		ManagedFields: managed,
	}
}

// UpdateSMTPSettings validates, encrypts (for smtp.password), persists, and
// atomically applies live operational outbound SMTP settings, writing an audit
// entry. Requires Admin role and fresh Step-up Re-authentication.
func (s *Service) UpdateSMTPSettings(ctx context.Context, p *authctx.Principal, patch SMTPSettingsPatch, clientIP string) (SMTPSettingsView, error) {
	if s.applyConfig == nil {
		return SMTPSettingsView{}, errors.New("settings: runtime configuration updates are unavailable")
	}
	changes, err := patch.changes()
	if err != nil {
		return SMTPSettingsView{}, err
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()

	if err := s.authorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
		return SMTPSettingsView{}, err
	}
	current := s.cfgFn()
	for key := range changes {
		if field, _ := current.Setting(key); field.Locked {
			return SMTPSettingsView{}, fmt.Errorf("%w: %s", config.ErrSettingLocked, key)
		}
	}
	if patch.Password != nil && *patch.Password != "" {
		changes[config.SMTPPasswordKey], err = s.crypto.EncryptForInstance(
			ctx,
			config.SMTPPasswordRecordID,
			config.SMTPPasswordKey,
			[]byte(*patch.Password),
		)
		if err != nil {
			return SMTPSettingsView{}, err
		}
	}

	next, err := current.WithOperationalSettings(changes)
	if err != nil {
		return SMTPSettingsView{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}

	// Never allow changing or clearing the SMTP host while a DB-stored
	// password remains in place, so a two-step host swap cannot redirect the
	// stored password to another server.
	pwField, _ := current.Setting(config.SMTPPasswordKey)
	if current.SMTP.Password != "" && !pwField.Locked && patch.Password == nil && current.SMTP.Host != next.SMTP.Host {
		return SMTPSettingsView{}, fmt.Errorf("%w: explicitly replace or clear the SMTP password when changing the SMTP host", ErrValidation)
	}
	if next.SMTP.Host != "" && next.SMTP.FromAddress == "" {
		return SMTPSettingsView{}, fmt.Errorf("%w: a From address is required when an SMTP host is set", ErrValidation)
	}
	if (patch.Username != nil || patch.Password != nil) && next.SMTP.Password != "" && next.SMTP.Username == "" {
		return SMTPSettingsView{}, fmt.Errorf("%w: a username is required when an SMTP password is set", ErrValidation)
	}

	changedFields := make([]string, 0, len(changes))
	for key := range changes {
		changedFields = append(changedFields, strings.TrimPrefix(key, "smtp."))
	}
	slices.Sort(changedFields)

	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		if len(changes) == 0 {
			return nil
		}
		now := db.FormatTime(s.clock.Now())
		for key, value := range changes {
			if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
				Key:       key,
				Value:     value,
				UpdatedAt: now,
			}); err != nil {
				return err
			}
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			ClientIP:    clientIP,
			Action:      "admin.smtp_settings_updated",
			TargetType:  "instance",
			Metadata: map[string]any{
				"configured":     next.SMTP.Configured(),
				"host":           next.SMTP.Host,
				"port":           next.SMTP.Port,
				"security":       next.SMTP.Security,
				"password_set":   next.SMTP.Password != "",
				"changed_fields": changedFields,
			},
		})
	})
	if err != nil {
		return SMTPSettingsView{}, err
	}
	s.applyConfig(next)
	return SMTPSettings(next), nil
}

func (p SMTPSettingsPatch) changes() (map[string]string, error) {
	changes := make(map[string]string)
	if p.Host != nil {
		changes[config.SMTPHostKey] = *p.Host
	}
	if p.Port != nil {
		changes[config.SMTPPortKey] = strconv.Itoa(*p.Port)
	}
	if p.Security != nil {
		changes[config.SMTPSecurityKey] = *p.Security
	}
	if p.Username != nil {
		changes[config.SMTPUsernameKey] = *p.Username
	}
	if p.FromAddress != nil {
		changes[config.SMTPFromAddressKey] = *p.FromAddress
	}
	if p.Password != nil {
		if len(*p.Password) > 4096 {
			return nil, fmt.Errorf("%w: SMTP password is too long", ErrValidation)
		}
		// Reserve key for lock checking; WriteTx stores ciphertext or "".
		changes[config.SMTPPasswordKey] = ""
	}
	return changes, nil
}
