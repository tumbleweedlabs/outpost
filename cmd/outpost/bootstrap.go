package main

import (
	"encoding/json"
	"errors"
	"flag"
	"io"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

func init() {
	registerCommand(command{
		name:  "bootstrap",
		usage: []string{"outpost bootstrap [--config outpost.toml] --email <email> --password <password> [--username <user>]"},
		run:   runBootstrap,
	})
}

func runBootstrap(cli cliContext, args []string) (retErr error) {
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

	ctx := cli.ctx
	inst, err := app.New(app.Options{
		Env:              cli.env,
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
	defer func() {
		if cerr := lock.Close(); cerr != nil {
			retErr = errors.Join(retErr, cerr)
		}
	}()
	defer func() {
		if cerr := inst.Close(); cerr != nil {
			retErr = errors.Join(retErr, cerr)
		}
	}()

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
	enc := json.NewEncoder(cli.stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(out)
}
