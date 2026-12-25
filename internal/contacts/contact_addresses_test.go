package contacts_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestFormatAddressAndProjectContactAddresses(t *testing.T) {
	t.Parallel()

	t.Run("formats clean single-line postal addresses without leaking name or label", func(t *testing.T) {
		card := strings.Join([]string{
			"BEGIN:VCARD",
			"VERSION:4.0",
			"UID:mom-adr-1",
			"FN:Mom (Secret Nickname)",
			"N:Lin;Mom;;;",
			"item1.ADR;TYPE=HOME:;Suite 2B;123 Pine St\\nBldg A;Seattle;WA;98101;USA",
			"item1.X-ABLABEL:Mom's House",
			"ADR;TYPE=WORK:PO Box 42;;456 Oak Ave;Portland;OR;97201;",
			"ADR:;;;;;;",
			"ADR;TYPE=HOME:;Suite 2B;123 Pine St\\nBldg A;Seattle;WA;98101;USA",
			"END:VCARD",
			"",
		}, "\r\n")

		got := contacts.ProjectContactAddresses("Mom", "Lin", "", card)
		if len(got) != 2 {
			t.Fatalf("ProjectContactAddresses len = %d, want 2: %+v", len(got), got)
		}

		first := got[0]
		if first.ContactName != "Mom (Secret Nickname)" {
			t.Fatalf("first ContactName = %q, want %q", first.ContactName, "Mom (Secret Nickname)")
		}
		if first.Label != "Mom's House" {
			t.Fatalf("first Label = %q, want %q", first.Label, "Mom's House")
		}
		wantFirst := "123 Pine St, Bldg A, Suite 2B, Seattle, WA 98101, USA"
		if first.FormattedAddress != wantFirst {
			t.Fatalf("first FormattedAddress = %q, want %q", first.FormattedAddress, wantFirst)
		}
		if strings.Contains(first.FormattedAddress, "Mom") || strings.Contains(first.FormattedAddress, "Secret") {
			t.Fatalf("FormattedAddress leaked private Contact metadata: %q", first.FormattedAddress)
		}

		second := got[1]
		if second.Label != "Work" {
			t.Fatalf("second Label = %q, want Work", second.Label)
		}
		wantSecond := "456 Oak Ave, PO Box 42, Portland, OR 97201"
		if second.FormattedAddress != wantSecond {
			t.Fatalf("second FormattedAddress = %q, want %q", second.FormattedAddress, wantSecond)
		}
	})

	t.Run("skips bare country-only and region-only addresses lacking street, city, or postal code", func(t *testing.T) {
		card := strings.Join([]string{
			"BEGIN:VCARD",
			"VERSION:4.0",
			"UID:bare-country-adr",
			"FN:Country Only",
			"ADR:;;;;;;USA",
			"ADR:;;;;WA;;USA",
			"ADR:;;;;WA;;",
			"ADR:;;;;;98101;USA",
			"ADR:;;;Seattle;;;",
			"END:VCARD",
			"",
		}, "\r\n")
		got := contacts.ProjectContactAddresses("Country", "Only", "", card)
		if len(got) != 2 {
			t.Fatalf("ProjectContactAddresses len = %d, want 2 (postal-only and locality-only): %+v", len(got), got)
		}
		if got[0].FormattedAddress != "98101, USA" {
			t.Fatalf("got[0].FormattedAddress = %q, want %q", got[0].FormattedAddress, "98101, USA")
		}
		if got[1].FormattedAddress != "Seattle" {
			t.Fatalf("got[1].FormattedAddress = %q, want %q", got[1].FormattedAddress, "Seattle")
		}
	})

	t.Run("falls back to structured name and organization when FN is absent", func(t *testing.T) {
		card := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:org-adr\r\nORG:Tamarind Tree\r\nADR:;;1036 S Jackson St;Seattle;WA;98104;\r\nEND:VCARD\r\n"
		got := contacts.ProjectContactAddresses("", "", "Tamarind Tree", card)
		if len(got) != 1 {
			t.Fatalf("len = %d, want 1", len(got))
		}
		if got[0].ContactName != "Tamarind Tree" {
			t.Fatalf("ContactName = %q, want Tamarind Tree", got[0].ContactName)
		}
		if got[0].FormattedAddress != "1036 S Jackson St, Seattle, WA 98104" {
			t.Fatalf("FormattedAddress = %q", got[0].FormattedAddress)
		}
	})
}

func TestContactAddressesBackfillMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	migrations := testutil.MigrationsBefore(t, "contact_addresses")
	dataDir := t.TempDir()
	older, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, MigrationsFS: migrations})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(ctx); err != nil {
		_ = older.Close()
		t.Fatalf("migrate pre-migration db: %v", err)
	}

	const userID = "usr_01ab7736-a7a2-7000-8000-000000000147"
	const wsID = "wsp_01ab7736-a7a2-7000-8000-000000000147"
	const bookID = "abk_01ab7736-a7a2-7000-8000-000000000147"
	const now = "2027-03-08T00:00:00Z"

	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO users (id, email, username, display_name, status, storage_slug, created_at, updated_at) VALUES (?, 'adr-backfill@example.test', 'adrbackfill', 'ADR Backfill', 'active', 'adrbackfill', ?, ?)`,
		userID, now, now); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO address_books (id, workspace_id, slug, name) VALUES (?, ?, 'legacy-book', 'Legacy Book')`, bookID, wsID); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}

	withAdrID := id.MustNew(id.PrefixContact)
	noAdrID := id.MustNew(id.PrefixContact)
	const withAdrCard = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:legacy-adr-1\r\nFN:Élodie Example\r\nN:Example;Élodie;;;\r\nitem1.ADR;TYPE=HOME:;;742 Evergreen Ter\\nUnit 3;Springfield;IL;62704;USA\r\nitem1.X-ABLABEL:Townhouse\r\nADR;TYPE=WORK:;;100 Market St;San Francisco;CA;94105;\r\nEND:VCARD\r\n"
	const noAdrCard = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:legacy-no-adr\r\nFN:No Address\r\nEMAIL:none@example.test\r\nEND:VCARD\r\n"

	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO contacts (id, workspace_id, address_book_id, uid, first_name, last_name, organization, card) VALUES (?, ?, ?, 'legacy-adr-1', 'Élodie', 'Example', '', ?)`,
		withAdrID, wsID, bookID, withAdrCard); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO contacts (id, workspace_id, address_book_id, uid, first_name, last_name, organization, card) VALUES (?, ?, ?, 'legacy-no-adr', 'No', 'Address', '', ?)`,
		noAdrID, wsID, bookID, noAdrCard); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if err := older.Close(); err != nil {
		t.Fatal(err)
	}

	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	type row struct {
		contactID, contactName, label, formatted string
	}
	readRows := func() []row {
		t.Helper()
		rs, err := store.Reader().QueryContext(ctx,
			`SELECT contact_id, contact_name, label, formatted_address FROM contact_addresses WHERE workspace_id = ? ORDER BY contact_id, position`,
			wsID)
		if err != nil {
			t.Fatalf("query contact_addresses: %v", err)
		}
		defer rs.Close()
		var out []row
		for rs.Next() {
			var r row
			if err := rs.Scan(&r.contactID, &r.contactName, &r.label, &r.formatted); err != nil {
				t.Fatal(err)
			}
			out = append(out, r)
		}
		return out
	}

	got := readRows()
	if len(got) != 2 {
		t.Fatalf("backfilled rows = %+v, want 2", got)
	}
	if got[0] != (row{withAdrID, "Élodie Example", "Townhouse", "742 Evergreen Ter, Unit 3, Springfield, IL 62704, USA"}) {
		t.Fatalf("row[0] = %+v", got[0])
	}
	if got[1] != (row{withAdrID, "Élodie Example", "Work", "100 Market St, San Francisco, CA 94105"}) {
		t.Fatalf("row[1] = %+v", got[1])
	}

	// Cascading delete on address_books cleans up contact_addresses.
	if _, err := store.Writer().ExecContext(ctx, `DELETE FROM address_books WHERE id = ?`, bookID); err != nil {
		t.Fatal(err)
	}
	if after := readRows(); len(after) != 0 {
		t.Fatalf("cascading address_books delete left contact_addresses rows: %+v", after)
	}
}

