package config_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestBackupSettingsDefaultsPrecedenceAndValidation(t *testing.T) {
	t.Parallel()

	// 1. Defaults are daily, enabled, keep 7 scheduled and 5 pre-migration, all infra-locked.
	def, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.BackupScheduleEnabledKey:       "false",
			config.BackupScheduleIntervalHoursKey: "6",
			config.BackupKeepScheduledKey:         "2",
			config.BackupKeepPreMigrationKey:      "2",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(default) error = %v", err)
	}
	if !def.Backup.ScheduleEnabled || def.Backup.ScheduleIntervalHours != 24 || def.Backup.KeepScheduled != 7 || def.Backup.KeepPreMigration != 5 {
		t.Fatalf("unexpected backup defaults (DB overrides must be ignored for infra keys): %+v", def.Backup)
	}
	for _, key := range []string{
		config.BackupScheduleEnabledKey,
		config.BackupScheduleIntervalHoursKey,
		config.BackupKeepScheduledKey,
		config.BackupKeepPreMigrationKey,
	} {
		s, ok := def.Setting(key)
		if !ok || s.Scope != config.ScopeInfra || !s.Locked || s.Source != config.SourceDefault {
			t.Fatalf("setting %s = %+v (ok=%v), want infra locked default", key, s, ok)
		}
	}

	// 2. TOML overrides defaults, env overrides TOML.
	tomlBytes := []byte(`
[backup]
schedule_enabled = false
schedule_interval_hours = 12
keep_scheduled = 14
keep_pre_migration = 3
`)
	fromTOML, err := config.Resolve(config.Input{TOMLBytes: tomlBytes})
	if err != nil {
		t.Fatalf("Resolve(toml) error = %v", err)
	}
	if fromTOML.Backup.ScheduleEnabled || fromTOML.Backup.ScheduleIntervalHours != 12 || fromTOML.Backup.KeepScheduled != 14 || fromTOML.Backup.KeepPreMigration != 3 {
		t.Fatalf("unexpected TOML backup settings: %+v", fromTOML.Backup)
	}
	if s, _ := fromTOML.Setting(config.BackupScheduleEnabledKey); s.Source != config.SourceTOML || !s.Locked {
		t.Fatalf("TOML schedule_enabled setting = %+v, want source=toml locked=true", s)
	}

	fromEnv, err := config.Resolve(config.Input{
		TOMLBytes: tomlBytes,
		Env: map[string]string{
			"OUTPOST_BACKUP_SCHEDULE_ENABLED":        "true",
			"OUTPOST_BACKUP_SCHEDULE_INTERVAL_HOURS": "6",
			"OUTPOST_BACKUP_KEEP_SCHEDULED":          "10",
			"OUTPOST_BACKUP_KEEP_PRE_MIGRATION":      "8",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(env) error = %v", err)
	}
	if !fromEnv.Backup.ScheduleEnabled || fromEnv.Backup.ScheduleIntervalHours != 6 || fromEnv.Backup.KeepScheduled != 10 || fromEnv.Backup.KeepPreMigration != 8 {
		t.Fatalf("unexpected env backup settings: %+v", fromEnv.Backup)
	}
	if s, _ := fromEnv.Setting(config.BackupKeepScheduledKey); s.Source != config.SourceEnv || !s.Locked {
		t.Fatalf("env keep_scheduled setting = %+v, want source=env locked=true", s)
	}

	// 3. Invalid values are rejected.
	badInputs := []config.Input{
		{Env: map[string]string{"OUTPOST_BACKUP_SCHEDULE_ENABLED": "maybe"}},
		{Env: map[string]string{"OUTPOST_BACKUP_SCHEDULE_INTERVAL_HOURS": "0"}},
		{Env: map[string]string{"OUTPOST_BACKUP_SCHEDULE_INTERVAL_HOURS": "9000"}},
		{Env: map[string]string{"OUTPOST_BACKUP_KEEP_SCHEDULED": "0"}},
		{Env: map[string]string{"OUTPOST_BACKUP_KEEP_SCHEDULED": "1001"}},
		{Env: map[string]string{"OUTPOST_BACKUP_KEEP_PRE_MIGRATION": "0"}},
		{Env: map[string]string{"OUTPOST_BACKUP_KEEP_PRE_MIGRATION": "1001"}},
	}
	for i, in := range badInputs {
		if _, err := config.Resolve(in); err == nil {
			t.Fatalf("bad backup config case %d: expected validation error", i)
		}
	}
}
