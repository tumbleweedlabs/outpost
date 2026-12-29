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

	"github.com/BurntSushi/toml"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"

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

	cfg, database, encryptionKeys, err := resolveConfigForInspection(cli.ctx, cli.env, *configPath)
	if err != nil {
		return err
	}
	if err := checkMasterKey(cfg, encryptionKeys); err != nil {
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

	cfg, database, _, err := resolveConfigForInspection(cli.ctx, cli.env, *configPath)
	if err != nil {
		return err
	}
	out := configDumpOutput{Database: database}
	for _, setting := range cfg.EffectiveSettings() {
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
// returned state is configDatabaseMissing. It also returns how many
// encryption keys the database holds, which decides whether serve may make a
// new Master Key.
func resolveConfigForInspection(ctx context.Context, env map[string]string, configPath string) (*config.Config, string, int64, error) {
	cfg, err := config.Resolve(config.Input{Env: env, TOMLPath: configPath})
	if err != nil {
		return nil, "", 0, hideTOMLParseDetail(err, configPath)
	}
	dbPath := databasePath(cfg.DataDir)
	stored, err := readStoredSettings(ctx, dbPath)
	if errors.Is(err, os.ErrNotExist) {
		return cfg, configDatabaseMissing, 0, nil
	}
	if err != nil {
		return nil, "", 0, err
	}
	cfg, err = config.Resolve(config.Input{Env: env, TOMLPath: configPath, DBSettings: stored.settings})
	if err != nil {
		return nil, "", 0, hideTOMLParseDetail(err, configPath)
	}
	return cfg, configDatabaseRead, stored.encryptionKeys, nil
}

// hideTOMLParseDetail replaces a TOML syntax error with its position only. The
// parser's own message can quote the text it choked on, and that text can be a
// secret, such as a Master Key written without quotes.
func hideTOMLParseDetail(err error, configPath string) error {
	var pe toml.ParseError
	if !errors.As(err, &pe) {
		return err
	}
	where := fmt.Sprintf("line %d, column %d", pe.Position.Line, pe.Position.Col)
	if pe.LastKey != "" {
		where += fmt.Sprintf(" (after key %q)", pe.LastKey)
	}
	return fmt.Errorf("%s is not valid TOML at %s; the parser's message is left out because it can quote a secret value", configPath, where)
}

// checkMasterKey loads the Master Key the way `outpost serve` does, so a key
// that serve would reject fails the check too. When no key is configured and
// the data folder has no master.key yet, serve makes one on first start, so
// there is nothing to check, unless the database already holds keys sealed
// with a Master Key, which serve then refuses to replace.
func checkMasterKey(cfg *config.Config, encryptionKeys int64) error {
	if encryptionKeys == 0 && strings.TrimSpace(cfg.MasterKey) == "" && strings.TrimSpace(cfg.MasterKeyFile) == "" {
		if _, err := os.Stat(filepath.Join(cfg.DataDir, crypto.AutoGeneratedKeyFileName)); errors.Is(err, os.ErrNotExist) {
			return nil
		}
	}
	ring, err := crypto.LoadKeyRingWithAutoGenerate(cfg.MasterKey, cfg.MasterKeyFile, cfg.DataDir, false)
	if err != nil {
		return err
	}
	ring.Zeroize()
	return nil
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
// saved settings. A -wal file with no -shm file beside it is read from a
// private copy, because SQLite would otherwise create the -shm file.
// storedState is what config check and config dump read from the database.
type storedState struct {
	settings       map[string]string
	encryptionKeys int64
}

func readStoredSettings(ctx context.Context, dbPath string) (storedState, error) {
	info, err := os.Stat(dbPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return storedState{}, err
		}
		return storedState{}, fmt.Errorf("read database %s: %w", dbPath, err)
	}
	if info.IsDir() {
		return storedState{}, fmt.Errorf("read database %s: it is a directory", dbPath)
	}

	walPath, shmPath := dbPath+"-wal", dbPath+"-shm"
	_, walErr := os.Stat(walPath)
	_, shmErr := os.Stat(shmPath)
	hasWAL := walErr == nil
	if hasWAL && errors.Is(shmErr, os.ErrNotExist) {
		// Outpost stopped without a clean shutdown and left only the -wal file.
		// SQLite would rebuild the -shm file beside it and leave it there, so
		// the read runs on a private copy instead.
		dir, err := os.MkdirTemp("", "outpost-config-")
		if err != nil {
			return storedState{}, fmt.Errorf("read database %s: %w", dbPath, err)
		}
		defer func() { _ = os.RemoveAll(dir) }()
		copyPath := filepath.Join(dir, "outpost.db")
		if err := copyFile(dbPath, copyPath); err != nil {
			return storedState{}, fmt.Errorf("read database %s: %w", dbPath, err)
		}
		if err := copyFile(walPath, copyPath+"-wal"); err != nil {
			return storedState{}, fmt.Errorf("read database %s: %w", dbPath, err)
		}
		return queryStoredSettings(ctx, copyPath, dbPath, true)
	}
	return queryStoredSettings(ctx, dbPath, dbPath, hasWAL)
}

// queryStoredSettings opens path read-only and reads instance_settings.
// Without a -wal file the database is opened as immutable, which creates no
// file at all. name is the path used in error messages.
func queryStoredSettings(ctx context.Context, path, name string, hasWAL bool) (storedState, error) {
	dbPath := name
	q := url.Values{}
	q.Set("mode", "ro")
	if !hasWAL {
		q.Set("immutable", "1")
	}
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "query_only(ON)")
	dsn := (&url.URL{Scheme: "file", Path: filepath.ToSlash(path), RawQuery: q.Encode()}).String()

	conn, err := sql.Open("sqlite", dsn)
	if err != nil {
		return storedState{}, fmt.Errorf("read database %s: %w", dbPath, err)
	}
	defer func() { _ = conn.Close() }()
	conn.SetMaxOpenConns(1)

	var state storedState
	if err := conn.QueryRowContext(ctx, "SELECT COUNT(*) FROM encryption_keys").Scan(&state.encryptionKeys); err != nil {
		return storedState{}, fmt.Errorf("count encryption keys in %s: %w", dbPath, err)
	}
	rows, err := conn.QueryContext(ctx, "SELECT key, value FROM instance_settings")
	if err != nil {
		return storedState{}, fmt.Errorf("read saved settings from %s: %w", dbPath, err)
	}
	defer rows.Close()
	state.settings = make(map[string]string)
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			return storedState{}, fmt.Errorf("read saved settings from %s: %w", dbPath, err)
		}
		state.settings[key] = value
	}
	if err := rows.Err(); err != nil {
		return storedState{}, fmt.Errorf("read saved settings from %s: %w", dbPath, err)
	}
	return state, nil
}

func copyFile(from, to string) error {
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer func() { _ = src.Close() }()
	dst, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		_ = dst.Close()
		return err
	}
	return dst.Close()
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
