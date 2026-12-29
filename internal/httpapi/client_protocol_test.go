package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	testDesktopClientID   = "outpost-desktop"
	testDesktopHeader     = "X-Outpost-Desktop-Protocol"
	testDesktopParam      = "desktop_protocol_revision"
	testDesktopMinField   = "min_desktop_protocol_revision"
	testSyntheticReqID    = "req_test_protocol_gate"
	testSyntheticIssuer   = "https://outpost.example"
	testSyntheticRedirect = "https://client.example/oauth/callback"
)

func newThreeClientTestGate(
	mobileFn, driveFn, desktopFn func() version.ClientProtocolPolicy,
) *clientProtocolGate {
	base := newDefaultClientProtocolGate(mobileFn, driveFn)
	profiles := append([]clientProtocolProfile(nil), base.profiles...)
	profiles = append(profiles, clientProtocolProfile{
		ClientID:         testDesktopClientID,
		HeaderName:       testDesktopHeader,
		ParamName:        testDesktopParam,
		MinRevisionField: testDesktopMinField,
		SetProblemMinRevision: func(p *Problem, minRev int) {
			p.WithExtension(testDesktopMinField, minRev)
		},
		ProtocolLabel:         "Outpost Desktop",
		UpdateTarget:          "Outpost Desktop",
		RequireHeaderPostAuth: true,
		DefaultPolicy:         version.ClientProtocolPolicy{Current: 1, Min: 1, Warn: 1},
		PolicyFn:              desktopFn,
	})
	return newClientProtocolGate(profiles...)
}

func requestWithID(method, target string) *http.Request {
	req := httptest.NewRequest(method, target, nil)
	return req.WithContext(logging.WithRequestID(req.Context(), testSyntheticReqID))
}

