//go:build ignore

// check-root-hygiene validates offline repository root hygiene invariants:
//  1. CLAUDE.md is a valid symlink targeting AGENTS.md (and AGENTS.md is a non-empty file).
//  2. .coderabbit.yaml parses as valid YAML with advisory-only flags
//     (request_changes_workflow: false, commit_status: false) and the exact
//     four-tool policy (gitleaks, semgrep, zizmor, hadolint enabled; every
//     other CodeRabbit Schema V2 default-on tool explicitly disabled).
//  3. .git-blame-ignore-revs (when present and populated) contains valid
//     40-char commit SHAs that exist as commits in git history.
package main

import (
	"bufio"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"go.yaml.in/yaml/v3"
)

var expectedEnabledTools = map[string]bool{
	"gitleaks": true,
	"hadolint": true,
	"semgrep":  true,
	"zizmor":   true,
}

// Every CodeRabbit Schema V2 built-in tool outside the 4 enabled analyzers
// defaults to enabled: true and must be explicitly disabled in .coderabbit.yaml.
var expectedDisabledTools = []string{
	"actionlint",
	"ast-grep",
	"biome",
	"blinter",
	"brakeman",
	"buf",
	"checkmake",
	"checkov",
	"circleci",
	"clang",
	"clippy",
	"cppcheck",
	"detekt",
	"dotenvLint",
	"emberTemplateLint",
	"eslint",
	"fbinfer",
	"flake8",
	"fortitudeLint",
	"github-checks",
	"golangci-lint",
	"htmlhint",
	"languagetool",
	"luacheck",
	"markdownlint",
	"oasdiff",
	"opengrep",
	"osvScanner",
	"oxc",
	"phpcs",
	"phpmd",
	"phpstan",
	"pmd",
	"presidio",
	"prismaLint",
	"psscriptanalyzer",
	"pylint",
	"reactDoctor",
	"regal",
	"rubocop",
	"ruff",
	"shellcheck",
	"shopifyThemeCheck",
	"skillspector",
	"smartyLint",
	"sqlfluff",
	"squawk",
	"stylelint",
	"swiftlint",
	"tflint",
	"trivy",
	"trufflehog",
	"vale",
	"verilator",
	"yamllint",
}

var sha40Re = regexp.MustCompile(`^[0-9a-f]{40}$`)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintf(os.Stderr, "usage: go run scripts/check-root-hygiene.go <repo-root>\n")
		os.Exit(2)
	}
	root, err := filepath.Abs(os.Args[1])
	if err != nil {
		fmt.Fprintf(os.Stderr, "check-root-hygiene: resolve root: %v\n", err)
		os.Exit(2)
	}

	var errs []string
	errs = append(errs, checkClaudeSymlink(root)...)
	errs = append(errs, checkCodeRabbitYAML(root)...)
	errs = append(errs, checkBlameIgnoreRevs(root)...)

	if len(errs) > 0 {
		for _, msg := range errs {
			fmt.Fprintf(os.Stderr, "check-root-hygiene: %s\n", msg)
		}
		fmt.Fprintf(os.Stderr, "check-root-hygiene: %d violation(s) found\n", len(errs))
		os.Exit(1)
	}
	fmt.Println("check-root-hygiene: all checks passed")
}

func checkClaudeSymlink(root string) []string {
	var errs []string

	agentsPath := filepath.Join(root, "AGENTS.md")
	agentsInfo, err := os.Stat(agentsPath)
	if err != nil {
		errs = append(errs, fmt.Sprintf("[agents] missing AGENTS.md: %v", err))
	} else if !agentsInfo.Mode().IsRegular() {
		errs = append(errs, "[agents] AGENTS.md must be a regular file")
	} else if agentsInfo.Size() == 0 {
		errs = append(errs, "[agents] AGENTS.md must not be empty")
	}

	claudePath := filepath.Join(root, "CLAUDE.md")
	info, err := os.Lstat(claudePath)
	if err != nil {
		errs = append(errs, fmt.Sprintf("[agents] missing CLAUDE.md symlink: %v", err))
		return errs
	}
	if info.Mode()&os.ModeSymlink == 0 {
		errs = append(errs, "[agents] CLAUDE.md must be a symlink targeting AGENTS.md (found non-symlink)")
		return errs
	}
	target, err := os.Readlink(claudePath)
	if err != nil {
		errs = append(errs, fmt.Sprintf("[agents] read CLAUDE.md symlink target: %v", err))
		return errs
	}
	if target != "AGENTS.md" {
		errs = append(errs, fmt.Sprintf("[agents] CLAUDE.md symlink target must be 'AGENTS.md', got %q", target))
		return errs
	}
	if _, err := os.Stat(claudePath); err != nil {
		errs = append(errs, fmt.Sprintf("[agents] CLAUDE.md symlink is broken: %v", err))
	}
	return errs
}

