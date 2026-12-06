package settings_test

import (
	"bytes"
	"net/http"
	"net/url"
	"path/filepath"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

const (
	driveItemsPath  = "/api/v1/drive/items"
	driveUploadPath = driveItemsPath + "/upload"
	driveTrashPath  = "/api/v1/drive/trash"
	driveRescanPath = "/api/v1/drive/rescan"
	adminUserPath   = apiclient.AdminUserPath
	adminSMTPPath   = "/api/v1/admin/settings/smtp"
	testPassword    = apiclient.DefaultPassword
	driveWaitLimit  = time.Minute
)

type settingsFixture = apiclient.WorkspaceFixture

func newSettingsFixture(t testing.TB, opts ...testutil.Option) settingsFixture {
	t.Helper()
	return apiclient.NewWorkspaceFixture(t, opts...)
}

func eventuallyDrive(t testing.TB, desc string, check func() bool) {
	t.Helper()
	apiclient.Eventually(t, driveWaitLimit, desc, check)
}

func driveGetAfterIndex(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, endpoint string) (*http.Response, []byte) {
	t.Helper()
	var res *http.Response
	var raw []byte
	eventuallyDrive(t, "Drive finished indexing", func() bool {
		res, raw = apiclient.DoJSON(t, ti, http.MethodGet, endpoint, nil, cookie, nil)
		return res.StatusCode != http.StatusServiceUnavailable || !bytes.Contains(raw, []byte(`"code":"drive_indexing"`))
	})
	return res, raw
}

func listDrive(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, query string) drive.Listing {
	t.Helper()
	res, raw := driveGetAfterIndex(t, ti, cookie, driveItemsPath+query)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	decoded := apiclient.Decode[drive.Listing](t, raw)
	if res.Header.Get("Cache-Control") != "private, no-store" || decoded.Items == nil || decoded.Breadcrumbs == nil {
		t.Fatalf("unexpected Drive listing headers/body: %v %s", res.Header, raw)
	}
	return decoded
}

func driveItemNamed(t testing.TB, items []drive.Item, name string) drive.Item {
	t.Helper()
	for _, item := range items {
		if item.Name == name {
			return item
		}
	}
	t.Fatalf("expected %q in %+v", name, items)
	return drive.Item{}
}

func driveCreateFolder(t testing.TB, f settingsFixture, parent, name string) drive.Item {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders", map[string]string{"parent_id": parent, "name": name}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	return apiclient.Decode[drive.Item](t, raw)
}

func createOrdinaryDriveFolders(t testing.TB, f settingsFixture) {
	t.Helper()
	for _, name := range []string{"Files", "Photos", "Music", "Videos"} {
		driveCreateFolder(t, f, "", name)
	}
}

func uploadURL(parent, name, policy string) string {
	return driveUploadPath + "?" + (url.Values{"name": {name}, "parent_id": {parent}, "collision": {policy}}).Encode()
}

func uploadBytes(t testing.TB, ti *testutil.TestInstance, path string, content []byte, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	return apiclient.DoJSON(t, ti, http.MethodPost, path, apiclient.RawBody{ContentType: "application/octet-stream", Bytes: content}, cookie, headers)
}

func trashSelection(ids ...string) map[string][]string {
	return map[string][]string{"item_ids": ids}
}

func trashDriveSelection(t testing.TB, f settingsFixture, ids ...string) {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashSelection(ids...), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")
}

func seedDownloadFile(t testing.TB, f settingsFixture, name, content string) drive.Item {
	t.Helper()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(root, name), []byte(content))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	return driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, name)
}

func attachWorkspaceS3(t testing.TB, ti *testutil.TestInstance, adminCookie *http.Cookie, userID string, s3 *fakes3.Server, bucket, prefix string, readOnly ...bool) drive.WorkspaceStorage {
	t.Helper()
	return apiclient.AttachWorkspaceS3(t, ti, adminCookie, userID, s3, bucket, prefix, readOnly...)
}
