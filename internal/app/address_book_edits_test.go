package app_test

import (
	"net/http"
	"testing"
)

func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{"PATCH", addressBooksPath + "/{id}"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := contactIsolationTarget(false)(t, f)
			target.payload = map[string]string{"name": "Renamed"}
			return target
		}, allowed: 200},
		{"DELETE", addressBooksPath + "/{id}"}: {target: contactIsolationTarget(false), allowed: 204},
	})
}

type listedBook struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Slug         string `json:"slug"`
	ContactCount int    `json:"contact_count"`
}

func listBooks(t *testing.T, f isolationFixture) map[string]listedBook {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, addressBooksPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	books := map[string]listedBook{}
	for _, book := range decodeIsolation[struct{ Items []listedBook }](t, body).Items {
		books[book.ID] = book
	}
	return books
}

func TestAddressBookCountsRenameAndDeleteHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)
	book := createAddressBookFor(t, f, f.aliceCookie, "Friends")
	other := createAddressBookFor(t, f, f.aliceCookie, "Work")
	var ids []string
	for _, name := range []string{"Ada", "Lin", "Grace"} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+book.ID+"/contacts", map[string]string{"first_name": name}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusCreated, "")
		ids = append(ids, decodeIsolation[struct{ ID string }](t, body).ID)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+book.ID+"/groups", map[string]string{"name": "Neighbors"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	group := decodeIsolation[struct{ ID, ETag string }](t, body)
	headers["If-Match"] = group.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/contact-groups/"+group.ID, map[string]any{"add_contact_ids": ids[:2]}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	delete(headers, "If-Match")

	books := listBooks(t, f)
	if books[book.ID].ContactCount != 3 || books[other.ID].ContactCount != 0 {
		t.Fatalf("contact counts = %+v", books)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, addressBooksPath+"/"+book.ID+"/groups", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	groups := decodeIsolation[struct {
		Items []struct {
			MemberCount int `json:"member_count"`
		}
	}](t, body).Items
	if len(groups) != 1 || groups[0].MemberCount != 2 {
		t.Fatalf("groups = %s", body)
	}

	// Renaming keeps the slug, so the CardDAV URL does not move.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, addressBooksPath+"/"+book.ID, map[string]string{"name": "  Close friends "}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if renamed := decodeIsolation[listedBook](t, body); renamed.Name != "Close friends" || renamed.Slug != book.Slug || renamed.ContactCount != 3 {
		t.Fatalf("renamed = %s", body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, addressBooksPath+"/"+book.ID, map[string]string{"name": "   "}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	resp, body = doJSONReq(t, f.ti, http.MethodDelete, addressBooksPath+"/"+book.ID, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	books = listBooks(t, f)
	if _, ok := books[book.ID]; ok || len(books) != 1 {
		t.Fatalf("after delete, books = %+v", books)
	}
	for _, contactID := range ids {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, contactsPath+"/"+contactID, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/contact-groups/"+group.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, contactSearchPath+"?q=Ada", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if hits := decodeIsolation[struct{ TotalCount int `json:"total_count"` }](t, body); hits.TotalCount != 0 {
		t.Fatalf("search still finds deleted Contacts: %s", body)
	}

	// A book that follows a provider is renamed and removed from Settings.
	ws := f.alice.WorkspaceID
	const connection = "syc_00000000-0000-7000-8000-0000000000e1"
	const mirror = "abk_00000000-0000-7000-8000-0000000000e1"
	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'caldav', 'ready')`, []any{connection, ws}},
		{`INSERT INTO address_books (id, workspace_id, name, slug, sync_connection_id) VALUES (?, ?, 'Mirror', 'mirror', ?)`, []any{mirror, ws, connection}},
	} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), stmt.query, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, addressBooksPath+"/"+mirror, map[string]string{"name": "Mine"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "synced_address_book")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, addressBooksPath+"/"+mirror, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "synced_address_book")
	if got := listBooks(t, f)[mirror]; got.Name != "Mirror" {
		t.Fatalf("mirror changed: %+v", got)
	}
}
