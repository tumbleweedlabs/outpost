package app_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	isolationPassword = "a long test password"
	sessionPath       = "/api/v1/me/sessions"
	appPasswordPath   = "/api/v1/me/app-passwords"
	sharesAPIPath     = "/api/v1/shares"
	adminUserPath     = "/api/v1/admin/users"
	adminInvitePath   = "/api/v1/admin/invites"
)

type isolationOperation struct {
	method string
	path   string
}

type isolationTarget struct {
	id              string
	payload         any
	query           url.Values
	headers         map[string]string
	assertUnchanged func(*testing.T)
}

type idIsolationCase struct {
	target    func(*testing.T, isolationFixture) isolationTarget
	adminOnly bool
	queryID   string
	allowed   int
}

func TestOpenAPIWorkspaceIDIsolation(t *testing.T) {
	t.Parallel()
	discovered := authenticatedIDOperations(t)
	attachment := t.TempDir()
	cases := map[isolationOperation]idIsolationCase{
		{http.MethodPost, connectionsPath + "/{id}/refresh"}:    {target: subscriptionIsolationTarget, allowed: 202},
		{http.MethodGet, connectionsPath + "/{id}/disconnect"}:  {target: subscriptionIsolationTarget, allowed: 200},
		{http.MethodPost, connectionsPath + "/{id}/disconnect"}: {target: subscriptionIsolationTarget, allowed: 204},
		{http.MethodPost, connectionsPath + "/{id}/reauthorize"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			target.payload = map[string]string{"username": "alice@provider.test", "password": "replacement"}
			return target
		}, allowed: 202},
		{http.MethodPost, syncCollectionsPath + "/{id}/follow"}:      {target: davCollectionIsolationTarget, allowed: 202},
		{http.MethodGet, syncCollectionsPath + "/{id}/unfollow"}:     {target: davCollectionIsolationTarget, allowed: 200},
		{http.MethodPost, syncCollectionsPath + "/{id}/unfollow"}:    {target: davCollectionIsolationTarget, allowed: 204},
		{http.MethodPost, syncCollectionsPath + "/{id}/allow-empty"}: {target: davCollectionIsolationTarget, allowed: 409},
		{http.MethodPost, connectionsPath + "/{id}/read-only"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			target.payload = map[string]bool{"read_only": true}
			return target
		}, allowed: 204},
		{http.MethodPost, syncCollectionsPath + "/{id}/read-only"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davCollectionIsolationTarget(t, f)
			target.payload = map[string]bool{"read_only": true}
			return target
		}, allowed: 204},
		{http.MethodPost, syncCollectionsPath + "/{id}/dav-exposure"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davCollectionIsolationTarget(t, f)
			target.payload = map[string]bool{"dav_exposed": true}
			return target
		}, allowed: 204},
		{http.MethodGet, connectionsPath + "/{id}/conflicts"}:        {target: davIsolationTarget, allowed: 200},
		{http.MethodGet, "/api/v1/sync/conflicts/{id}"}:              {target: syncConflictIsolationTarget, allowed: 200},
		{http.MethodPost, "/api/v1/sync/conflicts/{id}/keep-remote"}: {target: syncConflictIsolationTarget, allowed: 204},
		{http.MethodPost, "/api/v1/sync/conflicts/{id}/overwrite"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := syncConflictIsolationTarget(t, f)
			target.headers = map[string]string{"If-Match": fmt.Sprintf("%q", target.id+"-1")}
			return target
		}, allowed: 403},
		{http.MethodPost, "/api/v1/sync/conflicts/{id}/duplicate"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := syncConflictIsolationTarget(t, f)
			target.payload = map[string]string{"target_id": createCalendarHTTP(t, f).ID}
			return target
		}, allowed: 201},
		// The fixture conflict is about an event, so its own Workspace is told
		// to use the event endpoint; another Workspace cannot see it at all.
		{http.MethodPost, "/api/v1/sync/conflicts/{id}/duplicate-contact"}: {target: syncConflictIsolationTarget, allowed: 409},
		{http.MethodPost, connectionsPath + "/{id}/conflicts/keep-remote"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			conflict := syncConflictIsolationTarget(t, f)
			var connection string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT connection_id FROM sync_conflicts WHERE id = ?`, conflict.id).Scan(&connection); err != nil {
				t.Fatal(err)
			}
			return isolationTarget{id: connection, payload: map[string]string{"through_id": conflict.id}}
		}, allowed: 200},
		{http.MethodPost, connectionsPath + "/{id}/conflict-policy"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			target.payload = map[string]string{"conflict_policy": "remote_wins"}
			return target
		}, allowed: 204},
		{http.MethodPost, connectionsPath + "/{id}/calendars"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			// Only Google accounts can create calendars, so Alice gets 409.
			target.payload = map[string]string{"name": "Trips"}
			return target
		}, allowed: 409},
		{http.MethodPost, calendarEventsPath + "/{id}/response"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := calendarEventIsolationTarget(t, f)
			// A local event has no invitation to answer, so Alice gets 409.
			target.payload = map[string]string{"status": "accepted"}
			return target
		}, allowed: 409},
		{http.MethodPost, "/api/v1/sync/oauth/authorizations"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			// A password connection cannot switch to OAuth, so Alice gets 409.
			target.payload = map[string]string{"application_id": oauthAppIsolationTarget(t, f).id, "connection_id": target.id}
			return target
		}, allowed: 409},
		{http.MethodPut, "/api/v1/admin/sync/oauth-applications/{id}"}:    {target: oauthAppIsolationTarget, adminOnly: true, allowed: 200},
		{http.MethodDelete, "/api/v1/admin/sync/oauth-applications/{id}"}: {target: oauthAppIsolationTarget, adminOnly: true, allowed: 204},
		{http.MethodPost, calendarImportsPath + "/preview"}:               {target: calendarImportIsolationTarget, allowed: http.StatusOK},
		{http.MethodPost, calendarImportsPath}:                            {target: calendarImportIsolationTarget, allowed: http.StatusAccepted},
		{http.MethodGet, calendarsPath + "/{id}/export"}:                  {target: calendarIsolationTarget, allowed: http.StatusOK},
		{http.MethodGet, calendarEventsPath + "/{id}/export"}:             {target: calendarEventIsolationTarget, allowed: http.StatusOK},
		{http.MethodGet, calendarsPath + "/{id}"}:                         {target: calendarIsolationTarget, allowed: http.StatusOK},
		{http.MethodPatch, calendarsPath + "/{id}"}:                       {target: renameCalendarIsolationTarget, allowed: http.StatusOK},
		{http.MethodPost, calendarEventsPath}:                             {target: calendarEventCreateIsolationTarget, allowed: http.StatusCreated},
		{http.MethodGet, calendarEventsPath + "/{id}"}:                    {target: calendarEventIsolationTarget, allowed: http.StatusOK},
		{http.MethodPatch, calendarEventsPath + "/{id}"}:                  {target: editCalendarEventIsolationTarget, allowed: http.StatusOK},
		{http.MethodPost, calendarEventsPath + "/{id}/duplicate"}:         {target: duplicateCalendarEventIsolationTarget, allowed: http.StatusCreated},
		{http.MethodDelete, calendarEventsPath + "/{id}"}:                 {target: calendarEventIsolationTarget, allowed: http.StatusNoContent},
		{http.MethodGet, calendarSearchPath}:                              {target: calendarIsolationTarget, queryID: "calendar_id", allowed: http.StatusOK},
		{http.MethodGet, calendarEventsPath + "/{id}/occurrence"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cal := createCalendarHTTP(t, f)
				event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": searchSeries}, "")
				return isolationTarget{id: event.ID, query: url.Values{
					"date": {"2027-03-20"}, "recurrence_id": {"2027-03-10T23:30:00Z"},
				}}
			}, allowed: http.StatusOK,
		},

		{"GET", contactSearchPath}: {
			target: contactIsolationTarget(false), queryID: "address_book_id", allowed: 200,
		},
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

		{http.MethodGet, "/api/v1/jobs/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				job, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
					WorkspaceID: f.alice.WorkspaceID,
					Kind:        "test.isolation",
					RunAt:       f.ti.Clock.Now().Add(time.Hour),
				})
				if err != nil {
					t.Fatal(err)
				}
				return isolationTarget{id: job.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, "/api/v1/drive/jobs/{id}/retry"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				job, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
					WorkspaceID: f.alice.WorkspaceID, Kind: "drive.s3_mutation",
					RunAt: f.ti.Clock.Now().Add(time.Hour),
				})
				if err != nil {
					t.Fatal(err)
				}
				return isolationTarget{id: job.ID}
			},
			allowed: http.StatusConflict, // The fixture Workspace is currently local.
		},
		{http.MethodGet, driveItemsPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{id: folder.ID}
			},
			queryID: "parent_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveSearchPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{id: folder.ID, query: url.Values{"q": {"Files"}}}
			},
			queryID: "folder_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{id: folder.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPut, driveItemsPath + "/{id}/layout"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{id: folder.ID, payload: map[string]string{"layout": "grid"}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodGet, driveItemsPath + "/{id}/download"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodHead, driveItemsPath + "/{id}/download"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}/metadata"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}/thumbnail"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: seedPreviewBytes(t, f, "isolation.png", makeTestPNG(t, 20, 10)).ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}/preview"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				data := append(makeTestPNG(t, 24, 12), make([]byte, 10_000_001)...)
				return isolationTarget{id: seedPreviewBytes(t, f, "isolation-large.png", data).ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}/content"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodHead, driveItemsPath + "/{id}/content"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, "/api/v1/drive/downloads"}: {
			target:  driveDownloadIsolationTarget,
			queryID: "item_id",
			allowed: http.StatusOK,
		},
		{http.MethodPatch, driveItemsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveCreateFolder(t, f, "", "Private folder", nil)
				return isolationTarget{
					id: folder.ID, payload: map[string]string{"name": "Renamed folder"},
					assertUnchanged: func(t *testing.T) {
						current := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, folder.Name)
						if current.ID != folder.ID {
							t.Fatalf("denied request changed Drive item identity: %+v", current)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, driveItemsPath + "/transfer"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Transfer selection.txt", "private")
				folder := driveCreateFolder(t, f, "", "Transfer destination", nil)
				return isolationTarget{id: file.ID, payload: map[string]any{
					"item_ids": []string{file.ID}, "destination_id": folder.ID, "operation": "move",
				}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPut, driveItemsPath + "/stars"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Star selection.txt", "private")
				return isolationTarget{id: file.ID, payload: map[string]any{"item_ids": []string{file.ID}, "starred": true}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, driveTrashPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Trash selection.txt", "private")
				return isolationTarget{id: file.ID, payload: trashSelection(file.ID)}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, driveTrashPath + "/impact"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Trash impact.txt", "private")
				return isolationTarget{id: file.ID, payload: trashSelection(file.ID)}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, sharesAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Share create.txt", "private")
				return isolationTarget{id: file.ID, payload: map[string]string{"item_id": file.ID, "label": "Private share"}}
			},
			allowed: http.StatusCreated,
		},
		{http.MethodGet, sharesAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Share list.txt", "private")
				return isolationTarget{id: file.ID}
			},
			queryID: "item_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, sharesAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				link := createShareLinkForTest(t, f, seedDownloadFile(t, f, "Share get.txt", "private").ID, "Get share")
				return isolationTarget{id: link.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, sharesAPIPath + "/{id}/password/reveal"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Share password.txt", "private")
				res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{
					"item_id": file.ID, "password": "an owner-only password",
				}, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, res, raw, http.StatusCreated, "")
				return isolationTarget{id: decodeIsolation[shares.ShareLink](t, raw).ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, sharesAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				link := createShareLinkForTest(t, f, seedDownloadFile(t, f, "Share patch.txt", "private").ID, "Before edit")
				return isolationTarget{
					id:      link.ID,
					payload: map[string]string{"label": "After edit", "password": "an owner-only password"},
					assertUnchanged: func(t *testing.T) {
						got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID)
						if got.Label != "Before edit" || got.PasswordProtected {
							t.Fatalf("denied PATCH modified Alice's Share Link: %+v", got)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, sharesAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				link := createShareLinkForTest(t, f, seedDownloadFile(t, f, "Share revoke.txt", "private").ID, "Before revoke")
				return isolationTarget{
					id: link.ID,
					assertUnchanged: func(t *testing.T) {
						got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID)
						if got.Status != shares.StatusActive {
							t.Fatalf("denied DELETE revoked Alice's Share Link: %+v", got)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, driveTrashPath + "/{id}/restore"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Restore selection.txt", "private")
				trashDriveSelection(t, f, file.ID)
				return isolationTarget{id: file.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, driveTrashPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Purge selection.txt", "private")
				trashDriveSelection(t, f, file.ID)
				return isolationTarget{id: file.ID}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, driveUploadPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{
					id: folder.ID, query: url.Values{"name": {"private-upload.txt"}},
					payload: rawRequestBody{contentType: "application/octet-stream", bytes: []byte("private bytes")},
					assertUnchanged: func(t *testing.T) {
						if items := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items; len(items) != 0 {
							t.Fatalf("denied uploads changed the private folder: %+v", items)
						}
					},
				}
			},
			queryID: "parent_id",
			allowed: http.StatusCreated,
		},
		{http.MethodHead, tusUploadsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				id := createTUSUploadID(t, f, f.aliceCookie, "", "head-iso.bin", 16, "", "")
				return isolationTarget{
					id:      id,
					headers: map[string]string{"Tus-Resumable": "1.0.0"},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, tusUploadsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				id := createTUSUploadID(t, f, f.aliceCookie, "", "patch-iso.bin", 16, "", "")
				return isolationTarget{
					id:      id,
					payload: rawRequestBody{contentType: "application/offset+octet-stream", bytes: []byte("part")},
					headers: map[string]string{"Tus-Resumable": "1.0.0", "Upload-Offset": "0"},
					assertUnchanged: func(t *testing.T) {
						resp, _ := doJSONReq(t, f.ti, http.MethodHead, tusUploadsPath+"/"+id, nil, f.aliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
						if resp.StatusCode != http.StatusOK || resp.Header.Get("Upload-Offset") != "0" {
							t.Fatalf("denied PATCH modified upload offset: status=%d offset=%q", resp.StatusCode, resp.Header.Get("Upload-Offset"))
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodDelete, tusUploadsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				id := createTUSUploadID(t, f, f.aliceCookie, "", "delete-iso.bin", 16, "", "")
				return isolationTarget{
					id:      id,
					headers: map[string]string{"Tus-Resumable": "1.0.0"},
					assertUnchanged: func(t *testing.T) {
						resp, _ := doJSONReq(t, f.ti, http.MethodHead, tusUploadsPath+"/"+id, nil, f.aliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
						if resp.StatusCode != http.StatusOK {
							t.Fatalf("denied DELETE removed Alice's upload: status=%d", resp.StatusCode)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodGet, notesSearchPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
				return isolationTarget{id: folder.ID, query: url.Values{"q": {"example"}}}
			},
			queryID: "folder_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				notes := defaultNoteFolder(t, f.ti, f.aliceCookie)
				return isolationTarget{id: notes.ID}
			},
			queryID: "parent_id",
			allowed: http.StatusOK,
		},
		{http.MethodPut, notesBasePath + "/{id}/pin"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Pin.md"}, nil)
				return isolationTarget{id: note.ID, payload: map[string]bool{"pinned": true}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodGet, notesBasePath + "/{id}/metadata"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Metadata.md", "content": "# Private heading"}, nil)
				return isolationTarget{id: note.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}/related"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Links.md", "content": "[[Private target]]"}, nil)
				return isolationTarget{id: note.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}/wikilink"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Resolve.md"}, nil)
				return isolationTarget{id: note.ID, query: url.Values{"target": {"#Private"}}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}/wikilink-suggestions"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Suggest.md"}, nil)
				return isolationTarget{id: note.ID, query: url.Values{"q": {"Isolation"}}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, notesBasePath + "/{id}/wikilink"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Create From Link.md"}, nil)
				return isolationTarget{id: note.ID, payload: map[string]string{"target": "Isolation Created"}}
			},
			allowed: http.StatusCreated,
		},
		{http.MethodGet, notesBasePath + "/{id}/attachment"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Attachment.md"}, nil)
				file := successfulUpload(t, f, "", "attachment.txt", []byte("private"), nil)
				return isolationTarget{id: note.ID, query: url.Values{"item_id": {file.ID}}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, "/api/v1/me/preferences"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveCreateFolder(t, f, "", "Attachment destination", nil)
				return isolationTarget{id: folder.ID, payload: map[string]any{
					"notes_attachment_destination": map[string]string{"location": "custom", "folder_id": folder.ID},
				}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Read.md", "content": "# Secret\n"}, nil)
				return isolationTarget{id: note.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, notesBasePath + "/{id}/template"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
				templates := driveCreateFolder(t, f, folder.ID, "Isolation Templates", nil)
				template := createNoteHTTP(t, f, map[string]any{"parent_id": templates.ID, "name": "Template.md", "content": "# {{title}}"}, nil)
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Target.md"}, nil)
				patchNoteTemplatePreferences(t, f, map[string]string{"notes_templates_folder_id": templates.ID})
				return isolationTarget{id: note.ID, payload: map[string]string{"template_id": template.ID}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPut, notesBasePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Write.md", "content": "original\n"}, nil)
				return isolationTarget{
					id:      note.ID,
					payload: map[string]string{"content": "updated\n"},
					headers: map[string]string{"If-Match": note.ETag},
					assertUnchanged: func(t *testing.T) {
						got := getNoteHTTP(t, f.ti, f.aliceCookie, note.ID)
						if got.Content != "original\n" {
							t.Fatalf("denied note save mutated bytes: %q", got.Content)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, notesBasePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Rename.md", "content": "untouched\n"}, nil)
				return isolationTarget{
					id:      note.ID,
					payload: map[string]string{"name": "Isolation Renamed.md"},
					headers: map[string]string{"If-Match": note.ETag},
					assertUnchanged: func(t *testing.T) {
						got := getNoteHTTP(t, f.ti, f.aliceCookie, note.ID)
						if got.Name != "Isolation Rename.md" || got.Content != "untouched\n" {
							t.Fatalf("denied note rename mutated note: %+v", got)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, sessionPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cookie, id := f.loginAlice(t)
				return isolationTarget{id: id, assertUnchanged: func(t *testing.T) {
					resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
					assertAccountStatus(t, resp, body, http.StatusOK, "")
				}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPatch, appPasswordPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				credential, _ := f.createAppPassword(t, f.aliceCookie, "before rename", "")
				return isolationTarget{
					id: credential.ID, payload: map[string]string{"label": "after rename"},
					assertUnchanged: func(t *testing.T) { f.assertAppPasswordUnchanged(t, credential.AppPassword) },
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, appPasswordPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				credential, _ := f.createAppPassword(t, f.aliceCookie, "before revoke", "")
				return isolationTarget{
					id:              credential.ID,
					assertUnchanged: func(t *testing.T) { f.assertAppPasswordUnchanged(t, credential.AppPassword) },
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodDelete, adminInvitePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				res, body := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath,
					map[string]string{"email": "invite@example.test"}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, res, body, http.StatusCreated, "")
				return isolationTarget{id: decodeIsolation[auth.Invite](t, body).ID}
			},
			adminOnly: true,
			allowed:   http.StatusNoContent,
		},
		{http.MethodPatch, adminUserPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID, payload: map[string]string{"status": "active"}}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodGet, adminUserPath + "/{id}/storage"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodPut, adminUserPath + "/{id}/storage"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				user := f.createUser(t, "storage-case")
				return isolationTarget{id: user.ID, payload: map[string]string{"local_root": attachment}}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodGet, adminUserPath + "/{id}/storage/usage"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodPatch, adminUserPath + "/{id}/storage/usage"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID, payload: map[string]int64{"threshold_bytes": 20}}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodDelete, adminUserPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.createUser(t, "spare").ID}
			},
			adminOnly: true,
			allowed:   http.StatusNoContent,
		},
		{http.MethodPost, adminUserPath + "/{id}/reset-links"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID, payload: map[string]string{"kind": "password"}}
			},
			adminOnly: true,
			allowed:   http.StatusCreated,
		},
		{http.MethodPost, adminUserPath + "/{id}/share-links/revoke"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID}
			},
			adminOnly: true,
			allowed:   http.StatusNoContent,
		},
	}

	for operation := range discovered {
		if _, ok := cases[operation]; !ok {
			t.Errorf("%s %s needs a cross-Workspace isolation case", operation.method, operation.path)
		}
	}
	for operation := range cases {
		if !discovered[operation] {
			t.Errorf("stale isolation case for %s %s", operation.method, operation.path)
		}
	}
	if t.Failed() {
		t.FailNow()
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(outbound.Network{
		LookupIP: func(context.Context, string, string) ([]netip.Addr, error) { return nil, nil },
	}))
	createOrdinaryDriveFolders(t, f)
	for operation, test := range cases {
		t.Run(operation.method+" "+operation.path, func(t *testing.T) {
			target := test.target(t, f)
			if target.id == "" {
				t.Fatal("expected an existing resource ID")
			}
			path := strings.ReplaceAll(operation.path, "{id}", target.id)
			query := target.query
			if query == nil {
				query = make(url.Values)
			}
			if test.queryID != "" {
				query.Set(test.queryID, target.id)
			}
			if len(query) != 0 {
				path += "?" + query.Encode()
			}
			reqHeaders := sameOriginHeaders(f.ti)
			for key, value := range target.headers {
				reqHeaders[key] = value
			}
			check := func(cookie *http.Cookie, status int, code string) {
				t.Helper()
				resp, body := doJSONReq(t, f.ti, operation.method, path, target.payload, cookie, reqHeaders)
				if operation.method == http.MethodHead {
					if len(body) != 0 {
						t.Fatalf("HEAD returned a body: %q", body)
					}
					code = ""
				}
				assertAccountStatus(t, resp, body, status, code)
			}
			check(nil, http.StatusUnauthorized, "unauthenticated")
			if test.adminOnly {
				check(f.bobCookie, http.StatusForbidden, "admin_required")
				check(f.adminCookie, test.allowed, "")
				return
			}
			check(f.bobCookie, http.StatusNotFound, "not_found")
			check(f.adminCookie, http.StatusNotFound, "not_found")
			if target.assertUnchanged != nil {
				target.assertUnchanged(t)
			}
			check(f.aliceCookie, test.allowed, "")
		})
	}
}

func subscriptionIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	job := submitSubscription(t, f, "https://fixture.example.test/feed", "")
	doneFeedJob(t, f, job, "failed")
	for _, connection := range listConnections(t, f, f.aliceCookie) {
		if connection.JobID == job {
			return isolationTarget{id: connection.ID, payload: map[string]int{"expected_events": 0}}
		}
	}
	t.Fatal("subscription not listed")
	return isolationTarget{}
}

// davIsolationTarget connects Alice to a CalDAV account. Its first sync fails
// because the fixture network resolves nothing, which leaves the rows intact.
func davIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/caldav", map[string]any{
		"provider": "generic", "server_url": "https://dav.example.test/", "username": "alice@provider.test", "password": "secret",
		"calendars": []map[string]string{{"href": "https://dav.example.test/calendars/home/", "name": "Home"}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	job := jobOf(t, resp, body)
	awaitSyncJob(t, f, job, "failed")
	for _, connection := range listConnections(t, f, f.aliceCookie) {
		if connection.JobID == job {
			return isolationTarget{id: connection.ID, payload: map[string]int{"expected_events": 0}}
		}
	}
	t.Fatal("CalDAV connection not listed")
	return isolationTarget{}
}

func davCollectionIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	connection := davIsolationTarget(t, f)
	for _, candidate := range listConnections(t, f, f.aliceCookie) {
		if candidate.ID == connection.id && len(candidate.Collections) == 1 {
			return isolationTarget{id: candidate.Collections[0].ID, payload: map[string]int{"expected_events": 0}}
		}
	}
	t.Fatal("CalDAV collection not listed")
	return isolationTarget{}
}

func oauthAppIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	app := map[string]any{
		"provider": "fastmail", "name": "Fastmail", "authorization_url": "https://login.example.test/authorize",
		"token_url": "https://login.example.test/token", "client_id": "outpost", "scopes": "caldav",
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/sync/oauth-applications", app, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 201, "")
	created := decodeIsolation[httpapi.SyncOAuthApplication](t, body)
	return isolationTarget{id: created.ID, payload: app, headers: map[string]string{"If-Match": created.ETag}}
}

func authenticatedIDOperations(t *testing.T) map[isolationOperation]bool {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "go", "run", "../../cmd/outpost", "openapi", "dump")
	raw, err := cmd.Output()
	if err != nil {
		t.Fatalf("outpost openapi dump: %v", err)
	}
	type securityRequirements []map[string][]string
	type operation struct {
		Security    securityRequirements `json:"security"`
		RequestBody struct {
			Content map[string]struct {
				Schema struct {
					Ref string `json:"$ref"`
				} `json:"schema"`
			} `json:"content"`
		} `json:"requestBody"`
		Parameters []struct {
			Name string `json:"name"`
			In   string `json:"in"`
		} `json:"parameters"`
	}
	var spec struct {
		Security   securityRequirements                  `json:"security"`
		Paths      map[string]map[string]json.RawMessage `json:"paths"`
		Components struct {
			Schemas map[string]struct {
				Properties map[string]json.RawMessage `json:"properties"`
			} `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("decode OpenAPI contract: %v", err)
	}

	methods := []string{"get", "put", "post", "delete", "options", "head", "patch", "trace"}
	result := make(map[isolationOperation]bool)
	for path, item := range spec.Paths {
		for _, method := range methods {
			data, ok := item[method]
			if !ok {
				continue
			}
			op := decodeIsolation[operation](t, data)
			hasResourceID := strings.Contains(path, "{id}")
			for _, param := range op.Parameters {
				if param.In == "query" && (param.Name == "parent_id" || param.Name == "item_id" || param.Name == "folder_id" || param.Name == "calendar_id" || param.Name == "address_book_id") {
					hasResourceID = true
				}
			}
			bodyRef := strings.TrimPrefix(op.RequestBody.Content["application/json"].Schema.Ref, "#/components/schemas/")
			bodyProps := spec.Components.Schemas[bodyRef].Properties
			for _, key := range []string{"item_ids", "calendar_id", "item_id", "address_book_id", "contact_ids", "connection_id"} {
				if _, ok := bodyProps[key]; ok {
					hasResourceID = true
				}
			}
			for _, property := range bodyProps {
				var nested struct {
					Ref string `json:"$ref"`
				}
				if json.Unmarshal(property, &nested) == nil && nested.Ref != "" {
					nestedProps := spec.Components.Schemas[strings.TrimPrefix(nested.Ref, "#/components/schemas/")].Properties
					if _, ok := nestedProps["folder_id"]; ok {
						hasResourceID = true
					}
				}
			}
			if !hasResourceID {
				continue
			}
			security := op.Security
			if security == nil {
				security = spec.Security
			}
			if security == nil {
				t.Errorf("%s %s needs an explicit OpenAPI security declaration", strings.ToUpper(method), path)
			}
			for _, scheme := range security {
				if len(scheme) > 0 {
					result[isolationOperation{strings.ToUpper(method), path}] = true
					break
				}
			}
		}
	}
	return result
}

