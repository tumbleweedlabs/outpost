package mail

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const messagePartPath = mailMessagesPath + "/{id}/parts/{part_id}"

// registerMessagePartRoutes mounts the raw download of a message's
// attachments and inline parts. It answers Range, If-Range and
// If-None-Match, and downloads the message body first when it is not stored.
func registerMessagePartRoutes(deps RouteDeps) {
	documentMessagePartRoute(deps.AuthedAPI)
	if deps.Root == nil || deps.RequireAuth == nil {
		return
	}
	deps.Root.With(deps.RequireAuth).Get(messagePartPath, func(w http.ResponseWriter, r *http.Request) {
		serveMessagePart(w, r, deps)
	})
}

func serveMessagePart(w http.ResponseWriter, r *http.Request, deps RouteDeps) {
	ctx := r.Context()
	w.Header().Set("Cache-Control", privateNoStore)
	svc, principal, err := requireMailService(ctx, deps)
	if err != nil {
		writeRawProblem(w, r, err)
		return
	}
	disposition := r.URL.Query().Get("disposition")
	if disposition != "" && disposition != "inline" && disposition != "attachment" {
		writeRawProblem(w, r, newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed",
			"disposition must be inline or attachment"))
		return
	}
	part, err := svc.OpenMessagePart(ctx, principal.WorkspaceID, chi.URLParam(r, "id"), chi.URLParam(r, "part_id"))
	if err != nil {
		writeRawProblem(w, r, mapMessagePartError(r, deps, err))
		return
	}
	defer func() { _ = part.Close() }()

	if r.URL.Query().Get("check") == "true" {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	h := w.Header()
	contentType, contentDisposition := partAttachmentType(part)
	if disposition == "inline" {
		// Previews follow the Drive rules, decided from the bytes.
		meta, err := part.PreviewDetails()
		if err != nil {
			writeRawProblem(w, r, mapMessagePartError(r, deps, err))
			return
		}
		contentType, contentDisposition = meta.InlineContentType(), "inline"
		if meta.Handler == "svg" {
			h.Add("Vary", "Sec-Fetch-Dest")
		}
		if meta.RequiresAttachment(r.Header.Get("Sec-Fetch-Dest")) {
			contentDisposition = partAttachmentDisposition(part)
		}
	}
	h.Set("Content-Type", contentType)
	h.Set("Content-Disposition", contentDisposition)
	h.Set("ETag", part.ETag)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Security-Policy", inlineImageCSP)
	response := &inlineImageResponse{ResponseWriter: w, request: r, size: int(part.Size), etag: part.ETag}
	http.ServeContent(response, r, "", time.Time{}, part.File)
}

func mapMessagePartError(r *http.Request, deps RouteDeps, err error) error {
	if errors.Is(err, ErrPartNotFound) {
		return newProblem(r.Context(), http.StatusNotFound, "not_found", err.Error())
	}
	return mapMessageError(r.Context(), deps, err)
}

func documentMessagePartRoute(api huma.API) {
	if api == nil {
		return
	}
	stringSchema := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringSchema}
	}
	binary := map[string]*huma.MediaType{"application/octet-stream": {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}}
	partHeaders := map[string]*huma.Header{
		"Accept-Ranges":                header("bytes."),
		"Cache-Control":                header("Private, no-store."),
		"Content-Disposition":          header("attachment with the part's filename, or inline when disposition=inline was asked for and allowed."),
		"Content-Length":               {Description: "Size of the response in bytes.", Schema: &huma.Schema{Type: huma.TypeInteger, Format: "int64"}},
		"Content-Security-Policy":      header("default-src 'none'; sandbox."),
		"Cross-Origin-Resource-Policy": header("same-origin."),
		"ETag":                         header("Strong validator for the part's bytes."),
		"X-Content-Type-Options":       header("nosniff."),
	}
	partialHeaders := map[string]*huma.Header{"Content-Range": header("Returned byte interval for a single range.")}
	for k, v := range partHeaders {
		partialHeaders[k] = v
	}
	problem := map[string]*huma.MediaType{httpx.ProblemContentType: {Schema: &huma.Schema{Ref: "#/components/schemas/Problem"}}}

	op := mailOperation("getMailMessagePart", http.MethodGet, messagePartPath,
		"Download an attachment or inline part of a mail message")
	op.Description = "Streams the decoded bytes of one part the message's attachments list names by part_id. " +
		"When the message body is not stored on the Instance (older than the account's local-copy window, or evicted from the cache), " +
		"it is downloaded from the mail server first without marking the message read. " +
		"The part is served as an attachment unless disposition=inline is asked for. " +
		"Then its type comes from its bytes, as getMailMessagePartMetadata reports, under the Drive preview rules: " +
		"images, PDF, audio and video with their own type, text, tables and HTML as text/plain, " +
		"SVG inline only when loaded as an image (Sec-Fetch-Dest: image), and anything else as an application/octet-stream attachment. " +
		"Without disposition=inline, types a browser could run, such as HTML and SVG, are served as application/octet-stream. " +
		"With check=true it answers 204 once the part is ready, without sending it. Supports Range, If-Range, If-Match and If-None-Match."
	op.Errors = nil
	op.MaxBodyBytes = 0
	op.Parameters = []*huma.Param{
		{Name: "id", In: "path", Required: true, Description: "Mail Message identifier (msg_...).", Schema: stringSchema},
		{Name: "part_id", In: "path", Required: true, Description: "The part_id from the message's attachments list.",
			Schema: &huma.Schema{Type: huma.TypeString, Pattern: "^[1-9][0-9]{0,4}$"}},
		{Name: "disposition", In: "query", Description: "inline to show the part in the browser when its type allows it. Defaults to attachment.",
			Schema: &huma.Schema{Type: huma.TypeString, Enum: []any{"inline", "attachment"}}},
		{Name: "check", In: "query", Description: "true to check the download would succeed, answering 204 with no body.",
			Schema: &huma.Schema{Type: huma.TypeBoolean}},
		{Name: "Sec-Fetch-Dest", In: "header", Description: "Set by the browser. image lets an SVG show inline.", Schema: stringSchema},
		{Name: "If-Match", In: "header", Description: "Send the part only if this strong ETag still matches.", Schema: stringSchema},
		{Name: "Range", In: "header", Description: "A byte range of the part.", Schema: stringSchema},
		{Name: "If-Range", In: "header", Description: "Send the range only if this strong ETag still matches. Otherwise send the whole part.", Schema: stringSchema},
		{Name: "If-None-Match", In: "header", Description: "Return 304 if the part's ETag matches.", Schema: stringSchema},
	}
	op.Responses = map[string]*huma.Response{
		"200": {Description: "The part's bytes.", Headers: partHeaders, Content: binary},
		"204": {Description: "check=true: the part is ready."},
		"206": {Description: "Part of the part's bytes.", Headers: partialHeaders, Content: binary},
		"304": {Description: "The part is unchanged."},
		"412": {Description: "An If-Match or If-Unmodified-Since precondition failed."},
		"416": {Description: http.StatusText(http.StatusRequestedRangeNotSatisfiable), Content: problem,
			Headers: map[string]*huma.Header{"Content-Range": header("Total size in the form bytes */<size>.")}},
	}
	for _, status := range []int{401, 404, 422, 500, 503} {
		op.Responses[strconv.Itoa(status)] = &huma.Response{Description: http.StatusText(status), Content: problem}
	}
	api.OpenAPI().AddOperation(&op)
}
