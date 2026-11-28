package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

const (
	publicShareMetadataPath       = publicSharesBasePath + "/metadata"
	publicShareContentPath        = publicSharesBasePath + "/content"
	publicShareThumbnailPath      = publicSharesBasePath + "/thumbnail"
	publicShareDisplayPreviewPath = publicSharesBasePath + "/preview"
)

type publicShareFileInput struct {
	PublicShareInput
	Path string `query:"path" doc:"File path relative to the shared folder. Omit for a single-file Share Link."`
}

type publicPreviewMetadataOutput struct {
	CacheControl        string `header:"Cache-Control"`
	ReferrerPolicy      string `header:"Referrer-Policy"`
	XRobotsTag          string `header:"X-Robots-Tag"`
	XContentTypeOptions string `header:"X-Content-Type-Options"`
	Body                drive.PreviewDetails
}

func registerPublicSharePreview(root chi.Router, api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "getPublicSharePreviewMetadata",
		Method:      http.MethodGet,
		Path:        publicShareMetadataPath,
		Summary:     "Inspect preview metadata for a shared file",
		Tags:        []string{publicSharesTag},
		Security:    []map[string][]string{},
		Errors:      []int{401, 404, 429, 500},
	}, func(ctx context.Context, input *publicShareFileInput) (*publicPreviewMetadataOutput, error) {
		svc := resolveSharesService(deps)
		if svc == nil {
			return nil, publicUnavailableProblem(ctx)
		}
		meta, err := svc.InspectPublicPreview(ctx, input.Token, ClientInfoFromContext(ctx).IP, input.Unlock, input.Path)
		if errors.Is(err, context.Canceled) {
			return nil, nil
		}
		if err != nil {
			return nil, mapPublicShareProblem(ctx, deps, err)
		}
		return &publicPreviewMetadataOutput{
			CacheControl:        publicShareCacheControl,
			ReferrerPolicy:      publicShareReferrer,
			XRobotsTag:          publicShareRobots,
			XContentTypeOptions: "nosniff",
			Body:                meta,
		}, nil
	})

	contentHandler := func(w http.ResponseWriter, r *http.Request) {
		setPublicSharePrivacyHeaders(w)
		ctx := r.Context()
		svc := resolveSharesService(deps)
		if svc == nil {
			writePublicShareProblem(w, r, publicUnavailableProblem(ctx))
			return
		}
		content, meta, err := svc.OpenPublicPreviewContent(ctx, chi.URLParam(r, "token"), ClientInfoFromContext(ctx).IP, publicUnlockCookie(r), r.URL.Query().Get("path"))
		if errors.Is(err, context.Canceled) {
			return
		}
		if err != nil {
			writePublicShareProblem(w, r, mapPublicShareProblem(ctx, deps, err))
			return
		}
		serveInlinePreviewContent(w, r, content, meta)
	}
	root.Get(publicShareContentPath, contentHandler)
	root.Head(publicShareContentPath, contentHandler)

	derivedHandler := func(variant drive.PreviewVariant) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			setPublicSharePrivacyHeaders(w)
			ctx := r.Context()
			svc := resolveSharesService(deps)
			if svc == nil {
				writePublicShareProblem(w, r, publicUnavailableProblem(ctx))
				return
			}
			thumb, err := svc.OpenPublicDerivedPreview(ctx, chi.URLParam(r, "token"), ClientInfoFromContext(ctx).IP, publicUnlockCookie(r), r.URL.Query().Get("path"), variant, r.URL.Query().Get("version"))
			if errors.Is(err, context.Canceled) {
				return
			}
			if err != nil {
				var problem *Problem
				if !errors.As(derivedPreviewProblem(err, variant), &problem) {
					problem = mapPublicShareProblem(ctx, deps, err)
				}
				writePublicShareProblem(w, r, problem)
				return
			}
			servePreviewThumbnail(w, r, thumb)
		}
	}
	root.Get(publicShareThumbnailPath, derivedHandler(drive.ThumbnailVariant))
	root.Get(publicShareDisplayPreviewPath, derivedHandler(drive.DisplayPreviewVariant))
	documentPublicSharePreviewStreams(api)
}

func publicShareRelativeFileParam() *huma.Param {
	return &huma.Param{Name: "path", In: "query", Schema: &huma.Schema{Type: huma.TypeString},
		Description: "File path relative to the shared folder. Omit for a single-file Share Link."}
}

