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

type getMailMessageInlineInput struct {
	ID  string `path:"id" doc:"Mail Message identifier (msg_...)."`
	CID string `query:"cid" required:"true" minLength:"1" maxLength:"998" doc:"Content-ID of the inline part, without angle brackets."`
}

type mailMessageInlineOutput struct {
	ContentType  string `header:"Content-Type"`
	CacheControl string `header:"Cache-Control"`
	NoSniff      string `header:"X-Content-Type-Options"`
	CrossOrigin  string `header:"Cross-Origin-Resource-Policy"`
	Disposition  string `header:"Content-Disposition"`
	CSP          string `header:"Content-Security-Policy"`
	Body         []byte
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

	inlineOp := mailOperation(
		"getMailMessageInlineImage",
		http.MethodGet,
		mailMessagesPath+"/{id}/inline",
		"Get an inline image a mail message references by Content-ID",
	)
	binary := &huma.MediaType{Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}
	stringHeader := func(description string) *huma.Header {
		return &huma.Header{Schema: &huma.Schema{Type: huma.TypeString}, Description: description}
	}
	inlineOp.Responses = map[string]*huma.Response{
		"200": {
			Description: "Inline raster image, typed by its content rather than its MIME header",
			Headers: map[string]*huma.Header{
				"Cache-Control":                stringHeader("Private, no-store."),
				"Content-Disposition":          stringHeader("Inline."),
				"Content-Security-Policy":      stringHeader("default-src 'none'; sandbox."),
				"Cross-Origin-Resource-Policy": stringHeader("same-origin."),
				"X-Content-Type-Options":       stringHeader("nosniff."),
			},
			Content: map[string]*huma.MediaType{
				"image/avif": binary, "image/bmp": binary, "image/gif": binary,
				"image/jpeg": binary, "image/png": binary, "image/webp": binary,
			},
		},
	}
	huma.Register(deps.AuthedAPI, inlineOp, func(ctx context.Context, in *getMailMessageInlineInput) (*mailMessageInlineOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		part, err := svc.GetMessageInlinePart(ctx, principal.WorkspaceID, in.ID, in.CID)
		if err != nil {
			return nil, mapHTMLError(ctx, deps, err)
		}
		return &mailMessageInlineOutput{
			ContentType:  part.ContentType,
			CacheControl: privateNoStore,
			NoSniff:      "nosniff",
			CrossOrigin:  "same-origin",
			Disposition:  "inline",
			CSP:          "default-src 'none'; sandbox",
			Body:         part.Data,
		}, nil
	})
}

func mapHTMLError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrNoHTMLBody), errors.Is(err, ErrInlinePartNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	default:
		return mapMessageError(ctx, deps, err)
	}
}