func TestWorkspaceSessionAndAppPasswordLists(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceSession, aliceSessionID := f.loginAlice(t)
	aliceDAV, _ := f.createAppPassword(t, f.aliceCookie, "Alice DAV", "")
	bobDAV, _ := f.createAppPassword(t, f.bobCookie, "Bob DAV", "")
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie, f.aliceCookie} {
		isAlice := cookie == f.aliceCookie
		resp, body := doJSONReq(t, f.ti, http.MethodGet, sessionPath, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		if bytes.Contains(body, []byte(aliceSessionID)) != isAlice {
			t.Fatal("session listing did not respect Workspace ownership")
		}
		resp, body = doJSONReq(t, f.ti, http.MethodGet, appPasswordPath, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		if bytes.Contains(body, []byte(aliceDAV.ID)) != isAlice ||
			bytes.Contains(body, []byte(bobDAV.ID)) != (cookie == f.bobCookie) ||
			bytes.Contains(body, []byte(aliceDAV.Password)) || bytes.Contains(body, []byte(bobDAV.Password)) {
			t.Fatal("App Password listing leaked another User's ID or a credential")
		}
	}

	// The Admin can read Instance account metadata without seeing private records.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminUserPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !bytes.Contains(body, []byte(f.alice.ID)) || bytes.Contains(body, []byte(aliceSessionID)) ||
		bytes.Contains(body, []byte(aliceDAV.ID)) || bytes.Contains(body, []byte(aliceDAV.Password)) {
		t.Fatal("Admin User list did not preserve the private Workspace boundary")
	}

	if _, err := f.ti.Auth.VerifyDAVPassword(t.Context(), "alice", aliceDAV.Password); err != nil {
		t.Fatal("test fixture did not issue a valid DAV credential")
	}
	for _, headers := range []map[string]string{
		{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte("alice:"+aliceDAV.Password))},
		bearer(aliceDAV.Password),
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, headers)
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, aliceSession, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

func TestWorkspaceIdempotencyKeys(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const key = "607efcac-043b-4d27-afae-f3d14ed53fd2"
	alice, aliceResponse := f.createAppPassword(t, f.aliceCookie, "Alice calendar", key)
	bob, bobResponse := f.createAppPassword(t, f.bobCookie, "Bob calendar", key)
	admin, adminResponse := f.createAppPassword(t, f.adminCookie, "Alice calendar", key)
	if alice.ID == bob.ID || alice.ID == admin.ID || bob.ID == admin.ID ||
		alice.Password == bob.Password || alice.Password == admin.Password || bob.Password == admin.Password {
		t.Fatal("idempotency key returned a credential from a different Workspace")
	}
	for _, original := range []struct {
		cookie   *http.Cookie
		label    string
		response []byte
	}{
		{f.aliceCookie, "Alice calendar", aliceResponse},
		{f.bobCookie, "Bob calendar", bobResponse},
		{f.adminCookie, "Alice calendar", adminResponse},
	} {
		_, replay := f.createAppPassword(t, original.cookie, original.label, key)
		if !bytes.Equal(original.response, replay) {
			t.Fatal("idempotent replay did not return this Workspace's original response")
		}
	}
}

func TestWorkspaceDeltaAndEventStreams(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("Bob OAuth exchange returned %d", status)
	}

	const preferences = "/api/v1/me/preferences"
	changeTheme := func(cookie *http.Cookie, mode string) string {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, preferences,
			map[string]string{"mode": mode}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		etag := resp.Header.Get("ETag")
		if etag == "" {
			t.Fatal("preference mutation did not return an ETag")
		}
		return etag
	}
	// Give each stream history to replay, then deliver interleaved live changes.
	aliceBase := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	bobBase := latestWorkspaceChange(t, f.ti, f.bob.WorkspaceID)
	adminBase := latestWorkspaceChange(t, f.ti, f.admin.WorkspaceID)
	aliceFirst := changeTheme(f.aliceCookie, "dark")
	bobFirst := changeTheme(f.bobCookie, "light")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	aliceEvents := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, aliceBase)
	bobEvents := openWorkspaceStream(t, ctx, f.ti, nil, bearer(tokens.Access), bobBase)
	adminEvents := openWorkspaceStream(t, ctx, f.ti, f.adminCookie, nil, adminBase)

	aliceSecond := changeTheme(f.aliceCookie, "light")
	bobSecond := changeTheme(f.bobCookie, "dark")
	adminFirst := changeTheme(f.adminCookie, "dark")
	for _, check := range []struct {
		events *bufio.Scanner
		userID string
		cookie *http.Cookie
		oauth  map[string]string
		base   int64
		want   []string
	}{
		{aliceEvents, f.alice.ID, f.aliceCookie, nil, aliceBase, []string{aliceFirst, aliceSecond}},
		{bobEvents, f.bob.ID, f.bobCookie, bearer(tokens.Access), bobBase, []string{bobFirst, bobSecond}},
		{adminEvents, f.admin.ID, f.adminCookie, nil, adminBase, []string{adminFirst}},
	} {
		// A final owner event follows all earlier writes, so a leaked frame
		// already queued on this stream cannot hide after the last assertion.
		check.want = append(check.want, changeTheme(check.cookie, "system"))
		for _, expected := range check.want {
			change := readWorkspaceEvent(t, check.events)
			if change.ResourceID != check.userID || change.ETag == nil || *change.ETag != expected {
				t.Fatalf("SSE delivered an unexpected Workspace change: %+v", change)
			}
		}
		cookie := check.cookie
		if check.oauth != nil {
			cookie = nil
		}
		resp, body := doJSONReq(t, f.ti, http.MethodGet, fmt.Sprintf("/api/v1/sync/changes?since=%d", check.base),
			nil, cookie, check.oauth)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		delta := decodeIsolation[httpapi.SyncChangesResponseBody](t, body)
		if len(delta.Items) != len(check.want) {
			t.Fatalf("delta length %d, want %d", len(delta.Items), len(check.want))
		}
		for i, change := range delta.Items {
			if change.ResourceID != check.userID || change.ETag == nil || *change.ETag != check.want[i] {
				t.Fatalf("delta delivered the wrong Workspace change at index %d", i)
			}
		}
	}
}

