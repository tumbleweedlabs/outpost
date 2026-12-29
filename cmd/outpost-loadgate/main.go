// Command outpost-loadgate is the release-candidate load gate (ADR-0017). It
// seeds a Reference Workspace, starts the release binary as its own process
// with outpost-fakemail beside it, and checks zero SQLite busy errors, idle
// memory, cold start time and P95 list and search latency under concurrent
// mail sync, a resumable upload, search and event fan-out.
//
// It runs in the release workflow and by hand (make load-gate), never on PRs.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/loadgate"
)

func main() {
	os.Exit(mainExit())
}

func mainExit() int {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	code, err := run(ctx, os.Args[1:], os.Stdout, os.Stderr)
	if err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, "outpost-loadgate:", err)
	}
	return code
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) (int, error) {
	fs := flag.NewFlagSet("outpost-loadgate", flag.ContinueOnError)
	fs.SetOutput(stderr)
	seed := loadgate.DefaultSeedSize()
	load := loadgate.DefaultLoadSize()
	var (
		outpostBin   = fs.String("outpost", "", "Release outpost binary under test (required)")
		fakeMailBin  = fs.String("fakemail", "", "outpost-fakemail binary (required)")
		seedBin      = fs.String("seed", "", "outpost-seed binary (required)")
		workDir      = fs.String("work", "", "Empty folder for the gate's data and logs (default: a new temporary folder)")
		runner       = fs.String("runner", "local-"+runtime.GOOS+"-"+runtime.GOARCH, "Runner type whose latency baseline applies")
		baselinePath = fs.String("baseline", "internal/loadgate/baseline.json", "Latency baseline file")
		resultsPath  = fs.String("results", "", "Where to write the results JSON (default: <work>/results.json)")
		record       = fs.Bool("record", false, "Record this run's P95 latencies as the runner's baseline instead of checking them")
		commit       = fs.String("commit", "", "Commit under test, for the results and baseline (default: git rev-parse HEAD)")
		coldStarts   = fs.Int("cold-starts", 5, "Number of timed cold starts")
		timeout      = fs.Duration("timeout", 20*time.Minute, "Give up and fail if the gate has not finished by then")
	)
	fs.IntVar(&seed.Emails, "emails", seed.Emails, "Seeded emails")
	fs.IntVar(&seed.Files, "files", seed.Files, "Seeded Drive files")
	fs.IntVar(&seed.Notes, "notes", seed.Notes, "Seeded Notes")
	fs.IntVar(&seed.Events, "events", seed.Events, "Seeded Calendar events")
	fs.IntVar(&seed.Contacts, "contacts", seed.Contacts, "Seeded Contacts")
	fs.IntVar(&seed.Tasks, "tasks", seed.Tasks, "Seeded Tasks")
	limits := loadgate.DefaultLimits()
	fs.IntVar(&limits.MinLatencySamples, "min-samples", limits.MinLatencySamples, "Fewest list and fewest search requests, each, made while mail sync and the upload run")
	if err := fs.Parse(args); err != nil {
		return 2, err
	}
	if *outpostBin == "" || *fakeMailBin == "" || *seedBin == "" {
		fs.Usage()
		return 2, errors.New("-outpost, -fakemail and -seed are required")
	}
	for _, p := range []*string{outpostBin, fakeMailBin, seedBin} {
		abs, err := filepath.Abs(*p)
		if err != nil {
			return 2, err
		}
		*p = abs
	}

	if *workDir == "" {
		dir, err := os.MkdirTemp("", "outpost-loadgate-")
		if err != nil {
			return 1, err
		}
		*workDir = dir
	}
	if *resultsPath == "" {
		*resultsPath = filepath.Join(*workDir, "results.json")
	}
	if *commit == "" {
		*commit = gitHead(ctx)
	}

	baseline, err := loadgate.LoadBaseline(*baselinePath)
	if err != nil {
		return 1, err
	}
	var budgets *loadgate.Budgets
	budgetErr := error(nil)
	if b, err := baseline.Budgets(*runner); err == nil {
		budgets = &b
	} else {
		budgetErr = err
	}
	if *record {
		budgets, budgetErr = nil, errors.New("recording a new baseline; latency not checked")
	}

	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	results, err := loadgate.Run(ctx, loadgate.Config{
		OutpostBin:  *outpostBin,
		FakeMailBin: *fakeMailBin,
		SeedBin:     *seedBin,
		WorkDir:     *workDir,
		Runner:      *runner,
		Commit:      *commit,
		ColdStarts:  *coldStarts,
		Seed:        seed,
		Load:        load,
		Limits:      limits,
		Budgets:     budgets,
		BudgetErr:   budgetErr,
		Progress:    stderr,
	})
	if err != nil {
		return 1, fmt.Errorf("%w (logs in %s)", err, filepath.Join(*workDir, "logs"))
	}
	if err := loadgate.WriteResults(*resultsPath, results); err != nil {
		return 1, err
	}
	printSummary(stdout, results, *resultsPath)

	if *record {
		if failed := results.FailedBesidesLatency(); len(failed) > 0 {
			return 1, fmt.Errorf("baseline not recorded: %s failed", strings.Join(failed, ", "))
		}
		baseline.Record(*runner, results.BaselineEntry)
		if err := baseline.Save(*baselinePath); err != nil {
			return 1, err
		}
		fmt.Fprintf(stdout, "Recorded the %s baseline in %s: list P95 %.1f ms, search P95 %.1f ms\n",
			*runner, *baselinePath, results.BaselineEntry.ListP95MS, results.BaselineEntry.SearchP95MS)
		return 0, nil
	}
	if !results.Pass {
		return 1, errors.New("load gate failed")
	}
	return 0, nil
}

func printSummary(w io.Writer, r *loadgate.Results, resultsPath string) {
	fmt.Fprintf(w, "\nLoad gate on %s (%s/%s)\n", r.Runner, r.GOOS, r.GOARCH)
	fmt.Fprintf(w, "  cold starts (ms): %v, median %.0f\n", r.ColdStartsMS, r.ColdStartMedianMS)
	fmt.Fprintf(w, "  idle RSS: %.1f MB (after %.0f ms); after load: %.1f MB\n", r.IdleRSSMB, r.IdleWaitMS, float64(r.PostLoadRSSBytes)/1e6)
	fmt.Fprintf(w, "  list P95 %.1f ms (%d requests), search P95 %.1f ms (%d requests)\n", r.List.P95MS, r.List.Samples, r.Search.P95MS, r.Search.Samples)
	for _, c := range r.Checks {
		mark := "PASS"
		if !c.Pass {
			mark = "FAIL"
		}
		fmt.Fprintf(w, "  %s %-17s %s\n", mark, c.Name, c.Detail)
	}
	for _, line := range r.BusyLines {
		fmt.Fprintf(w, "  busy: %s\n", line)
	}
	for _, line := range r.JobRetryLines {
		fmt.Fprintf(w, "  job retry: %s\n", line)
	}
	for _, line := range r.HTTPErrorLines {
		fmt.Fprintf(w, "  request error: %s\n", line)
	}
	if r.Budgets == nil {
		entry, _ := json.Marshal(r.BaselineEntry)
		fmt.Fprintf(w, "Baseline entry for %q (add under \"runners\" in the baseline file): %s\n", r.Runner, entry)
	}
	fmt.Fprintf(w, "Results: %s\n", resultsPath)
}

func gitHead(ctx context.Context) string {
	if sha := os.Getenv("GITHUB_SHA"); sha != "" {
		return sha
	}
	out, err := exec.CommandContext(ctx, "git", "rev-parse", "HEAD").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