func TestContactAddressesSyncLifecycle(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	ctx := t.Context()

	type addrRow struct {
		contactID, contactName, label, formatted string
	}
	listProjected := func() []addrRow {
		t.Helper()
		rows, err := f.TI.DB.Reader().QueryContext(ctx,
			`SELECT contact_id, contact_name, label, formatted_address FROM contact_addresses WHERE workspace_id = ? ORDER BY contact_id, position`,
			f.Alice.WorkspaceID)
		if err != nil {
			t.Fatalf("query contact_addresses: %v", err)
		}
		defer rows.Close()
		var out []addrRow
		for rows.Next() {
			var r addrRow
			if err := rows.Scan(&r.contactID, &r.contactName, &r.label, &r.formatted); err != nil {
				t.Fatal(err)
			}
			out = append(out, r)
		}
		return out
	}

	book := createAddressBookFor(t, f, f.AliceCookie, "Locations Book")
	headers := apiclient.SameOriginHeaders(f.TI)

	// 1. Insert via HTTP POST populates contact_addresses.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+book.ID+"/contacts", map[string]any{
		"first_name": "Maya",
		"last_name":  "Lin",
		"details": []map[string]any{
			{
				"line":  -1,
				"kind":  "ADR",
				"label": "Home",
				"value": "",
				"address": map[string]any{
					"street":      "210 Terry Ave N",
					"locality":    "Seattle",
					"region":      "WA",
					"postal_code": "98109",
				},
			},
		},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	created := apiclient.Decode[struct {
		ID      string            `json:"id"`
		Details []contacts.Detail `json:"details"`
	}](t, body)
	etag := resp.Header.Get("ETag")

	got := listProjected()
	if len(got) != 1 || got[0] != (addrRow{created.ID, "Maya Lin", "Home", "210 Terry Ave N, Seattle, WA 98109"}) {
		t.Fatalf("after create: %+v", got)
	}

	// 2. Update via HTTP PATCH updates name, label, and formatted address.
	patchHeaders := apiclient.SameOriginHeaders(f.TI)
	patchHeaders["If-Match"] = etag
	adrLine := created.Details[0].Line
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+created.ID, map[string]any{
		"first_name": "Maya-Renamed",
		"details": []map[string]any{
			{
				"line":  adrLine,
				"kind":  "ADR",
				"label": "Studio",
				"value": "",
				"address": map[string]any{
					"street":      "400 Broad St",
					"locality":    "Seattle",
					"region":      "WA",
					"postal_code": "98109",
				},
			},
		},
	}, f.AliceCookie, patchHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	etag = resp.Header.Get("ETag")

	got = listProjected()
	if len(got) != 1 || got[0] != (addrRow{created.ID, "Maya-Renamed Lin", "Studio", "400 Broad St, Seattle, WA 98109"}) {
		t.Fatalf("after update: %+v", got)
	}

	// 3. Delete (moves to Trash) removes rows from contact_addresses.
	delHeaders := apiclient.SameOriginHeaders(f.TI)
	delHeaders["If-Match"] = etag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, contactsPath+"/"+created.ID, nil, f.AliceCookie, delHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	if got = listProjected(); len(got) != 0 {
		t.Fatalf("after delete to Trash: %+v, want empty", got)
	}

	// 4. Restore from Trash repopulates contact_addresses.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/contacts/trash/"+created.ID+"/restore", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	got = listProjected()
	if len(got) != 1 || got[0].formatted != "400 Broad St, Seattle, WA 98109" || got[0].contactName != "Maya-Renamed Lin" {
		t.Fatalf("after Trash restore: %+v", got)
	}

	// 5. Delete Address Book to Trash removes rows; bundle restore repopulates them.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, addressBooksPath+"/"+book.ID, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	if got = listProjected(); len(got) != 0 {
		t.Fatalf("after Address Book delete to Trash: %+v, want empty", got)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/contacts/trash/address-books/"+book.ID+"/restore", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	restoredBundle := apiclient.Decode[struct {
		AddressBook struct {
			ID string `json:"id"`
		} `json:"address_book"`
	}](t, body)
	book.ID = restoredBundle.AddressBook.ID
	got = listProjected()
	if len(got) != 1 || got[0].formatted != "400 Broad St, Seattle, WA 98109" {
		t.Fatalf("after Address Book bundle restore: %+v", got)
	}

	// 6. vCard import creates and updates contact_addresses cleanly.
	importVCard := strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:4.0",
		"UID:import-adr-uid",
		"FN:Imported Chef",
		"N:Chef;Imported;;;",
		"ADR;TYPE=WORK:;;1036 S Jackson St;Seattle;WA;98104;",
		"END:VCARD",
		"",
	}, "\r\n")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/contacts/import", map[string]any{
		"address_book_id":  book.ID,
		"vcard":            importVCard,
		"duplicate_policy": "update",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusAccepted, "")
	imp := apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, body)

	eventuallyContacts(t, "import job succeeds", func() bool {
		r, b := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/jobs/"+imp.JobID, nil, f.AliceCookie, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		j := apiclient.Decode[struct{ Status string }](t, b)
		return j.Status == "succeeded"
	})

	got = listProjected()
	if len(got) != 2 {
		t.Fatalf("after import create: %+v, want 2 rows", got)
	}
	foundImported := false
	for _, r := range got {
		if r.contactName == "Imported Chef" && r.label == "Work" && r.formatted == "1036 S Jackson St, Seattle, WA 98104" {
			foundImported = true
		}
	}
	if !foundImported {
		t.Fatalf("imported contact address missing: %+v", got)
	}

	// Re-import with updated address using duplicate_policy=update.
	updatedImportVCard := strings.ReplaceAll(importVCard, "1036 S Jackson St", "901 Pike St")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/contacts/import", map[string]any{
		"address_book_id":  book.ID,
		"vcard":            updatedImportVCard,
		"duplicate_policy": "update",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusAccepted, "")
	imp2 := apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, body)
	eventuallyContacts(t, "second import job succeeds", func() bool {
		r, b := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/jobs/"+imp2.JobID, nil, f.AliceCookie, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		j := apiclient.Decode[struct{ Status string }](t, b)
		return j.Status == "succeeded"
	})
	got = listProjected()
	foundUpdated := false
	for _, r := range got {
		if r.formatted == "1036 S Jackson St, Seattle, WA 98104" {
			t.Fatalf("stale imported address remained after update: %+v", got)
		}
		if r.contactName == "Imported Chef" && r.formatted == "901 Pike St, Seattle, WA 98104" {
			foundUpdated = true
		}
	}
	if !foundUpdated {
		t.Fatalf("updated imported address missing: %+v", got)
	}
}