func TestClientProtocolProfileEvaluation(t *testing.T) {
	t.Parallel()

	gate := newThreeClientTestGate(
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 3, Min: 2, Warn: 3} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 5, Min: 3, Warn: 4} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 7, Min: 4, Warn: 6} },
	)

	profiles := []struct {
		name     string
		clientID string
		minRev   int
	}{
		{name: "mobile", clientID: auth.ClientIDMobile, minRev: 2},
		{name: "drive", clientID: auth.ClientIDDrive, minRev: 3},
		{name: "synthetic_desktop", clientID: testDesktopClientID, minRev: 4},
	}

	for _, pf := range profiles {
		t.Run(pf.name, func(t *testing.T) {
			t.Parallel()

			profile := gate.profileByClientID(pf.clientID)
			if profile == nil {
				t.Fatalf("profile %q not found", pf.clientID)
			}

			below := "1"
			exact := []string{"", "", "2", "3", "4"}[pf.minRev]
			above := []string{"", "", "3", "4", "5"}[pf.minRev]

			cases := []struct {
				name       string
				headers    []string
				params     []string
				required   bool
				wantStatus clientProtocolStatus
				wantRev    int
			}{
				{
					name:       "optional and absent allows request",
					required:   false,
					wantStatus: clientProtocolOK,
				},
				{
					name:       "required and absent returns app_too_old",
					required:   true,
					wantStatus: clientProtocolTooOld,
				},
				{
					name:       "header below minimum returns app_too_old",
					headers:    []string{below},
					required:   true,
					wantStatus: clientProtocolTooOld,
					wantRev:    1,
				},
				{
					name:       "zero revision returns app_too_old",
					headers:    []string{"0"},
					required:   true,
					wantStatus: clientProtocolTooOld,
					wantRev:    0,
				},
				{
					name:       "header meeting minimum succeeds",
					headers:    []string{exact},
					required:   true,
					wantStatus: clientProtocolOK,
					wantRev:    pf.minRev,
				},
				{
					name:       "param above minimum succeeds",
					params:     []string{above},
					required:   true,
					wantStatus: clientProtocolOK,
					wantRev:    pf.minRev + 1,
				},
				{
					name:       "surrounding whitespace trimmed in header and param",
					headers:    []string{"  " + exact + "\t "},
					params:     []string{"\t " + exact + "  "},
					required:   true,
					wantStatus: clientProtocolOK,
					wantRev:    pf.minRev,
				},
				{
					name:       "whitespace-only header rejected as invalid",
					headers:    []string{"   \t  "},
					required:   false,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "whitespace-only param rejected as invalid",
					params:     []string{" \n "},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "embedded whitespace rejected as invalid",
					headers:    []string{"1 2"},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "conflicting header and param rejected as invalid",
					headers:    []string{exact},
					params:     []string{above},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "duplicate header values rejected as invalid",
					headers:    []string{exact, exact},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "duplicate param values rejected as invalid",
					params:     []string{exact, exact},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "empty header value rejected as invalid",
					headers:    []string{""},
					required:   false,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "empty param value rejected as invalid",
					params:     []string{""},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "negative value rejected as invalid",
					params:     []string{"-1"},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "explicit plus sign rejected as invalid",
					headers:    []string{"+" + exact},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "decimal rejected as invalid",
					headers:    []string{exact + ".0"},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "leading zero rejected as invalid",
					headers:    []string{"0" + exact},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "double zero rejected as invalid",
					params:     []string{"00"},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "integer overflow rejected as invalid",
					headers:    []string{"99999999999999999999999999999"},
					required:   true,
					wantStatus: clientProtocolInvalid,
				},
				{
					name:       "optional header below minimum returns app_too_old",
					headers:    []string{below},
					required:   false,
					wantStatus: clientProtocolTooOld,
					wantRev:    1,
				},
			}

			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					t.Parallel()
					req := requestWithID(http.MethodPost, "/api/v1/oauth/token")
					for _, h := range tc.headers {
						req.Header.Add(profile.HeaderName, h)
					}
					got := profile.evaluate(req, tc.params, tc.required)
					if got.Status != tc.wantStatus {
						t.Fatalf("status = %v (msg=%q), want %v", got.Status, got.ErrorMessage, tc.wantStatus)
					}
					if got.Status == clientProtocolTooOld {
						if got.MinRevision != pf.minRev {
							t.Fatalf("MinRevision = %d, want %d", got.MinRevision, pf.minRev)
						}
						if !strings.Contains(got.ErrorMessage, profile.ProtocolLabel) || !strings.Contains(got.ErrorMessage, profile.UpdateTarget) {
							t.Fatalf("TooOld message %q missing profile phrasing (%q / %q)", got.ErrorMessage, profile.ProtocolLabel, profile.UpdateTarget)
						}
					}
					if got.Status != clientProtocolInvalid && got.Revision != tc.wantRev {
						t.Fatalf("Revision = %d, want %d", got.Revision, tc.wantRev)
					}
				})
			}
		})
	}
}

