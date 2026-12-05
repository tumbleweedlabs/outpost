package app_test

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"math/rand/v2"
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func init() {
	// The Admin user list and the Admin's view of one User never carry that
	// User's profile photo, its tag or a URL to it.
	registerAdminContentCheck("user_photo", func(t *testing.T, f adminContentFixture) []byte {
		photo := profilePhotoPNG(t, 48, 48, color.NRGBA{G: 180, A: 255})
		tag := uploadProfilePhoto(t, f.ti, f.aliceCookie, "image/png", photo)

		list := f.getAdmin(t, adminUserPath)
		search := f.getAdmin(t, adminUserPath+"?search=alice")
		// There is no Admin route that reads one User: the answer to an
		// update that changes nothing is the Admin's view of that User.
		resp, detail := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID,
			map[string]string{"status": "active"}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, detail, http.StatusOK, "")
		for _, body := range [][]byte{list, search, detail} {
			if !bytes.Contains(body, []byte(f.alice.ID)) {
				t.Fatalf("Admin response does not describe Alice: %s", body)
			}
		}

		out := bytes.Join([][]byte{list, search, detail}, []byte("\n"))
		for name, leak := range map[string][]byte{
			"a photo field or URL":    []byte("photo"),
			"the photo tag":           []byte(tag),
			"the photo bytes":         photo,
			"the photo as base64":     []byte(base64.StdEncoding.EncodeToString(photo)),
			"the photo as URL base64": []byte(base64.URLEncoding.EncodeToString(photo)),
		} {
			if bytes.Contains(out, leak) {
				t.Errorf("Admin user responses carry %s: %s", name, out)
			}
		}
		return out
	})
}

const (
	mePath      = "/api/v1/me"
	myPhotoPath = "/api/v1/me/photo"
)

// profilePhotoImage is a width by height picture in one shade, so two shades
// give two different photos.
func profilePhotoImage(width, height int, shade color.NRGBA) image.Image {
	img := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			img.SetNRGBA(x, y, shade)
		}
	}
	return img
}

func profilePhotoPNG(t *testing.T, width, height int, shade color.NRGBA) []byte {
	t.Helper()
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, profilePhotoImage(width, height, shade)); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func profilePhotoJPEG(t *testing.T, width, height int, shade color.NRGBA) []byte {
	t.Helper()
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, profilePhotoImage(width, height, shade), nil); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

// profilePhotoTag is the photo part of a User's own profile.
type profilePhotoTag struct {
	PhotoETag string `json:"photo_etag"`
}

func putProfilePhoto(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, contentType string, data []byte) (*http.Response, []byte) {
	t.Helper()
	return doJSONReq(t, ti, http.MethodPut, myPhotoPath, rawRequestBody{contentType: contentType, bytes: data}, cookie, sameOriginHeaders(ti))
}

// uploadProfilePhoto stores a photo and returns the tag the profile now carries.
func uploadProfilePhoto(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, contentType string, data []byte) string {
	t.Helper()
	resp, body := putProfilePhoto(t, ti, cookie, contentType, data)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tag := decodeIsolation[profilePhotoTag](t, body).PhotoETag
	if tag == "" {
		t.Fatalf("PUT %s answered without a photo_etag: %s", myPhotoPath, body)
	}
	return tag
}

// myPhotoETag reads the photo tag from the User's own profile; it is empty
// when no photo is set.
func myPhotoETag(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) string {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, mePath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !strings.Contains(string(body), `"photo_etag"`) {
		return ""
	}
	return decodeIsolation[profilePhotoTag](t, body).PhotoETag
}

// assertProfilePhoto reads the User's own photo and checks its bytes, type,
// validator and private caching headers.
func assertProfilePhoto(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, contentType, tag string, want []byte) {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, myPhotoPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !bytes.Equal(body, want) {
		t.Fatalf("GET %s returned %d bytes that are not the uploaded photo", myPhotoPath, len(body))
	}
	for header, value := range map[string]string{
		"Content-Type":            contentType,
		"ETag":                    `"` + tag + `"`,
		"Cache-Control":           "private, no-cache",
		"X-Content-Type-Options":  "nosniff",
		"Content-Disposition":     "inline",
		"Content-Security-Policy": "default-src 'none'; sandbox",
	} {
		if got := resp.Header.Get(header); got != value {
			t.Errorf("GET %s: %s = %q, want %q", myPhotoPath, header, got, value)
		}
	}
}

