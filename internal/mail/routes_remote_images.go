package mail

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mail/imageproxy"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	remoteImageSendersPath = "/api/v1/mail/remote-image-senders"
	// remoteImageCSP keeps a proxied image from ever running as a document.
	remoteImageCSP = "default-src 'none'; sandbox"
	// remoteImageCacheControl lets the reader's browser keep a proxied image
	// for an hour, privately, so a message opened again does not refetch it.
	remoteImageCacheControl = "private, max-age=3600"
	// remoteImageWriteTimeout bounds how long sending one proxied image to
	// the reader may take.
	remoteImageWriteTimeout = 30 * time.Second
)

type listRemoteImageSendersInput struct {
	After string `query:"after" maxLength:"256" required:"false" doc:"Opaque pagination cursor from the previous page."`
	Limit int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum senders per page (default 50, max 200)."`
}

type remoteImageSenderListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[MailRemoteImageSenderResource]
}

type allowRemoteImageSenderInput struct {
	Body struct {
		Address string `json:"address" minLength:"3" maxLength:"320" doc:"Sender email address whose remote images always load."`
	}
}

type remoteImageSenderOutput struct {
	Status       int
	CacheControl string `header:"Cache-Control"`
	Body         MailRemoteImageSenderResource
}

type deleteRemoteImageSenderInput struct {
	ID string `path:"id" doc:"Allowed sender identifier (msa_...)."`
}

// registerRemoteImageRoutes mounts the image proxy and the Workspace's
// allowed senders.
func registerRemoteImageRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailRemoteImageSenders",
		http.MethodGet,
		remoteImageSendersPath,
		"List the senders whose remote images always load",
	), func(ctx context.Context, in *listRemoteImageSendersInput) (*remoteImageSenderListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListRemoteImageSenders(ctx, principal.WorkspaceID, in.After, in.Limit)
		if err != nil {
			return nil, mapRemoteImageSenderError(ctx, deps, err)
		}
		return &remoteImageSenderListOutput{CacheControl: privateNoStore, Body: page}, nil
	})

	allowOp := mailOperation(
		"allowMailRemoteImageSender",
		http.MethodPost,
		remoteImageSendersPath,
		"Always load remote images from a sender",
	)
	allowOp.Description = "Adds the address to the Workspace's allowed senders, so their messages load remote images without asking. " +
		"Adding an address that is already allowed returns the existing entry with 200; a new entry returns 201."
	allowOp.DefaultStatus = http.StatusCreated
	allowOp.Responses = map[string]*huma.Response{"200": {
		Description: "The address was already allowed.",
		Content: map[string]*huma.MediaType{"application/json": {
			Schema: &huma.Schema{Ref: "#/components/schemas/MailRemoteImageSenderResource"},
		}},
		Headers: map[string]*huma.Header{"Cache-Control": {Schema: &huma.Schema{Type: huma.TypeString}}},
	}}
	huma.Register(deps.AuthedAPI, allowOp, func(ctx context.Context, in *allowRemoteImageSenderInput) (*remoteImageSenderOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		sender, created, err := svc.AllowRemoteImageSender(ctx, principal.WorkspaceID, in.Body.Address)
		if err != nil {
			return nil, mapRemoteImageSenderError(ctx, deps, err)
		}
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		return &remoteImageSenderOutput{Status: status, CacheControl: privateNoStore, Body: sender}, nil
	})

	deleteOp := mailOperation(
		"deleteMailRemoteImageSender",
		http.MethodDelete,
		remoteImageSendersPath+"/{id}",
		"Stop always loading remote images from a sender",
	)
	deleteOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, deleteOp, func(ctx context.Context, in *deleteRemoteImageSenderInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteRemoteImageSender(ctx, principal.WorkspaceID, in.ID); err != nil {
			return nil, mapRemoteImageSenderError(ctx, deps, err)
		}
		return nil, nil
	})

	documentRemoteImageRoute(deps.API)
	if deps.Root == nil {
		return
	}
	// No session: the sandboxed message frame has no origin of its own and
	// sends no cookie. The HMAC signature is the only credential, and it
	// only ever names an address Outpost put in a message.
	deps.Root.Get(imageproxy.Path, func(w http.ResponseWriter, r *http.Request) {
		serveRemoteImage(w, r, deps)
	})
}

func mapRemoteImageSenderError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrRemoteImageSenderNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrInvalidSenderAddress):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}

