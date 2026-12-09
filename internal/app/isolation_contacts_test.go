package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for address books, contacts and groups.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{"GET", contactSearchPath}: {
			target: contactIsolationTarget(false), queryID: "address_book_id", allowed: 200,
		},
		{"PATCH", addressBooksPath + "/{id}"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := contactIsolationTarget(false)(t, f)
			target.payload = map[string]string{"name": "Renamed"}
			return target
		}, allowed: 200},
		{"DELETE", addressBooksPath + "/{id}"}:                    {target: contactIsolationTarget(false), allowed: 204},
		{"GET", addressBooksPath + "/{id}/contacts"}:              {target: contactIsolationTarget(false), allowed: 200},
		{"POST", addressBooksPath + "/{id}/contacts"}:             {target: contactIsolationTarget(false), allowed: 201},
		{"POST", addressBooksPath + "/{id}" + contactMergeSuffix}: {target: mergeContactIsolationTarget, allowed: 200},
		{"GET", contactsPath + "/{id}"}:                           {target: contactIsolationTarget(true), allowed: 200},
		{"GET", contactsPath + "/{id}/vcard"}:                     {target: contactIsolationTarget(true), allowed: 200},
		{"GET", contactsPath + "/{id}/photo"}:                     {target: contactPhotoIsolationTarget, allowed: 200},
		{"PATCH", contactsPath + "/{id}"}:                         {target: contactIsolationTarget(true), allowed: 200},
		{"DELETE", contactsPath + "/{id}"}:                        {target: contactIsolationTarget(true), allowed: 204},
		{"GET", contactsPath + "/{id}/groups"}:                    {target: contactIsolationTarget(true), allowed: 200},
		{"GET", addressBooksPath + "/{id}/groups"}:                {target: contactGroupIsolationTarget(false), allowed: 200},
		{"POST", addressBooksPath + "/{id}/groups"}:               {target: contactGroupIsolationTarget(false), allowed: 201},
		{"GET", contactGroupsPath + "/{id}"}:                      {target: contactGroupIsolationTarget(true), allowed: 200},
		{"PATCH", contactGroupsPath + "/{id}"}:                    {target: contactGroupIsolationTarget(true), allowed: 200},
		{"DELETE", contactGroupsPath + "/{id}"}:                   {target: contactGroupIsolationTarget(true), allowed: 204},

		{"POST", addressBooksPath + "/{id}/contacts/bulk"}: {target: bulkContactIsolationTarget, allowed: 200},
		{"GET", addressBooksPath + "/{id}/export"}:         {target: contactIsolationTarget(false), allowed: 200},
		{"POST", addressBooksPath + "/{id}/dav-exposure"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := contactIsolationTarget(false)(t, f)
			target.payload = map[string]bool{"dav_exposed": false}
			return target
		}, allowed: 200},
		{"GET", contactsPath + "/{id}/export"}:      {target: contactIsolationTarget(true), allowed: 200},
		{"GET", contactGroupsPath + "/{id}/export"}: {target: contactGroupIsolationTarget(true), allowed: 200},

		{"POST", contactsPath + "/import/preview"}: {target: contactImportIsolationTarget, allowed: 200},
		{"POST", contactsPath + "/import"}:         {target: contactImportIsolationTarget, allowed: 202},
		{"POST", contactsPath + "/export"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := contactIsolationTarget(true)(t, f)
			target.payload = map[string][]string{"contact_ids": {target.id}}
			return target
		}, allowed: 200},
		{"GET", contactsPath + "/trash/{id}"}:          {target: contactTrashIsolationTarget, allowed: 200},
		{"POST", contactsPath + "/trash/{id}/restore"}: {target: contactTrashIsolationTarget, allowed: 200},
		{"DELETE", contactsPath + "/trash/{id}"}:       {target: contactTrashIsolationTarget, allowed: 204},
	})
}

func contactTrashIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target := contactIsolationTarget(true)(t, f)
	headers := sameOriginHeaders(f.ti)
	for k, v := range target.headers {
		headers[k] = v
	}
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+target.id, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	return isolationTarget{id: target.id}
}
