package mail

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
)

const (
	inlineImagePath = mailMessagesPath + "/{id}/inline"
	maxCIDLength    = 998
	inlineImageCSP  = "default-src 'none'; sandbox"
)

// registerInlineImageRoute mounts the inline images a message's HTML body
// references by Content-ID. It is a raw handler, like other byte downloads,
// so it answers Range, If-Range and If-None-Match.
func registerInlineImageRoute(deps RouteDeps) {
	documentInlineImageRoute(deps.AuthedAPI)
	if deps.Root == nil || deps.RequireAuth == nil {
		return
	}
	deps.Root.With(deps.RequireAuth).Get(inlineImagePath, func(w http.ResponseWriter, r *http.Request) {
		serveInlineImage(w, r, deps)
	})
}

func serveInlineImage(w http.ResponseWriter, r *http.Request, deps RouteDeps) {
	ctx := r.Context()
	w.Header().Set("Cache-Control", privateNoStore)
	svc, principal, err := requireMailService(ctx, deps)
	if err != nil {
		writeRawProblem(w, err)
		return
	}
	cid := r.URL.Query().Get("cid")
	if cid == "" || len(cid) > maxCIDLength {
		writeRawProblem(w, newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed",
			fmt.Sprintf("cid is required and at most %d bytes", maxCIDLength)))
		return
	}
	part, err := svc.GetMessageInlinePart(ctx, principal.WorkspaceID, chi.URLParam(r, "id"), cid)
	if err != nil {
		writeRawProblem(w, mapHTMLError(ctx, deps, err))
		return
	}
	sum := sha256.Sum256(part.Data)
	etag := `"` + hex.EncodeToString(sum[:16]) + `"`
	h := w.Header()
	h.Set("Content-Type", part.ContentType)
	h.Set("ETag", etag)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Disposition", "inline")
	h.Set("Content-Security-Policy", inlineImageCSP)
	response := &inlineImageResponse{ResponseWriter: w, request: r, size: len(part.Data), etag: etag}
	http.ServeContent(response, r, "", time.Time{}, bytes.NewReader(part.Data))
}

// inlineImageResponse turns the plain-text errors http.ServeContent writes
// (416, 412) into Problem Details.
type inlineImageResponse struct {
	http.ResponseWriter
	request *http.Request
	size    int
	etag    string
	failed  bool
}

func (w *inlineImageResponse) WriteHeader(status int) {
	if status < 400 {
		w.ResponseWriter.WriteHeader(status)
		return
	}
	w.failed = true
	ctx := w.request.Context()
	h := w.Header()
	h.Del("Content-Disposition")
	h.Del("Content-Length")
	var problem *apiProblem
	switch status {
	case http.StatusRequestedRangeNotSatisfiable:
		h.Set("ETag", w.etag)
		h.Set("Accept-Ranges", "bytes")
		h.Set("Content-Range", "bytes */"+strconv.Itoa(w.size))
		problem = newProblem(ctx, status, "range_not_satisfiable", "The requested byte range is unavailable")
	case http.StatusPreconditionFailed:
		problem = newProblem(ctx, status, "version_conflict", "The content has changed")
	default:
		problem = newProblem(ctx, status, "internal_error", "Could not send the content")
	}
	writeProblemHeader(w.ResponseWriter, problem)
}

func (w *inlineImageResponse) Write(data []byte) (int, error) {
	if w.failed {
		// The Problem body is already written; drop ServeContent's text.
		return len(data), nil
	}
	return w.ResponseWriter.Write(data)
}

func writeRawProblem(w http.ResponseWriter, err error) {
	var problem *apiProblem
	if !errors.As(err, &problem) {
		problem = &apiProblem{
			Type: "urn:outpost:error:internal_error", Title: http.StatusText(http.StatusInternalServerError),
			Status: http.StatusInternalServerError, Code: "internal_error",
		}
	}
	w.Header().Del("Content-Disposition")
	writeProblemHeader(w, problem)
}

func writeProblemHeader(w http.ResponseWriter, problem *apiProblem) {
	for key, values := range problem.Headers {
		for _, v := range values {
			w.Header().Add(key, v)
		}
	}
	body, err := json.Marshal(problem)
	if err != nil {
		body = []byte(`{"code":"internal_error"}`)
	}
	w.Header().Set("Content-Type", problemContentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(problem.Status)
	_, _ = w.Write(body)
}

func documentInlineImageRoute(api huma.API) {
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
	imageHeaders := map[string]*huma.Header{
		"Accept-Ranges":                header("bytes."),
		"Cache-Control":                header("Private, no-store."),
		"Content-Disposition":          header("Inline."),
		"Content-Length":               {Description: "Size of the response in bytes.", Schema: &huma.Schema{Type: huma.TypeInteger, Format: "int64"}},
		"Content-Security-Policy":      header("default-src 'none'; sandbox."),
		"Cross-Origin-Resource-Policy": header("same-origin."),
		"ETag":                         header("Strong validator for the image bytes."),
		"X-Content-Type-Options":       header("nosniff."),
	}
	partialHeaders := map[string]*huma.Header{"Content-Range": header("Returned byte interval for a single range.")}
	for k, v := range imageHeaders {
		partialHeaders[k] = v
	}
	problem := map[string]*huma.MediaType{problemContentType: {Schema: &huma.Schema{Ref: "#/components/schemas/Problem"}}}

	op := mailOperation("getMailMessageInlineImage", http.MethodGet, inlineImagePath,
		"Get an inline image a mail message references by Content-ID")
	op.Description = "Streams the raster image part whose Content-ID matches cid, typed by its bytes rather than its MIME header. " +
		"Parts that are not PNG, JPEG, GIF, WebP, AVIF or BMP (SVG above all) return 404. Supports Range, If-Range and If-None-Match."
	op.Errors = nil
	op.MaxBodyBytes = 0
	op.Parameters = []*huma.Param{
		{Name: "id", In: "path", Required: true, Description: "Mail Message identifier (msg_...).", Schema: stringSchema},
		{Name: "cid", In: "query", Required: true, Description: "Content-ID of the inline part, without angle brackets.",
			Schema: &huma.Schema{Type: huma.TypeString, MinLength: intPtr(1), MaxLength: intPtr(maxCIDLength)}},
		{Name: "Range", In: "header", Description: "A byte range of the image.", Schema: stringSchema},
		{Name: "If-Range", In: "header", Description: "Send the range only if this strong ETag still matches. Otherwise send the whole image.", Schema: stringSchema},
		{Name: "If-None-Match", In: "header", Description: "Return 304 if the image ETag matches.", Schema: stringSchema},
	}
	op.Responses = map[string]*huma.Response{
		"200": {Description: "The inline raster image.", Headers: imageHeaders, Content: images},
		"206": {Description: "Part of the inline raster image.", Headers: partialHeaders, Content: images},
		"304": {Description: "The image is unchanged."},
		"416": {Description: http.StatusText(http.StatusRequestedRangeNotSatisfiable), Content: problem,
			Headers: map[string]*huma.Header{"Content-Range": header("Total size in the form bytes */<size>.")}},
	}
	for _, status := range []int{401, 404, 422, 500, 503} {
		op.Responses[strconv.Itoa(status)] = &huma.Response{Description: http.StatusText(status), Content: problem}
	}
	api.OpenAPI().AddOperation(&op)
}

func intPtr(v int) *int { return &v }
