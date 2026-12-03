package auditaction

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

var codePattern = regexp.MustCompile(`^[a-z]+\.[a-z0-9_]+$`)

// builtCodes are written by joining strings, so the source scan cannot see them
// (internal/auth/account_links.go builds them from ResetKind).
var builtCodes = []string{
	"admin.password_reset_issued",
	"admin.totp_reset_issued",
	"auth.password_reset",
	"auth.totp_reset",
}

// writtenCodes scans the server's Go source for audit action codes: string
// literals set as an Action field, assigned to an action variable, declared
// as a constant named audit… or …Action, or passed to an audit helper.
func writtenCodes(t *testing.T) map[string]string {
	t.Helper()
	found := map[string]string{}
	fset := token.NewFileSet()
	add := func(lit ast.Expr) {
		basic, ok := lit.(*ast.BasicLit)
		if !ok || basic.Kind != token.STRING {
			return
		}
		code, err := strconv.Unquote(basic.Value)
		if err != nil || !codePattern.MatchString(code) {
			return
		}
		if _, seen := found[code]; !seen {
			found[code] = fset.Position(basic.Pos()).String()
		}
	}
	named := func(name string, words ...string) bool {
		lower := strings.ToLower(name)
		for _, word := range words {
			if strings.Contains(lower, word) {
				return true
			}
		}
		return false
	}
	for _, dir := range []string{"../../internal", "../../cmd"} {
		err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.IsDir() {
				if entry.Name() == "sqlcgen" || entry.Name() == "auditaction" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}
			file, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
			if err != nil {
				return err
			}
			ast.Inspect(file, func(node ast.Node) bool {
				switch n := node.(type) {
				case *ast.KeyValueExpr:
					if key, ok := n.Key.(*ast.Ident); ok && key.Name == "Action" {
						add(n.Value)
					}
				case *ast.AssignStmt:
					for i, lhs := range n.Lhs {
						if ident, ok := lhs.(*ast.Ident); ok && named(ident.Name, "action") && i < len(n.Rhs) {
							add(n.Rhs[i])
						}
					}
				case *ast.ValueSpec:
					for i, name := range n.Names {
						lower := strings.ToLower(name.Name)
						if (strings.HasPrefix(lower, "audit") || strings.HasSuffix(lower, "action")) && i < len(n.Values) {
							add(n.Values[i])
						}
					}
				case *ast.CallExpr:
					var name string
					switch fn := n.Fun.(type) {
					case *ast.Ident:
						name = fn.Name
					case *ast.SelectorExpr:
						name = fn.Sel.Name
					}
					if named(name, "audit") {
						for _, arg := range n.Args {
							add(arg)
						}
					}
				}
				return true
			})
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, code := range builtCodes {
		found[code] = "built in internal/auth/account_links.go"
	}
	return found
}

func TestEveryAuditActionHasALabel(t *testing.T) {
	written := writtenCodes(t)
	// Guard the scan itself: these are written in each of the ways it looks for.
	for _, code := range []string{"auth.login", "admin.role_granted", "admin.invite_created", "cli.search_reindex", "share.created", "backup.created"} {
		if _, ok := written[code]; !ok {
			t.Fatalf("the source scan missed %q, so it can no longer be trusted", code)
		}
	}
	codes := make([]string, 0, len(written))
	for code := range written {
		codes = append(codes, code)
	}
	slices.Sort(codes)
	for _, code := range codes {
		if !Known(code) {
			t.Errorf("audit action %q (%s) has no plain label: add one to internal/auditaction/labels.go", code, written[code])
		}
	}
	for code := range labels {
		if _, ok := written[code]; !ok {
			t.Errorf("label for %q matches no code the server writes: remove it, or teach the scan how the code is written", code)
		}
	}
}

func TestLabelReadsUnknownCodesAsWords(t *testing.T) {
	for code, want := range map[string]string{
		"auth.login":           "Signed in",
		"admin.something_new":  "Something new",
		"plain":                "Plain",
		"backup.nested.change": "Nested change",
	} {
		if got := Label(code); got != want {
			t.Errorf("Label(%q) = %q, want %q", code, got, want)
		}
	}
}
