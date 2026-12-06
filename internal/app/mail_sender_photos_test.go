package app_test

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image/color"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

func TestSenderPhotosHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const lookupPath = "/api/v1/mail/sender-photos"

	type senderPhotoResp struct {
		Items []mail.SenderPhoto `json:"items"`
	}

	lookup := func(t *testing.T, cookie *http.Cookie, addresses []string) senderPhotoResp {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodPost, lookupPath, map[string]any{
			"addresses": addresses,
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		if cc := resp.Header.Get("Cache-Control"); cc != "private, no-store" {
			t.Fatalf("Cache-Control = %q, want private, no-store", cc)
		}
		return decodeIsolation[senderPhotoResp](t, body)
	}

	createBook := func(t *testing.T, cookie *http.Cookie, name string) string {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{
			"name": name,
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusCreated, "")
		return decodeIsolation[struct {
			ID string `json:"id"`
		}](t, body).ID
	}

	type createdContact struct {
		ID       string `json:"id"`
		ETag     string `json:"etag"`
		PhotoURL string `json:"photo_url"`
	}

	createContact := func(t *testing.T, cookie *http.Cookie, bookID, first, last, email string, pngBytes []byte) createdContact {
		t.Helper()
		payload := map[string]any{
			"first_name": first,
			"last_name":  last,
			"details": []map[string]any{
				{"line": -1, "kind": "EMAIL", "label": "Work", "value": email},
			},
		}
		if len(pngBytes) > 0 {
			payload["photo"] = "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes)
		}
		resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+bookID+"/contacts", payload, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusCreated, "")
		created := decodeIsolation[createdContact](t, body)
		created.ETag = resp.Header.Get("ETag")
		return created
	}

	// Unauthenticated request is rejected.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, lookupPath, map[string]any{
		"addresses": []string{"alice@example.test"},
	}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// Empty list returns empty array, never null.
	empty := lookup(t, f.aliceCookie, []string{})
	if empty.Items == nil || len(empty.Items) != 0 {
		t.Fatalf("empty lookup = %#v, want empty slice", empty.Items)
	}

	aliceBook := createBook(t, f.aliceCookie, "People")
	redPNG := contactPhotoPNG(t, color.NRGBA{R: 220, A: 255})
	greenPNG := contactPhotoPNG(t, color.NRGBA{G: 200, A: 255})
	bluePNG := contactPhotoPNG(t, color.NRGBA{B: 220, A: 255})

	// 1. Contact with photo, contact without photo, and duplicate contacts.
	quinn := createContact(t, f.aliceCookie, aliceBook, "Quinn", "Harper", "Quinn@Harper.Example", redPNG)
	_ = createContact(t, f.aliceCookie, aliceBook, "No", "Photo", "nophoto@example.test", nil)

	// Duplicate email: one without a photo and two with photos.
	_ = createContact(t, f.aliceCookie, aliceBook, "Dup", "Blank", "dup@example.test", nil)
	dupA := createContact(t, f.aliceCookie, aliceBook, "Dup", "One", "dup@example.test", greenPNG)
	dupB := createContact(t, f.aliceCookie, aliceBook, "Dup", "Two", "DUP@Example.TEST", bluePNG)
	expectedDup := dupA
	if dupB.ID < dupA.ID {
		expectedDup = dupB
	}

	// Contact with external URI PHOTO (non-embedded) must be omitted and never fetched.
	extContact := createContact(t, f.aliceCookie, aliceBook, "Ext", "Photo", "ext@example.test", nil)
	if _, err := f.ti.DB.Writer().ExecContext(
		t.Context(),
		`UPDATE contacts SET card = replace(card, 'END:VCARD', 'PHOTO:https://avatar.invalid/ext.png' || char(13) || char(10) || 'END:VCARD') WHERE id = ?`,
		extContact.ID,
	); err != nil {
		t.Fatalf("inject external PHOTO URI: %v", err)
	}

	// Lookup normalizes case/whitespace, deduplicates, omits unmatched/no-photo/external-URI contacts,
	// and resolves duplicates deterministically.
	res := lookup(t, f.aliceCookie, []string{
		"  QUINN@harper.example  ",
		"quinn@harper.example",
		"nophoto@example.test",
		"missing@example.test",
		"ext@example.test",
		"DUP@example.test",
		"   ",
	})
	if len(res.Items) != 2 {
		t.Fatalf("got %d items (%+v), want 2", len(res.Items), res.Items)
	}
	if res.Items[0].Email != "quinn@harper.example" ||
		res.Items[0].Source != mail.SenderPhotoSourceContact ||
		res.Items[0].ContactID != quinn.ID ||
		res.Items[0].PhotoURL != quinn.PhotoURL {
		t.Fatalf("first item = %+v, want quinn %+v", res.Items[0], quinn)
	}
	if res.Items[1].Email != "dup@example.test" ||
		res.Items[1].Source != mail.SenderPhotoSourceContact ||
		res.Items[1].ContactID != expectedDup.ID ||
		res.Items[1].PhotoURL != expectedDup.PhotoURL {
		t.Fatalf("second item = %+v, want deterministic duplicate %+v", res.Items[1], expectedDup)
	}

	// Repeated lookup in reversed order returns the exact same duplicate winner.
	resReversed := lookup(t, f.aliceCookie, []string{"dup@example.test", "quinn@harper.example"})
	if len(resReversed.Items) != 2 || resReversed.Items[0].ContactID != expectedDup.ID {
		t.Fatalf("reversed lookup = %+v, want dup winner %s first", resReversed.Items, expectedDup.ID)
	}

	// The returned photo_url serves the exact embedded PNG through the existing Contact photo route.
	photoResp, photoBody := doJSONReq(t, f.ti, http.MethodGet, res.Items[0].PhotoURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, photoResp, photoBody, http.StatusOK, "")
	if !bytes.Equal(photoBody, redPNG) {
		t.Fatalf("photo bytes mismatch: got %d bytes, want %d", len(photoBody), len(redPNG))
	}

	// Updating Quinn's photo updates photo_url's version cache-buster.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = quinn.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, contactsPath+"/"+quinn.ID, map[string]string{
		"photo": "data:image/png;base64," + base64.StdEncoding.EncodeToString(bluePNG),
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	updatedQuinn := decodeIsolation[createdContact](t, body)
	if updatedQuinn.PhotoURL == quinn.PhotoURL {
		t.Fatalf("expected photo URL version to change after photo update, still %q", updatedQuinn.PhotoURL)
	}
	afterUpdate := lookup(t, f.aliceCookie, []string{"quinn@harper.example"})
	if len(afterUpdate.Items) != 1 || afterUpdate.Items[0].PhotoURL != updatedQuinn.PhotoURL {
		t.Fatalf("lookup after photo update = %+v, want photo_url %q", afterUpdate.Items, updatedQuinn.PhotoURL)
	}

	// Batch larger than 100 addresses is rejected with 422.
	tooMany := make([]string, 101)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("user%d@example.test", i)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, lookupPath, map[string]any{"addresses": tooMany}, f.aliceCookie, sameOriginHeaders(f.ti))
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("101 addresses status = %d, want 422; body=%s", resp.StatusCode, body)
	}

	// Batch spanning multiple FTS chunks (>25 addresses) still resolves contacts cleanly.
	multiChunk := make([]string, 0, 35)
	for i := range 30 {
		multiChunk = append(multiChunk, fmt.Sprintf("nobody%d@example.test", i))
	}
	multiChunk = append(multiChunk, "quinn@harper.example", "dup@example.test")
	chunkRes := lookup(t, f.aliceCookie, multiChunk)
	gotEmails := make([]string, 0, len(chunkRes.Items))
	for _, item := range chunkRes.Items {
		gotEmails = append(gotEmails, item.Email)
	}
	if !slices.Equal(gotEmails, []string{"quinn@harper.example", "dup@example.test"}) {
		t.Fatalf("multi-chunk lookup emails = %q, want [quinn@harper.example dup@example.test]", gotEmails)
	}

	// Oversized address is rejected with 422.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, lookupPath, map[string]any{
		"addresses": []string{strings.Repeat("x", 321) + "@example.test"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("oversized address status = %d, want 422; body=%s", resp.StatusCode, body)
	}

	// Workspace isolation: Bob and Admin never see Alice's contacts or photo URLs.
	for name, cookie := range map[string]*http.Cookie{
		"other user": f.bobCookie,
		"admin":      f.adminCookie,
	} {
		t.Run("isolation/"+name, func(t *testing.T) {
			isolated := lookup(t, cookie, []string{"quinn@harper.example", "dup@example.test"})
			if len(isolated.Items) != 0 {
				t.Fatalf("%s leaked Alice's sender photos: %+v", name, isolated.Items)
			}
			// Direct fetch of Alice's photo URL is also denied with 404.
			photoResp, photoBody := doJSONReq(t, f.ti, http.MethodGet, updatedQuinn.PhotoURL, nil, cookie, nil)
			assertAccountStatus(t, photoResp, photoBody, http.StatusNotFound, "not_found")
		})
	}

	// When Bob creates his own Contact for the same email, each Workspace sees only its own Contact.
	bobBook := createBook(t, f.bobCookie, "Bob People")
	bobQuinn := createContact(t, f.bobCookie, bobBook, "Quinn", "BobCopy", "quinn@harper.example", greenPNG)
	bobRes := lookup(t, f.bobCookie, []string{"quinn@harper.example"})
	if len(bobRes.Items) != 1 || bobRes.Items[0].ContactID != bobQuinn.ID || bobRes.Items[0].PhotoURL != bobQuinn.PhotoURL {
		t.Fatalf("Bob lookup = %+v, want Bob's contact %+v", bobRes.Items, bobQuinn)
	}
	aliceRes := lookup(t, f.aliceCookie, []string{"quinn@harper.example"})
	if len(aliceRes.Items) != 1 || aliceRes.Items[0].ContactID != quinn.ID || aliceRes.Items[0].PhotoURL != updatedQuinn.PhotoURL {
		t.Fatalf("Alice lookup = %+v, want Alice's contact %+v", aliceRes.Items, updatedQuinn)
	}
}