func openWorkspaceStream(t *testing.T, ctx context.Context, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string, after int64) *bufio.Scanner {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	req.Header.Set("Last-Event-ID", fmt.Sprint(after))
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("open Workspace stream returned %d", resp.StatusCode)
	}
	return bufio.NewScanner(resp.Body)
}

func readWorkspaceEvent(t *testing.T, stream *bufio.Scanner) httpapi.SyncChangeItem {
	t.Helper()
	var event string
	for stream.Scan() {
		if name, ok := strings.CutPrefix(stream.Text(), "event: "); ok {
			event = name
			switch event {
			case "item.changed", "sync.status", "job.updated":
			default:
				t.Fatalf("unexpected event %q", event)
			}
		}
		if data, ok := strings.CutPrefix(stream.Text(), "data: "); ok && event == "item.changed" {
			return decodeIsolation[httpapi.SyncChangeItem](t, []byte(data))
		}
	}
	t.Fatalf("expected a Workspace change frame: %v", stream.Err())
	return httpapi.SyncChangeItem{}
}

type isolationFixture struct {
	ti          *testutil.TestInstance
	admin       httpapi.UserProfileResponse
	alice       auth.User
	bob         auth.User
	aliceCookie *http.Cookie
	bobCookie   *http.Cookie
	adminCookie *http.Cookie
}

