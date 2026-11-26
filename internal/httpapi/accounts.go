package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
)

func accountOperation(id, method, path, summary, tag string) huma.Operation {
	return huma.Operation{
		OperationID: id, Method: method, Path: path, Summary: summary,
		Tags: []string{tag}, Security: authenticatedSecurity, MaxBodyBytes: 64 << 10,
	}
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
	encoded, _ := json.Marshal(value)
	sum := sha256.Sum256(encoded)
	return fmt.Sprintf("\"%x\"", sum)
}
