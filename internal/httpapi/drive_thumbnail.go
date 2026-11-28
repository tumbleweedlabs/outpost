package httpapi

import (
	"bytes"
	"errors"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

const (
	driveThumbnailPath      = driveItemsPath + "/{id}/thumbnail"
	driveDisplayPreviewPath = driveItemsPath + "/{id}/preview"
)

func registerDriveThumbnail(root chi.Router, api huma.API, deps Dependencies) {
	authed := root.With(RequireAuthMiddleware(deps.Authenticator, deps.Config))
	authed.Get(driveThumbnailPath, func(w http.ResponseWriter, r *http.Request) {
		serveDerivedPreview(w, r, deps, drive.ThumbnailVariant)
	})
	authed.Get(driveDisplayPreviewPath, func(w http.ResponseWriter, r *http.Request) {
		serveDerivedPreview(w, r, deps, drive.DisplayPreviewVariant)
	})
	documentDerivedPreview(api, false)
	documentDerivedPreview(api, true)
}

func serveDerivedPreview(w http.ResponseWriter, r *http.Request, deps Dependencies, variant drive.PreviewVariant) {
	w.Header().Set("Cache-Control", privateDownload)
	svc, principal, err := driveRequest(r.Context(), deps)
	if err != nil {
		writeDownloadProblem(w, r, deps, err)
		return
	}
	showHidden := r.URL.Query().Get("show_hidden") == "true"
	thumbnail, err := svc.OpenDerivedPreview(r.Context(), principal.WorkspaceID, chi.URLParam(r, "id"), showHidden, variant, r.URL.Query().Get("version"))
	if err == nil && thumbnail != nil && len(thumbnail.Bytes) == 0 {
		err = drive.ErrThumbnailUnsupported
	}
	if err := derivedPreviewProblem(err, variant); err != nil {
		writeDownloadProblem(w, r, deps, err)
		return
	}
	servePreviewThumbnail(w, r, thumbnail)
}

func derivedPreviewProblem(err error, variant drive.PreviewVariant) error {
	label := "thumbnail"
	if variant == drive.DisplayPreviewVariant {
		label = "preview"
	}
	switch {
	case errors.Is(err, drive.ErrContentChanged):
		return NewProblem(http.StatusPreconditionFailed, "version_conflict", "The file has a newer version")
	case errors.Is(err, drive.ErrThumbnailTooLarge):
		return NewProblem(http.StatusRequestEntityTooLarge, label+"_input_too_large", "This file exceeds the "+label+" input limits")
	case errors.Is(err, drive.ErrThumbnailUnsupported):
		return NewProblem(http.StatusUnsupportedMediaType, label+"_unsupported", "A "+label+" is unavailable for this file")
	case errors.Is(err, drive.ErrThumbnailTimedOut):
		return NewProblem(http.StatusUnsupportedMediaType, label+"_timed_out", "This file exceeded the "+label+" processing time limit")
	case errors.Is(err, drive.ErrThumbnailBusy):
		return NewProblem(http.StatusServiceUnavailable, label+"_busy", "The "+label+" queue is full").WithHeader("Retry-After", "1")
	}
	return err
}

func servePreviewThumbnail(w http.ResponseWriter, r *http.Request, thumbnail *drive.Thumbnail) {
	if thumbnail == nil {
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(http.StatusAccepted)
		return
	}
	setInlinePreviewHeaders(w, thumbnail.MediaType)
	serveByteContent(w, r, &drive.Content{
		Size: int64(len(thumbnail.Bytes)), ETag: thumbnail.ETag,
		Reader: thumbnailByteReader{bytes.NewReader(thumbnail.Bytes)},
	})
}

type thumbnailByteReader struct{ *bytes.Reader }

func (thumbnailByteReader) Close() error { return nil }

func documentDerivedPreview(api huma.API, display bool) {
	oas := api.OpenAPI()
	problem := &huma.Schema{Ref: "#/components/schemas/Problem"}
	stringType := &huma.Schema{Type: huma.TypeString}
	binary := &huma.MediaType{Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringType}
	}
	headers := map[string]*huma.Header{
		"Accept-Ranges":                header("Bytes for range-addressable thumbnail content."),
		"Cache-Control":                header("Private, no-store."),
		"Content-Disposition":          header("Inline."),
		"Content-Security-Policy":      header("default-src 'none'; sandbox."),
		"Cross-Origin-Resource-Policy": header("same-origin."),
		"ETag":                         header("Strong validator for this thumbnail representation."),
		"X-Content-Type-Options":       header("nosniff."),
	}
	content := map[string]*huma.MediaType{"image/png": binary, "image/jpeg": binary, "image/webp": binary}
	op := &huma.Operation{
		OperationID: "getDriveItemThumbnail", Method: http.MethodGet, Path: driveThumbnailPath, Tags: []string{"Drive"},
		Summary:     "Get a metadata-stripped thumbnail or poster",
		Description: "Returns a thumbnail up to 400 pixels on its longest edge. Retry after a 202 response or when a preview.ready signal arrives for this item.",
		Security:    authenticatedSecurity,
		Parameters: []*huma.Param{
			{Name: "id", In: "path", Required: true, Schema: stringType},
			{Name: "show_hidden", In: "query", Schema: &huma.Schema{Type: huma.TypeBoolean}, Description: "Allow reading an indexed hidden item when hidden files are enabled."},
			{Name: "version", In: "query", Schema: stringType, Description: "Optional source file ETag from the metadata response."},
			{Name: "Range", In: "header", Schema: stringType},
			{Name: "If-Range", In: "header", Schema: stringType},
			{Name: "If-Match", In: "header", Schema: stringType},
			{Name: "If-None-Match", In: "header", Schema: stringType},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Orientation-correct thumbnail pixels.", Headers: headers, Content: content},
			"202": {Description: "Thumbnail generation is pending.", Headers: map[string]*huma.Header{"Retry-After": header("Seconds until the next polling attempt.")}},
			"206": {
				Description: "Partial thumbnail content.",
				Headers:     map[string]*huma.Header{"Content-Range": header("Returned byte interval for a single range."), "ETag": headers["ETag"]},
				Content:     map[string]*huma.MediaType{"image/png": binary, "image/jpeg": binary, "image/webp": binary, "multipart/byteranges": binary},
			},
			"304": {Description: "The thumbnail still matches the supplied ETag.", Headers: map[string]*huma.Header{"ETag": headers["ETag"]}},
		},
	}
	if display {
		op.OperationID = "getDriveItemDisplayPreview"
		op.Path = driveDisplayPreviewPath
		op.Summary = "Get a selective metadata-stripped display preview"
		op.Description = "Returns a display image up to 1920 pixels on its longest edge for oversized or non-browser photos. Retry after a 202 response or a preview.ready signal."
		op.Responses["200"].Content = map[string]*huma.MediaType{"image/webp": binary}
		op.Responses["206"].Content = map[string]*huma.MediaType{"image/webp": binary, "multipart/byteranges": binary}
	}
	for _, status := range []int{401, 403, 404, 412, 413, 415, 416, 500, 503} {
		op.Responses[strconv.Itoa(status)] = &huma.Response{
			Description: http.StatusText(status), Content: map[string]*huma.MediaType{ProblemContentType: {Schema: problem}},
		}
	}
	op.Responses["503"].Headers = map[string]*huma.Header{"Retry-After": header("Seconds until the next attempt when the queue is full or Drive is indexing.")}
	op.Responses["416"].Headers = map[string]*huma.Header{"Content-Range": header("Total size in the form bytes */<size>."), "ETag": headers["ETag"]}
	oas.AddOperation(op)
}