func TestClientProtocolMultiClientConflicts(t *testing.T) {
	t.Parallel()

	gate := newThreeClientTestGate(
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 2, Min: 1, Warn: 1} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 2, Min: 1, Warn: 1} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 2, Min: 1, Warn: 1} },
	)

	t.Run("2-way and 3-way API header conflicts return 400 invalid_request with RequestID and no-store", func(t *testing.T) {
		t.Parallel()
		combos := [][]string{
			{HeaderMobileProtocolRevision, HeaderDriveProtocolRevision},
			{HeaderMobileProtocolRevision, testDesktopHeader},
			{HeaderDriveProtocolRevision, testDesktopHeader},
			{HeaderMobileProtocolRevision, HeaderDriveProtocolRevision, testDesktopHeader},
		}
		for _, hdrs := range combos {
			req := requestWithID(http.MethodGet, "/api/v1/drive/items")
			for _, h := range hdrs {
				req.Header.Set(h, "1")
			}
			prob := gate.checkAPIRequestPreAuth(req)
			if prob == nil || prob.Status != http.StatusBadRequest || prob.Code != "invalid_request" {
				t.Fatalf("headers %v: prob = %+v, want 400 invalid_request", hdrs, prob)
			}
			if !strings.HasPrefix(prob.Detail, "conflicting protocol headers:") {
				t.Fatalf("headers %v: detail = %q, want conflicting protocol headers: prefix", hdrs, prob.Detail)
			}
			if prob.RequestID != testSyntheticReqID {
				t.Fatalf("headers %v: RequestID = %q, want %q", hdrs, prob.RequestID, testSyntheticReqID)
			}
			if cc := prob.GetHeaders().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("headers %v: Cache-Control = %q, want no-store", hdrs, cc)
			}
		}
	})

	t.Run("2-way and 3-way OAuth mixed header and param conflicts", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name     string
			headers  map[string]string
			params   url.Values
			wantDesc string
		}{
			{
				name:     "mobile header + drive param",
				headers:  map[string]string{HeaderMobileProtocolRevision: "1"},
				params:   url.Values{ParamDriveProtocolRevision: {"1"}},
				wantDesc: "conflicting protocol headers: X-Outpost-Mobile-Protocol and drive_protocol_revision cannot both be sent",
			},
			{
				name:     "drive header + mobile param",
				headers:  map[string]string{HeaderDriveProtocolRevision: "1"},
				params:   url.Values{ParamMobileProtocolRevision: {"1"}},
				wantDesc: "conflicting protocol headers: mobile_protocol_revision and X-Outpost-Drive-Protocol cannot both be sent",
			},
			{
				name:     "mobile param + desktop param",
				params:   url.Values{ParamMobileProtocolRevision: {"1"}, testDesktopParam: {"1"}},
				wantDesc: "conflicting protocol headers: mobile_protocol_revision and desktop_protocol_revision cannot both be sent",
			},
			{
				name:     "3-way mobile header + drive param + desktop header",
				headers:  map[string]string{HeaderMobileProtocolRevision: "1", testDesktopHeader: "1"},
				params:   url.Values{ParamDriveProtocolRevision: {"1"}},
				wantDesc: "conflicting protocol headers: X-Outpost-Mobile-Protocol, drive_protocol_revision, X-Outpost-Desktop-Protocol cannot be combined",
			},
		}

		for _, tc := range cases {
			req := requestWithID(http.MethodPost, "/api/v1/oauth/token")
			for k, v := range tc.headers {
				req.Header.Set(k, v)
			}
			rec := httptest.NewRecorder()
			if ok := gate.enforceOAuthTokenPreLookup(rec, req, tc.params); ok {
				t.Fatalf("%s: expected pre-lookup refusal", tc.name)
			}
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s: status = %d, want 400; body=%s", tc.name, rec.Code, rec.Body.String())
			}
			var body map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("%s: decode body: %v", tc.name, err)
			}
			if body["error"] != "invalid_request" {
				t.Fatalf("%s: error = %v, want invalid_request", tc.name, body["error"])
			}
			desc, _ := body["error_description"].(string)
			if desc != tc.wantDesc {
				t.Fatalf("%s: error_description = %q, want %q", tc.name, desc, tc.wantDesc)
			}
		}
	})

	t.Run("pairing exchange rejects non-mobile profile header combined with mobile body int", func(t *testing.T) {
		t.Parallel()
		for _, otherHeader := range []string{HeaderDriveProtocolRevision, testDesktopHeader} {
			for _, bodyVal := range []int{-1, 0, 1} {
				req := requestWithID(http.MethodPost, "/api/v1/auth/mobile-pairing/exchange")
				req.Header.Set(otherHeader, "1")
				rev := bodyVal
				prob := gate.checkPairingExchange(req, &rev)
				if prob == nil || prob.Status != http.StatusBadRequest || prob.Code != "invalid_request" {
					t.Fatalf("header=%s body=%d: prob = %+v, want 400 invalid_request", otherHeader, bodyVal, prob)
				}
				wantDetail := "conflicting protocol headers: mobile_protocol_revision and " + otherHeader + " cannot both be sent"
				if prob.Detail != wantDetail {
					t.Fatalf("header=%s body=%d: detail = %q, want %q", otherHeader, bodyVal, prob.Detail, wantDetail)
				}
				if prob.RequestID != testSyntheticReqID || prob.GetHeaders().Get("Cache-Control") != "no-store" {
					t.Fatalf("header=%s body=%d: missing RequestID or no-store: id=%q cc=%q", otherHeader, bodyVal, prob.RequestID, prob.GetHeaders().Get("Cache-Control"))
				}
			}
		}
	})
}

