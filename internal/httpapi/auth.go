package httpapi

import (
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func authenticateRequest(r *http.Request, authFn func() authctx.Authenticator) (*authctx.Principal, *Problem) {
	var auth authctx.Authenticator = authctx.DenyAllAuthenticator{}
	if authFn != nil {
		if resolved := authFn(); resolved != nil {
			auth = resolved
		}
	}

	principal, err := auth.Authenticate(r.Context(), r)
	if err == nil && principal != nil && principal.WorkspaceID != "" {
		return principal, nil
	}

	reqID := logging.RequestIDFromContext(r.Context())
	var authErr authctx.AuthError
	if err != nil && errors.As(err, &authErr) {
		p := NewProblem(authErr.HTTPStatus(), authErr.ProblemCode(), authErr.Error())
		p.RequestID = reqID
		return nil, p
	}

	p := NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
	p.RequestID = reqID
	return nil, p
}

// RequireAuthMiddleware authenticates raw chi HTTP handlers using authFn,
// writing an RFC 9457 Problem Details response on failure.
func RequireAuthMiddleware(authFn func() authctx.Authenticator) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p, prob := authenticateRequest(r, authFn)
			if prob != nil {
				WriteProblem(w, r, prob)
				return
			}
			next.ServeHTTP(w, r.WithContext(authctx.WithPrincipal(r.Context(), p)))
		})
	}
}

func humaAuthMiddleware(api huma.API, authFn func() authctx.Authenticator) func(ctx huma.Context, next func(huma.Context)) {
	return func(ctx huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(ctx)
		p, prob := authenticateRequest(r, authFn)
		if prob != nil {
			_ = huma.WriteErr(api, ctx, prob.Status, prob.Detail, prob)
			return
		}
		next(huma.WithContext(ctx, authctx.WithPrincipal(ctx.Context(), p)))
	}
}
