package settings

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
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

const (
	storageS3RecordID = "storage_s3"
	storageS3AKKey    = "storage.s3.access_key_id"
	storageS3SKKey    = "storage.s3.secret_access_key"
)

type StorageSettingsPatch struct {
	Backend         *string `json:"backend,omitempty" enum:"local,s3"`
	LocalRoot       *string `json:"local_root,omitempty" maxLength:"4096"`
	Endpoint        *string `json:"endpoint,omitempty" maxLength:"2048"`
	Region          *string `json:"region,omitempty" maxLength:"128"`
	Bucket          *string `json:"bucket,omitempty" maxLength:"255"`
	Prefix          *string `json:"prefix,omitempty" maxLength:"1024"`
	PathStyle       *bool   `json:"path_style,omitempty"`
	AccessKeyID     *string `json:"access_key_id,omitempty" maxLength:"512" writeOnly:"true"`
	SecretAccessKey *string `json:"secret_access_key,omitempty" maxLength:"4096" writeOnly:"true"`
}

type StorageSettingsView struct {
	Backend            string   `json:"backend" enum:"local,s3"`
	LocalRoot          string   `json:"local_root"`
	Endpoint           string   `json:"endpoint"`
	Region             string   `json:"region"`
	Bucket             string   `json:"bucket"`
	Prefix             string   `json:"prefix"`
	PathStyle          bool     `json:"path_style"`
	AccessKeyIDSet     bool     `json:"access_key_id_set"`
	SecretAccessKeySet bool     `json:"secret_access_key_set"`
	ManagedFields      []string `json:"managed_fields"`
	RestartRequired    bool     `json:"restart_required"`
}

func StorageSettings(cfg *config.Config) StorageSettingsView {
	managed := []string{}
	for _, setting := range cfg.AllSettings() {
		if !setting.Locked {
			continue
		}
		if name, ok := strings.CutPrefix(setting.Key, "storage.s3."); ok {
			managed = append(managed, name)
		} else if setting.Key == "storage.backend" {
			managed = append(managed, "backend")
		} else if setting.Key == "storage.local_root" {
			managed = append(managed, "local_root")
		}
	}
	return StorageSettingsView{
		Backend:            cfg.StorageBackend,
		LocalRoot:          cfg.StorageLocalRoot,
		Endpoint:           cfg.StorageS3.Endpoint,
		Region:             cfg.StorageS3.Region,
		Bucket:             cfg.StorageS3.Bucket,
		Prefix:             cfg.StorageS3.Prefix,
		PathStyle:          cfg.StorageS3.PathStyle,
		AccessKeyIDSet:     cfg.StorageS3.AccessKeyID != "",
		SecretAccessKeySet: cfg.StorageS3.SecretAccessKey != "",
		ManagedFields:      managed,
		RestartRequired:    true,
	}
}

