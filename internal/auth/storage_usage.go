package auth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var standardStorageCategories = [...]struct{ folder, category string }{
	{"Files", "files"}, {"Photos", "photos"}, {"Music", "music"}, {"Videos", "videos"},
	{"Notes", "notes"}, {".trash", "trash"}, {"", "root"},
}

type StorageCategory struct {
	Category   string `json:"category" enum:"files,photos,music,videos,notes,trash,root,custom"`
	FolderName string `json:"folder_name,omitempty" doc:"Custom top-level folder name, returned only to the Workspace owner."`
	Bytes      int64  `json:"bytes" minimum:"0"`
}

type StorageBreakdown struct {
	TotalBytes int64             `json:"total_bytes" minimum:"0"`
	Categories []StorageCategory `json:"categories"`
}

type StorageUsage struct {
	StorageBreakdown
	ThresholdBytes int64  `json:"threshold_bytes" minimum:"0" doc:"Effective threshold. Zero means unlimited."`
	Status         string `json:"status" enum:"unlimited,normal,warning,exceeded"`
}

type AdminStorageUsage struct {
	StorageUsage
	OverrideBytes  *int64        `json:"override_bytes" nullable:"true" doc:"Null inherits the Instance default. Zero explicitly means unlimited."`
	OverrideSource config.Source `json:"override_source" enum:"env,toml,db,default"`
	OverrideLocked bool          `json:"override_locked"`
}

type InstanceStorageUsage struct {
	StorageBreakdown
	WarningWorkspaces  int `json:"warning_workspaces" minimum:"0"`
	ExceededWorkspaces int `json:"exceeded_workspaces" minimum:"0"`
}

type DefaultStorageThreshold struct {
	ThresholdBytes int64         `json:"threshold_bytes" minimum:"0"`
	Source         config.Source `json:"source" enum:"env,toml,db,default"`
	Locked         bool          `json:"locked"`
}

func StorageThreshold(cfg *config.Config) DefaultStorageThreshold {
	setting, _ := cfg.Setting(config.StorageDefaultThresholdKey)
	return DefaultStorageThreshold{
		ThresholdBytes: cfg.StorageThresholdBytes,
		Source:         setting.Source,
		Locked:         setting.Locked,
	}
}

func (s *Service) MyStorageUsage(ctx context.Context, workspaceID string) (StorageUsage, error) {
	usage, err := s.workspaceUsage(ctx, s.store.Queries(), workspaceID, true)
	return usage.StorageUsage, err
}

func (s *Service) UserStorageUsage(ctx context.Context, userID string) (AdminStorageUsage, error) {
	q := s.store.Queries()
	user, err := findAccount(ctx, q, userID)
	if err != nil {
		return AdminStorageUsage{}, err
	}
	return s.workspaceUsage(ctx, q, user.WorkspaceID, false)
}

func (s *Service) workspaceUsage(ctx context.Context, q *sqlcgen.Queries, workspaceID string, showFolders bool) (AdminStorageUsage, error) {
	rows, err := q.GetStorageUsage(ctx, workspaceID)
	if err != nil {
		return AdminStorageUsage{}, err
	}
	if len(rows) == 0 {
		return AdminStorageUsage{}, ErrNotFound
	}
	cfg := s.cfgFn()
	first := rows[0]
	threshold, source := resolveThreshold(cfg, first.StorageSlug, first.StorageThresholdBytes)
	usage := AdminStorageUsage{
		StorageUsage:   StorageUsage{StorageBreakdown: newStorageBreakdown(), ThresholdBytes: threshold},
		OverrideSource: source,
		OverrideLocked: source == config.SourceEnv || source == config.SourceTOML,
	}
	if source != config.SourceDefault {
		usage.OverrideBytes = &threshold
	}
	for _, row := range rows {
		usage.add(row.Folder, row.Bytes, showFolders)
	}
	usage.Status = thresholdStatus(usage.TotalBytes, usage.ThresholdBytes)
	return usage, nil
}

func (s *Service) InstanceStorageUsage(ctx context.Context) (InstanceStorageUsage, error) {
	cfg := s.cfgFn()
	rows, err := s.store.Queries().ListStorageUsage(ctx)
	if err != nil {
		return InstanceStorageUsage{}, err
	}
	usage := InstanceStorageUsage{StorageBreakdown: newStorageBreakdown()}
	for start := 0; start < len(rows); {
		first := rows[start]
		var total int64
		for start < len(rows) && rows[start].WorkspaceID == first.WorkspaceID {
			row := rows[start]
			usage.add(row.Folder, row.Bytes, false)
			total += row.Bytes
			start++
		}
		threshold, _ := resolveThreshold(cfg, first.StorageSlug, first.StorageThresholdBytes)
		switch thresholdStatus(total, threshold) {
		case "warning":
			usage.WarningWorkspaces++
		case "exceeded":
			usage.ExceededWorkspaces++
		}
	}
	return usage, nil
}

