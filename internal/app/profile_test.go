package app_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// A User changes their own display name; username and email stay with the Admin.
func TestUpdateMeChangesOnlyTheDisplayName(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	before, cookie := setupAdminHTTP(t, ti, "jane@example.test", "jane", "correct horse battery staple")
	headers := sameOriginHeaders(ti)

	resp, body := doJSONReq(t, ti, http.MethodPatch, "/api/v1/me", map[string]string{"display_name": "  Jane Q. Doe  "}, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var updated httpapi.UserProfileResponse
	if err := json.Unmarshal(body, &updated); err != nil {
		t.Fatal(err)
	}
	if updated.DisplayName != "Jane Q. Doe" || updated.Username != before.Username || updated.Email != before.Email || updated.ID != before.ID {
		t.Fatalf("PATCH /me = %+v, want only the trimmed display name changed from %+v", updated, before)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var me httpapi.UserProfileResponse
	if err := json.Unmarshal(body, &me); err != nil {
		t.Fatal(err)
	}
	if me.DisplayName != "Jane Q. Doe" {
		t.Fatalf("GET /me display_name = %q, want the new name", me.DisplayName)
	}

	for name, payload := range map[string]any{
		"blank":         map[string]string{"display_name": "   "},
		"too long":      map[string]string{"display_name": strings.Repeat("x", 129)},
		"two lines":     map[string]string{"display_name": "Jane\nDoe"},
		"username":      map[string]string{"display_name": "Jane", "username": "someone-else"},
		"email":         map[string]string{"display_name": "Jane", "email": "other@example.test"},
		"missing field": map[string]string{},
	} {
		resp, body := doJSONReq(t, ti, http.MethodPatch, "/api/v1/me", payload, cookie, headers)
		if resp.StatusCode != http.StatusUnprocessableEntity {
			t.Errorf("%s: PATCH /me status %d, want 422 (body %s)", name, resp.StatusCode, body)
		}
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if err := json.Unmarshal(body, &me); err != nil {
		t.Fatal(err)
	}
	if me.DisplayName != "Jane Q. Doe" || me.Username != before.Username || me.Email != before.Email {
		t.Fatalf("a refused change still changed the profile: %+v", me)
	}

	resp, body = doJSONReq(t, ti, http.MethodPatch, "/api/v1/me", map[string]string{"display_name": "Nobody"}, nil, headers)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("PATCH /me without a session: status %d, want 401 (body %s)", resp.StatusCode, body)
	}
}