func serveRemoteImage(w http.ResponseWriter, r *http.Request, deps RouteDeps) {
	ctx := r.Context()
	h := w.Header()
	h.Set("Cache-Control", privateNoStore)
	h.Set("Referrer-Policy", "no-referrer")
	var svc *Service
	if deps.Service != nil {
		svc = deps.Service()
	}
	if svc == nil || svc.crypto == nil {
		writeRawProblem(w, r, newProblem(ctx, http.StatusServiceUnavailable, "service_unavailable", "mail service unavailable"))
		return
	}
	img, release, err := svc.FetchRemoteImage(ctx, r.URL.Query())
	if err != nil {
		writeRawProblem(w, r, mapRemoteImageError(ctx, deps, err))
		return
	}
	defer release()
	// The image holds one of the Instance's few slots until it is written,
	// so a reader that stops reading can't keep it for long.
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(remoteImageWriteTimeout))
	h.Set("Cache-Control", remoteImageCacheControl)
	h.Set("Content-Type", img.ContentType)
	h.Set("Content-Length", strconv.Itoa(len(img.Data)))
	h.Set("X-Content-Type-Options", "nosniff")
	// The message frame has an opaque origin, so the image must be
	// readable cross-origin. It carries nothing private: anyone holding the
	// signed URL could fetch the same bytes from the sender.
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	h.Set("Content-Disposition", "inline")
	h.Set("Content-Security-Policy", remoteImageCSP)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(img.Data)
	}
}

func mapRemoteImageError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrRemoteImageProxyOff):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, imageproxy.ErrSignature):
		return newProblem(ctx, http.StatusForbidden, "invalid_signature", err.Error())
	case errors.Is(err, imageproxy.ErrBlocked):
		return newProblem(ctx, http.StatusBadGateway, "remote_image_blocked", err.Error())
	case errors.Is(err, imageproxy.ErrTooLarge):
		return newProblem(ctx, http.StatusBadGateway, "remote_image_too_large", err.Error())
	case errors.Is(err, imageproxy.ErrNotImage):
		return newProblem(ctx, http.StatusBadGateway, "remote_image_not_image", err.Error())
	case errors.Is(err, imageproxy.ErrRedirects):
		return newProblem(ctx, http.StatusBadGateway, "remote_image_redirects", err.Error())
	case errors.Is(err, imageproxy.ErrTimeout):
		return newProblem(ctx, http.StatusGatewayTimeout, "remote_image_timeout", err.Error())
	case errors.Is(err, imageproxy.ErrUnavailable):
		return newProblem(ctx, http.StatusBadGateway, "remote_image_unavailable", err.Error())
	default:
		if deps.Logger != nil {
			logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "mail image proxy failed", "error", err.Error())
		}
		return newProblem(ctx, http.StatusInternalServerError, "internal_error", "an internal error occurred")
	}
}

func documentRemoteImageRoute(api huma.API) {
	if api == nil {
		return
	}
	stringSchema := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringSchema}
	}
	binary := &huma.MediaType{Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}
	images := map[string]*huma.MediaType{
		"image/avif": binary, "image/bmp": binary, "image/gif": binary,
		"image/jpeg": binary, "image/png": binary, "image/webp": binary,
	}
	problem := map[string]*huma.MediaType{httpx.ProblemContentType: {Schema: &huma.Schema{Ref: "#/components/schemas/Problem"}}}
	op := huma.Operation{
		OperationID: "getMailRemoteImage",
		Method:      http.MethodGet,
		Path:        imageproxy.Path,
		Summary:     "Load a remote image of an HTML message through the image proxy",
		Description: "Fetches the image a signed URL names, on the reader's behalf, so the sender never sees the reader's IP address or browser. " +
			"URLs come only from getMailMessageHTML and carry an HMAC signature instead of a session, because the sandboxed message frame sends no cookie. " +
			"The fetch sends no header from the reader's browser, refuses loopback, private, link-local, CGNAT and cloud-metadata addresses at connect time, " +
			"follows at most 3 redirects, gives up after 15 seconds, and serves only PNG, JPEG, GIF, WebP, AVIF or BMP images up to 8 MiB, typed by their bytes. " +
			"Returns 404 while the Admin has switched the proxy off.",
		Tags:     []string{"Mail"},
		Security: []map[string][]string{},
		Parameters: []*huma.Param{
			{Name: "url", In: "query", Required: true, Description: "Remote image address.",
				Schema: &huma.Schema{Type: huma.TypeString, MinLength: intPtr(1), MaxLength: intPtr(imageproxy.MaxURLBytes)}},
			{Name: "exp", In: "query", Required: true, Description: "Expiry of the signed URL, in Unix seconds.", Schema: stringSchema},
			{Name: "sig", In: "query", Required: true, Description: "HMAC signature of url and exp.", Schema: stringSchema},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "The remote raster image.", Content: images, Headers: map[string]*huma.Header{
				"Cache-Control":                header("private, max-age=3600."),
				"Content-Disposition":          header("Inline."),
				"Content-Length":               {Description: "Size of the image in bytes.", Schema: &huma.Schema{Type: huma.TypeInteger, Format: "int64"}},
				"Content-Security-Policy":      header("default-src 'none'; sandbox."),
				"Cross-Origin-Resource-Policy": header("cross-origin, for the sandboxed message frame."),
				"Referrer-Policy":              header("no-referrer."),
				"X-Content-Type-Options":       header("nosniff."),
			}},
		},
	}
	for _, status := range []int{403, 404, 500, 502, 503, 504} {
		op.Responses[strconv.Itoa(status)] = &huma.Response{Description: http.StatusText(status), Content: problem}
	}
	api.OpenAPI().AddOperation(&op)
}