func checkCodeRabbitYAML(root string) []string {
	var errs []string
	cfgPath := filepath.Join(root, ".coderabbit.yaml")
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		return []string{fmt.Sprintf("[coderabbit] cannot read .coderabbit.yaml: %v", err)}
	}

	var doc map[string]any
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return []string{fmt.Sprintf("[coderabbit] .coderabbit.yaml is not valid YAML: %v", err)}
	}
	if doc == nil {
		return []string{"[coderabbit] .coderabbit.yaml must decode to a non-empty YAML mapping"}
	}

	reviews, ok := doc["reviews"].(map[string]any)
	if !ok {
		return []string{"[coderabbit] .coderabbit.yaml is missing top-level 'reviews' mapping"}
	}

	for _, flag := range []string{"request_changes_workflow", "commit_status"} {
		val, exists := reviews[flag]
		if !exists {
			errs = append(errs, fmt.Sprintf("[coderabbit] reviews.%s must be explicitly set to false", flag))
			continue
		}
		b, isBool := val.(bool)
		if !isBool || b {
			errs = append(errs, fmt.Sprintf("[coderabbit] reviews.%s must be boolean false (advisory-only), got %#v", flag, val))
		}
	}

	tools, ok := reviews["tools"].(map[string]any)
	if !ok {
		errs = append(errs, "[coderabbit] reviews.tools mapping is required")
		return errs
	}

	enabledNames := make([]string, 0, len(expectedEnabledTools))
	for name := range expectedEnabledTools {
		enabledNames = append(enabledNames, name)
	}
	sort.Strings(enabledNames)

	for _, name := range enabledNames {
		entry, exists := tools[name]
		if !exists {
			errs = append(errs, fmt.Sprintf("[coderabbit] reviews.tools.%s must be explicitly enabled", name))
			continue
		}
		m, isMap := entry.(map[string]any)
		if !isMap {
			errs = append(errs, fmt.Sprintf("[coderabbit] reviews.tools.%s must be a mapping with enabled: true", name))
			continue
		}
		b, isBool := m["enabled"].(bool)
		if !isBool || !b {
			errs = append(errs, fmt.Sprintf("[coderabbit] reviews.tools.%s.enabled must be boolean true, got %#v", name, m["enabled"]))
		}
	}

	for _, name := range expectedDisabledTools {
		entry, exists := tools[name]
		if !exists {
			errs = append(errs, fmt.Sprintf("[coderabbit] Schema V2 default-on tool reviews.tools.%s must be explicitly set to enabled: false", name))
			continue
		}
		m, isMap := entry.(map[string]any)
		if !isMap {
			errs = append(errs, fmt.Sprintf("[coderabbit] reviews.tools.%s must be a mapping with enabled: false", name))
			continue
		}
		b, isBool := m["enabled"].(bool)
		if !isBool || b {
			errs = append(errs, fmt.Sprintf("[coderabbit] reviews.tools.%s.enabled must be boolean false, got %#v", name, m["enabled"]))
		}
	}

	// Reject any additional listed tool that is not explicitly disabled.
	extraNames := make([]string, 0, len(tools))
	for name := range tools {
		if expectedEnabledTools[name] {
			continue
		}
		extraNames = append(extraNames, name)
	}
	sort.Strings(extraNames)
	disabledSet := make(map[string]bool, len(expectedDisabledTools))
	for _, name := range expectedDisabledTools {
		disabledSet[name] = true
	}
	for _, name := range extraNames {
		if disabledSet[name] {
			continue
		}
		m, isMap := tools[name].(map[string]any)
		if !isMap {
			errs = append(errs, fmt.Sprintf("[coderabbit] unexpected tool reviews.tools.%s must be disabled (enabled: false)", name))
			continue
		}
		b, isBool := m["enabled"].(bool)
		if !isBool || b {
			errs = append(errs, fmt.Sprintf("[coderabbit] unexpected tool reviews.tools.%s must have enabled: false (only gitleaks, semgrep, zizmor, hadolint may be enabled)", name))
		}
	}

	return errs
}

func checkBlameIgnoreRevs(root string) []string {
	ignorePath := filepath.Join(root, ".git-blame-ignore-revs")
	f, err := os.Open(ignorePath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return []string{fmt.Sprintf("[blame-ignore] cannot open .git-blame-ignore-revs: %v", err)}
	}
	defer f.Close()

	type revEntry struct {
		line int
		sha  string
	}

	var errs []string
	var entries []revEntry
	scanner := bufio.NewScanner(f)
	lineNo := 0
	for scanner.Scan() {
		lineNo++
		raw := strings.TrimSpace(scanner.Text())
		if raw == "" || strings.HasPrefix(raw, "#") {
			continue
		}
		if !sha40Re.MatchString(raw) {
			errs = append(errs, fmt.Sprintf("[blame-ignore] .git-blame-ignore-revs:%d: invalid commit SHA %q (expected 40 lowercase hex characters)", lineNo, raw))
			continue
		}
		entries = append(entries, revEntry{line: lineNo, sha: raw})
	}
	if err := scanner.Err(); err != nil {
		errs = append(errs, fmt.Sprintf("[blame-ignore] read .git-blame-ignore-revs: %v", err))
		return errs
	}
	if len(entries) == 0 {
		return errs
	}

	if _, err := exec.LookPath("git"); err != nil {
		errs = append(errs, "[blame-ignore] git is required to verify populated .git-blame-ignore-revs entries")
		return errs
	}

	gitCheck := exec.Command("git", "-C", root, "rev-parse", "--git-dir")
	if out, err := gitCheck.CombinedOutput(); err != nil {
		errs = append(errs, fmt.Sprintf("[blame-ignore] %s is not a git repository (cannot verify .git-blame-ignore-revs): %s", root, strings.TrimSpace(string(out))))
		return errs
	}

	for _, e := range entries {
		cmd := exec.Command("git", "-C", root, "cat-file", "-e", e.sha+"^{commit}")
		if err := cmd.Run(); err != nil {
			errs = append(errs, fmt.Sprintf("[blame-ignore] .git-blame-ignore-revs:%d: commit %s does not exist in git history", e.line, e.sha))
		}
	}

	return errs
}
