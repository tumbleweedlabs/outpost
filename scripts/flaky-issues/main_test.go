package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// testdata/stress.json is real `go test -count=2 -shuffle=on -json` output
// for a module example.test/m with a failing subtest and a panic in package
// p, a build error in package b, and a timeout in package q.
const fixture = "testdata/stress.json"

func TestParseCapturedStressOutput(t *testing.T) {
	f, err := os.Open(fixture)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	got, err := parse(f, "example.test/m")
	if err != nil {
		t.Fatal(err)
	}

	want := []struct {
		title, seed, output string
	}{
		{"Flaky test: b (package)", "", "undefined: undefined"},
		{"Flaky test: p.TestSub", "1795948790578695815", "p_test.go:4: boom"},
		{"Flaky test: p.TestPanic", "1795948790578695815", "panic: kaboom"},
		{"Flaky test: q.TestSlow", "", "panic: test timed out after 1s"},
	}
	if len(got) != len(want) {
		t.Fatalf("got %d failures, want %d: %+v", len(got), len(want), got)
	}
	for i, w := range want {
		g := got[i]
		if g.title() != w.title || g.Seed != w.seed || !strings.Contains(g.Output, w.output) {
			t.Errorf("failure %d = %q seed %q output %q; want %q seed %q output containing %q",
				i, g.title(), g.Seed, g.Output, w.title, w.seed, w.output)
		}
	}
	if strings.Contains(got[1].Output, "kaboom") {
		t.Errorf("TestSub output includes another test's output: %q", got[0].Output)
	}
}

func TestParseKeepsFirstFailingRunAndCountsRuns(t *testing.T) {
	events := []event{
		{Action: "output", Package: "m/p", Output: "-test.shuffle 42\n"},
		{Action: "run", Package: "m/p", Test: "TestA"},
		{Action: "output", Package: "m/p", Test: "TestA", Output: "pass output\n"},
		{Action: "pass", Package: "m/p", Test: "TestA"},
		{Action: "run", Package: "m/p", Test: "TestA"},
		{Action: "run", Package: "m/p", Test: "TestA/sub"},
		{Action: "output", Package: "m/p", Test: "TestA/sub", Output: "first failure\n"},
		{Action: "fail", Package: "m/p", Test: "TestA/sub"},
		{Action: "fail", Package: "m/p", Test: "TestA"},
		{Action: "run", Package: "m/p", Test: "TestA"},
		{Action: "output", Package: "m/p", Test: "TestA", Output: "second failure\n"},
		{Action: "fail", Package: "m/p", Test: "TestA"},
		{Action: "run", Package: "m/p", Test: "TestB"},
		{Action: "skip", Package: "m/p", Test: "TestB"},
		{Action: "fail", Package: "m/p"},
	}
	got, err := parse(strings.NewReader(jsonLines(t, events)+"no Go files in m/x\n"), "m")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("got %+v, want one failure", got)
	}
	g := got[0]
	if g.title() != "Flaky test: p.TestA" || g.Failed != 2 || g.Runs != 3 || g.Seed != "42" {
		t.Errorf("got %q failed %d of %d seed %q; want p.TestA failed 2 of 3 seed 42", g.title(), g.Failed, g.Runs, g.Seed)
	}
	if !strings.Contains(g.Output, "first failure") || strings.Contains(g.Output, "second failure") || strings.Contains(g.Output, "pass output") {
		t.Errorf("output = %q, want only the first failing run", g.Output)
	}
}

func TestParsePassingRunHasNoFailures(t *testing.T) {
	events := []event{
		{Action: "run", Package: "m/p", Test: "TestA"},
		{Action: "pass", Package: "m/p", Test: "TestA"},
		{Action: "pass", Package: "m/p"},
	}
	got, err := parse(strings.NewReader(jsonLines(t, events)), "m")
	if err != nil || len(got) != 0 {
		t.Fatalf("parse = %+v, %v; want no failures", got, err)
	}
}

func TestRunOpensNewIssuesAndCommentsOnOpenOnes(t *testing.T) {
	gh := newFakeGitHub(t)
	// Page 1 is full, so the existing issue on page 2 is only found by paging.
	for i := range 100 {
		gh.issues = append(gh.issues, fakeIssue{Number: 1000 + i, Title: fmt.Sprintf("Unrelated %d", i)})
	}
	gh.issues = append(gh.issues,
		fakeIssue{Number: 7, Title: "Flaky test: p.TestSub"},
		fakeIssue{Number: 8, Title: "Flaky test: p.TestPanic", PullRequest: map[string]string{"url": "x"}},
	)

	var out strings.Builder
	err := run([]string{
		"-input", fixture, "-repo", "o/r", "-module", "example.test/m",
		"-sha", "abc123", "-run-url", "https://example.test/run/1", "-go-test-exit", "1",
	}, &out)
	if err != nil {
		t.Fatal(err)
	}

	if len(gh.comments) != 1 || gh.comments[0].number != 7 {
		t.Fatalf("comments = %+v, want one on #7", gh.comments)
	}
	if c := gh.comments[0].body; !strings.HasPrefix(c, "Failed again.") || !strings.Contains(c, "-shuffle=1795948790578695815") {
		t.Errorf("comment body = %q", c)
	}
	var titles []string
	for _, c := range gh.created {
		titles = append(titles, c.Title)
		if strings.Join(c.Labels, ",") != "bug,needs-triage" {
			t.Errorf("%q labels = %v, want bug and needs-triage", c.Title, c.Labels)
		}
		if !strings.Contains(c.Body, "abc123") || !strings.Contains(c.Body, "https://example.test/run/1") {
			t.Errorf("%q body lacks the commit or run: %q", c.Title, c.Body)
		}
	}
	wantTitles := "Flaky test: b (package)|Flaky test: p.TestPanic|Flaky test: q.TestSlow"
	if strings.Join(titles, "|") != wantTitles {
		t.Errorf("created %q, want %q", strings.Join(titles, "|"), wantTitles)
	}
	if !strings.Contains(out.String(), "Updated #7 Flaky test: p.TestSub") || !strings.Contains(out.String(), "Opened #2 Flaky test: p.TestPanic") {
		t.Errorf("stdout = %q", out.String())
	}
}