func documentPublicSharePreviewStreams(api huma.API) {
	stringType := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringType}
	}
	headers := map[string]*huma.Header{
		"Accept-Ranges":                header("Bytes."),
		"Cache-Control":                header("private, no-store."),
		"Content-Disposition":          header("Inline for safe previews or attachment for active and unsupported files."),
		"Content-Length":               {Schema: &huma.Schema{Type: huma.TypeInteger, Format: "int64"}},
		"Content-Security-Policy":      header("default-src 'none'; sandbox."),
		"Cross-Origin-Resource-Policy": header("same-origin for inline previews."),
		"ETag":                         header("Strong validator for this representation."),
		"Referrer-Policy":              header("no-referrer."),
		"X-Content-Type-Options":       header("nosniff."),
		"X-Robots-Tag":                 header("noindex, nofollow."),
	}
	scope := []*huma.Param{
		{Name: "token", In: "path", Required: true, Schema: stringType, Description: "Opaque 128-bit Share Link token."},
		{Name: publicShareUnlockCookie, In: "cookie", Schema: stringType, Description: "Unlock cookie for a password-protected Share Link."},
		publicShareRelativeFileParam(),
		{Name: "If-Match", In: "header", Schema: stringType},
		{Name: "If-None-Match", In: "header", Schema: stringType},
	}
	ranges := []*huma.Param{
		{Name: "Range", In: "header", Schema: stringType},
		{Name: "If-Range", In: "header", Schema: stringType},
	}
	version := &huma.Param{Name: "version", In: "query", Schema: stringType, Description: "Require this strong ETag on requests from native media players."}
	binary := &huma.MediaType{Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}
	contentTypes := map[string]*huma.MediaType{
		"application/octet-stream": binary, "application/pdf": binary,
		"audio/*": binary, "image/*": binary, "text/plain": binary, "video/*": binary,
	}
	add := func(id, method, path, summary string, params []*huma.Param, content map[string]*huma.MediaType, statusCodes ...int) {
		responses := map[string]*huma.Response{
			"200": {Description: "Live preview representation.", Headers: headers, Content: content},
			"304": {Description: "The authorized representation still matches the supplied ETag.", Headers: headers},
		}
		problem := &huma.Schema{Ref: "#/components/schemas/Problem"}
		for _, status := range append(statusCodes, 401, 404, 412, 429, 500) {
			resp := &huma.Response{Description: http.StatusText(status)}
			if method != http.MethodHead {
				resp.Content = map[string]*huma.MediaType{ProblemContentType: {Schema: problem}}
			}
			responses[strconv.Itoa(status)] = resp
		}
		if method == http.MethodGet {
			partial := make(map[string]*huma.MediaType, len(content)+1)
			for name, media := range content {
				partial[name] = media
			}
			partial["multipart/byteranges"] = binary
			responses["206"] = &huma.Response{
				Description: "Partial preview bytes.", Content: partial,
				Headers: map[string]*huma.Header{"Content-Range": header("Returned byte interval."), "ETag": headers["ETag"]},
			}
			responses["416"] = &huma.Response{
				Description: "Requested byte range is unavailable.",
				Content:     map[string]*huma.MediaType{ProblemContentType: {Schema: problem}},
				Headers:     map[string]*huma.Header{"Content-Range": header("Total size as bytes */<size>.")},
			}
		}
		if path == publicShareThumbnailPath || path == publicShareDisplayPreviewPath {
			retry := map[string]*huma.Header{"Retry-After": header("Seconds until the next polling attempt.")}
			responses["202"] = &huma.Response{Description: "Preview generation is pending.", Headers: retry}
			responses["503"].Headers = retry
		}
		api.OpenAPI().AddOperation(&huma.Operation{
			OperationID: id, Method: method, Path: path, Summary: summary,
			Tags: []string{publicSharesTag}, Security: []map[string][]string{},
			Parameters: params, Responses: responses,
		})
	}
	add("getPublicSharePreviewContent", http.MethodGet, publicShareContentPath, "Stream live shared file preview content",
		append(append(scope, version), ranges...), contentTypes)
	add("headPublicSharePreviewContent", http.MethodHead, publicShareContentPath, "Inspect live shared file preview headers",
		append(scope, version), nil)
	add("getPublicShareThumbnail", http.MethodGet, publicShareThumbnailPath, "Get an orientation-correct, metadata-stripped shared thumbnail",
		append(append(scope, version), ranges...), map[string]*huma.MediaType{"image/png": binary, "image/jpeg": binary, "image/webp": binary}, 413, 415, 503)
	add("getPublicShareDisplayPreview", http.MethodGet, publicShareDisplayPreviewPath, "Get a selective metadata-stripped shared display preview",
		append(append(scope, version), ranges...), map[string]*huma.MediaType{"image/webp": binary}, 413, 415, 503)
}
