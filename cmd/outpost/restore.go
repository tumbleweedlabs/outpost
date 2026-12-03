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

const (
	restoreUsage     = "outpost restore [--config outpost.toml] [--json] <archive>"
	restoreUndoUsage = "outpost restore --undo [--config outpost.toml] [--json]"
)

func init() {
	registerCommand(command{
		name:  "restore",
		usage: []string{restoreUsage, restoreUndoUsage},
		run:   runRestore,
	})
}

func runRestore(cli cliContext, args []string) error {
	flags := flag.NewFlagSet("restore", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	jsonOutput := flags.Bool("json", false, "Print restore summary as JSON")
	undo := flags.Bool("undo", false, "Undo a restore that was interrupted: put the database from before it back")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:", restoreUsage)
		fmt.Fprintln(cli.stderr, "       "+restoreUndoUsage)
		fmt.Fprintln(cli.stderr, "Stop Outpost before restoring. Existing database files are moved to a dated safety copy.")
		fmt.Fprintln(cli.stderr, "If a restore is interrupted, run it again to finish it, or run 'outpost restore --undo' to go back.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if *undo {
		if flags.NArg() != 0 {
			return fmt.Errorf("--undo takes no archive (%s)", restoreUndoUsage)
		}
		cfg, err := config.Resolve(config.Input{Env: cli.env, TOMLPath: *configPath})
		if err != nil {
			return err
		}
		return runRestoreUndo(cli, cfg.DataDir, *jsonOutput)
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
		if res.SetAsidePath != "" {
			out["set_aside"] = res.SetAsidePath
		}
		enc := json.NewEncoder(cli.stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(out)
	}

	safetyDisplay := res.SafetyCopyPath
	if safetyDisplay == "" {
		safetyDisplay = "none (no existing database)"
	}
	if res.SetAsidePath != "" {
		if _, err := fmt.Fprintf(cli.stdout, "Finished an interrupted restore. The database it had put in place was kept at %s.\n", res.SetAsidePath); err != nil {
			return err
		}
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

func runRestoreUndo(cli cliContext, dataDir string, jsonOutput bool) error {
	res, err := backup.UndoInterruptedRestore(backup.UndoOptions{DataDir: dataDir, Clock: clock.RealClock{}})
	if err != nil {
		return err
	}
	if jsonOutput {
		enc := json.NewEncoder(cli.stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(res)
	}
	if res.RestoredFrom != "" {
		if _, err := fmt.Fprintf(cli.stdout, "Restore undone. The database from before the restore is back at %s (moved from %s).\n", res.DBPath, res.RestoredFrom); err != nil {
			return err
		}
	} else if _, err := fmt.Fprintf(cli.stdout, "Restore undone. There was no database before the restore, so %s has none again.\n", dataDir); err != nil {
		return err
	}
	if res.SetAsidePath != "" {
		if _, err := fmt.Fprintf(cli.stdout, "The half-restored database was kept at %s. Delete it once you no longer need it.\n", res.SetAsidePath); err != nil {
			return err
		}
	}
	return nil
}
