package mail

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type deleteMailAccountInput struct {
	ID      string `path:"id" doc:"Mail Account identifier (mac_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional ETag; when set, the account is only removed if it still matches."`
}

func registerAccountRemoveRoutes(deps RouteDeps) {
	del := mailOperation(
		"deleteMailAccount",
		http.MethodDelete,
		mailAccountsPath+"/{id}",
		"Remove a Mail Account and its local Outpost data without touching the provider mailbox",
	)
	del.Description = "Stops active connections, cancels queued jobs, and deletes this Mail Account's cached messages, " +
		"unshared blobs, search rows, drafts, Outbox and scheduled entries, snoozes, Sending Identities, " +
		"and saved credentials or OAuth tokens from Outpost. Blobs still used by another Mail Account are kept. " +
		"The mailbox at the mail provider is left untouched."
	del.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, del, func(ctx context.Context, in *deleteMailAccountInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteAccount(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch); err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}
