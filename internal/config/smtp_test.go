package config_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestSMTPSettingsPrecedenceAndLocks(t *testing.T) {
	t.Parallel()

	// Default: unconfigured, starttls on 587, unlocked.
	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("Resolve(default): %v", err)
	}
	if cfg.SMTP.Configured() {
		t.Fatalf("default SMTP should not be configured: %+v", cfg.SMTP)
	}
	if cfg.SMTP.Port != 587 || cfg.SMTP.Security != config.SMTPSecurityStartTLS {
		t.Fatalf("unexpected default SMTP: %+v", cfg.SMTP)
	}
	for _, key := range []string{
		config.SMTPHostKey, config.SMTPPortKey, config.SMTPSecurityKey,
		config.SMTPUsernameKey, config.SMTPPasswordKey, config.SMTPFromAddressKey,
	} {
		s, ok := cfg.Setting(key)
		if !ok || s.Locked || s.Source != config.SourceDefault {
			t.Fatalf("default setting %s = %+v (ok=%v), want source=default locked=false", key, s, ok)
		}
	}
	if pw, _ := cfg.Setting(config.SMTPPasswordKey); !pw.Sensitive {
		t.Fatal("smtp.password must be marked Sensitive")
	}

	// SQLite values stay unlocked and operational.
	cfgDB, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.SMTPHostKey:        "smtp.example.test",
			config.SMTPPortKey:        "465",
			config.SMTPSecurityKey:    "tls",
			config.SMTPUsernameKey:    "mailer",
			config.SMTPPasswordKey:    "ciphertext",
			config.SMTPFromAddressKey: "outpost@example.test",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(db): %v", err)
	}
	if !cfgDB.SMTP.Configured() || cfgDB.SMTP.Host != "smtp.example.test" || cfgDB.SMTP.Port != 465 ||
		cfgDB.SMTP.Security != config.SMTPSecurityTLS || cfgDB.SMTP.Username != "mailer" ||
		cfgDB.SMTP.Password != "ciphertext" || cfgDB.SMTP.FromAddress != "outpost@example.test" {
		t.Fatalf("unexpected DB SMTP config: %+v", cfgDB.SMTP)
	}
	if s, _ := cfgDB.Setting(config.SMTPHostKey); s.Source != config.SourceDB || s.Locked {
		t.Fatalf("db smtp.host = %+v, want source=db locked=false", s)
	}

	// TOML overrides DB and locks those fields; env overrides TOML and locks.
	cfgMerged, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_SMTP_HOST":     "127.0.0.1",
			"OUTPOST_SMTP_SECURITY": "local_bridge",
		},
		TOMLBytes: []byte(`
[smtp]
host = "smtp.toml.example"
port = 2525
from_address = "noreply@toml.example"
`),
		DBSettings: map[string]string{
			config.SMTPHostKey:        "smtp.db.example",
			config.SMTPPortKey:        "587",
			config.SMTPSecurityKey:    "starttls",
			config.SMTPUsernameKey:    "db-user",
			config.SMTPFromAddressKey: "db@example.test",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(merged): %v", err)
	}
	if cfgMerged.SMTP.Host != "127.0.0.1" || cfgMerged.SMTP.Security != config.SMTPSecurityLocalBridge ||
		cfgMerged.SMTP.Port != 2525 || cfgMerged.SMTP.FromAddress != "noreply@toml.example" ||
		cfgMerged.SMTP.Username != "db-user" {
		t.Fatalf("unexpected merged SMTP config: %+v", cfgMerged.SMTP)
	}
	if s, _ := cfgMerged.Setting(config.SMTPHostKey); s.Source != config.SourceEnv || !s.Locked {
		t.Fatalf("env smtp.host = %+v, want source=env locked=true", s)
	}
	if s, _ := cfgMerged.Setting(config.SMTPPortKey); s.Source != config.SourceTOML || !s.Locked {
		t.Fatalf("toml smtp.port = %+v, want source=toml locked=true", s)
	}
	if s, _ := cfgMerged.Setting(config.SMTPUsernameKey); s.Source != config.SourceDB || s.Locked {
		t.Fatalf("db smtp.username = %+v, want source=db locked=false", s)
	}
}