// TestEveryContactWritePrimitiveSyncsContactAddresses fails if any non-test
// function anywhere under internal/ calls sqlcgen.Queries CreateContact or
// UpdateContact (regardless of receiver variable name) without routing through
// SyncContactAddressesTx.
func TestEveryContactWritePrimitiveSyncsContactAddresses(t *testing.T) {
	t.Parallel()

	rawMutations := map[string]string{
		"CreateContact": "CreateContactParams",
		"UpdateContact": "UpdateContactParams",
	}
	syncHelpers := map[string]bool{
		"SyncContactAddressesTx": true,
		"syncContactAddressesTx": true,
	}

	isSQLCQueriesType := func(expr ast.Expr) bool {
		if star, ok := expr.(*ast.StarExpr); ok {
			expr = star.X
		}
		sel, ok := expr.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "Queries" {
			return false
		}
		ident, ok := sel.X.(*ast.Ident)
		return ok && ident.Name == "sqlcgen"
	}

	isSQLCQueriesExpr := func(expr ast.Expr, queryIdents map[string]bool) bool {
		switch v := expr.(type) {
		case *ast.Ident:
			return queryIdents[v.Name]
		case *ast.CallExpr:
			if sel, ok := v.Fun.(*ast.SelectorExpr); ok {
				if sel.Sel.Name == "Queries" {
					return true
				}
				if sel.Sel.Name == "New" {
					if ident, ok := sel.X.(*ast.Ident); ok && ident.Name == "sqlcgen" {
						return true
					}
				}
			}
		}
		return false
	}

	argHasParamsType := func(args []ast.Expr, wantType string) bool {
		if len(args) != 2 {
			return false
		}
		comp, ok := args[1].(*ast.CompositeLit)
		if !ok {
			return false
		}
		sel, ok := comp.Type.(*ast.SelectorExpr)
		return ok && sel.Sel.Name == wantType
	}

	internalRoot := filepath.Clean("..")
	fset := token.NewFileSet()
	checked := 0
	err := filepath.WalkDir(internalRoot, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			rel, _ := filepath.Rel(internalRoot, path)
			if rel == filepath.Join("db", "sqlcgen") {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		rel, _ := filepath.Rel(internalRoot, path)
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			// Track every local/parameter identifier typed *sqlcgen.Queries or
			// initialized from sqlcgen.New(...) / .Queries(), regardless of name.
			queryIdents := map[string]bool{}
			if fn.Type != nil && fn.Type.Params != nil {
				for _, field := range fn.Type.Params.List {
					if isSQLCQueriesType(field.Type) {
						for _, ident := range field.Names {
							queryIdents[ident.Name] = true
						}
					}
				}
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				switch stmt := n.(type) {
				case *ast.FuncLit:
					if stmt.Type != nil && stmt.Type.Params != nil {
						for _, field := range stmt.Type.Params.List {
							if isSQLCQueriesType(field.Type) {
								for _, ident := range field.Names {
									queryIdents[ident.Name] = true
								}
							}
						}
					}
				case *ast.AssignStmt:
					if len(stmt.Lhs) == len(stmt.Rhs) {
						for i, rhs := range stmt.Rhs {
							if isSQLCQueriesExpr(rhs, queryIdents) {
								if ident, ok := stmt.Lhs[i].(*ast.Ident); ok {
									queryIdents[ident.Name] = true
								}
							}
						}
					}
				case *ast.ValueSpec:
					if isSQLCQueriesType(stmt.Type) {
						for _, ident := range stmt.Names {
							queryIdents[ident.Name] = true
						}
					}
				}
				return true
			})

			var mutations []string
			hasSync := false
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				switch fun := call.Fun.(type) {
				case *ast.Ident:
					if syncHelpers[fun.Name] {
						hasSync = true
					}
				case *ast.SelectorExpr:
					if paramsType, ok := rawMutations[fun.Sel.Name]; ok {
						if isSQLCQueriesExpr(fun.X, queryIdents) || argHasParamsType(call.Args, paramsType) {
							mutations = append(mutations, fun.Sel.Name)
						}
					}
					if syncHelpers[fun.Sel.Name] {
						hasSync = true
					}
				}
				return true
			})
			if len(mutations) > 0 {
				checked++
				if !hasSync {
					t.Errorf("%s:%s calls %v without routing through SyncContactAddressesTx", rel, fn.Name.Name, mutations)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk internal/: %v", err)
	}
	if checked < 3 {
		t.Fatalf("expected at least 3 contact write primitives checked across internal/, got %d", checked)
	}
}
