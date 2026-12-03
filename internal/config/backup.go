package config

import (
	"fmt"
	"time"
)

const (
	BackupScheduleEnabledKey       = "backup.schedule_enabled"
	BackupScheduleIntervalHoursKey = "backup.schedule_interval_hours"
	BackupKeepScheduledKey         = "backup.keep_scheduled"
	BackupKeepPreMigrationKey      = "backup.keep_pre_migration"

	DefaultBackupScheduleEnabled       = true
	DefaultBackupScheduleIntervalHours = 24
	DefaultBackupKeepScheduled         = 7
	DefaultBackupKeepPreMigration      = 5
	MaxBackupScheduleIntervalHours     = 24 * 365
	MaxBackupRetentionCount            = 1000
)

// BackupSettings holds boot-time infrastructure settings controlling automatic
// scheduled database backups and retention pruning.
type BackupSettings struct {
	ScheduleEnabled       bool
	ScheduleIntervalHours int
	KeepScheduled         int
	KeepPreMigration      int
}

// ScheduleInterval returns the interval between automatic scheduled backups.
func (b BackupSettings) ScheduleInterval() time.Duration {
	hours := b.ScheduleIntervalHours
	if hours < 1 {
		hours = DefaultBackupScheduleIntervalHours
	}
	return time.Duration(hours) * time.Hour
}

func backupFields() []FieldSpec {
	return []FieldSpec{
		{
			Key:             BackupScheduleEnabledKey,
			EnvVar:          "OUTPOST_BACKUP_SCHEDULE_ENABLED",
			Type:            TypeBool,
			Default:         DefaultBackupScheduleEnabled,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Run automatic scheduled database backups in the background. Set to false to turn scheduled backups off.",
		},
		{
			Key:             BackupScheduleIntervalHoursKey,
			EnvVar:          "OUTPOST_BACKUP_SCHEDULE_INTERVAL_HOURS",
			Type:            TypeInt,
			Default:         DefaultBackupScheduleIntervalHours,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Hours between automatic scheduled database backups (1 to 8760; default 24 for daily backups).",
		},
		{
			Key:             BackupKeepScheduledKey,
			EnvVar:          "OUTPOST_BACKUP_KEEP_SCHEDULED",
			Type:            TypeInt,
			Default:         DefaultBackupKeepScheduled,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Number of newest scheduled database backups retained by automatic pruning (1 to 1000; default 7). The newest archive is always kept.",
		},
		{
			Key:             BackupKeepPreMigrationKey,
			EnvVar:          "OUTPOST_BACKUP_KEEP_PRE_MIGRATION",
			Type:            TypeInt,
			Default:         DefaultBackupKeepPreMigration,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Number of newest pre-migration database copies retained by automatic pruning (1 to 1000; default 5). The newest copy is always kept.",
		},
	}
}

func (b *BackupSettings) assign(key string, val any) bool {
	switch key {
	case BackupScheduleEnabledKey:
		b.ScheduleEnabled = val.(bool)
	case BackupScheduleIntervalHoursKey:
		b.ScheduleIntervalHours = val.(int)
	case BackupKeepScheduledKey:
		b.KeepScheduled = val.(int)
	case BackupKeepPreMigrationKey:
		b.KeepPreMigration = val.(int)
	default:
		return false
	}
	return true
}

func (b *BackupSettings) validate() error {
	if b.ScheduleIntervalHours < 1 || b.ScheduleIntervalHours > MaxBackupScheduleIntervalHours {
		return fmt.Errorf("config %s must be between 1 and %d", BackupScheduleIntervalHoursKey, MaxBackupScheduleIntervalHours)
	}
	if b.KeepScheduled < 1 || b.KeepScheduled > MaxBackupRetentionCount {
		return fmt.Errorf("config %s must be between 1 and %d", BackupKeepScheduledKey, MaxBackupRetentionCount)
	}
	if b.KeepPreMigration < 1 || b.KeepPreMigration > MaxBackupRetentionCount {
		return fmt.Errorf("config %s must be between 1 and %d", BackupKeepPreMigrationKey, MaxBackupRetentionCount)
	}
	return nil
}