func TestClientProtocolProblemEncoding(t *testing.T) {
	t.Parallel()

	gate := newThreeClientTestGate(
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 3, Min: 2, Warn: 3} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 5, Min: 3, Warn: 4} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 7, Min: 4, Warn: 6} },
	)

	cases := []struct {
		name           string
		headerName     string
		wantMinField   string
		wantMinValue   int
		forbiddenField []string
	}{
		{
			name:           "mobile 426 uses typed min_mobile_protocol_revision",
			headerName:     HeaderMobileProtocolRevision,
			wantMinField:   "min_mobile_protocol_revision",
			wantMinValue:   2,
			forbiddenField: []string{"min_drive_protocol_revision", testDesktopMinField},
		},
		{
			name:           "drive 426 uses typed min_drive_protocol_revision",
			headerName:     HeaderDriveProtocolRevision,
			wantMinField:   "min_drive_protocol_revision",
			wantMinValue:   3,
			forbiddenField: []string{"min_mobile_protocol_revision", testDesktopMinField},
		},
		{
			name:           "synthetic desktop 426 uses Problem.WithExtension",
			headerName:     testDesktopHeader,
			wantMinField:   testDesktopMinField,
			wantMinValue:   4,
			forbiddenField: []string{"min_mobile_protocol_revision", "min_drive_protocol_revision"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			// 426 app_too_old
			req := requestWithID(http.MethodGet, "/api/v1/me")
			req.Header.Set(tc.headerName, "1")
			prob := gate.checkAPIRequestPreAuth(req)
			if prob == nil || prob.Status != http.StatusUpgradeRequired || prob.Code != CodeAppTooOld {
				t.Fatalf("prob = %+v, want 426 app_too_old", prob)
			}
			rec := httptest.NewRecorder()
			WriteProblem(rec, req, prob)
			if rec.Code != http.StatusUpgradeRequired {
				t.Fatalf("HTTP status = %d, want 426", rec.Code)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			var decoded map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
				t.Fatalf("decode problem JSON: %v (%s)", err, rec.Body.String())
			}
			if decoded["code"] != CodeAppTooOld || decoded["request_id"] != testSyntheticReqID {
				t.Fatalf("decoded = %v, want code=app_too_old request_id=%s", decoded, testSyntheticReqID)
			}
			if decoded[tc.wantMinField] != float64(tc.wantMinValue) {
				t.Fatalf("%s = %v, want %d (body=%s)", tc.wantMinField, decoded[tc.wantMinField], tc.wantMinValue, rec.Body.String())
			}
			for _, f := range tc.forbiddenField {
				if _, exists := decoded[f]; exists {
					t.Fatalf("unexpected field %q in %s", f, rec.Body.String())
				}
			}

			// 400 invalid_request
			badReq := requestWithID(http.MethodGet, "/api/v1/me")
			badReq.Header.Set(tc.headerName, "bad")
			badProb := gate.checkAPIRequestPreAuth(badReq)
			if badProb == nil || badProb.Status != http.StatusBadRequest || badProb.Code != "invalid_request" {
				t.Fatalf("badProb = %+v, want 400 invalid_request", badProb)
			}
			badRec := httptest.NewRecorder()
			WriteProblem(badRec, badReq, badProb)
			if badRec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("400 Cache-Control = %q, want no-store", badRec.Header().Get("Cache-Control"))
			}
			var badDecoded map[string]any
			if err := json.Unmarshal(badRec.Body.Bytes(), &badDecoded); err != nil {
				t.Fatalf("decode 400 JSON: %v", err)
			}
			if badDecoded["request_id"] != testSyntheticReqID {
				t.Fatalf("400 request_id = %v, want %s", badDecoded["request_id"], testSyntheticReqID)
			}
			if _, exists := badDecoded[tc.wantMinField]; exists {
				t.Fatalf("400 unexpectedly included %q: %s", tc.wantMinField, badRec.Body.String())
			}
		})
	}
}