func TestProfilePhotoUploadAndRead(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, cookie := setupAdminHTTP(t, ti, "jane@example.test", "jane", isolationPassword)

	if tag := myPhotoETag(t, ti, cookie); tag != "" {
		t.Fatalf("a new User's profile carries photo_etag %q before any upload", tag)
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, myPhotoPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	photo := profilePhotoPNG(t, 64, 64, color.NRGBA{R: 200, A: 255})
	tag := uploadProfilePhoto(t, ti, cookie, "image/png", photo)
	assertProfilePhoto(t, ti, cookie, "image/png", tag, photo)
	if got := myPhotoETag(t, ti, cookie); got != tag {
		t.Fatalf("GET %s photo_etag = %q, want the uploaded photo's %q", mePath, got, tag)
	}
}

func TestProfilePhotoReplaceAndDelete(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, cookie := setupAdminHTTP(t, ti, "jane@example.test", "jane", isolationPassword)

	first := profilePhotoPNG(t, 64, 64, color.NRGBA{R: 200, A: 255})
	firstTag := uploadProfilePhoto(t, ti, cookie, "image/png", first)

	second := profilePhotoJPEG(t, 128, 128, color.NRGBA{B: 200, A: 255})
	secondTag := uploadProfilePhoto(t, ti, cookie, "image/jpeg; charset=binary", second)
	if secondTag == firstTag {
		t.Fatalf("replacing the photo kept photo_etag %q", firstTag)
	}
	assertProfilePhoto(t, ti, cookie, "image/jpeg", secondTag, second)

	// A browser that holds the current photo is told to keep it.
	resp, body := doJSONReq(t, ti, http.MethodGet, myPhotoPath, nil, cookie, map[string]string{"If-None-Match": `"` + secondTag + `"`})
	assertAccountStatus(t, resp, body, http.StatusNotModified, "")
	if len(body) != 0 || resp.Header.Get("ETag") != `"`+secondTag+`"` || resp.Header.Get("Cache-Control") != "private, no-cache" {
		t.Fatalf("304 carried %d bytes, ETag %q, Cache-Control %q", len(body), resp.Header.Get("ETag"), resp.Header.Get("Cache-Control"))
	}
	// So is one that names it in a list, or asks for any photo at all.
	for _, held := range []string{`"other", W/"` + secondTag + `"`, "*"} {
		resp, body = doJSONReq(t, ti, http.MethodGet, myPhotoPath, nil, cookie, map[string]string{"If-None-Match": held})
		assertAccountStatus(t, resp, body, http.StatusNotModified, "")
	}
	// A tag that only contains an asterisk, or the photo's tag, names another photo.
	for _, held := range []string{`"old,*,tag"`, `"x` + secondTag + `"`, secondTag} {
		resp, body = doJSONReq(t, ti, http.MethodGet, myPhotoPath, nil, cookie, map[string]string{"If-None-Match": held})
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
	// One that holds the replaced photo gets the new one.
	resp, body = doJSONReq(t, ti, http.MethodGet, myPhotoPath+"?v="+firstTag, nil, cookie, map[string]string{"If-None-Match": `"` + firstTag + `"`})
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !bytes.Equal(body, second) {
		t.Fatal("a stale If-None-Match did not return the current photo")
	}

	// Changing the display name answers with the profile, photo tag included.
	resp, body = doJSONReq(t, ti, http.MethodPatch, mePath, map[string]string{"display_name": "Jane Roe"}, cookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[profilePhotoTag](t, body).PhotoETag; got != secondTag {
		t.Fatalf("PATCH %s photo_etag = %q, want %q", mePath, got, secondTag)
	}

	for range 2 { // Removing a photo that is already gone succeeds too.
		resp, body = doJSONReq(t, ti, http.MethodDelete, myPhotoPath, nil, cookie, sameOriginHeaders(ti))
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
		resp, body = doJSONReq(t, ti, http.MethodGet, myPhotoPath, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		if cache := resp.Header.Get("Cache-Control"); cache != "private, no-store" {
			t.Fatalf("the unset-photo answer has Cache-Control %q", cache)
		}
		if tag := myPhotoETag(t, ti, cookie); tag != "" {
			t.Fatalf("the profile still carries photo_etag %q after the photo was removed", tag)
		}
	}
}

func TestProfilePhotoRejectsInvalidUploads(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, cookie := setupAdminHTTP(t, ti, "jane@example.test", "jane", isolationPassword)

	kept := profilePhotoPNG(t, 64, 64, color.NRGBA{R: 200, A: 255})
	keptTag := uploadProfilePhoto(t, ti, cookie, "image/png", kept)

	square := profilePhotoPNG(t, 64, 64, color.NRGBA{G: 200, A: 255})
	var animation bytes.Buffer
	if err := gif.Encode(&animation, profilePhotoImage(64, 64, color.NRGBA{G: 200, A: 255}), nil); err != nil {
		t.Fatal(err)
	}
	// Noise does not compress, so this 512 pixel square is over 1 MiB.
	noise := image.NewNRGBA(image.Rect(0, 0, 512, 512))
	random := rand.New(rand.NewPCG(1, 2))
	for i := range noise.Pix {
		noise.Pix[i] = byte(random.UintN(256))
	}
	var heavy bytes.Buffer
	if err := png.Encode(&heavy, noise); err != nil {
		t.Fatal(err)
	}
	if heavy.Len() <= 1<<20 {
		t.Fatalf("the oversized photo is only %d bytes", heavy.Len())
	}

	for _, tc := range []struct {
		name, contentType string
		data              []byte
		status            int
		code              string
	}{
		{"wider than tall", "image/png", profilePhotoPNG(t, 64, 32, color.NRGBA{A: 255}), 422, "invalid_profile_photo"},
		{"taller than wide", "image/jpeg", profilePhotoJPEG(t, 32, 64, color.NRGBA{A: 255}), 422, "invalid_profile_photo"},
		{"one pixel over 512", "image/png", profilePhotoPNG(t, 513, 513, color.NRGBA{A: 255}), 422, "invalid_profile_photo"},
		{"a GIF", "image/gif", animation.Bytes(), 422, "invalid_profile_photo"},
		{"a GIF named as PNG", "image/png", animation.Bytes(), 422, "invalid_profile_photo"},
		{"a PNG named as JPEG", "image/jpeg", square, 422, "invalid_profile_photo"},
		{"a JPEG named as PNG", "image/png", profilePhotoJPEG(t, 64, 64, color.NRGBA{A: 255}), 422, "invalid_profile_photo"},
		{"an SVG", "image/svg+xml", []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>`), 422, "invalid_profile_photo"},
		{"a PNG sent as JSON", "application/json", square, 422, "invalid_profile_photo"},
		{"a PNG with no type", "", square, 422, "invalid_profile_photo"},
		{"a PNG cut short", "image/png", square[:len(square)/2], 422, "invalid_profile_photo"},
		{"text named as PNG", "image/png", []byte("not a picture"), 422, "invalid_profile_photo"},
		{"over 1 MiB", "image/png", heavy.Bytes(), 413, ""},
		{"no bytes", "image/png", nil, 400, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp, body := putProfilePhoto(t, ti, cookie, tc.contentType, tc.data)
			assertAccountStatus(t, resp, body, tc.status, tc.code)
			assertProfilePhoto(t, ti, cookie, "image/png", keptTag, kept)
		})
	}

	// The largest crop the rule allows is accepted.
	largest := profilePhotoPNG(t, 512, 512, color.NRGBA{B: 200, A: 255})
	assertProfilePhoto(t, ti, cookie, "image/png", uploadProfilePhoto(t, ti, cookie, "image/png", largest), largest)
}

func TestProfilePhotoBelongsToItsUser(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	photo := profilePhotoPNG(t, 64, 64, color.NRGBA{R: 200, A: 255})

	// Nobody reads or changes a photo without signing in.
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		var payload any
		if method == http.MethodPut {
			payload = rawRequestBody{contentType: "image/png", bytes: photo}
		}
		resp, body := doJSONReq(t, f.ti, method, myPhotoPath, payload, nil, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "")
	}

	tag := uploadProfilePhoto(t, f.ti, f.aliceCookie, "image/png", photo)

	// Bob sees no photo, and removing his own leaves Alice's alone.
	if got := myPhotoETag(t, f.ti, f.bobCookie); got != "" {
		t.Fatalf("Bob's profile carries photo_etag %q after Alice's upload", got)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, myPhotoPath+"?v="+tag, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, myPhotoPath, nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	assertProfilePhoto(t, f.ti, f.aliceCookie, "image/png", tag, photo)

	// Signing in tells the client about the photo straight away.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/login",
		map[string]string{"identifier": "alice", "password": isolationPassword}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[struct {
		User profilePhotoTag `json:"user"`
	}](t, body).User.PhotoETag; got != tag {
		t.Fatalf("login answered with photo_etag %q, want %q", got, tag)
	}

	// Deleting the User deletes the photo with it.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.alice.ID, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	var remaining int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT count(*) FROM user_photos").Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("%d profile photos are left after their User was deleted", remaining)
	}
}

func TestProfilePhotoUpgradeExistingInstance(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "user_photos")))
	_, cookie := setupAdminHTTP(t, older, "jane@example.test", "jane", isolationPassword)
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	if tag := myPhotoETag(t, upgraded, cookie); tag != "" {
		t.Fatalf("a User from before the upgrade carries photo_etag %q", tag)
	}
	resp, body := doJSONReq(t, upgraded, http.MethodGet, myPhotoPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	photo := profilePhotoPNG(t, 64, 64, color.NRGBA{R: 200, A: 255})
	assertProfilePhoto(t, upgraded, cookie, "image/png", uploadProfilePhoto(t, upgraded, cookie, "image/png", photo), photo)
}
