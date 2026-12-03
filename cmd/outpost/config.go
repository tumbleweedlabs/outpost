package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"text/tabwriter"

	"github.com/tumbleweedlabs/outpost/internal/config"

	_ "modernc.org/sqlite"
)

const (
	configCheckUsage = "outpost config check [--config outpost.toml]"
	configDumpUsage  = "outpost config dump --redacted [--config outpost.toml] [--json]"
	configDocsUsage  = "outpost config docs"
)

// Database states reported by config check and config dump.
const (
	configDatabaseRead    = "read"
	configDatabaseMissing = "missing"
)

var configCommands = commandRegistry{}

func init() {
	configCommands.register(command{name: "check", usage: []string{configCheckUsage}, run: runConfigCheck})
	configCommands.register(command{name: "dump", usage: []string{configDumpUsage}, run: runConfigDump})
	configCommands.register(command{name: "docs", usage: []string{configDocsUsage}, run: runConfigDocs})
	registerCommand(command{
		name:      "config",
		usageFunc: configCommands.usageLines,
		run:       configCommands.dispatch,
	})
}

func runConfigCheck(cli cliContext, args []string) error {
	flags := flag.NewFlagSet("config check", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:", configCheckUsage)
		fmt.Fprintln(cli.stderr, "Resolves and validates settings the way `outpost serve` does, then exits.")
		fmt.Fprintln(cli.stderr, "It reads the database without changing it and starts nothing.")
		fmt.Fprintln(cli.stderr)
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}

	cfg, database, err := resolveConfigForInspection(cli.ctx, cli.env, *configPath)
	if err != nil {
		return err
	}
	fmt.Fprintln(cli.stdout, "Settings are valid.")
	fmt.Fprintln(cli.stdout, "  Environment:  checked")
	if strings.TrimSpace(*configPath) == "" {
		fmt.Fprintln(cli.stdout, "  outpost.toml: none given with --config")
	} else {
		fmt.Fprintf(cli.stdout, "  outpost.toml: %s\n", *configPath)
	}
	switch database {
	case configDatabaseRead:
		fmt.Fprintf(cli.stdout, "  Database:     %s\n", databasePath(cfg.DataDir))
	case configDatabaseMissing:
		fmt.Fprintf(cli.stdout, "  Database:     none at %s yet, so there are no saved settings\n", databasePath(cfg.DataDir))
	}
	return nil
}

// configDumpSetting is one line of `outpost config dump --json`.
type configDumpSetting struct {
	Key             string `json:"key"`
	EnvVar          string `json:"env_var"`
	Type            string `json:"type"`
	Scope           string `json:"scope"`
	Source          string `json:"source"`
	Locked          bool   `json:"locked"`
	RestartRequired bool   `json:"restart_required"`
	Secret          bool   `json:"secret"`
	Redacted        bool   `json:"redacted"`
	Value           any    `json:"value"`
}

type configDumpOutput struct {
	Database string              `json:"database"`
	Settings []configDumpSetting `json:"settings"`
}