func TestClientProtocolOAuthAuthorizeAndToken(t *testing.T) {
	t.Parallel()

	gate := newThreeClientTestGate(
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 3, Min: 2, Warn: 3} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 5, Min: 3, Warn: 4} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 7, Min: 4, Warn: 6} },
	)

	verifyOK := func(context.Context, string, string) error { return nil }
	verifyFail := func(context.Context, string, string) error { return errors.New("unregistered") }

	t.Run("matching client verified redirect vs unregistered direct JSON fallback", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			clientID     string
			paramName    string
			wantMinField string
			wantMinVal   string
		}{
			{auth.ClientIDMobile, ParamMobileProtocolRevision, "min_mobile_protocol_revision", "2"},
			{auth.ClientIDDrive, ParamDriveProtocolRevision, "min_drive_protocol_revision", "3"},
			{testDesktopClientID, testDesktopParam, testDesktopMinField, "4"},
		} {
			// Verified redirect on missing revision -> 302 with error=app_too_old + min_* + iss + state.
			q := url.Values{"state": {"s1"}}
			req := requestWithID(http.MethodGet, "/api/v1/oauth/authorize")
			rec := httptest.NewRecorder()
			if ok := gate.enforceOAuthAuthorize(rec, req, q, tc.clientID, testSyntheticRedirect, testSyntheticIssuer, verifyOK); ok {
				t.Fatalf("%s missing rev: expected refusal", tc.clientID)
			}
			if rec.Code != http.StatusFound {
				t.Fatalf("%s verified redirect status = %d, want 302", tc.clientID, rec.Code)
			}
			loc, err := url.Parse(rec.Header().Get("Location"))
			if err != nil {
				t.Fatalf("%s parse Location: %v", tc.clientID, err)
			}
			rq := loc.Query()
			if rq.Get("error") != CodeAppTooOld || rq.Get(tc.wantMinField) != tc.wantMinVal || rq.Get("iss") != testSyntheticIssuer || rq.Get("state") != "s1" {
				t.Fatalf("%s redirect query = %v", tc.clientID, rq)
			}

			// Verified redirect on malformed revision -> 302 error=invalid_request without min_*.
			badQ := url.Values{tc.paramName: {"01"}, "state": {"s2"}}
			rec = httptest.NewRecorder()
			if ok := gate.enforceOAuthAuthorize(rec, req, badQ, tc.clientID, testSyntheticRedirect, testSyntheticIssuer, verifyOK); ok {
				t.Fatalf("%s malformed rev: expected refusal", tc.clientID)
			}
			loc, err = url.Parse(rec.Header().Get("Location"))
			if err != nil {
				t.Fatalf("%s parse bad Location: %v", tc.clientID, err)
			}
			if rec.Code != http.StatusFound || loc.Query().Get("error") != "invalid_request" || loc.Query().Get(tc.wantMinField) != "" {
				t.Fatalf("%s malformed redirect = (%d, %v)", tc.clientID, rec.Code, loc.Query())
			}

			// Unregistered redirect -> direct JSON 426 (no open redirect).
			rec = httptest.NewRecorder()
			if ok := gate.enforceOAuthAuthorize(rec, req, q, tc.clientID, "https://evil.example/cb", testSyntheticIssuer, verifyFail); ok {
				t.Fatalf("%s unregistered redirect: expected refusal", tc.clientID)
			}
			if rec.Code != http.StatusUpgradeRequired || rec.Header().Get("Location") != "" {
				t.Fatalf("%s unregistered fallback = (%d, Location=%q), want 426 direct JSON", tc.clientID, rec.Code, rec.Header().Get("Location"))
			}
			var payload map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("%s decode JSON: %v", tc.clientID, err)
			}
			if payload["error"] != CodeAppTooOld || payload[tc.wantMinField] == nil {
				t.Fatalf("%s direct JSON payload = %v", tc.clientID, payload)
			}
		}
	})

	t.Run("multi-client conflict and other-client optional refusal always return direct JSON even on verified redirect", func(t *testing.T) {
		t.Parallel()
		verifyCalled := false
		mustNotVerify := func(context.Context, string, string) error {
			verifyCalled = true
			return nil
		}

		// Multi-client conflict on /authorize
		req := requestWithID(http.MethodGet, "/api/v1/oauth/authorize")
		req.Header.Set(HeaderDriveProtocolRevision, "3")
		rec := httptest.NewRecorder()
		q := url.Values{ParamMobileProtocolRevision: {"2"}, "state": {"s1"}}
		if ok := gate.enforceOAuthAuthorize(rec, req, q, auth.ClientIDMobile, testSyntheticRedirect, testSyntheticIssuer, mustNotVerify); ok {
			t.Fatal("expected multi-client conflict refusal")
		}
		if rec.Code != http.StatusBadRequest || rec.Header().Get("Location") != "" || verifyCalled {
			t.Fatalf("multi-client conflict = (%d, Location=%q, verifyCalled=%v), want 400 direct JSON without calling verifyRedirect", rec.Code, rec.Header().Get("Location"), verifyCalled)
		}

		// Other-client optional stale signal on /authorize
		req2 := requestWithID(http.MethodGet, "/api/v1/oauth/authorize")
		rec2 := httptest.NewRecorder()
		q2 := url.Values{testDesktopParam: {"2"}, "state": {"s2"}}
		if ok := gate.enforceOAuthAuthorize(rec2, req2, q2, auth.ClientIDMobile, testSyntheticRedirect, testSyntheticIssuer, mustNotVerify); ok {
			t.Fatal("expected other-client optional refusal")
		}
		if rec2.Code != http.StatusUpgradeRequired || rec2.Header().Get("Location") != "" || verifyCalled {
			t.Fatalf("other-client optional = (%d, Location=%q, verifyCalled=%v), want 426 direct JSON without calling verifyRedirect", rec2.Code, rec2.Header().Get("Location"), verifyCalled)
		}
		var payload map[string]any
		if err := json.Unmarshal(rec2.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode payload: %v", err)
		}
		if payload[testDesktopMinField] != float64(4) {
			t.Fatalf("other-client optional payload = %v, want %s=4", payload, testDesktopMinField)
		}
	})

	t.Run("token pre-lookup catches duplicate params and stale optional signals; post-lookup enforces required", func(t *testing.T) {
		t.Parallel()
		// Duplicate form parameters tested directly at the gate layer (OAuth form parser rejects duplicates upstream).
		req := requestWithID(http.MethodPost, "/api/v1/oauth/token")
		rec := httptest.NewRecorder()
		dupForm := url.Values{ParamMobileProtocolRevision: {"2", "2"}}
		if ok := gate.enforceOAuthTokenPreLookup(rec, req, dupForm); ok {
			t.Fatal("expected duplicate mobile param refusal")
		}
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("duplicate param status = %d, want 400; body=%s", rec.Code, rec.Body.String())
		}

		// Post-lookup required check enforces for all 3 profiles, skips unknown client.
		for _, tc := range []struct {
			clientID     string
			wantMinField string
			wantMinVal   float64
		}{
			{auth.ClientIDMobile, "min_mobile_protocol_revision", 2},
			{auth.ClientIDDrive, "min_drive_protocol_revision", 3},
			{testDesktopClientID, testDesktopMinField, 4},
		} {
			rec := httptest.NewRecorder()
			if ok := gate.enforceOAuthTokenPostLookup(rec, req, url.Values{}, tc.clientID); ok {
				t.Fatalf("%s missing rev post-lookup: expected refusal", tc.clientID)
			}
			if rec.Code != http.StatusUpgradeRequired {
				t.Fatalf("%s post-lookup status = %d, want 426", tc.clientID, rec.Code)
			}
			var body map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("%s decode body: %v", tc.clientID, err)
			}
			if body[tc.wantMinField] != tc.wantMinVal {
				t.Fatalf("%s body = %v, want %s=%v", tc.clientID, body, tc.wantMinField, tc.wantMinVal)
			}
		}

		recUnknown := httptest.NewRecorder()
		if ok := gate.enforceOAuthTokenPostLookup(recUnknown, req, url.Values{}, "mcp-unregistered-profile"); !ok {
			t.Fatalf("non-profile client unexpectedly refused post-lookup: %d %s", recUnknown.Code, recUnknown.Body.String())
		}
	})
}