func (s *Service) UpdateDefaultStorageThreshold(ctx context.Context, p *authctx.Principal, threshold int64, clientIP string) (DefaultStorageThreshold, error) {
	if s.applyConfig == nil {
		return DefaultStorageThreshold{}, errors.New("auth: runtime configuration updates are unavailable")
	}
	next, err := s.saveDefaultStorageThreshold(ctx, p, threshold, clientIP)
	if err != nil {
		return DefaultStorageThreshold{}, err
	}
	s.CheckAllStorageWarnings(context.WithoutCancel(ctx))
	return StorageThreshold(next), nil
}

func (s *Service) saveDefaultStorageThreshold(ctx context.Context, p *authctx.Principal, threshold int64, clientIP string) (*config.Config, error) {
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	value := strconv.FormatInt(threshold, 10)
	var next *config.Config
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		var err error
		next, err = s.cfgFn().WithOperationalSettings(map[string]string{config.StorageDefaultThresholdKey: value})
		if errors.Is(err, config.ErrSettingLocked) {
			return err
		}
		if err != nil {
			return fmt.Errorf("%w: %v", ErrValidation, err)
		}
		now := db.FormatTime(s.clock.Now())
		if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
			Key: config.StorageDefaultThresholdKey, Value: value, UpdatedAt: now,
		}); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			ActorType: "user", ActorID: p.UserID, ClientIP: clientIP,
			Action: "admin.storage_default_threshold_updated", TargetType: "instance",
		})
	})
	if err != nil {
		return nil, err
	}
	s.applyConfig(next)
	return next, nil
}

func (s *Service) UpdateUserStorageThreshold(ctx context.Context, p *authctx.Principal, userID string, threshold int64, clientIP string) (AdminStorageUsage, error) {
	if threshold < -1 || threshold > config.MaxStorageThresholdBytes {
		return AdminStorageUsage{}, ErrValidation
	}
	var change wsync.Change
	var usage AdminStorageUsage
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		user, err := findAccount(ctx, q, userID)
		if err != nil {
			return err
		}
		slug, err := q.GetDriveStorageSlug(ctx, user.WorkspaceID)
		if err != nil {
			return err
		}
		if _, locked := s.cfgFn().WorkspaceStorageThreshold(slug); locked {
			return fmt.Errorf("%w: Workspace storage threshold", config.ErrSettingLocked)
		}
		if err := q.SetWorkspaceStorageThreshold(ctx, sqlcgen.SetWorkspaceStorageThresholdParams{
			ID: user.WorkspaceID, StorageThresholdBytes: sql.NullInt64{Int64: threshold, Valid: threshold >= 0},
		}); err != nil {
			return err
		}
		usage, err = s.workspaceUsage(ctx, q, user.WorkspaceID, false)
		if err != nil {
			return err
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID: user.WorkspaceID, Pillar: "drive", ResourceType: "storage_usage",
			ResourceID: user.WorkspaceID, Op: wsync.OpUpsert,
		})
		if err != nil {
			return err
		}
		return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now()), auditEntry{
			ActorType: "user", ActorID: p.UserID, ClientIP: clientIP,
			Action: "admin.workspace_storage_threshold_updated", TargetType: "workspace", TargetID: user.WorkspaceID,
		})
	})
	if err == nil && s.onWorkspaceChange != nil {
		s.onWorkspaceChange(change)
	}
	return usage, err
}

func newStorageBreakdown() StorageBreakdown {
	categories := make([]StorageCategory, len(standardStorageCategories))
	for i, category := range standardStorageCategories {
		categories[i].Category = category.category
	}
	return StorageBreakdown{Categories: categories}
}

func (u *StorageBreakdown) add(folder string, size int64, showFolders bool) {
	u.TotalBytes += size
	for i, category := range standardStorageCategories {
		if folder == category.folder {
			u.Categories[i].Bytes += size
			return
		}
	}
	firstCustom := len(standardStorageCategories)
	switch {
	case showFolders:
		u.Categories = append(u.Categories, StorageCategory{Category: "custom", FolderName: folder, Bytes: size})
	case len(u.Categories) == firstCustom:
		u.Categories = append(u.Categories, StorageCategory{Category: "custom", Bytes: size})
	default:
		u.Categories[firstCustom].Bytes += size
	}
}

func resolveThreshold(cfg *config.Config, slug string, override sql.NullInt64) (int64, config.Source) {
	if managed, ok := cfg.WorkspaceStorageThreshold(slug); ok {
		return managed.Bytes, managed.Source
	}
	if override.Valid {
		return override.Int64, config.SourceDB
	}
	return cfg.StorageThresholdBytes, config.SourceDefault
}

func thresholdStatus(total, threshold int64) string {
	switch {
	case threshold == 0:
		return "unlimited"
	case total >= threshold:
		return "exceeded"
	case total >= (threshold*85+99)/100:
		return "warning"
	default:
		return "normal"
	}
}
