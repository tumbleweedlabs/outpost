package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"path/filepath"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

const (
	backupCreateUsage = "outpost backup [--config outpost.toml] [--output <path>] [--json]"
	backupVerifyUsage = "outpost backup verify [--json] <archive>"
)

// backupCommands holds subcommands under "outpost backup" (such as "verify" or
// future subcommands added in their own file via registerBackupCommand).
var backupCommands = commandRegistry{}

func registerBackupCommand(cmd command) {
	backupCommands.register(cmd)
}

func init() {
	registerBackupCommand(command{
		name:  "verify",
		usage: []string{backupVerifyUsage},
		run:   runBackupVerify,
	})
	registerCommand(command{
		name: "backup",
		usageFunc: func() []string {
			return append([]string{backupCreateUsage}, backupCommands.usageLines()...)
		},
		run: runBackup,
	})
}

func runBackup(cli cliContext, args []string) error {
	if len(args) > 0 {
		if sub, ok := backupCommands[args[0]]; ok {
			return sub.run(cli, args[1:])
		}
	}

	flags := flag.NewFlagSet("backup", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	outputPath := flags.String("output", "", "Destination file path or directory (defaults to <data.dir>/backups/manual/)")
	jsonOutput := flags.Bool("json", false, "Print backup metadata as JSON")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:")
		fmt.Fprintln(cli.stderr, " ", backupCreateUsage)
		for _, line := range backupCommands.usageLines() {
			fmt.Fprintln(cli.stderr, " ", line)
		}
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("unexpected positional argument %q (use 'outpost backup verify <archive>' to verify an archive)", flags.Arg(0))
	}

	cfg, err := config.Resolve(config.Input{Env: cli.env, TOMLPath: *configPath})
	if err != nil {
		return err
	}

	clk := clock.RealClock{}
	res, err := backup.Create(cli.ctx, backup.CreateOptions{
		DataDir:    cfg.DataDir,
		Kind:       backup.KindManual,
		OutputPath: *outputPath,
		Clock:      clk,
	})
	if err != nil {
		return err
	}

	dbPath := filepath.Join(cfg.DataDir, "outpost.db")
	recorded, err := backup.RecordCLIAudit(cli.ctx, dbPath, clk, res)
	if err != nil {
		return fmt.Errorf("backup saved at %s, but failed to write audit entry: %w", res.Entry.Path, err)
	}
	if !recorded {
		fmt.Fprintln(cli.stderr, "warning: database schema predates audit_logs; skipped writing CLI audit entry")
	}

	if *jsonOutput {
		enc := json.NewEncoder(cli.stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]any{
			"path":            res.Entry.Path,
			"name":            res.Entry.Name,
			"kind":            string(res.Entry.Kind),
			"size_bytes":      res.Entry.SizeBytes,
			"outpost_version": res.Manifest.OutpostVersion,
			"schema_version":  res.Manifest.SchemaVersion,
			"created_at":      res.Manifest.CreatedAt.UTC().Format(time.RFC3339Nano),
			"database_size":   res.Manifest.DatabaseSize,
			"database_sha256": res.Manifest.DatabaseSHA256,
		})
	}

	_, err = fmt.Fprintf(cli.stdout,
		"Backup created: %s\nOutpost version: %s\nSchema version: %d\nCreated at: %s\nArchive size: %d bytes\nDatabase size: %d bytes\nSHA-256: %s\n",
		res.Entry.Path,
		res.Manifest.OutpostVersion,
		res.Manifest.SchemaVersion,
		res.Manifest.CreatedAt.UTC().Format(time.RFC3339),
		res.Entry.SizeBytes,
		res.Manifest.DatabaseSize,
		res.Manifest.DatabaseSHA256,
	)
	return err
}

func runBackupVerify(cli cliContext, args []string) error {
	flags := flag.NewFlagSet("backup verify", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	jsonOutput := flags.Bool("json", false, "Print verification result as JSON")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:", backupVerifyUsage)
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 1 {
		return fmt.Errorf("expected exactly one archive path (%s)", backupVerifyUsage)
	}
	archivePath := flags.Arg(0)

	manifest, err := backup.Verify(cli.ctx, archivePath)
	if err != nil {
		return err
	}

	if *jsonOutput {
		enc := json.NewEncoder(cli.stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]any{
			"path":            archivePath,
			"verified":        true,
			"outpost_version": manifest.OutpostVersion,
			"schema_version":  manifest.SchemaVersion,
			"created_at":      manifest.CreatedAt.UTC().Format(time.RFC3339Nano),
			"database_size":   manifest.DatabaseSize,
			"database_sha256": manifest.DatabaseSHA256,
			"integrity_check": "ok",
		})
	}

	_, err = fmt.Fprintf(cli.stdout,
		"Backup verified: %s\nOutpost version: %s\nSchema version: %d\nCreated at: %s\nDatabase size: %d bytes\nSHA-256: %s\nIntegrity check: ok\n",
		archivePath,
		manifest.OutpostVersion,
		manifest.SchemaVersion,
		manifest.CreatedAt.UTC().Format(time.RFC3339),
		manifest.DatabaseSize,
		manifest.DatabaseSHA256,
	)
	return err
}