func TestSMTPSettingsValidation(t *testing.T) {
	t.Parallel()

	good := []config.Input{
		{Env: map[string]string{"OUTPOST_SMTP_HOST": "smtp.example.com", "OUTPOST_SMTP_PORT": "587", "OUTPOST_SMTP_SECURITY": "starttls", "OUTPOST_SMTP_FROM_ADDRESS": "outpost@example.com"}},
		{Env: map[string]string{"OUTPOST_SMTP_HOST": "smtp.example.com", "OUTPOST_SMTP_PORT": "465", "OUTPOST_SMTP_SECURITY": "tls"}},
		{Env: map[string]string{"OUTPOST_SMTP_HOST": "127.0.0.1", "OUTPOST_SMTP_PORT": "25", "OUTPOST_SMTP_SECURITY": "local_bridge"}},
		{Env: map[string]string{"OUTPOST_SMTP_HOST": "::1", "OUTPOST_SMTP_PORT": "1025", "OUTPOST_SMTP_SECURITY": "local_bridge"}},
		{Env: map[string]string{"OUTPOST_SMTP_HOST": "localhost", "OUTPOST_SMTP_PORT": "25", "OUTPOST_SMTP_SECURITY": "local_bridge"}},
		{Env: map[string]string{"OUTPOST_SMTP_HOST": "[::1]", "OUTPOST_SMTP_PORT": "25", "OUTPOST_SMTP_SECURITY": "local_bridge"}},
	}
	for i, in := range good {
		if _, err := config.Resolve(in); err != nil {
			t.Fatalf("good case %d failed: %v", i, err)
		}
	}

	bad := []struct {
		name string
		in   config.Input
	}{
		{"invalid security", config.Input{Env: map[string]string{"OUTPOST_SMTP_SECURITY": "plain"}}},
		{"port zero", config.Input{Env: map[string]string{"OUTPOST_SMTP_PORT": "0"}}},
		{"port too high", config.Input{Env: map[string]string{"OUTPOST_SMTP_PORT": "65536"}}},
		{"local_bridge remote host", config.Input{Env: map[string]string{"OUTPOST_SMTP_HOST": "smtp.example.com", "OUTPOST_SMTP_SECURITY": "local_bridge"}}},
		{"local_bridge private ip", config.Input{Env: map[string]string{"OUTPOST_SMTP_HOST": "192.168.1.10", "OUTPOST_SMTP_SECURITY": "local_bridge"}}},
		{"starttls loopback ip", config.Input{Env: map[string]string{"OUTPOST_SMTP_HOST": "127.0.0.1", "OUTPOST_SMTP_SECURITY": "starttls"}}},
		{"tls private ip", config.Input{Env: map[string]string{"OUTPOST_SMTP_HOST": "10.0.0.5", "OUTPOST_SMTP_SECURITY": "tls"}}},
		{"tls metadata host", config.Input{Env: map[string]string{"OUTPOST_SMTP_HOST": "metadata.google.internal", "OUTPOST_SMTP_SECURITY": "tls"}}},
		{"invalid from address", config.Input{Env: map[string]string{"OUTPOST_SMTP_FROM_ADDRESS": "not-an-email"}}},
		{"from address with display name", config.Input{Env: map[string]string{"OUTPOST_SMTP_FROM_ADDRESS": "Outpost <outpost@example.com>"}}},
		{"from address with newline", config.Input{Env: map[string]string{"OUTPOST_SMTP_FROM_ADDRESS": "a@example.com\r\nBcc: evil@example.com"}}},
		{"username with newline", config.Input{Env: map[string]string{"OUTPOST_SMTP_USERNAME": "user\r\n"}}},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := config.Resolve(tc.in); err == nil {
				t.Fatalf("%s: expected error, got nil", tc.name)
			}
		})
	}
}
