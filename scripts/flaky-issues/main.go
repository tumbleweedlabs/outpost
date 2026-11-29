// Command flaky-issues reads `go test -json` output from the nightly stress
// run (.github/workflows/stress.yml) and opens or updates one GitHub issue per
// failing test, titled "Flaky test: <package>.<Test>". A package that fails
// without a failing test (a build error, a panic or a timeout outside any
// test) gets one issue titled "Flaky test: <package> (package)".
//
//	go run ./scripts/flaky-issues -input stress.json -repo owner/name \
//	    -sha "$GITHUB_SHA" -run-url "$RUN_URL" -go-test-exit "$status"
//
// It authenticates with GH_TOKEN. With -dry-run it prints what it would file
// and calls no API.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Labels every new issue gets, so it lands in triage (docs/agents/triage-labels.md).
var issueLabels = []string{"bug", "needs-triage"}

const (
	titlePrefix = "Flaky test: "
	// Keep the tail of a failure's output: the assertion that failed and the
	// stack are at the end. GitHub caps an issue body at 65536 characters.
	maxOutputLines = 300
	maxOutputBytes = 40000
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "flaky-issues:", err)
		os.Exit(1)
	}
}

func run(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("flaky-issues", flag.ContinueOnError)
	input := fs.String("input", "", "go test -json output to read")
	repo := fs.String("repo", os.Getenv("GITHUB_REPOSITORY"), "owner/name of the repository to file issues in")
	sha := fs.String("sha", os.Getenv("GITHUB_SHA"), "commit the stress run tested")
	runURL := fs.String("run-url", "", "URL of the workflow run")
	module := fs.String("module", "", "module path trimmed from package names (default: read from ./go.mod)")
	goTestExit := fs.Int("go-test-exit", 0, "exit status of go test; nonzero with no failure found is an error")
	count := fs.Int("count", 3, "the -count the stress run used, for the reproduce command")
	packages := fs.String("packages", "./...", "the packages the stress run tested")
	maxIssues := fs.Int("max-issues", 10, "most issues to open or update in one run")
	dryRun := fs.Bool("dry-run", false, "print what would be filed without calling the API")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *input == "" {
		return errors.New("-input is required")
	}
	if *module == "" {
		*module = readModulePath("go.mod")
	}

	f, err := os.Open(*input)
	if err != nil {
		return err
	}
	defer f.Close()
	failures, err := parse(f, *module)
	if err != nil {
		return fmt.Errorf("read %s: %w", *input, err)
	}
	if len(failures) == 0 {
		if *goTestExit != 0 {
			return fmt.Errorf("go test exited %d but %s names no failing test or package", *goTestExit, *input)
		}
		fmt.Fprintln(stdout, "No test failed.")
		return nil
	}

	run := report{sha: *sha, runURL: *runURL, count: *count, packages: *packages}
	skipped := 0
	if len(failures) > *maxIssues {
		skipped = len(failures) - *maxIssues
		failures = failures[:*maxIssues]
	}

	if *dryRun {
		for _, f := range failures {
			fmt.Fprintf(stdout, "would file %q\n\n%s\n", f.title(), run.body(f))
		}
	} else {
		if *repo == "" {
			return errors.New("-repo is required")
		}
		token := os.Getenv("GH_TOKEN")
		if token == "" {
			return errors.New("GH_TOKEN is not set")
		}
		api := os.Getenv("GITHUB_API_URL")
		if api == "" {
			api = "https://api.github.com"
		}
		gh := &github{base: strings.TrimRight(api, "/"), repo: *repo, token: token, http: &http.Client{Timeout: 30 * time.Second}}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		if err := file(ctx, gh, run, failures, stdout); err != nil {
			return err
		}
	}
	if skipped > 0 {
		// A wide failure is more likely a broken master than a flake; say so
		// instead of opening dozens of issues.
		fmt.Fprintf(stdout, "::warning::%d more failing tests were not filed (limit %d); see the run's stress-json artifact.\n", skipped, *maxIssues)
	}
	return nil
}

// event is one line of `go test -json` (cmd/test2json) output.
type event struct {
	Action     string
	Package    string
	Test       string
	Output     string
	ImportPath string
}

// failure is one failing top-level test, or a package that failed outside
// any test (Test is empty).
type failure struct {
	Package string // import path
	Short   string // import path without the module prefix
	Test    string
	Seed    string // -shuffle seed the failing binary printed
	Failed  int    // failing runs
	Runs    int    // runs started
	Output  string // output of the first failing run
}

func (f failure) title() string {
	if f.Test == "" {
		return titlePrefix + f.Short + " (package)"
	}
	return titlePrefix + f.Short + "." + f.Test
}

// pattern is the go test argument for the failure's package: a path
// relative to the module root, or the full import path when the module
// prefix could not be trimmed.
func (f failure) pattern() string {
	if f.Short == f.Package {
		return f.Package
	}
	return "./" + strings.TrimPrefix(f.Short, "./")
}

var seedRE = regexp.MustCompile(`^-test\.shuffle (\d+)\s*$`)

