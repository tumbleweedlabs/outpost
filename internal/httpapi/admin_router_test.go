package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

type stubAdminAuthenticator struct {
	principals map[string]*authctx.Principal
}

func (s stubAdminAuthenticator) Authenticate(_ context.Context, r *http.Request) (*authctx.Principal, error) {
	if p, ok := s.principals[r.Header.Get("X-Test-Token")]; ok {
		return p, nil
	}
	return nil, nil
}

func TestRequireAdminMiddlewareEnforcesAuthAndRole(t *testing.T) {
	t.Parallel()
	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("resolve default config: %v", err)
	}
	auth := stubAdminAuthenticator{
		principals: map[string]*authctx.Principal{
			"user":  {UserID: "usr_user", WorkspaceID: "ws_user", AuthKind: authctx.AuthKindSession, IsAdmin: false},
			"admin": {UserID: "usr_admin", WorkspaceID: "ws_admin", AuthKind: authctx.AuthKindSession, IsAdmin: true},
		},
	}
	handler := requireAdminMiddleware(
		func() authctx.Authenticator { return auth },
		func() *config.Config { return cfg },
	)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	cases := []struct {
		name       string
		token      string
		wantStatus int
		wantCode   string
	}{
		{name: "signed out", token: "", wantStatus: http.StatusUnauthorized, wantCode: "unauthenticated"},
		{name: "non-admin", token: "user", wantStatus: http.StatusForbidden, wantCode: "admin_required"},
		{name: "admin", token: "admin", wantStatus: http.StatusOK},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/api/v1/admin/events", nil)
			req.RemoteAddr = "127.0.0.1:12345"
			if tc.token != "" {
				req.Header.Set("X-Test-Token", tc.token)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d: %s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if tc.wantCode != "" {
				var prob Problem
				if err := json.Unmarshal(rec.Body.Bytes(), &prob); err != nil {
					t.Fatalf("decode problem: %v", err)
				}
				if prob.Code != tc.wantCode {
					t.Fatalf("problem code = %q, want %q", prob.Code, tc.wantCode)
				}
			}
		})
	}
}