func TestClientProtocolAPIAuthPreAndPostAuth(t *testing.T) {
	t.Parallel()

	gate := newThreeClientTestGate(
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 3, Min: 2, Warn: 3} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 5, Min: 3, Warn: 4} },
		func() version.ClientProtocolPolicy { return version.ClientProtocolPolicy{Current: 7, Min: 4, Warn: 6} },
	)

	// Pre-auth allows absent or valid headers.
	req := requestWithID(http.MethodGet, "/api/v1/me")
	if prob := gate.checkAPIRequestPreAuth(req); prob != nil {
		t.Fatalf("absent header pre-auth = %+v, want nil", prob)
	}
	req.Header.Set(testDesktopHeader, "4")
	if prob := gate.checkAPIRequestPreAuth(req); prob != nil {
		t.Fatalf("valid desktop header pre-auth = %+v, want nil", prob)
	}

	// Post-auth: outpost-mobile (RequireHeaderPostAuth=false) stays allowed when header omitted.
	noHdrReq := requestWithID(http.MethodGet, "/api/v1/me")
	mobilePrincipal := &authctx.Principal{AuthKind: authctx.AuthKindOAuthBearer, OAuthClientID: auth.ClientIDMobile}
	if prob := gate.checkAPIRequestPostAuth(noHdrReq, mobilePrincipal); prob != nil {
		t.Fatalf("mobile post-auth omitted header = %+v, want nil", prob)
	}

	// Post-auth: outpost-drive and synthetic desktop (RequireHeaderPostAuth=true) reject omitted header with 426.
	drivePrincipal := &authctx.Principal{AuthKind: authctx.AuthKindOAuthBearer, OAuthClientID: auth.ClientIDDrive}
	if prob := gate.checkAPIRequestPostAuth(noHdrReq, drivePrincipal); prob == nil || prob.Status != http.StatusUpgradeRequired || prob.MinDriveProtocolRevision != 3 {
		t.Fatalf("drive post-auth omitted header = %+v, want 426 min_drive=3", prob)
	}
	desktopPrincipal := &authctx.Principal{AuthKind: authctx.AuthKindOAuthBearer, OAuthClientID: testDesktopClientID}
	desktopProb := gate.checkAPIRequestPostAuth(noHdrReq, desktopPrincipal)
	if desktopProb == nil || desktopProb.Status != http.StatusUpgradeRequired || desktopProb.Extensions[testDesktopMinField] != 4 {
		t.Fatalf("desktop post-auth omitted header = %+v, want 426 %s=4", desktopProb, testDesktopMinField)
	}

	// Post-auth ignores non-OAuthBearer principals (sessions).
	sessionPrincipal := &authctx.Principal{AuthKind: authctx.AuthKindSession, OAuthClientID: auth.ClientIDDrive}
	if prob := gate.checkAPIRequestPostAuth(noHdrReq, sessionPrincipal); prob != nil {
		t.Fatalf("session post-auth = %+v, want nil", prob)
	}

	// Standalone default-gate fallback when middleware was not mounted.
	fallback := clientProtocolGateFromContext(context.Background())
	if prob := fallback.checkAPIRequestPostAuth(noHdrReq, drivePrincipal); prob == nil || prob.Status != http.StatusUpgradeRequired || prob.MinDriveProtocolRevision != version.MinDriveProtocolRevision {
		t.Fatalf("standalone fallback drive post-auth = %+v, want 426 min=%d", prob, version.MinDriveProtocolRevision)
	}
	if prob := fallback.checkAPIRequestPostAuth(noHdrReq, mobilePrincipal); prob != nil {
		t.Fatalf("standalone fallback mobile post-auth = %+v, want nil", prob)
	}
}

