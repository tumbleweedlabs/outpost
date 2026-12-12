package contacts_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type listedBook struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Slug         string `json:"slug"`
	ContactCount int    `json:"contact_count"`
}

func listBooks(t *testing.T, f contactsFixture) map[string]listedBook {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	books := map[string]listedBook{}
	for _, book := range apiclient.Decode[struct{ Items []listedBook }](t, body).Items {
		books[book.ID] = book
	}
	return books
}

func TestAddressBookCountsRenameAndDeleteHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	book := createAddressBookFor(t, f, f.AliceCookie, "Friends")
	other := createAddressBookFor(t, f, f.AliceCookie, "Work")
	var ids []string
	for _, name := range []string{"Ada", "Lin", "Grace"} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+book.ID+"/contacts", map[string]string{"first_name": name}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
		ids = append(ids, apiclient.Decode[struct{ ID string }](t, body).ID)
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+book.ID+"/groups", map[string]string{"name": "Neighbors"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	group := apiclient.Decode[struct{ ID, ETag string }](t, body)
	headers["If-Match"] = group.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/contact-groups/"+group.ID, map[string]any{"add_contact_ids": ids[:2]}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	delete(headers, "If-Match")

	books := listBooks(t, f)
	if books[book.ID].ContactCount != 3 || books[other.ID].ContactCount != 0 {
		t.Fatalf("contact counts = %+v", books)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+book.ID+"/groups", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	groups := apiclient.Decode[struct {
		Items []struct {
			MemberCount int `json:"member_count"`
		}
	}](t, body).Items
	if len(groups) != 1 || groups[0].MemberCount != 2 {
		t.Fatalf("groups = %s", body)
	}

	// Renaming keeps the slug, so the CardDAV URL does not move.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+book.ID, map[string]string{"name": "  Close friends "}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if renamed := apiclient.Decode[listedBook](t, body); renamed.Name != "Close friends" || renamed.Slug != book.Slug || renamed.ContactCount != 3 {
		t.Fatalf("renamed = %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+book.ID, map[string]string{"name": "   "}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, addressBooksPath+"/"+book.ID, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	books = listBooks(t, f)
	// What is left is Work and the Address Book the Workspace started with.
	if _, ok := books[book.ID]; ok || len(books) != 2 {
		t.Fatalf("after delete, books = %+v", books)
	}
	for _, contactID := range ids {
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+contactID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "")
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/contact-groups/"+group.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, contactSearchPath+"?q=Ada", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if hits := apiclient.Decode[struct {
		TotalCount int `json:"total_count"`
	}](t, body); hits.TotalCount != 0 {
		t.Fatalf("search still finds deleted Contacts: %s", body)
	}

	// A book that follows a provider is renamed and removed from Settings.
	ws := f.Alice.WorkspaceID
	const connection = "syc_00000000-0000-7000-8000-0000000000e1"
	const mirror = "abk_00000000-0000-7000-8000-0000000000e1"
	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'caldav', 'ready')`, []any{connection, ws}},
		{`INSERT INTO address_books (id, workspace_id, name, slug, sync_connection_id) VALUES (?, ?, 'Mirror', 'mirror', ?)`, []any{mirror, ws, connection}},
	} {
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), stmt.query, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+mirror, map[string]string{"name": "Mine"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "synced_address_book")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, addressBooksPath+"/"+mirror, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "synced_address_book")
	if got := listBooks(t, f)[mirror]; got.Name != "Mirror" {
		t.Fatalf("mirror changed: %+v", got)
	}
}
