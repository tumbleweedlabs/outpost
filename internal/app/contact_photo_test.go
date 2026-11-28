package app_test

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"os"
	"strings"
	"testing"

	"golang.org/x/image/bmp"
)

func contactPhotoPNG(t *testing.T, shade color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	img.SetNRGBA(0, 0, shade)
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func TestContactPhotoRoundTrip(t *testing.T) {
	f := newIsolationFixture(t)
	initial := contactPhotoPNG(t, color.NRGBA{R: 255, A: 255})
	replacement := contactPhotoPNG(t, color.NRGBA{B: 255, A: 255})
	encode := base64.StdEncoding.EncodeToString
	const dataURI = "data:image/png;base64,"
	var bitmap bytes.Buffer
	if err := bmp.Encode(&bitmap, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range []struct{ name, ending, photoHead string }{
		{"v3", "\r\n", "PHOTO;ENCODING=b;TYPE=PNG:"},
		{"v4", "\n", "PHOTO:" + dataURI},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			source, err := os.ReadFile("../contacts/testdata/" + fixture.name + ".vcf")
			if err != nil {
				t.Fatal(err)
			}
			// Use a valid folded image in the native-format fixture.
			prefix, _, _ := strings.Cut(string(source), "PHOTO")
			payload := encode(initial)
			photoHead, folding := fixture.photoHead, " "
			if fixture.name == "v3" {
				photoHead, folding = "PHOTO;ENCODING=BASE64;TYPE=PNG:", "  "
				payload = base64.RawStdEncoding.EncodeToString(initial)
			}
			unsupportedPhoto := "PHOTO;ENCODING=b;TYPE=BMP:" + encode(bitmap.Bytes())
			if fixture.name == "v4" {
				unsupportedPhoto = "PHOTO:data:image/bmp;base64," + encode(bitmap.Bytes())
			}
			original := prefix + strings.Join([]string{
				unsupportedPhoto,
				"item7." + photoHead + payload[:32],
				folding + payload[32:],
				"item7.X-ABLABEL:Portrait",
				"PHOTO;VALUE=uri:https://example.test/portrait",
				"END:VCARD",
				"",
			}, fixture.ending)

			headers := sameOriginHeaders(f.ti)
			resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": fixture.name}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 201, "")
			book := decodeIsolation[struct{ ID string }](t, body)
			listPath := addressBooksPath + "/" + book.ID + "/contacts"
			resp, body = doJSONReq(t, f.ti, "POST", listPath, map[string]string{
				"first_name": "Mary", "last_name": "Example", "photo": dataURI + encode(replacement),
			}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 201, "")
			type cardPhoto struct {
				ID       string
				PhotoURL string `json:"photo_url"`
				HasPhoto bool   `json:"has_photo"`
			}
			created := decodeIsolation[cardPhoto](t, body)
			checkImage := func(photoURL string, want []byte) {
				t.Helper()
				if photoURL == "" {
					t.Fatal("Contact did not advertise a photo")
				}
				resp, body := doJSONReq(t, f.ti, "GET", photoURL, nil, f.aliceCookie, nil)
				if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "image/png" ||
					resp.Header.Get("Content-Disposition") != "inline" || resp.Header.Get("Content-Security-Policy") != "default-src 'none'; sandbox" ||
					!strings.Contains(resp.Header.Get("Cache-Control"), "no-store") || !bytes.Equal(body, want) {
					t.Fatalf("unexpected photo response: %d %v", resp.StatusCode, resp.Header)
				}
			}
			checkImage(created.PhotoURL, replacement)
			if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", original, created.ID); err != nil {
				t.Fatal(err)
			}
			path := contactsPath + "/" + created.ID
			resp, body = doJSONReq(t, f.ti, "GET", path, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, 200, "")
			headers["If-Match"] = resp.Header.Get("ETag")
			checkImage(decodeIsolation[cardPhoto](t, body).PhotoURL, initial)

			checkList := func(wantPhotoURL string) {
				t.Helper()
				for _, sort := range []string{"first", "last"} {
					r, b := doJSONReq(t, f.ti, "GET", listPath+"?sort="+sort, nil, f.aliceCookie, nil)
					assertAccountStatus(t, r, b, 200, "")
					items := decodeIsolation[struct{ Items []cardPhoto }](t, b).Items
					if len(items) != 1 || items[0].PhotoURL != wantPhotoURL {
						t.Fatalf("Contact list has wrong photo: %s", b)
					}
				}
			}
			checkList(decodeIsolation[cardPhoto](t, body).PhotoURL)
			// An external photo remains editable and text containing ".photo:"
			// should not advertise a thumbnail or fetch it from another origin.
			uriOnly := prefix + strings.Join([]string{
				"URL:https://studio.photo:8443",
				"PHOTO;VALUE=uri:https://example.test/portrait",
				"END:VCARD",
				"",
			}, fixture.ending)
			if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", uriOnly, created.ID); err != nil {
				t.Fatal(err)
			}
			resp, body = doJSONReq(t, f.ti, "GET", path, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, 200, "")
			if detail := decodeIsolation[cardPhoto](t, body); !detail.HasPhoto || detail.PhotoURL != "" {
				t.Fatalf("URI-only photo must stay editable without a thumbnail URL: %s", body)
			}
			checkList("")
			if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", original, created.ID); err != nil {
				t.Fatal(err)
			}
			rawCard := func() string {
				t.Helper()
				r, b := doJSONReq(t, f.ti, "GET", path+"/vcard", nil, f.aliceCookie, nil)
				assertAccountStatus(t, r, b, 200, "")
				if r.Header.Get("ETag") != headers["If-Match"] {
					t.Fatalf("unexpected vCard ETag: %v", r.Header)
				}
				return decodeIsolation[struct{ VCard string }](t, b).VCard
			}

			resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]string{"department": "Research"}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 200, "")
			headers["If-Match"] = resp.Header.Get("ETag")
			edited := strings.Replace(original, "ORG:Example Inc;Engineering", "ORG:Example Inc;Research", 1)
			if got := rawCard(); got != edited {
				t.Fatalf("unrelated edit changed native vCard content: %q", got)
			}
			for _, bad := range []string{
				"data:image/svg+xml;base64,PHN2Zz4=",
				"data:image/png;base64,not-base64",
				"data:image/jpeg;base64," + encode(initial),
				dataURI + encode(initial[:33]),
			} {
				resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]string{"photo": bad, "department": "Discard"}, f.aliceCookie, headers)
				assertAccountStatus(t, resp, body, 422, "invalid_contact_photo")
				if !strings.Contains(string(body), "JPEG or PNG") || rawCard() != edited {
					t.Fatalf("invalid photo did not leave the last saved card and an actionable error: %s", body)
				}
			}

			resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]string{"photo": dataURI + encode(replacement)}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 200, "")
			headers["If-Match"] = resp.Header.Get("ETag")
			photoURL := decodeIsolation[cardPhoto](t, body).PhotoURL
			checkImage(photoURL, replacement)
			checkList(photoURL)
			canonical := rawCard()
			unfolded := strings.ReplaceAll(canonical, fixture.ending+" ", "")
			withoutPhoto := strings.Replace(unfolded, fixture.photoHead+encode(replacement)+fixture.ending, "", 1)
			want := strings.Replace(strings.ReplaceAll(prefix, fixture.ending+" ", ""), "ORG:Example Inc;Engineering", "ORG:Example Inc;Research", 1) +
				"END:VCARD" + fixture.ending
			if unfolded == withoutPhoto || withoutPhoto != want {
				t.Fatalf("replacement did not preserve other content and use the native PHOTO form: %q", canonical)
			}
			for _, line := range strings.Split(canonical, fixture.ending) {
				if len(line) > 75 {
					t.Fatalf("PHOTO line exceeds 75 bytes: %q", line)
				}
			}
			resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]string{"photo": ""}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 200, "")
			headers["If-Match"] = resp.Header.Get("ETag")
			if decodeIsolation[cardPhoto](t, body).PhotoURL != "" || rawCard() != strings.Replace(prefix, "ORG:Example Inc;Engineering", "ORG:Example Inc;Research", 1)+"END:VCARD"+fixture.ending {
				t.Fatal("removing the photo changed unrelated vCard content or left a photo")
			}
			checkList("")
			resp, body = doJSONReq(t, f.ti, "GET", photoURL, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, 404, "not_found")
		})
	}
}

func contactPhotoIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target := contactIsolationTarget(true)(t, f)
	data := contactPhotoPNG(t, color.NRGBA{R: 255, A: 255})
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = target.headers["If-Match"]
	resp, body := doJSONReq(t, f.ti, "PATCH", contactsPath+"/"+target.id, map[string]string{
		"photo": "data:image/png;base64," + base64.StdEncoding.EncodeToString(data),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	return isolationTarget{id: target.id}
}
