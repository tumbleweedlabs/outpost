package httpapi

import (
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func authenticateRequest(r *http.Request, authFn func() authctx.Authenticator, cfgFn func() *config.Config) (*authctx.Principal, *Problem) {
	var authenticator authctx.Authenticator = authctx.DenyAllAuthenticator{}
	if authFn != nil {
		if resolved := authFn(); resolved != nil {
			authenticator = resolved
		}
	}

	principal, err := authenticator.Authenticate(r.Context(), r)
	if err == nil && principal != nil && principal.WorkspaceID != "" {
		if principal.AuthKind == authctx.AuthKindSession {
			if csrfProb := verifyCookieCSRF(r, cfgFn); csrfProb != nil {
				return nil, csrfProb
			}
		}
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
// enforcing Origin/Sec-Fetch-Site CSRF protection on cookie-authenticated
// unsafe methods and writing an RFC 9457 Problem Details response on failure.
func RequireAuthMiddleware(authFn func() authctx.Authenticator, cfgFn func() *config.Config) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p, prob := authenticateRequest(r, authFn, cfgFn)
			if prob != nil {
				WriteProblem(w, r, prob)
				return
			}
			next.ServeHTTP(w, r.WithContext(authctx.WithPrincipal(r.Context(), p)))
		})
	}
}

func humaAuthMiddleware(api huma.API, authFn func() authctx.Authenticator, cfgFn func() *config.Config) func(ctx huma.Context, next func(huma.Context)) {
	return func(ctx huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(ctx)
		p, prob := authenticateRequest(r, authFn, cfgFn)
		if prob != nil {
			_ = huma.WriteErr(api, ctx, prob.Status, prob.Detail, prob)
			return
		}
		next(huma.WithContext(ctx, authctx.WithPrincipal(ctx.Context(), p)))
	}
}

// humaStepUpMiddleware enforces User-level 15-minute step-up re-authentication
// on sensitive security mutations, returning RFC 9457 403 (code: step_up_required)
// when step-up authentication is missing or expired.
func humaStepUpMiddleware(api huma.API, clk clock.Clock) func(ctx huma.Context, next func(huma.Context)) {
	if clk == nil {
		clk = clock.RealClock{}
	}
	return func(ctx huma.Context, next func(huma.Context)) {
		principal, ok := authctx.FromContext(ctx.Context())
		if !ok || principal == nil {
			p := NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
			p.RequestID = logging.RequestIDFromContext(ctx.Context())
			_ = huma.WriteErr(api, ctx, p.Status, p.Detail, p)
			return
		}
		valid := false
		if principal.StepUpAt != nil {
			elapsed := clk.Now().UTC().Sub(principal.StepUpAt.UTC())
			valid = elapsed >= 0 && elapsed < auth.StepUpWindow
		}
		if !valid {
			p := NewProblem(http.StatusForbidden, "step_up_required", "recent re-authentication required for this action")
			p.RequestID = logging.RequestIDFromContext(ctx.Context())
			_ = huma.WriteErr(api, ctx, p.Status, p.Detail, p)
			return
		}
		next(ctx)
	}
}
