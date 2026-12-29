package loadgate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
)

// Seeded User and mail credentials, matching cmd/outpost-seed's defaults.
const (
	seedEmail        = "seed@example.test"
	seedPassword     = "outpost-seed-password-123"
	seedMailPassword = "test-app-password"
)

// Config describes one gate run.
type Config struct {
	OutpostBin  string // release binary under test
	FakeMailBin string // outpost-fakemail
	SeedBin     string // outpost-seed
	WorkDir     string // data folder and logs; must not hold a live Instance
	Runner      string // baseline key for this runner type
	Commit      string

	ColdStarts int
	Seed       SeedSize
	Load       LoadSize

	Limits  Limits
	Budgets *Budgets
	// BudgetErr explains a nil Budgets (for example, no baseline yet).
	BudgetErr error

	Progress io.Writer
}

// SeedSize is the Reference Workspace size handed to outpost-seed.
type SeedSize struct {
	Emails, Files, Notes, Events, Contacts, Tasks int
}

// DefaultSeedSize is ADR-0017 / ADR-0040's Reference Workspace, as outpost-seed builds it.
func DefaultSeedSize() SeedSize {
	return SeedSize{Emails: 10000, Files: 5000, Notes: 1000, Events: 1000, Contacts: 1000, Tasks: 550}
}

