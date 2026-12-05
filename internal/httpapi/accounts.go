package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func accountOperation(id, method, path, summary, tag string) huma.Operation {
	return httpx.AuthenticatedOperation(id, method, path, summary, tag)
}

func accountService(ctx context.Context, deps Dependencies) (*auth.Service, *authctx.Principal, error) {
	p, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	svc, err := availableAuth(deps)
	return svc, p, err
}

func availableAuth(deps Dependencies) (*auth.Service, error) {
	if deps.Auth != nil {
		if svc := deps.Auth(); svc != nil {
			return svc, nil
		}
	}
	return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "auth service unavailable")
}

func adminMiddleware(ctx huma.Context, next func(huma.Context)) {
	p, ok := authctx.FromContext(ctx.Context())
	if !ok || !p.IsAdmin {
		r, w := humachi.Unwrap(ctx)
		WriteProblem(w, r, NewProblem(http.StatusForbidden, "admin_required", auth.ErrAdminRequired.Error()))
		return
	}
	next(ctx)
}

// resourceETag fingerprints the public representation before adding its ETag.
// Callers use this with JSON-safe API response types.
func resourceETag(value any) string {
	return httpx.ResourceETag(value)
}
