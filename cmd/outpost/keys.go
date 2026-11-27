package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

func runKeys(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] != "reset-unreadable" {
		return errors.New("expected 'outpost keys reset-unreadable'")
	}
	flags := flag.NewFlagSet("keys reset-unreadable", flag.ContinueOnError)
	flags.SetOutput(stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	confirm := flags.Bool("confirm", false, "Permanently discard unreadable credentials and reset affected TOTP enrollments")
	flags.Usage = func() {
		fmt.Fprintln(stderr, "Usage: outpost keys reset-unreadable [--config outpost.toml] --confirm")
		fmt.Fprintln(stderr, "Stop Outpost and restore any Master Keys you still have before running recovery.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	if !*confirm {
		return errors.New("recovery permanently discards unreadable credentials and resets affected TOTP enrollments; re-run with --confirm to proceed")
	}

	cfg, err := config.Resolve(config.Input{Env: config.EnvMapFromOS(), TOMLPath: *configPath})
	if err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(cfg.DataDir, "outpost.db")); err != nil {
		return fmt.Errorf("open existing Outpost database: %w", err)
	}
	lock, err := db.LockDataDir(cfg.DataDir)
	if err != nil {
		return err
	}
	defer lock.Close()

	ring, err := crypto.LoadKeyRingWithAutoGenerate(cfg.MasterKey, cfg.MasterKeyFile, cfg.DataDir, false)
	switch {
	case err == nil:
		defer ring.Zeroize()
	case errors.Is(err, crypto.ErrMissingMasterKey) && strings.TrimSpace(cfg.MasterKeyFile) == "":
		// With no fallback file, all existing DEKs are unreadable. Startup
		// can create master.key after the database reset commits.
	default:
		return fmt.Errorf("load Master Key for recovery (fix configured key material first): %w", err)
	}

	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: cfg.DataDir})
	if err != nil {
		return err
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		return err
	}
	result, err := crypto.ResetUnreadableOffline(ctx, store, ring)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(stdout, "Reset %d unreadable DEKs, cleared TOTP for %d Users, and revoked %d App Passwords.\n",
		result.DEKs, result.TOTP, result.AppPasswords)
	if err != nil {
		return err
	}
	if result.OIDCClientSecret {
		_, err = fmt.Fprintln(stdout, "Removed the stored OIDC client secret. If your provider requires it, configure the secret before relying on OIDC sign-in.")
	}
	return err
}
