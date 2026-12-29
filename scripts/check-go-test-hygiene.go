//go:build ignore

// check-go-test-hygiene scans *_test.go files under a repository root using
// Go's stdlib go/parser + go/ast and enforces two deterministic test-hygiene
// contracts:
//
//  1. No unallowlisted time.Sleep(...) calls in *_test.go (wait on observable
//     events, rows, responses, or channels instead).
//  2. No context.WithTimeout(...) created before opening a DB/store/fixture
//     when that timeout context is still used after the open in the same
//     function, loop, or t.Run block (under -race CI load, dbtest's
//     once-per-package migration template lock can exceed short timeouts before
//     setup finishes).
//
// Pre-existing legacy exceptions are listed explicitly below by relpath +
// enclosing function name so line shifts never break unrelated edits, while any
// new violation fails loudly. Inline overrides require a non-empty reason:
//
//	// outpost:allow-sleep: <reason>
//	// outpost:allow-timeout-before-open: <reason>
package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var (
	allowSleepDirective   = regexp.MustCompile(`outpost:allow-sleep:\s*\S`)
	allowTimeoutDirective = regexp.MustCompile(`outpost:allow-timeout-before-open:\s*\S`)
)

// legacySleepAllowlist records pre-existing time.Sleep sites predating this
// check so zero new sleeps can sneak in without refactoring unrelated packages.
var legacySleepAllowlist = map[string]bool{
	"cmd/outpost/main_test.go:TestPureGoBinaryBuildOpenAPIDumpAndServeShutdown":      true,
	"internal/clock/clock_test.go:TestFakeClockConcurrentAccess":                     true,
	"internal/drive/watch_test.go:awaitMonitorCheck":                                 true,
	"internal/mcp/server_test.go:TestSubscriptionsListenToolListChangedAndIsolation": true,
}

// skipBaseDirs are skipped anywhere in the tree.
var skipBaseDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	"vendor":       true,
	"testdata":     true,
}

// skipRootDirs are skipped ONLY at the repository root (so internal/drive is scanned).
var skipRootDirs = map[string]bool{
	"web":    true,
	"mobile": true,
	"drive":  true,
}

type finding struct {
	rel  string
	line int
	rule string
	msg  string
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintf(os.Stderr, "usage: go run scripts/check-go-test-hygiene.go <repo-root>\n")
		os.Exit(2)
	}
	root := os.Args[1]
	findings, err := checkRepo(root)
	if err != nil {
		fmt.Fprintf(os.Stderr, "check-go-test-hygiene: %v\n", err)
		os.Exit(2)
	}
	if len(findings) > 0 {
		sort.Slice(findings, func(i, j int) bool {
			if findings[i].rel != findings[j].rel {
				return findings[i].rel < findings[j].rel
			}
			if findings[i].line != findings[j].line {
				return findings[i].line < findings[j].line
			}
			return findings[i].rule < findings[j].rule
		})
		for _, f := range findings {
			fmt.Fprintf(os.Stderr, "%s:%d: [%s] %s\n", f.rel, f.line, f.rule, f.msg)
		}
		fmt.Fprintf(os.Stderr, "check-go-test-hygiene: %d violation(s) found\n", len(findings))
		os.Exit(1)
	}
}

func checkRepo(root string) ([]finding, error) {
	var findings []finding
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if path == root {
				return nil
			}
			if skipBaseDirs[d.Name()] {
				return filepath.SkipDir
			}
			relDir, relErr := filepath.Rel(root, path)
			if relErr == nil && skipRootDirs[filepath.ToSlash(relDir)] {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		fileFindings, err := checkFile(path, rel)
		if err != nil {
			return err
		}
		findings = append(findings, fileFindings...)
		return nil
	})
	return findings, err
}