func (s *Service) UpdateStorageSettings(ctx context.Context, p *authctx.Principal, patch StorageSettingsPatch, clientIP string) (StorageSettingsView, error) {
	if s.applyConfig == nil {
		return StorageSettingsView{}, errors.New("settings: runtime configuration updates are unavailable")
	}
	changes, err := patch.changes()
	if err != nil {
		return StorageSettingsView{}, err
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	if err := s.authorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
		return StorageSettingsView{}, err
	}
	current := s.cfgFn()
	for key := range changes {
		if field, _ := current.Setting(key); field.Locked {
			return StorageSettingsView{}, fmt.Errorf("%w: %s", config.ErrSettingLocked, key)
		}
	}
	if patch.AccessKeyID != nil && *patch.AccessKeyID != "" {
		changes[storageS3AKKey], err = s.crypto.EncryptForInstance(ctx, storageS3RecordID, storageS3AKKey, []byte(*patch.AccessKeyID))
		if err != nil {
			return StorageSettingsView{}, err
		}
	}
	if patch.SecretAccessKey != nil && *patch.SecretAccessKey != "" {
		changes[storageS3SKKey], err = s.crypto.EncryptForInstance(ctx, storageS3RecordID, storageS3SKKey, []byte(*patch.SecretAccessKey))
		if err != nil {
			return StorageSettingsView{}, err
		}
	}
	next, err := current.WithOperationalSettings(changes)
	if err != nil {
		return StorageSettingsView{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}
	// Never allow pointing stored credentials at a different S3 endpoint or bucket
	// without explicitly supplying or clearing those credentials.
	storedCreds := current.StorageS3.AccessKeyID != "" || current.StorageS3.SecretAccessKey != ""
	endpointChanged := !current.StorageS3.SameCredentialTarget(next.StorageS3)
	if storedCreds && endpointChanged && (patch.AccessKeyID == nil || patch.SecretAccessKey == nil) {
		return StorageSettingsView{}, fmt.Errorf("%w: explicitly replace or clear S3 credentials when changing the endpoint, bucket, or addressing style", ErrValidation)
	}

	if next.StorageBackend == "s3" {
		effectiveS3, err := s.effectiveInstanceS3(ctx, next)
		if err != nil {
			return StorageSettingsView{}, fmt.Errorf("%w: %v", ErrValidation, err)
		}
		if s.drive != nil {
			if err := s.drive.ValidateS3Default(ctx, s.store.Queries(), effectiveS3, true); err != nil {
				return StorageSettingsView{}, err
			}
		}
	} else if s.drive != nil && patch.LocalRoot != nil && current.StorageBackend == "local" && next.LocalStorageRoot() != current.LocalStorageRoot() {
		if err := s.drive.ValidateRoot(ctx, s.store.Queries(), next.LocalStorageRoot()); err != nil {
			if errors.Is(err, drive.ErrStorageOverlap) {
				return StorageSettingsView{}, err
			}
			return StorageSettingsView{}, fmt.Errorf("%w: %v", ErrValidation, err)
		}
	}

	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		if next.StorageBackend == "s3" && s.drive != nil {
			// Re-verify overlap inside the writer transaction to serialize with per-Workspace S3 overrides.
			effectiveS3, err := s.effectiveInstanceS3(ctx, next)
			if err != nil {
				return fmt.Errorf("%w: %v", ErrValidation, err)
			}
			if err := s.drive.ValidateS3Default(ctx, q, effectiveS3, false); err != nil {
				return err
			}
		} else if s.drive != nil && patch.LocalRoot != nil && current.StorageBackend == "local" && next.LocalStorageRoot() != current.LocalStorageRoot() {
			if err := s.drive.ValidateRoot(ctx, q, next.LocalStorageRoot()); err != nil {
				if errors.Is(err, drive.ErrStorageOverlap) {
					return err
				}
				return fmt.Errorf("%w: %v", ErrValidation, err)
			}
		}
		if len(changes) == 0 {
			return nil
		}
		now := db.FormatTime(s.clock.Now())
		for key, value := range changes {
			if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{Key: key, Value: value, UpdatedAt: now}); err != nil {
				return err
			}
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID, ClientIP: clientIP,
			Action: "admin.storage_settings_updated", TargetType: "instance",
		})
	})
	if err != nil {
		return StorageSettingsView{}, err
	}
	s.applyConfig(next)
	if len(changes) > 0 {
		s.scheduleStorageUsageChanged("", true)
	}
	return StorageSettings(next), nil
}

func (s *Service) effectiveInstanceS3(ctx context.Context, cfg *config.Config) (config.S3Settings, error) {
	s3cfg := cfg.StorageS3
	if setting, _ := cfg.Setting(storageS3AKKey); setting.Source == config.SourceDB && s3cfg.AccessKeyID != "" {
		plain, err := s.crypto.DecryptForInstance(ctx, storageS3RecordID, storageS3AKKey, s3cfg.AccessKeyID)
		if err != nil {
			return config.S3Settings{}, err
		}
		s3cfg.AccessKeyID = string(plain)
	}
	if setting, _ := cfg.Setting(storageS3SKKey); setting.Source == config.SourceDB && s3cfg.SecretAccessKey != "" {
		plain, err := s.crypto.DecryptForInstance(ctx, storageS3RecordID, storageS3SKKey, s3cfg.SecretAccessKey)
		if err != nil {
			return config.S3Settings{}, err
		}
		s3cfg.SecretAccessKey = string(plain)
	}
	return config.ValidateS3Settings(s3cfg, true)
}

func (p StorageSettingsPatch) changes() (map[string]string, error) {
	changes := make(map[string]string)
	for key, val := range map[string]*string{
		"storage.backend":     p.Backend,
		"storage.local_root":  p.LocalRoot,
		"storage.s3.endpoint": p.Endpoint,
		"storage.s3.region":   p.Region,
		"storage.s3.bucket":   p.Bucket,
		"storage.s3.prefix":   p.Prefix,
	} {
		if val != nil {
			changes[key] = *val
		}
	}
	if p.PathStyle != nil {
		changes["storage.s3.path_style"] = strconv.FormatBool(*p.PathStyle)
	}
	if p.AccessKeyID != nil {
		if len(*p.AccessKeyID) > 512 {
			return nil, fmt.Errorf("%w: access key ID is too long", ErrValidation)
		}
		changes[storageS3AKKey] = ""
	}
	if p.SecretAccessKey != nil {
		if len(*p.SecretAccessKey) > 4096 {
			return nil, fmt.Errorf("%w: secret access key is too long", ErrValidation)
		}
		changes[storageS3SKKey] = ""
	}
	return changes, nil
}
