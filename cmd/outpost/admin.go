package main

import (
	"bytes"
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

func init() {
	registerCommand(command{
		name: "admin",
		usage: []string{
			"outpost admin enable-hybrid [--config outpost.toml]",
			"outpost admin reset-password [--config outpost.toml] --user <email or username> < password-file",
			"outpost admin disable-totp [--config outpost.toml] --user <email or username>",
		},
		run: runAdmin,
	})
}

func runAdmin(cli cliContext, args []string) error {
	if len(args) == 0 {
		return errors.New("expected admin enable-hybrid, reset-password, or disable-totp")
	}
	subcommand := args[0]
	switch subcommand {
	case "enable-hybrid", "reset-password", "disable-totp":
	default:
		return fmt.Errorf("unknown admin command %q", subcommand)
	}
	flags := flag.NewFlagSet(subcommand, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	var user *string
	if subcommand != "enable-hybrid" {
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

	in := config.Input{Env: cli.env, TOMLPath: *configPath}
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
	ctx := cli.ctx
	clk := clock.RealClock{}
	store, err := db.Open(ctx, db.OpenOptions{DataDir: cfg.DataDir, DBPath: path, Clock: clk})
	if err != nil {
		return err
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		return err
	}

	switch subcommand {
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
		password, err = readRecoveryPassword(cli.stdin)
		if err == nil {
			err = auth.ResetAdminPasswordOffline(ctx, store, clk, *user, password)
		}
	case "disable-totp":
		err = auth.DisableAdminTOTPOffline(ctx, store, clk, *user)
	}
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(cli.stdout, "Admin recovery completed.")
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