func checkFile(absPath, rel string) ([]finding, error) {
	src, err := os.ReadFile(absPath)
	if err != nil {
		return nil, err
	}
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, absPath, src, parser.ParseComments)
	if err != nil {
		return nil, fmt.Errorf("parse %s: %w", rel, err)
	}

	timeAliases := map[string]bool{"time": true}
	contextAliases := map[string]bool{"context": true}
	for _, imp := range file.Imports {
		importPath, unqErr := strconv.Unquote(imp.Path.Value)
		if unqErr != nil {
			continue
		}
		alias := ""
		if imp.Name != nil && imp.Name.Name != "_" && imp.Name.Name != "." {
			alias = imp.Name.Name
		}
		switch importPath {
		case "time":
			if alias != "" {
				timeAliases[alias] = true
			}
		case "context":
			if alias != "" {
				contextAliases[alias] = true
			}
		}
	}

	commentLines := map[int][]string{}
	for _, cg := range file.Comments {
		for _, c := range cg.List {
			pos := fset.Position(c.Pos())
			end := fset.Position(c.End())
			for ln := pos.Line; ln <= end.Line; ln++ {
				commentLines[ln] = append(commentLines[ln], c.Text)
			}
		}
	}
	hasDirective := func(line int, re *regexp.Regexp) bool {
		for _, ln := range []int{line, line - 1} {
			for _, txt := range commentLines[ln] {
				if re.MatchString(txt) {
					return true
				}
			}
		}
		return false
	}

	var out []finding

	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		funcName := fn.Name.Name

		// 1. Check time.Sleep anywhere inside this declaration.
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			if isAliasedSelectorCall(call, timeAliases, "Sleep") {
				ln := fset.Position(call.Pos()).Line
				if !legacySleepAllowlist[rel+":"+funcName] && !hasDirective(ln, allowSleepDirective) {
					out = append(out, finding{
						rel:  rel,
						line: ln,
						rule: "no-test-sleep",
						msg:  fmt.Sprintf("time.Sleep in %s; wait on an observable event, row, response, or channel instead (or justify with // outpost:allow-sleep: <reason>)", funcName),
					})
				}
			}
			return true
		})

		// 2. Check context.WithTimeout created before opening a DB/store/fixture
		// when that timeout context is still used after the open.
		checkBlockForTimeoutBeforeOpen(fset, rel, funcName, fn.Body, contextAliases, hasDirective, &out)
	}

	return out, nil
}

type pendingTimeout struct {
	ctxVar string
	line   int
}

func checkBlockForTimeoutBeforeOpen(
	fset *token.FileSet,
	rel, funcName string,
	block *ast.BlockStmt,
	contextAliases map[string]bool,
	hasDirective func(int, *regexp.Regexp) bool,
	out *[]finding,
) {
	if block == nil {
		return
	}
	var timeouts []pendingTimeout

	for i, stmt := range block.List {
		// Recurse into nested FuncLit bodies and nested control-flow blocks
		// (for, range, if, switch, select, inner blocks) with fresh state.
		recurseNestedBlocks(stmt, func(nested *ast.BlockStmt) {
			checkBlockForTimeoutBeforeOpen(fset, rel, funcName, nested, contextAliases, hasDirective, out)
		})

		stmtLine := fset.Position(stmt.Pos()).Line

		if ctxVar, ok := assignedTimeoutContextVar(stmt, contextAliases); ok {
			if !hasDirective(stmtLine, allowTimeoutDirective) {
				// Replace any earlier pending timeout bound to the same variable name.
				filtered := timeouts[:0]
				for _, pt := range timeouts {
					if pt.ctxVar != ctxVar {
						filtered = append(filtered, pt)
					}
				}
				timeouts = append(filtered, pendingTimeout{ctxVar: ctxVar, line: stmtLine})
			}
			continue
		}

		openName, hasOpen := statementFixtureOpen(stmt)
		if !hasOpen || len(timeouts) == 0 || hasDirective(stmtLine, allowTimeoutDirective) {
			continue
		}

		var remaining []pendingTimeout
		for _, pt := range timeouts {
			if pt.ctxVar == "" || stmtOrLaterUsesIdent(block.List[i:], pt.ctxVar) {
				*out = append(*out, finding{
					rel:  rel,
					line: pt.line,
					rule: "no-timeout-before-db-open",
					msg: fmt.Sprintf(
						"context.WithTimeout (%s) at line %d precedes %s at line %d in %s; start timeouts after opening the DB/fixture so slow -race migrations cannot expire the deadline before setup finishes",
						pt.ctxVar, pt.line, openName, stmtLine, funcName,
					),
				})
			} else {
				remaining = append(remaining, pt)
			}
		}
		timeouts = remaining
	}
}

func recurseNestedBlocks(stmt ast.Stmt, visit func(*ast.BlockStmt)) {
	switch s := stmt.(type) {
	case *ast.BlockStmt:
		visit(s)
	case *ast.ForStmt:
		visit(s.Body)
	case *ast.RangeStmt:
		visit(s.Body)
	case *ast.IfStmt:
		visit(s.Body)
		if s.Else != nil {
			recurseNestedBlocks(s.Else, visit)
		}
	case *ast.SwitchStmt:
		for _, cc := range s.Body.List {
			if clause, ok := cc.(*ast.CaseClause); ok {
				visit(&ast.BlockStmt{List: clause.Body})
			}
		}
	case *ast.TypeSwitchStmt:
		for _, cc := range s.Body.List {
			if clause, ok := cc.(*ast.CaseClause); ok {
				visit(&ast.BlockStmt{List: clause.Body})
			}
		}
	case *ast.SelectStmt:
		for _, cc := range s.Body.List {
			if clause, ok := cc.(*ast.CommClause); ok {
				visit(&ast.BlockStmt{List: clause.Body})
			}
		}
	default:
		ast.Inspect(stmt, func(n ast.Node) bool {
			if lit, ok := n.(*ast.FuncLit); ok {
				visit(lit.Body)
				return false
			}
			return true
		})
	}
}

