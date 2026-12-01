package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type mailMessageHTMLOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailMessageHTMLResource
}

// registerHTMLRoutes mounts the sanitized HTML body of a message and the
// inline images it references. Both are scoped to the caller's Workspace
// and live only on the authenticated API.
func registerHTMLRoutes(deps RouteDeps) {
	htmlOp := mailOperation(
		"getMailMessageHTML",
		http.MethodGet,
		mailMessagesPath+"/{id}/html",
		"Get a mail message's HTML body, sanitized for a sandboxed frame",
	)
	htmlOp.Description = "Returns the message's HTML body as a complete, sanitized document for a sandboxed iframe's srcdoc. " +
		"Remote images, stylesheets and media are removed and counted in blocked_remote_count; cid: references point at getMailMessageInlineImage. " +
		"Returns 404 when the message has no HTML part."
	huma.Register(deps.AuthedAPI, htmlOp, func(ctx context.Context, in *getMailMessageInput) (*mailMessageHTMLOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.GetMessageHTML(ctx, principal.WorkspaceID, in.ID)
		if err != nil {
			return nil, mapHTMLError(ctx, deps, err)
		}
		return &mailMessageHTMLOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	registerInlineImageRoute(deps)
}

func mapHTMLError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrNoHTMLBody), errors.Is(err, ErrInlinePartNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	default:
		return mapMessageError(ctx, deps, err)
	}
}