func newIsolationFixture(t *testing.T, opts ...testutil.Option) isolationFixture {
	t.Helper()
	f := isolationFixture{ti: testutil.NewTestInstance(t, opts...)}
	f.admin, f.adminCookie = setupAdminHTTP(t, f.ti, "admin@example.test", "admin", isolationPassword)
	f.alice = f.createUser(t, "alice")
	f.bob = f.createUser(t, "bob")
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	f.bobCookie = loginAccount(t, f.ti, "bob", isolationPassword)
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	stepUpAccount(t, f.ti, f.bobCookie, isolationPassword)
	return f
}

func (f isolationFixture) createUser(t *testing.T, username string) auth.User {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminUserPath,
		map[string]string{"email": username + "@example.test", "username": username, "password": isolationPassword},
		f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[auth.User](t, body)
}

func (f isolationFixture) loginAlice(t *testing.T) (*http.Cookie, string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/login",
		map[string]string{"identifier": "alice", "password": isolationPassword}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	result := decodeIsolation[struct {
		Session httpapi.SessionResponse `json:"session"`
	}](t, body)
	cookie := findCookie(resp, auth.SessionCookieName)
	if cookie == nil || result.Session.ID == "" {
		t.Fatal("login did not issue a test session")
	}
	return cookie, result.Session.ID
}