func runConfigDump(cli cliContext, args []string) error {
	flags := flag.NewFlagSet("config dump", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	redacted := flags.Bool("redacted", false, "Replace secret values with "+config.RedactedValue+" (required)")
	jsonOutput := flags.Bool("json", false, "Print settings as JSON")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:", configDumpUsage)
		fmt.Fprintln(cli.stderr, "Prints every setting with its effective value and where it came from")
		fmt.Fprintln(cli.stderr, "(env, toml, db or default). Secret values are always replaced.")
		fmt.Fprintln(cli.stderr)
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	if !*redacted {
		return errors.New("config dump never prints secret values; run it as `outpost config dump --redacted`")
	}

	cfg, database, err := resolveConfigForInspection(cli.ctx, cli.env, *configPath)
	if err != nil {
		return err
	}
	out := configDumpOutput{Database: database}
	for _, setting := range cfg.AllSettings() {
		setting, wasRedacted := setting.Redacted()
		out.Settings = append(out.Settings, configDumpSetting{
			Key:             setting.Key,
			EnvVar:          setting.EnvVar,
			Type:            string(setting.Type),
			Scope:           string(setting.Scope),
			Source:          string(setting.Source),
			Locked:          setting.Locked,
			RestartRequired: setting.RestartRequired,
			Secret:          setting.Sensitive,
			Redacted:        wasRedacted,
			Value:           setting.Value,
		})
	}

	if *jsonOutput {
		enc := json.NewEncoder(cli.stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(out)
	}
	tw := tabwriter.NewWriter(cli.stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "KEY\tSOURCE\tVALUE")
	for _, s := range out.Settings {
		fmt.Fprintf(tw, "%s\t%s\t%s\n", s.Key, s.Source, formatDumpValue(s.Value))
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	if database == configDatabaseMissing {
		fmt.Fprintf(cli.stdout, "\nNo database at %s yet, so no setting comes from the database.\n", databasePath(cfg.DataDir))
	}
	return nil
}

func runConfigDocs(cli cliContext, args []string) error {
	if len(args) != 0 {
		fmt.Fprintln(cli.stderr, "Usage:", configDocsUsage)
		return errors.New("unexpected arguments")
	}
	_, err := io.WriteString(cli.stdout, config.RenderDocsMarkdown())
	return err
}

// resolveConfigForInspection resolves settings in the same two steps as
// `outpost serve`: the environment and outpost.toml first, then again with the
// settings saved in the database. It reads the database without writing to
// it, so it never runs migrations and is safe while the server runs. When the
// database file does not exist yet, the first step is the whole answer and the
// returned state is configDatabaseMissing.
func resolveConfigForInspection(ctx context.Context, env map[string]string, configPath string) (*config.Config, string, error) {
	cfg, err := config.Resolve(config.Input{Env: env, TOMLPath: configPath})
	if err != nil {
		return nil, "", err
	}
	dbPath := databasePath(cfg.DataDir)
	stored, err := readStoredSettings(ctx, dbPath)
	if errors.Is(err, os.ErrNotExist) {
		return cfg, configDatabaseMissing, nil
	}
	if err != nil {
		return nil, "", err
	}
	cfg, err = config.Resolve(config.Input{Env: env, TOMLPath: configPath, DBSettings: stored})
	if err != nil {
		return nil, "", err
	}
	return cfg, configDatabaseRead, nil
}

// readStoredSettings reads the instance_settings table from the SQLite file at
// dbPath without creating or changing any file. It returns an error wrapping
// os.ErrNotExist when the database does not exist.
//
// A read-only SQLite connection to a WAL database creates the -wal and -shm
// files when they are missing and leaves them behind, owned by whoever ran the
// command. So when there is no -wal file (Outpost is stopped and shut down
// cleanly, and every change is in the main file) the database is opened as
// immutable, which touches nothing. When a -wal file exists, Outpost is running
// or stopped uncleanly, and the read goes through it so it sees the newest
// saved settings.
func readStoredSettings(ctx context.Context, dbPath string) (map[string]string, error) {
	info, err := os.Stat(dbPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		return nil, fmt.Errorf("read database %s: %w", dbPath, err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("read database %s: it is a directory", dbPath)
	}

	q := url.Values{}
	q.Set("mode", "ro")
	if _, err := os.Stat(dbPath + "-wal"); errors.Is(err, os.ErrNotExist) {
		q.Set("immutable", "1")
	}
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "query_only(ON)")
	dsn := (&url.URL{Scheme: "file", Path: filepath.ToSlash(dbPath), RawQuery: q.Encode()}).String()

	conn, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("read database %s: %w", dbPath, err)
	}
	defer conn.Close()
	conn.SetMaxOpenConns(1)

	rows, err := conn.QueryContext(ctx, "SELECT key, value FROM instance_settings")
	if err != nil {
		return nil, fmt.Errorf("read saved settings from %s: %w", dbPath, err)
	}
	defer rows.Close()
	stored := make(map[string]string)
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			return nil, fmt.Errorf("read saved settings from %s: %w", dbPath, err)
		}
		stored[key] = value
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read saved settings from %s: %w", dbPath, err)
	}
	return stored, nil
}

func databasePath(dataDir string) string {
	return filepath.Join(dataDir, "outpost.db")
}

func formatDumpValue(v any) string {
	switch val := v.(type) {
	case string:
		if val == "" {
			return `""`
		}
		return val
	case bool:
		return strconv.FormatBool(val)
	case int:
		return strconv.Itoa(val)
	case int64:
		return strconv.FormatInt(val, 10)
	default:
		data, err := json.Marshal(val)
		if err != nil {
			return fmt.Sprint(val)
		}
		return string(data)
	}
}
