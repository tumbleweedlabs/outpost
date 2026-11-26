package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "outpost: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		printUsage(stderr)
		return errors.New("missing command (expected 'serve', 'bootstrap', 'admin', or 'openapi dump')")
	}

	switch args[0] {
	case "serve":
		return runServe(args[1:], stdout)
	case "bootstrap":
		return runBootstrap(args[1:], stdout)
	case "admin":
		return runAdmin(args[1:], os.Stdin, stdout)
	case "openapi":
		return runOpenAPI(args[1:], stdout, stderr)
	case "-h", "--help", "help":
		printUsage(stdout)
		return nil
	default:
		printUsage(stderr)
		return fmt.Errorf("unknown command %q", args[0])
	}
}

func runServe(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var configPath string
	fs.StringVar(&configPath, "config", "", "Path to optional outpost.toml configuration file")
	if err := fs.Parse(args); err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	inst, err := app.New(app.Options{
		Env:      config.EnvMapFromOS(),
		TOMLPath: configPath,
		LogSink:  stdout,
	})
	if err != nil {
		return err
	}
	lock, err := db.LockDataDir(inst.Config().DataDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	defer inst.Close()

	if err := inst.Start(ctx); err != nil {
		return err
	}
	return inst.Serve(ctx)
}

func runBootstrap(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("bootstrap", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		configPath   string
		email        string
		username     string
		displayName  string
		password     string
		instanceName string
	)
	fs.StringVar(&configPath, "config", "", "Path to optional outpost.toml configuration file")
	fs.StringVar(&email, "email", "", "Initial Admin email address (defaults to OUTPOST_BOOTSTRAP_ADMIN_EMAIL)")
	fs.StringVar(&username, "username", "", "Optional initial Admin username (defaults to OUTPOST_BOOTSTRAP_ADMIN_USERNAME)")
	fs.StringVar(&displayName, "display-name", "", "Optional initial Admin display name (defaults to OUTPOST_BOOTSTRAP_ADMIN_DISPLAY_NAME)")
	fs.StringVar(&password, "password", "", "Initial Admin password (defaults to OUTPOST_BOOTSTRAP_ADMIN_PASSWORD)")
	fs.StringVar(&instanceName, "instance-name", "", "Optional Instance display name")
	if err := fs.Parse(args); err != nil {
		return err
	}

	ctx := context.Background()
	inst, err := app.New(app.Options{
		Env:              config.EnvMapFromOS(),
		TOMLPath:         configPath,
		LogSink:          io.Discard,
		SkipEnvBootstrap: true,
	})
	if err != nil {
		return err
	}
	lock, err := db.LockDataDir(inst.Config().DataDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	defer inst.Close()

	if err := inst.Start(ctx); err != nil {
		return err
	}

	cfg := inst.Config()
	if strings.TrimSpace(email) == "" {
		email = cfg.BootstrapAdminEmail
	}
	if strings.TrimSpace(username) == "" {
		username = cfg.BootstrapAdminUsername
	}
	if strings.TrimSpace(displayName) == "" {
		displayName = cfg.BootstrapAdminDisplayName
	}
	if password == "" {
		password = cfg.BootstrapAdminPassword
	}
	if strings.TrimSpace(email) == "" || password == "" {
		return errors.New("bootstrap requires --email and --password (or bootstrap.admin_email / bootstrap.admin_password)")
	}

	user, _, err := inst.Auth().BootstrapHeadless(ctx, auth.SetupInput{
		Email:        email,
		Username:     username,
		DisplayName:  displayName,
		Password:     password,
		InstanceName: instanceName,
		Source:       "cli",
	}, false)
	if err != nil {
		return err
	}

	out := map[string]any{
		"status":       "initialized",
		"user_id":      user.ID,
		"workspace_id": user.WorkspaceID,
		"email":        user.Email,
		"username":     user.Username,
		"is_admin":     user.IsAdmin,
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(out)
}

func runOpenAPI(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] != "dump" {
		fmt.Fprintln(stderr, "Usage: outpost openapi dump")
		return errors.New("expected 'outpost openapi dump'")
	}
	data, err := httpapi.DumpOpenAPIJSON()
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(stdout, "%s\n", data)
	return err
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  outpost serve [--config outpost.toml]")
	fmt.Fprintln(w, "  outpost bootstrap [--config outpost.toml] --email <email> --password <password> [--username <user>]")
	fmt.Fprintln(w, "  outpost openapi dump")
	fmt.Fprintln(w, "  outpost admin enable-hybrid [--config outpost.toml]")
	fmt.Fprintln(w, "  outpost admin reset-password [--config outpost.toml] --user <email or username> < password-file")
	fmt.Fprintln(w, "  outpost admin disable-totp [--config outpost.toml] --user <email or username>")
}