func (f isolationFixture) createAppPassword(t *testing.T, cookie *http.Cookie, label, key string) (auth.CreatedAppPassword, []byte) {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	if key != "" {
		headers["Idempotency-Key"] = key
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, appPasswordPath,
		map[string]string{"label": label}, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	result := decodeIsolation[auth.CreatedAppPassword](t, body)
	if result.ID == "" || result.Password == "" {
		t.Fatal("creation did not issue a test App Password")
	}
	return result, body
}

func (f isolationFixture) assertAppPasswordUnchanged(t *testing.T, credential auth.AppPassword) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, appPasswordPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	result := decodeIsolation[struct {
		Items []auth.AppPassword `json:"items"`
	}](t, body)
	for _, item := range result.Items {
		if item.ID == credential.ID && item.Label == credential.Label {
			return
		}
	}
	t.Fatal("a denied request modified or removed the owner's App Password")
}

func decodeIsolation[T any](t *testing.T, body []byte) T {
	t.Helper()
	var value T
	if err := json.Unmarshal(body, &value); err != nil {
		t.Fatalf("decode %T: %v", value, err)
	}
	return value
}

func calendarImportIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	cal := createCalendarHTTP(t, f)
	return isolationTarget{id: cal.ID, payload: map[string]string{"calendar_id": cal.ID, "icalendar": gardenEvent}}
}
