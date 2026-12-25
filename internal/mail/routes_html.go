package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type getMailMessageHTMLInput struct {
	ID         string `path:"id" doc:"Mail Message identifier (msg_...)."`
	LoadRemote bool   `query:"load_remote" required:"false" doc:"Load the message's remote images this time: through the Instance's image proxy, or straight from the sender with no referrer when the Admin has switched the proxy off. Images from an allowed sender load without it."`
	InlineCID  bool   `query:"inline_cid" required:"false" doc:"Embed small cid: raster images (<= 128 KiB each, <= 512 KiB total per message, MIME and magic-byte validated) directly as base64 data: URLs in the returned HTML document while leaving larger images on authenticated /inline URLs."`
}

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
		"Remote images, stylesheets and media are removed and counted in blocked_remote_count; cid: references point at getMailMessageInlineImage, or when inline_cid=true (advertised via mail_html_inline_cid), small raster images (<= 128 KiB each, <= 512 KiB total) are embedded directly as base64 data: URLs while larger images stay on /inline URLs. " +
		"With load_remote=true, or when the sender is on the allowed senders, remote images point at signed getMailRemoteImage URLs instead (or at the sender when the Admin has switched the proxy off). " +
		"Returns 404 when the message has no HTML part."
	huma.Register(deps.AuthedAPI, htmlOp, func(ctx context.Context, in *getMailMessageHTMLInput) (*mailMessageHTMLOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.GetMessageHTML(ctx, principal.WorkspaceID, in.ID, in.LoadRemote, in.InlineCID)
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