func assignedTimeoutContextVar(stmt ast.Stmt, contextAliases map[string]bool) (string, bool) {
	assign, ok := stmt.(*ast.AssignStmt)
	if !ok || len(assign.Rhs) != 1 {
		return "", false
	}
	call, ok := assign.Rhs[0].(*ast.CallExpr)
	if !ok || !isAliasedSelectorCall(call, contextAliases, "WithTimeout") {
		return "", false
	}
	if len(assign.Lhs) >= 1 {
		if id, ok := assign.Lhs[0].(*ast.Ident); ok && id.Name != "_" {
			return id.Name, true
		}
	}
	return "", true
}

func statementFixtureOpen(stmt ast.Stmt) (string, bool) {
	found := ""
	ast.Inspect(stmt, func(n ast.Node) bool {
		if found != "" {
			return false
		}
		switch n.(type) {
		case *ast.FuncLit, *ast.BlockStmt, *ast.ForStmt, *ast.RangeStmt, *ast.IfStmt, *ast.SwitchStmt, *ast.TypeSwitchStmt, *ast.SelectStmt:
			if n != stmt {
				return false
			}
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if name, ok := fixtureOpenCallName(call); ok {
			found = name
			return false
		}
		return true
	})
	return found, found != ""
}

// stmtOrLaterUsesIdent reports whether `name` is read in stmts before any
// unconditional reassignment of `name` on the left-hand side of an AssignStmt.
func stmtOrLaterUsesIdent(stmts []ast.Stmt, name string) bool {
	for _, s := range stmts {
		if assign, ok := s.(*ast.AssignStmt); ok {
			// Check RHS first (e.g. `ctx, cancel = context.WithTimeout(ctx, ...)` reads old ctx).
			for _, rhs := range assign.Rhs {
				if exprUsesIdent(rhs, name) {
					return true
				}
			}
			// If LHS unconditionally overwrites `name` (plain `=` or `:=`), later reads refer to the new binding.
			if assign.Tok == token.ASSIGN || assign.Tok == token.DEFINE {
				for _, lhs := range assign.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && id.Name == name {
						return false
					}
				}
			}
			continue
		}
		if nodeUsesIdent(s, name) {
			return true
		}
	}
	return false
}

func exprUsesIdent(expr ast.Expr, name string) bool {
	return nodeUsesIdent(expr, name)
}

func nodeUsesIdent(root ast.Node, name string) bool {
	used := false
	ast.Inspect(root, func(n ast.Node) bool {
		if used {
			return false
		}
		switch node := n.(type) {
		case *ast.SelectorExpr:
			if nodeUsesIdent(node.X, name) {
				used = true
			}
			return false
		case *ast.KeyValueExpr:
			if nodeUsesIdent(node.Value, name) {
				used = true
			}
			return false
		case *ast.AssignStmt:
			for _, rhs := range node.Rhs {
				if nodeUsesIdent(rhs, name) {
					used = true
					return false
				}
			}
			return false
		case *ast.Ident:
			if node.Name == name {
				used = true
				return false
			}
		}
		return true
	})
	return used
}

func isAliasedSelectorCall(call *ast.CallExpr, aliases map[string]bool, fn string) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != fn {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && aliases[id.Name]
}

func fixtureOpenCallName(call *ast.CallExpr) (string, bool) {
	switch fun := call.Fun.(type) {
	case *ast.Ident:
		name := fun.Name
		if name == "newSingleUserFixture" || name == "newIsolationFixture" || (strings.HasPrefix(name, "open") && strings.HasSuffix(name, "Store")) {
			return name, true
		}
	case *ast.SelectorExpr:
		if id, ok := fun.X.(*ast.Ident); ok {
			pair := id.Name + "." + fun.Sel.Name
			switch pair {
			case "dbtest.Open", "testutil.NewTestInstance", "apiclient.NewSingleUserFixture":
				return pair, true
			}
		}
	}
	return "", false
}
