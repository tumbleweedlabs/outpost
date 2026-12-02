package mail

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type updateMailAccountPOP3Input struct {
	ID      string `path:"id" doc:"Mail Account identifier (mac_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional optimistic concurrency ETag."`
	Body    struct {
		Retention          string `json:"retention" enum:"keep,days,immediate" doc:"keep leaves mail on the server; days deletes it retention_days after Outpost downloads it; immediate deletes it once it is saved in Outpost."`
		RetentionDays      int64  `json:"retention_days" minimum:"1" maximum:"3650" doc:"Days mail stays on the server when retention is days."`
		DeleteOnEmptyTrash bool   `json:"delete_on_empty_trash" doc:"Whether deleting a message for good in Outpost also deletes it from the server."`
	}
}

// registerPOP3Routes adds the endpoint for a POP3 account's server
// retention, shown in Settings → Mail.
func registerPOP3Routes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"updateMailAccountPOP3",
		http.MethodPatch,
		mailAccountsPath+"/{id}/pop3",
		"Choose when Outpost deletes a POP3 account's mail from its server",
	), func(ctx context.Context, in *updateMailAccountPOP3Input) (*mailAccountOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		acct, err := svc.UpdatePOP3Retention(ctx, principal.WorkspaceID, principal.UserID, in.ID, UpdatePOP3RetentionParams{
			Retention:          in.Body.Retention,
			RetentionDays:      in.Body.RetentionDays,
			DeleteOnEmptyTrash: in.Body.DeleteOnEmptyTrash,
			IfMatch:            in.IfMatch,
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