func TestClientProtocolDynamicPolicyCallbackAndPairingIntBody(t *testing.T) {
	t.Parallel()

	var minMobile atomic.Int64
	minMobile.Store(1)
	gate := newDefaultClientProtocolGate(
		func() version.ClientProtocolPolicy {
			// Deliberately return unnormalized Warn=0 to confirm normalization runs dynamically.
			return version.ClientProtocolPolicy{Current: 4, Min: int(minMobile.Load()), Warn: 0}
		},
		nil,
	)

	p1, ok := gate.policyForClient(auth.ClientIDMobile)
	if !ok || p1 != (version.ClientProtocolPolicy{Current: 4, Min: 1, Warn: 1}) {
		t.Fatalf("initial normalized policy = (%+v, %v), want ({4 1 1}, true)", p1, ok)
	}

	req := requestWithID(http.MethodGet, "/api/v1/me")
	req.Header.Set(HeaderMobileProtocolRevision, "1")
	if prob := gate.checkAPIRequestPreAuth(req); prob != nil {
		t.Fatalf("rev 1 when min=1 got %+v, want nil", prob)
	}

	// Bump policy dynamically without rebuilding the gate.
	minMobile.Store(3)
	p2, ok := gate.policyForClient(auth.ClientIDMobile)
	if !ok || p2 != (version.ClientProtocolPolicy{Current: 4, Min: 3, Warn: 3}) {
		t.Fatalf("updated normalized policy = (%+v, %v), want ({4 3 3}, true)", p2, ok)
	}
	if prob := gate.checkAPIRequestPreAuth(req); prob == nil || prob.Status != http.StatusUpgradeRequired || prob.MinMobileProtocolRevision != 3 {
		t.Fatalf("rev 1 after dynamic bump to min=3 got %+v, want 426 min=3", prob)
	}

	// Mobile Pairing integer body checks against dynamically updated min=3.
	pairReq := requestWithID(http.MethodPost, "/api/v1/auth/mobile-pairing/exchange")
	if prob := gate.checkPairingExchange(pairReq, nil); prob == nil || prob.Status != http.StatusUpgradeRequired || prob.MinMobileProtocolRevision != 3 {
		t.Fatalf("nil body without header = %+v, want 426 min=3", prob)
	}
	neg := -1
	negProb := gate.checkPairingExchange(pairReq, &neg)
	if negProb == nil || negProb.Status != http.StatusBadRequest || negProb.Code != "invalid_request" {
		t.Fatalf("negative body = %+v, want 400 invalid_request", negProb)
	}
	if negProb.RequestID != testSyntheticReqID || negProb.GetHeaders().Get("Cache-Control") != "no-store" {
		t.Fatalf("negative body missing RequestID or no-store: id=%q cc=%q", negProb.RequestID, negProb.GetHeaders().Get("Cache-Control"))
	}
	if want := "invalid " + ParamMobileProtocolRevision + " parameter: expected non-negative integer revision"; negProb.Detail != want {
		t.Fatalf("negative body detail = %q, want %q", negProb.Detail, want)
	}
	badHdrNegBodyReq := requestWithID(http.MethodPost, "/api/v1/auth/mobile-pairing/exchange")
	badHdrNegBodyReq.Header.Set(HeaderMobileProtocolRevision, "bad")
	badHdrProb := gate.checkPairingExchange(badHdrNegBodyReq, &neg)
	if badHdrProb == nil || badHdrProb.Status != http.StatusBadRequest || !strings.Contains(badHdrProb.Detail, HeaderMobileProtocolRevision) {
		t.Fatalf("malformed header + negative body = %+v, want 400 mentioning header", badHdrProb)
	}
	stale := 2
	if prob := gate.checkPairingExchange(pairReq, &stale); prob == nil || prob.Status != http.StatusUpgradeRequired || prob.MinMobileProtocolRevision != 3 {
		t.Fatalf("stale body = %+v, want 426 min=3", prob)
	}
	valid := 3
	if prob := gate.checkPairingExchange(pairReq, &valid); prob != nil {
		t.Fatalf("valid body = %+v, want nil", prob)
	}
	hdrConflictReq := requestWithID(http.MethodPost, "/api/v1/auth/mobile-pairing/exchange")
	hdrConflictReq.Header.Set(HeaderMobileProtocolRevision, "4")
	if prob := gate.checkPairingExchange(hdrConflictReq, &valid); prob == nil || prob.Status != http.StatusBadRequest || prob.Code != "invalid_request" {
		t.Fatalf("header=4 body=3 = %+v, want 400 invalid_request", prob)
	}

	if got := gate.mustPolicyForClient(auth.ClientIDMobile); got != p2 {
		t.Fatalf("mustPolicyForClient(mobile) = %+v, want %+v", got, p2)
	}
	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("mustPolicyForClient(missing) did not panic")
			}
		}()
		_ = gate.mustPolicyForClient("unknown-client")
	}()
}