// parse collects failing top-level tests in the order they failed. A test
// that was still running when its package failed (a timeout, or a crash the
// testing package could not pin on a test) counts as failing too. A package
// that failed with no test to blame, such as one that did not build, is
// reported on its own and comes first, so the issue cap never drops it.
func parse(r io.Reader, module string) ([]failure, error) {
	type key struct{ pkg, test string }
	var (
		order   []key
		byKey   = map[key]*failure{}
		runs    = map[key]int{}
		current = map[key]*strings.Builder{} // output of the run in progress
		running = map[string]map[string]bool{}
		pkgOut  = map[string]*strings.Builder{}
		seeds   = map[string]string{}
		blamed  = map[string]bool{} // packages with a failing test
		pkgOnly []string            // packages that failed with no test to blame
	)
	appendOut := func(m map[key]*strings.Builder, k key, s string) {
		b := m[k]
		if b == nil {
			b = &strings.Builder{}
			m[k] = b
		}
		b.WriteString(s)
	}
	appendPkg := func(pkg, s string) {
		b := pkgOut[pkg]
		if b == nil {
			b = &strings.Builder{}
			pkgOut[pkg] = b
		}
		b.WriteString(s)
	}
	fail := func(k key) {
		f := byKey[k]
		if f == nil {
			f = &failure{Package: k.pkg, Test: k.test}
			if b := current[k]; b != nil {
				f.Output = b.String()
			}
			byKey[k] = f
			order = append(order, k)
		}
		f.Failed++
		blamed[k.pkg] = true
	}

	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 1<<20), 16<<20)
	for sc.Scan() {
		var ev event
		if err := json.Unmarshal(sc.Bytes(), &ev); err != nil {
			// go test prints some errors (for example "no Go files") as
			// plain text even with -json; skip them.
			continue
		}
		if ev.Action == "build-output" {
			pkg, _, _ := strings.Cut(ev.ImportPath, " ")
			appendPkg(pkg, ev.Output)
			continue
		}
		if ev.Package == "" {
			continue
		}
		top, _, _ := strings.Cut(ev.Test, "/")
		k := key{ev.Package, top}
		isTop := ev.Test != "" && ev.Test == top
		switch ev.Action {
		case "output":
			if ev.Test == "" {
				if m := seedRE.FindStringSubmatch(ev.Output); m != nil {
					seeds[ev.Package] = m[1]
				}
				appendPkg(ev.Package, ev.Output)
			} else {
				appendOut(current, k, ev.Output)
			}
		case "run":
			if isTop {
				runs[k]++
				current[k] = &strings.Builder{}
				if running[k.pkg] == nil {
					running[k.pkg] = map[string]bool{}
				}
				running[k.pkg][top] = true
			}
		case "pass", "skip":
			if isTop {
				delete(running[k.pkg], top)
			}
		case "fail":
			switch {
			case isTop:
				delete(running[k.pkg], top)
				fail(k)
			case ev.Test == "":
				stuck := make([]string, 0, len(running[ev.Package]))
				for name := range running[ev.Package] {
					stuck = append(stuck, name)
				}
				sort.Strings(stuck)
				for _, name := range stuck {
					fail(key{ev.Package, name})
				}
				delete(running, ev.Package)
				if !blamed[ev.Package] {
					blamed[ev.Package] = true
					pkgOnly = append(pkgOnly, ev.Package)
				}
			}
			// A failing subtest is reported through its top-level test.
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}

	var out []failure
	for _, pkg := range pkgOnly {
		f := failure{Package: pkg, Failed: 1, Runs: 1}
		if b := pkgOut[pkg]; b != nil {
			f.Output = b.String()
		}
		out = append(out, f)
	}
	for _, k := range order {
		f := byKey[k]
		f.Runs = runs[k]
		out = append(out, *f)
	}
	for i := range out {
		out[i].Short = shortPackage(out[i].Package, module)
		out[i].Seed = seeds[out[i].Package]
	}
	return out, nil
}

func shortPackage(pkg, module string) string {
	if module == "" {
		return pkg
	}
	if pkg == module {
		return "."
	}
	return strings.TrimPrefix(pkg, module+"/")
}

func readModulePath(gomod string) string {
	data, err := os.ReadFile(gomod)
	if err != nil {
		return ""
	}
	for line := range strings.Lines(string(data)) {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "module "); ok {
			return strings.Trim(strings.TrimSpace(rest), `"`)
		}
	}
	return ""
}

type report struct {
	sha      string
	runURL   string
	count    int
	packages string
}

