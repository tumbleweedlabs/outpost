package mail

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type reconnectMailAccountInput struct {
	ID      string `path:"id" doc:"Mail Account identifier (mac_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional optimistic concurrency ETag."`
	Body    struct {
		IMAPPassword string  `json:"imap_password" minLength:"1" maxLength:"1024" writeOnly:"true" doc:"New IMAP password or app password. It is checked against the server before it is saved, and it is never returned."`
		SMTPPassword *string `json:"smtp_password,omitempty" maxLength:"1024" writeOnly:"true" doc:"New SMTP password, when the outgoing server uses a different one. Leave it out to keep the saved SMTP password, or to use the IMAP password when there is none. It is checked against the server before it is saved."`
	}
}

// registerReconnectRoutes adds the endpoint that brings a Mail Account paused
// by a refused sign-in back: it checks new credentials against the provider,
// saves them, and resumes sync.
func registerReconnectRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"reconnectMailAccount",
		http.MethodPost,
		mailAccountsPath+"/{id}/reconnect",
		"Sign a Mail Account in again with new credentials and resume sync",
	), func(ctx context.Context, in *reconnectMailAccountInput) (*mailAccountOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		// Shares the per-User guard with the connection test: both sign in to
		// the provider, and a burst of sign-ins can lock the account there.
		if _, busy := svc.testInFlight.LoadOrStore(principal.UserID, struct{}{}); busy {
			return nil, newProblem(ctx, http.StatusTooManyRequests, "mail_test_busy", "Another mail connection test is already running. Try again when it finishes.")
		}
		defer svc.testInFlight.Delete(principal.UserID)

		acct, err := svc.ReconnectAccount(ctx, principal.WorkspaceID, principal.UserID, in.ID, ReconnectAccountParams{
			IMAPPassword: in.Body.IMAPPassword,
			SMTPPassword: in.Body.SMTPPassword,
			IfMatch:      in.IfMatch,
		})
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &mailAccountOutput{
			ETag:         acct.ETag,
			CacheControl: privateNoStore,
			Body:         acct,
		}, nil
	})
}
