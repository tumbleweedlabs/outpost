package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

func runAdmin(args []string, stdin io.Reader, stdout io.Writer) error {
	if len(args) == 0 {
		return errors.New("expected admin enable-hybrid, reset-password, or disable-totp")
	}
	command := args[0]
	switch command {
	case "enable-hybrid", "reset-password", "disable-totp":
	default:
		return fmt.Errorf("unknown admin command %q", command)
	}
	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	var user *string
	if command != "enable-hybrid" {
		user = flags.String("user", "", "Admin email or username")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	if user != nil && strings.TrimSpace(*user) == "" {
		return errors.New("specify the active Admin with --user <email or username>")
	}

	in := config.Input{Env: config.EnvMapFromOS(), TOMLPath: *configPath}
	cfg, err := config.Resolve(in)
	if err != nil {
		return err
	}
	lock, err := db.LockDataDir(cfg.DataDir)
	if err != nil {
		return err
	}
	defer lock.Close()

	path := filepath.Join(cfg.DataDir, "outpost.db")
	if _, err := os.Stat(path); err != nil {
		return fmt.Errorf("open existing Outpost database: %w", err)
	}
	ctx := context.Background()
	clk := clock.RealClock{}
	store, err := db.Open(ctx, db.OpenOptions{DataDir: cfg.DataDir, DBPath: path, Clock: clk})
	if err != nil {
		return err
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		return err
	}

	switch command {
	case "enable-hybrid":
		in.DBSettings, err = store.LoadOperationalSettings(ctx)
		if err != nil {
			return err
		}
		cfg, err = config.Resolve(in)
		if err != nil {
			return err
		}
		err = auth.EnableHybridOffline(ctx, store, cfg, clk)
	case "reset-password":
		var password string
		password, err = readRecoveryPassword(stdin)
		if err == nil {
			err = auth.ResetAdminPasswordOffline(ctx, store, clk, *user, password)
		}
	case "disable-totp":
		err = auth.DisableAdminTOTPOffline(ctx, store, clk, *user)
	}
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(stdout, "Admin recovery completed.")
	return err
}

func readRecoveryPassword(stdin io.Reader) (string, error) {
	if file, ok := stdin.(*os.File); ok {
		stat, err := file.Stat()
		if err != nil {
			return "", err
		}
		if stat.Mode()&os.ModeCharDevice != 0 {
			return "", errors.New("provide the new password on standard input from a pipe or protected file")
		}
	}
	raw, err := io.ReadAll(io.LimitReader(stdin, auth.MaxPasswordByteCount+3))
	if err != nil {
		return "", err
	}
	defer clear(raw)
	password := bytes.TrimSuffix(bytes.TrimSuffix(raw, []byte("\n")), []byte("\r"))
	if len(password) == 0 || len(password) > auth.MaxPasswordByteCount || bytes.ContainsAny(password, "\r\n") {
		return "", fmt.Errorf("provide one password of at most %d bytes on standard input", auth.MaxPasswordByteCount)
	}
	return string(password), nil
}
