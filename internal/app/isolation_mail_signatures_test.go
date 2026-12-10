package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

const mailSignaturesPath = "/api/v1/mail/signatures"

func listSignaturesHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) []mail.MailSignatureResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailSignaturesPath, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []mail.MailSignatureResource `json:"items"`
	}](t, raw).Items
}

func createSignatureHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, payload map[string]any, wantStatus int, wantCode string) mail.MailSignatureResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailSignaturesPath, payload, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusCreated {
		return mail.MailSignatureResource{}
	}
	out := decodeIsolation[mail.MailSignatureResource](t, raw)
	if !id.IsValid(id.PrefixMailSignature, out.ID) || resp.Header.Get("ETag") != out.ETag || resp.Header.Get("Location") != mailSignaturesPath+"/"+out.ID {
		t.Fatalf("created signature %+v, ETag %q, Location %q", out, resp.Header.Get("ETag"), resp.Header.Get("Location"))
	}
	return out
}

// Cross-Workspace isolation cases for the Mail Signature endpoints that take
// an ID: another Workspace can neither edit nor delete a signature.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPatch, mailSignaturesPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailSignatureIsolationTarget(t, f)
				target.payload = map[string]any{
					"name":      "Changed by attacker",
					"body_html": "<p>Tampered</p>",
				}
				return target
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailSignaturesPath + "/{id}"}: {
			target:  mailSignatureIsolationTarget,
			allowed: http.StatusNoContent,
		},
	})
}

func mailSignatureIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	sig := createSignatureHTTP(t, f, f.aliceCookie, map[string]any{
		"name":      "Alice Work",
		"body_html": "<p>Best,<br>Alice</p>",
	}, http.StatusCreated, "")
	return isolationTarget{
		id:      sig.ID,
		headers: map[string]string{"If-Match": sig.ETag},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var got mail.MailSignatureResource
			for _, s := range listSignaturesHTTP(t, f, f.aliceCookie) {
				if s.ID == sig.ID {
					got = s
				}
			}
			if got.ID != sig.ID || got.Name != "Alice Work" || got.BodyText != "Best,\nAlice" || got.ETag != sig.ETag {
				t.Fatalf("cross-Workspace call changed Alice's signature: %+v", got)
			}
		},
	}
}

// TestMailSignaturesWorkspaceListIsolation checks that GET /api/v1/mail/signatures
// never leaks signatures across Workspaces (including to Admins) and that missing
// or stale If-Match headers on another Workspace's signature still return 404.
func TestMailSignaturesWorkspaceListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailSignaturesPath, nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")

	aliceSig := createSignatureHTTP(t, f, f.aliceCookie, map[string]any{
		"name":      "Alice Work",
		"body_html": "<p>Best,<br>Alice</p>",
	}, http.StatusCreated, "")
	bobSig := createSignatureHTTP(t, f, f.bobCookie, map[string]any{
		"name":      "Bob Personal",
		"body_html": "<p>Cheers, Bob</p>",
	}, http.StatusCreated, "")

	aliceList := listSignaturesHTTP(t, f, f.aliceCookie)
	if len(aliceList) != 1 || aliceList[0].ID != aliceSig.ID {
		t.Fatalf("Alice list = %+v, want only %s", aliceList, aliceSig.ID)
	}
	bobList := listSignaturesHTTP(t, f, f.bobCookie)
	if len(bobList) != 1 || bobList[0].ID != bobSig.ID {
		t.Fatalf("Bob list = %+v, want only %s", bobList, bobSig.ID)
	}
	adminList := listSignaturesHTTP(t, f, f.adminCookie)
	if len(adminList) != 0 {
		t.Fatalf("Admin list = %+v, want empty", adminList)
	}

	// Missing If-Match on Alice's signature: 428 for Alice, 404 for Bob and Admin.
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailSignaturesPath+"/"+aliceSig.ID, map[string]any{"name": "Renamed"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionRequired, "if_match_required")
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailSignaturesPath+"/"+aliceSig.ID, map[string]any{"name": "Renamed"}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}

	// Stale If-Match on DELETE: 412 for Alice, 404 for Bob and Admin.
	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = `"sig_stale-999"`
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailSignaturesPath+"/"+aliceSig.ID, nil, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailSignaturesPath+"/"+aliceSig.ID, nil, cookie, staleHeaders)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
}