// Run builds the seeded Workspace, measures cold starts and idle memory, runs
// the concurrent load and returns what it measured with every check
// evaluated. An error means the gate could not run, not that a check failed.
func Run(ctx context.Context, cfg Config) (_ *Results, retErr error) {
	if cfg.ColdStarts < 1 {
		return nil, errors.New("at least one cold start is required")
	}
	progress := cfg.Progress
	if progress == nil {
		progress = io.Discard
	}
	say := func(format string, args ...any) { fmt.Fprintf(progress, "load gate: "+format+"\n", args...) }

	dataDir := filepath.Join(cfg.WorkDir, "data")
	logDir := filepath.Join(cfg.WorkDir, "logs")
	if entries, err := os.ReadDir(dataDir); err == nil && len(entries) > 0 {
		return nil, fmt.Errorf("data folder %s is not empty; give the gate a fresh -work folder", dataDir)
	}
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		return nil, err
	}
	fakeLog, err := os.Create(filepath.Join(logDir, "fakemail.log"))
	if err != nil {
		return nil, err
	}
	defer func() {
		if cerr := fakeLog.Close(); cerr != nil && retErr == nil {
			retErr = cerr
		}
	}()

	r := &Results{
		Runner:    cfg.Runner,
		Commit:    cfg.Commit,
		GOOS:      runtime.GOOS,
		GOARCH:    runtime.GOARCH,
		StartedAt: time.Now().UTC(),
		Seed: map[string]int{
			"emails": cfg.Seed.Emails, "files": cfg.Seed.Files, "notes": cfg.Seed.Notes,
			"events": cfg.Seed.Events, "contacts": cfg.Seed.Contacts, "tasks": cfg.Seed.Tasks,
		},
	}

	say("starting outpost-fakemail with %d messages", cfg.Seed.Emails)
	fm, err := startFakeMail(ctx, cfg.FakeMailBin, seedEmail, seedMailPassword, cfg.Seed.Emails, fakeLog)
	if err != nil {
		return nil, err
	}
	defer func() { _ = fm.stop() }()

	say("seeding the Reference Workspace")
	seedStart := time.Now()
	if err := runSeed(ctx, cfg, dataDir, fm, filepath.Join(logDir, "seed.log")); err != nil {
		return nil, err
	}
	say("seeded in %s", time.Since(seedStart).Round(time.Millisecond))

	port, err := freePort()
	if err != nil {
		return nil, err
	}
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	env := map[string]string{
		"OUTPOST_DATA_DIR":    dataDir,
		"OUTPOST_LISTEN_ADDR": fmt.Sprintf("127.0.0.1:%d", port),
		"OUTPOST_PUBLIC_URL":  base,
		"OUTPOST_LOG_FORMAT":  "json",
	}
	client, err := NewClient(base)
	if err != nil {
		return nil, err
	}

	var busy int
	var busyLines []string
	collectBusy := func(inst *instance) {
		n, lines := inst.logs.Busy()
		busy += n
		for _, l := range lines {
			if len(busyLines) < maxKeptBusyLines {
				busyLines = append(busyLines, l)
			}
		}
	}
	openLog := func(name string) (*os.File, error) { return os.Create(filepath.Join(logDir, name)) }

	// Timed cold starts. The first start also signs in, so the session it
	// makes is reused and no later process pays for a password hash.
	var failedBefore int64
	var starts []time.Duration
	for i := range cfg.ColdStarts {
		logFile, err := openLog(fmt.Sprintf("outpost-start-%d.log", i+1))
		if err != nil {
			return nil, err
		}
		inst, took, err := startInstance(ctx, cfg.OutpostBin, env, client, logFile)
		if inst == nil {
			_ = logFile.Close()
			return nil, fmt.Errorf("cold start %d: %w", i+1, err)
		}
		if err == nil && i == 0 {
			err = client.Login(ctx, seedEmail, seedPassword)
			if err == nil {
				failedBefore, err = client.FailedJobs(ctx)
			}
		}
		stopErr := inst.stop()
		collectBusy(inst)
		closeErr := logFile.Close()
		if err != nil {
			return nil, fmt.Errorf("cold start %d: %w", i+1, err)
		}
		if stopErr != nil {
			return nil, fmt.Errorf("cold start %d: %w", i+1, stopErr)
		}
		if closeErr != nil {
			return nil, fmt.Errorf("cold start %d: close log: %w", i+1, closeErr)
		}
		starts = append(starts, took)
		r.ColdStartsMS = append(r.ColdStartsMS, millis(took))
		say("cold start %d: %s", i+1, took.Round(time.Millisecond))
	}
	r.ColdStartMedianMS = millis(Median(starts))

	// The measured start: idle reading, then the concurrent load.
	logFile, err := openLog("outpost-measured.log")
	if err != nil {
		return nil, err
	}
	defer func() {
		if cerr := logFile.Close(); cerr != nil && retErr == nil {
			retErr = cerr
		}
	}()
	inst, _, err := startInstance(ctx, cfg.OutpostBin, env, client, logFile)
	if err != nil {
		if inst != nil {
			_ = inst.stop()
		}
		return nil, fmt.Errorf("measured start: %w", err)
	}
	stopped := false
	defer func() {
		if !stopped {
			_ = inst.stop()
		}
	}()

	// Job retries are not logged, so watch for them on the Admin stream for
	// the whole measured run.
	var retries JobRetries
	watchCtx, stopWatching := context.WithCancel(ctx)
	defer stopWatching()
	if _, err := client.Subscribe(watchCtx, "/api/v1/admin/events", retries.Observe); err != nil {
		return nil, fmt.Errorf("measured start: watch job retries: %w", err)
	}

	idleStart := time.Now()
	if err := client.WaitIdle(ctx); err != nil {
		return nil, fmt.Errorf("measured start: %w", err)
	}
	r.IdleWaitMS = millis(time.Since(idleStart))
	if r.IdleRSSBytes, err = ProcessRSS(ctx, inst.pid()); err != nil {
		return nil, fmt.Errorf("read idle RSS: %w", err)
	}
	r.IdleRSSMB = float64(r.IdleRSSBytes) / 1e6
	say("idle after %s: RSS %.1f MB", time.Duration(r.IdleWaitMS*float64(time.Millisecond)).Round(time.Millisecond), r.IdleRSSMB)

	say("running mail sync, a resumable upload, search and event fan-out together")
	runLoad(ctx, client, fm, cfg.Load, cfg.Limits.MinLatencySamples, cfg.Limits.MinEndpointSamples, r, say)

	if err := client.WaitIdle(ctx); err != nil {
		return nil, fmt.Errorf("after load: %w", err)
	}
	if r.PostLoadRSSBytes, err = ProcessRSS(ctx, inst.pid()); err != nil {
		return nil, fmt.Errorf("read post-load RSS: %w", err)
	}
	failedAfter, err := client.FailedJobs(ctx)
	if err != nil {
		return nil, err
	}
	r.FailedJobs = failedAfter - failedBefore

	stopWatching()
	stopped = true
	if err := inst.stop(); err != nil {
		return nil, fmt.Errorf("measured start: %w", err)
	}
	collectBusy(inst)
	busyRetries, allRetries := retries.Counts()
	r.BusyErrors, r.BusyLines = busy+busyRetries, busyLines
	r.JobRetries, r.JobRetryLines = allRetries, retries.Lines()
	r.HTTPErrors, r.HTTPErrorLines = client.Errors()

	r.FinishedAt = time.Now().UTC()
	var endpointP95 map[string]float64
	if len(r.List.EndpointP95) > 0 {
		endpointP95 = maps.Clone(r.List.EndpointP95)
	}
	r.BaselineEntry = RunnerBaseline{
		RecordedAt:    r.FinishedAt.Format(time.RFC3339),
		Commit:        cfg.Commit,
		ListP95MS:     r.List.P95MS,
		SearchP95MS:   r.Search.P95MS,
		EndpointP95MS: endpointP95,
	}
	r.Budgets = cfg.Budgets
	if cfg.BudgetErr != nil {
		r.BudgetError = cfg.BudgetErr.Error()
	}
	limits := cfg.Limits
	if len(limits.RequiredEndpoints) == 0 &&
		cfg.Seed.Emails > 0 && cfg.Seed.Files > 0 && cfg.Seed.Notes > 0 &&
		cfg.Seed.Events > 0 && cfg.Seed.Contacts > 0 && cfg.Seed.Tasks > 0 {
		limits.RequiredEndpoints = HotEndpointKeys()
	}
	Evaluate(r, limits, cfg.Budgets, cfg.BudgetErr)
	return r, nil
}

func runSeed(ctx context.Context, cfg Config, dataDir string, fm *fakeMail, logPath string) (retErr error) {
	logFile, err := os.Create(logPath)
	if err != nil {
		return err
	}
	defer func() {
		if cerr := logFile.Close(); cerr != nil && retErr == nil {
			retErr = cerr
		}
	}()
	cmd := exec.CommandContext(ctx, cfg.SeedBin,
		"-data-dir", dataDir,
		"-imap-addr", fm.IMAPAddr,
		"-smtp-addr", fm.SMTPAddr,
		"-mail-password", seedMailPassword,
		"-emails", fmt.Sprint(cfg.Seed.Emails),
		"-files", fmt.Sprint(cfg.Seed.Files),
		"-notes", fmt.Sprint(cfg.Seed.Notes),
		"-events", fmt.Sprint(cfg.Seed.Events),
		"-contacts", fmt.Sprint(cfg.Seed.Contacts),
		"-tasks", fmt.Sprint(cfg.Seed.Tasks),
	)
	cmd.Env = serverEnv(nil)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("outpost-seed: %w (see %s)", err, logPath)
	}
	return nil
}

// WriteResults saves r as indented JSON.
func WriteResults(path string, r *Results) error {
	raw, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(raw, '\n'), 0o644)
}
