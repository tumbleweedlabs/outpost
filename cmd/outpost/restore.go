package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

const restoreUsage = "outpost restore [--config outpost.toml] [--json] <archive>"

func init() {
	registerCommand(command{
		name:  "restore",
		usage: []string{restoreUsage},
		run:   runRestore,
	})
}

func runRestore(cli cliContext, args []string) error {
	flags := flag.NewFlagSet("restore", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	jsonOutput := flags.Bool("json", false, "Print restore summary as JSON")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:", restoreUsage)
		fmt.Fprintln(cli.stderr, "Stop Outpost before restoring. Existing database files are moved to a dated safety copy.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 1 {
		return fmt.Errorf("expected exactly one archive path (%s)", restoreUsage)
	}
	archivePath := flags.Arg(0)

	cfg, err := config.Resolve(config.Input{Env: cli.env, TOMLPath: *configPath})
	if err != nil {
		return err
	}

	res, err := backup.Restore(cli.ctx, backup.RestoreOptions{
		DataDir:       cfg.DataDir,
		ArchivePath:   archivePath,
		MasterKey:     cfg.MasterKey,
		MasterKeyFile: cfg.MasterKeyFile,
		Clock:         clock.RealClock{},
	})
	if err != nil {
		return err
	}
	if !res.AuditRecorded {
		fmt.Fprintln(cli.stderr, "warning: database schema predates audit_logs; skipped writing CLI audit entry")
	}

	if *jsonOutput {
		out := map[string]any{
			"archive":          res.ArchivePath,
			"database":         res.DBPath,
			"reconcile_marker": res.ReconcileMarkerPath,
			"outpost_version":  res.Manifest.OutpostVersion,
			"schema_version":   res.Manifest.SchemaVersion,
			"created_at":       res.Manifest.CreatedAt.UTC().Format(time.RFC3339Nano),
			"database_size":    res.Manifest.DatabaseSize,
			"database_sha256":  res.Manifest.DatabaseSHA256,
			"audit_recorded":   res.AuditRecorded,
		}
		if res.SafetyCopyPath != "" {
			out["safety_copy"] = res.SafetyCopyPath
		}
		enc := json.NewEncoder(cli.stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(out)
	}

	safetyDisplay := res.SafetyCopyPath
	if safetyDisplay == "" {
		safetyDisplay = "none (no existing database)"
	}
	_, err = fmt.Fprintf(cli.stdout,
		"Backup restored: %s\nDatabase: %s\nSafety copy: %s\nReconcile marker: %s\nOutpost version: %s\nSchema version: %d\nSHA-256: %s\nNext start will reconcile Storage Backends against the restored database.\n",
		res.ArchivePath,
		res.DBPath,
		safetyDisplay,
		res.ReconcileMarkerPath,
		res.Manifest.OutpostVersion,
		res.Manifest.SchemaVersion,
		res.Manifest.DatabaseSHA256,
	)
	return err
}