func (r report) body(f failure) string {
	var b strings.Builder
	what := "`" + f.Test + "` in `" + f.Short + "`"
	if f.Test == "" {
		what = "package `" + f.Short + "` outside any single test (a build error, panic or timeout)"
	}
	fmt.Fprintf(&b, "The stress run (`go test -race -count=%d -shuffle=on %s`) failed %s.\n\n", r.count, r.packages, what)
	if r.sha != "" {
		fmt.Fprintf(&b, "- Commit: %s\n", r.sha)
	}
	if r.runURL != "" {
		fmt.Fprintf(&b, "- Run: %s\n", r.runURL)
	}
	if f.Test != "" && f.Runs > 0 {
		fmt.Fprintf(&b, "- Failed %d of %d runs\n", f.Failed, f.Runs)
	}
	seed := f.Seed
	if seed == "" {
		seed = "on"
		b.WriteString("- Shuffle seed: not printed\n")
	} else {
		fmt.Fprintf(&b, "- Shuffle seed: %s\n", seed)
	}
	fmt.Fprintf(&b, "- Reproduce the same order: `go test -race -count=%d -shuffle=%s %s`\n", r.count, seed, f.pattern())
	if f.Test != "" {
		fmt.Fprintf(&b, "- Stress it alone: `go test -race -count=20 -shuffle=on -run '^%s$' %s`\n", f.Test, f.pattern())
	}
	label := "Output of the first failing run"
	if f.Test == "" {
		label = "Package output"
	}
	out, cut := tail(f.Output)
	if cut {
		label += " (last lines)"
	}
	fence := codeFence(out)
	fmt.Fprintf(&b, "\n<details><summary>%s</summary>\n\n%stext\n%s\n%s\n\n</details>\n", label, fence, strings.TrimRight(out, "\n"), fence)
	return b.String()
}

// tail keeps the last maxOutputLines lines and at most maxOutputBytes bytes.
func tail(s string) (string, bool) {
	cut := false
	lines := strings.SplitAfter(s, "\n")
	if len(lines) > maxOutputLines {
		lines = lines[len(lines)-maxOutputLines:]
		cut = true
	}
	s = strings.Join(lines, "")
	if len(s) > maxOutputBytes {
		s = s[len(s)-maxOutputBytes:]
		if i := strings.IndexByte(s, '\n'); i >= 0 {
			s = s[i+1:]
		}
		cut = true
	}
	return s, cut
}

// codeFence returns a backtick fence longer than any backtick run in s.
func codeFence(s string) string {
	longest, run := 0, 0
	for _, r := range s {
		if r == '`' {
			run++
			longest = max(longest, run)
		} else {
			run = 0
		}
	}
	return strings.Repeat("`", max(3, longest+1))
}

// file opens an issue per failure, or comments on the open issue that already
// has its title.
func file(ctx context.Context, gh *github, r report, failures []failure, stdout io.Writer) error {
	open, err := gh.openIssues(ctx)
	if err != nil {
		return fmt.Errorf("list open issues: %w", err)
	}
	for _, f := range failures {
		title := f.title()
		body := r.body(f)
		if n, ok := open[title]; ok {
			if err := gh.comment(ctx, n, "Failed again.\n\n"+body); err != nil {
				return fmt.Errorf("comment on #%d: %w", n, err)
			}
			fmt.Fprintf(stdout, "Updated #%d %s\n", n, title)
			continue
		}
		n, err := gh.create(ctx, title, body)
		if err != nil {
			return fmt.Errorf("open %q: %w", title, err)
		}
		open[title] = n
		fmt.Fprintf(stdout, "Opened #%d %s\n", n, title)
	}
	return nil
}

type github struct {
	base  string
	repo  string
	token string
	http  *http.Client
}

// openIssues maps each open issue's title to its number, so a test that
// already has an issue gets a comment instead of a duplicate. Pull requests
// are excluded.
func (g *github) openIssues(ctx context.Context) (map[string]int, error) {
	titles := map[string]int{}
	for page := 1; ; page++ {
		var issues []struct {
			Number      int
			Title       string
			PullRequest json.RawMessage `json:"pull_request"`
		}
		path := "/repos/" + g.repo + "/issues?state=open&per_page=100&page=" + strconv.Itoa(page)
		if err := g.do(ctx, http.MethodGet, path, nil, &issues); err != nil {
			return nil, err
		}
		for _, is := range issues {
			if len(is.PullRequest) > 0 || !strings.HasPrefix(is.Title, titlePrefix) {
				continue
			}
			// The oldest issue wins if two share a title.
			if n, ok := titles[is.Title]; !ok || is.Number < n {
				titles[is.Title] = is.Number
			}
		}
		if len(issues) < 100 {
			return titles, nil
		}
	}
}

func (g *github) create(ctx context.Context, title, body string) (int, error) {
	var created struct{ Number int }
	in := map[string]any{"title": title, "body": body, "labels": issueLabels}
	if err := g.do(ctx, http.MethodPost, "/repos/"+g.repo+"/issues", in, &created); err != nil {
		return 0, err
	}
	return created.Number, nil
}

func (g *github) comment(ctx context.Context, number int, body string) error {
	path := "/repos/" + g.repo + "/issues/" + strconv.Itoa(number) + "/comments"
	return g.do(ctx, http.MethodPost, path, map[string]string{"body": body}, nil)
}

func (g *github) do(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		data, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, g.base+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+g.token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := g.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("%s %s: %s: %s", method, path, resp.Status, bytes.TrimSpace(data))
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(data, out)
}
