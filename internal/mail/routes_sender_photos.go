package mail

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/mail/bimi"
)

const (
	mailSenderPhotosPath = "/api/v1/mail/sender-photos"
	bimiLogoPath         = mailMessagesPath + "/{id}/bimi-logo"
)

type lookupSenderPhotosInput struct {
	Body struct {
		Addresses  []string `json:"addresses,omitempty" maxItems:"100" doc:"Sender email addresses to look up in the caller's Workspace Contacts."`
		MessageIDs []string `json:"message_ids,omitempty" maxItems:"100" doc:"Optional Mail Message identifiers (msg_...) to evaluate for verified BIMI brand logos when no Outpost Contact photo matches."`
	}
}

type lookupSenderPhotosBody struct {
	Items []SenderPhoto `json:"items" nullable:"false" doc:"Resolved sender photos for the requested addresses and messages. Contact photos always take precedence over BIMI; unmatched entries are omitted."`
}

type lookupSenderPhotosOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         lookupSenderPhotosBody
}

// registerSenderPhotoRoutes mounts batched sender avatar lookup and the
// message-scoped verified BIMI logo endpoint for the Mail list.
func registerSenderPhotoRoutes(deps RouteDeps) {
	op := mailOperation(
		"lookupMailSenderPhotos",
		http.MethodPost,
		mailSenderPhotosPath,
		"Look up avatar photos and verified BIMI logos for a batch of email senders in the authenticated Workspace",
	)
	op.Description = "Resolves Outpost Contact photos for addresses, and verified BIMI brand logos for message_ids whose sender has no Contact photo. " +
		"A message qualifies for BIMI only when its stored trusted Authentication-Results passed DMARC, its sender is on the Workspace's remote-image allowlist, and the brand logo matches a valid VMC or CMC certificate."
	huma.Register(deps.AuthedAPI, op, func(ctx context.Context, in *lookupSenderPhotosInput) (*lookupSenderPhotosOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.LookupSenderPhotos(ctx, principal.WorkspaceID, in.Body.Addresses, in.Body.MessageIDs)
		if errors.Is(err, ErrInvalidSenderPhotoRequest) {
			return nil, newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
		}
		if errors.Is(err, ErrMessageNotFound) {
			return nil, newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
		}
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &lookupSenderPhotosOutput{
			CacheControl: privateNoStore,
			Body:         lookupSenderPhotosBody{Items: items},
		}, nil
	})

	registerBIMILogoRoute(deps)
}

// registerBIMILogoRoute mounts the verified BIMI SVG brand logo endpoint
// scoped by message ID so every request re-verifies Workspace ownership,
// per-message DMARC qualification, and the Workspace's remote-image allowlist.
func registerBIMILogoRoute(deps RouteDeps) {
	documentBIMILogoRoute(deps.AuthedAPI)
	if deps.Root == nil || deps.RequireAuth == nil {
		return
	}
	deps.Root.With(deps.RequireAuth).Get(bimiLogoPath, func(w http.ResponseWriter, r *http.Request) {
		serveBIMILogo(w, r, deps)
	})
}

func serveBIMILogo(w http.ResponseWriter, r *http.Request, deps RouteDeps) {
	ctx := r.Context()
	h := w.Header()
	h.Set("Cache-Control", privateNoStore)
	h.Set("Referrer-Policy", "no-referrer")
	svc, principal, err := requireMailService(ctx, deps)
	if err != nil {
		writeRawProblem(w, r, err)
		return
	}
	logo, err := svc.GetMessageBIMILogo(ctx, principal.WorkspaceID, chi.URLParam(r, "id"))
	if err != nil {
		writeRawProblem(w, r, mapBIMILogoError(ctx, deps, err))
		return
	}
	h.Set("Content-Type", logo.ContentType)
	h.Set("Content-Length", strconv.Itoa(len(logo.SVG)))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Disposition", "inline")
	h.Set("Content-Security-Policy", bimi.LogoCSP)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(logo.SVG)
	}
}

func mapBIMILogoError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrBIMILogoNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	default:
		return mapMessageError(ctx, deps, err)
	}
}

func documentBIMILogoRoute(api huma.API) {
	if api == nil {
		return
	}
	stringSchema := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringSchema}
	}
	svgMedia := map[string]*huma.MediaType{
		bimi.SVGContentType: {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}},
	}
	logoHeaders := map[string]*huma.Header{
		"Cache-Control":                header("private, no-store."),
		"Content-Disposition":          header("inline."),
		"Content-Length":               {Description: "Size of the SVG logo in bytes.", Schema: &huma.Schema{Type: huma.TypeInteger, Format: "int64"}},
		"Content-Security-Policy":      header("default-src 'none'; sandbox."),
		"Cross-Origin-Resource-Policy": header("same-origin."),
		"Referrer-Policy":              header("no-referrer."),
		"X-Content-Type-Options":       header("nosniff."),
	}
	problem := map[string]*huma.MediaType{httpx.ProblemContentType: {Schema: &huma.Schema{Ref: "#/components/schemas/Problem"}}}

	op := mailOperation(
		"getMailMessageBIMILogo",
		http.MethodGet,
		bimiLogoPath,
		"Get a mail message's verified BIMI brand logo",
	)
	op.Description = "Serves the sender's VMC/CMC-verified BIMI SVG Tiny P/S brand logo from Outpost's own origin with a strict sandboxing Content-Security-Policy. " +
		"Re-verifies Workspace ownership, the message's stored trusted DMARC pass, and the Workspace's remote-image allowlist on every request, even when the domain logo is cached. " +
		"This route evaluates the message directly; list views call lookupMailSenderPhotos so Outpost Contact photos take precedence over BIMI. " +
		"Returns 404 when the message does not exist, did not pass trusted DMARC, its sender is not allowed to load remote images, or no valid certificate-backed BIMI logo exists."
	op.Errors = nil
	op.MaxBodyBytes = 0
	op.Parameters = []*huma.Param{
		{Name: "id", In: "path", Required: true, Description: "Mail Message identifier (msg_...).", Schema: stringSchema},
		{Name: "v", In: "query", Required: false, Description: "Optional cache-busting logo fingerprint.", Schema: stringSchema},
	}
	op.Responses = map[string]*huma.Response{
		"200": {Description: "The verified BIMI SVG brand logo.", Headers: logoHeaders, Content: svgMedia},
	}
	for _, status := range []int{401, 404, 500, 503} {
		op.Responses[strconv.Itoa(status)] = &huma.Response{Description: http.StatusText(status), Content: problem}
	}
	api.OpenAPI().AddOperation(&op)
}
