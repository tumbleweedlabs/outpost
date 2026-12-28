//go:build ignore

// go-test-shard-list parses Go package metadata (from `go list -find -json`)
// on stdin and prints sorted, deduplicated top-level Test*, Example*, and Fuzz*
// entry points matching Go's testing package rules, without compiling the
// target package.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/doc"
	"go/parser"
	"go/token"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

type pkgMeta struct {
	Dir          string   `json:"Dir"`
	TestGoFiles  []string `json:"TestGoFiles"`
	XTestGoFiles []string `json:"XTestGoFiles"`
}

func isTest(name, prefix string) bool {
	if !strings.HasPrefix(name, prefix) {
		return false
	}
	if len(name) == len(prefix) {
		return true
	}
	r, _ := utf8.DecodeRuneInString(name[len(prefix):])
	return !unicode.IsLower(r)
}

func isTestingFunc(fn *ast.FuncDecl, arg string, testingIdents map[string]bool, dotImport bool) bool {
	if fn.Type.TypeParams.NumFields() > 0 {
		return false
	}
	if fn.Type.Results != nil && len(fn.Type.Results.List) > 0 {
		return false
	}
	if fn.Type.Params == nil || len(fn.Type.Params.List) != 1 || len(fn.Type.Params.List[0].Names) > 1 {
		return false
	}
	ptr, ok := fn.Type.Params.List[0].Type.(*ast.StarExpr)
	if !ok {
		return false
	}
	switch x := ptr.X.(type) {
	case *ast.Ident:
		return dotImport && x.Name == arg
	case *ast.SelectorExpr:
		ident, ok := x.X.(*ast.Ident)
		return ok && testingIdents[ident.Name] && x.Sel.Name == arg
	default:
		return false
	}
}

func testingImports(f *ast.File) (map[string]bool, bool) {
	idents := make(map[string]bool)
	dotImport := false
	for _, imp := range f.Imports {
		path, err := strconv.Unquote(imp.Path.Value)
		if err != nil || path != "testing" {
			continue
		}
		if imp.Name == nil {
			idents["testing"] = true
			continue
		}
		switch imp.Name.Name {
		case ".":
			dotImport = true
		case "_":
		default:
			idents[imp.Name.Name] = true
		}
	}
	return idents, dotImport
}

func main() {
	dec := json.NewDecoder(os.Stdin)
	var meta pkgMeta
	if err := dec.Decode(&meta); err != nil {
		fmt.Fprintf(os.Stderr, "go-test-shard-list: decode package metadata: %v\n", err)
		os.Exit(1)
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		fmt.Fprintln(os.Stderr, "go-test-shard-list: expected a single package, got multiple")
		os.Exit(1)
	}

	files := make([]string, 0, len(meta.TestGoFiles)+len(meta.XTestGoFiles))
	files = append(files, meta.TestGoFiles...)
	files = append(files, meta.XTestGoFiles...)

	fset := token.NewFileSet()
	seen := make(map[string]struct{})
	for _, name := range files {
		path := filepath.Join(meta.Dir, name)
		f, err := parser.ParseFile(fset, path, nil, parser.ParseComments|parser.SkipObjectResolution)
		if err != nil {
			fmt.Fprintf(os.Stderr, "go-test-shard-list: parse %s: %v\n", path, err)
			os.Exit(1)
		}
		testingIdents, dotImport := testingImports(f)
		genericNames := make(map[string]bool)
		for _, decl := range f.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Recv != nil {
				continue
			}
			fname := fn.Name.Name
			if fn.Type.TypeParams.NumFields() > 0 {
				genericNames[fname] = true
				continue
			}
			if fname == "TestMain" {
				continue
			}
			if isTest(fname, "Test") && isTestingFunc(fn, "T", testingIdents, dotImport) {
				seen[fname] = struct{}{}
			} else if isTest(fname, "Fuzz") && isTestingFunc(fn, "F", testingIdents, dotImport) {
				seen[fname] = struct{}{}
			}
		}
		for _, ex := range doc.Examples(f) {
			if ex.Output == "" && !ex.EmptyOutput {
				continue
			}
			full := "Example" + ex.Name
			if genericNames[full] {
				continue
			}
			seen[full] = struct{}{}
		}
	}

	out := make([]string, 0, len(seen))
	for name := range seen {
		out = append(out, name)
	}
	sort.Strings(out)
	for _, name := range out {
		fmt.Println(name)
	}
}