func TestRunFailsWhenGoTestFailedWithoutAFailure(t *testing.T) {
	input := filepath.Join(t.TempDir(), "empty.json")
	if err := os.WriteFile(input, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	err := run([]string{"-input", input, "-dry-run", "-go-test-exit", "2"}, &out)
	if err == nil || !strings.Contains(err.Error(), "go test exited 2") {
		t.Fatalf("err = %v, want a go test exit error", err)
	}
	if err := run([]string{"-input", input, "-dry-run"}, &out); err != nil || !strings.Contains(out.String(), "No test failed.") {
		t.Fatalf("passing run: err %v, stdout %q", err, out.String())
	}
}

func TestRunCapsIssuesPerRun(t *testing.T) {
	var out strings.Builder
	if err := run([]string{"-input", fixture, "-module", "example.test/m", "-dry-run", "-max-issues", "1"}, &out); err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(out.String(), "would file "); n != 1 {
		t.Errorf("filed %d issues, want 1:\n%s", n, out.String())
	}
	if !strings.Contains(out.String(), "::warning::3 more failing tests were not filed") {
		t.Errorf("stdout lacks the cap warning:\n%s", out.String())
	}
	// The package that did not build is the likeliest root cause, so the cap
	// keeps it.
	if !strings.Contains(out.String(), `would file "Flaky test: b (package)"`) {
		t.Errorf("the cap dropped the package failure:\n%s", out.String())
	}
}

func TestBodyKeepsTailInsideALongerFence(t *testing.T) {
	var lines []string
	for i := range maxOutputLines + 50 {
		lines = append(lines, fmt.Sprintf("line %d", i))
	}
	lines = append(lines, "```go", "x := 1", "```")
	body := report{count: 3, packages: "./..."}.body(failure{Short: "internal/app", Test: "TestX", Output: strings.Join(lines, "\n")})
	if strings.Contains(body, "line 0\n") || !strings.Contains(body, "line 349") {
		t.Errorf("body did not keep only the tail:\n%s", body)
	}
	if !strings.Contains(body, "(last lines)") || !strings.Contains(body, "````text\n") {
		t.Errorf("body lacks the cut marker or a four-backtick fence:\n%s", body)
	}
	if !strings.Contains(body, "go test -race -count=3 -shuffle=on ./internal/app`") {
		t.Errorf("body lacks a reproduce command without a seed:\n%s", body)
	}
	full := report{count: 3}.body(failure{Package: "example.test/x", Short: "example.test/x", Test: "TestX"})
	if !strings.Contains(full, "-shuffle=on example.test/x`") || strings.Contains(full, "./example.test") {
		t.Errorf("untrimmed package got a relative reproduce command:\n%s", full)
	}
	if len(body) > 65536 {
		t.Errorf("body is %d bytes, over GitHub's limit", len(body))
	}
}

func jsonLines(t *testing.T, events []event) string {
	t.Helper()
	var b strings.Builder
	for _, ev := range events {
		data, err := json.Marshal(ev)
		if err != nil {
			t.Fatal(err)
		}
		b.Write(data)
		b.WriteByte('\n')
	}
	return b.String()
}

type fakeIssue struct {
	Number      int               `json:"number"`
	Title       string            `json:"title"`
	PullRequest map[string]string `json:"pull_request,omitempty"`
}

type createdIssue struct {
	Title  string
	Body   string
	Labels []string
}

type postedComment struct {
	number int
	body   string
}

type fakeGitHub struct {
	mu       sync.Mutex
	issues   []fakeIssue
	created  []createdIssue
	comments []postedComment
}

// newFakeGitHub serves the three issue endpoints flaky-issues uses and points
// GITHUB_API_URL and GH_TOKEN at it for the rest of the test.
func newFakeGitHub(t *testing.T) *fakeGitHub {
	gh := &fakeGitHub{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-token" {
			http.Error(w, "bad token", http.StatusUnauthorized)
			return
		}
		gh.mu.Lock()
		defer gh.mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/repos/o/r/issues":
			var page int
			fmt.Sscan(r.URL.Query().Get("page"), &page)
			from := min((page-1)*100, len(gh.issues))
			json.NewEncoder(w).Encode(gh.issues[from:min(from+100, len(gh.issues))])
		case r.Method == http.MethodPost && r.URL.Path == "/repos/o/r/issues":
			var in createdIssue
			if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			gh.created = append(gh.created, in)
			w.WriteHeader(http.StatusCreated)
			json.NewEncoder(w).Encode(map[string]int{"number": len(gh.created)})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/comments"):
			var n int
			fmt.Sscanf(r.URL.Path, "/repos/o/r/issues/%d/comments", &n)
			var in struct{ Body string }
			if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			gh.comments = append(gh.comments, postedComment{n, in.Body})
			w.WriteHeader(http.StatusCreated)
			w.Write([]byte("{}"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("GITHUB_API_URL", srv.URL)
	t.Setenv("GH_TOKEN", "test-token")
	return gh
}
