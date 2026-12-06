package app

import (
	"context"
	"net/http"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// davAuthAdapter bridges dav.Authenticator onto auth.Service so internal/dav
// never imports internal/auth.
type davAuthAdapter struct {
	auth *auth.Service
}

func (a davAuthAdapter) VerifyPassword(ctx context.Context, identifier, password string) (dav.Credential, error) {
	cred, err := a.auth.VerifyDAVPassword(ctx, identifier, password)
	return dav.Credential{
		AppPasswordID: cred.AppPasswordID,
		UserID:        cred.UserID,
		WorkspaceID:   cred.WorkspaceID,
		CanWrite:      cred.CanWrite,
	}, err
}

func (a davAuthAdapter) AuthenticateBearer(ctx context.Context, r *http.Request) (*authctx.Principal, error) {
	return a.auth.Authenticate(ctx, r)
}

func (a davAuthAdapter) DAVHandle(ctx context.Context, userID, workspaceID string) (string, error) {
	return a.auth.DAVHandle(ctx, userID, workspaceID)
}

func (a davAuthAdapter) AuthorizePasswordWriteTx(ctx context.Context, q *sqlcgen.Queries, cred dav.Credential) (bool, error) {
	return a.auth.AuthorizeDAVPasswordWrite(ctx, q, auth.DAVCredential{
		AppPasswordID: cred.AppPasswordID,
		UserID:        cred.UserID,
		WorkspaceID:   cred.WorkspaceID,
		CanWrite:      cred.CanWrite,
	})
}

func (a davAuthAdapter) AuthorizeBearerWriteTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error {
	return a.auth.AuthorizeMutation(ctx, q, p, false, false)
}
