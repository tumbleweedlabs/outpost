package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type publicShareEntriesInput struct {
	PublicShareInput
	Path   string `query:"path" doc:"Path relative to the shared root. Omit to list the root."`
	Filter string `query:"filter" maxLength:"255" doc:"Filename substring within this folder."`
	Cursor string `query:"cursor" doc:"Opaque cursor from the previous page."`
	Limit  int    `query:"limit" minimum:"1" maximum:"200" doc:"Page size. Defaults to 50."`
}

type publicShareEntriesOutput struct {
	CacheControl        string `header:"Cache-Control"`
	ReferrerPolicy      string `header:"Referrer-Policy"`
	XRobotsTag          string `header:"X-Robots-Tag"`
	XContentTypeOptions string `header:"X-Content-Type-Options"`
	Body                pagination.Page[drive.SharedEntry]
}

type publicShareReferenceInput struct {
	PublicShareInput
	Note  string `query:"note" required:"true" doc:"Markdown file path relative to the shared folder."`
	Name  string `query:"name" required:"true" maxLength:"255" doc:"Unqualified wikilink name."`
	Embed bool   `query:"embed" doc:"Resolve the explicit attachment filename."`
}

type publicShareReferenceOutput struct {
	CacheControl        string `header:"Cache-Control"`
	ReferrerPolicy      string `header:"Referrer-Policy"`
	XRobotsTag          string `header:"X-Robots-Tag"`
	XContentTypeOptions string `header:"X-Content-Type-Options"`
	Body                struct {
		Path string `json:"path" doc:"Resolved file path relative to the shared folder."`
	}
}

func registerPublicShareFolders(root chi.Router, api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "listPublicShareEntries",
		Method:      http.MethodGet,
		Path:        publicSharesBasePath + "/entries",
		Summary:     "List visible entries in a shared folder",
		Tags:        []string{publicSharesTag},
		Security:    []map[string][]string{},
		Errors:      []int{400, 401, 404, 429, 500},
	}, func(ctx context.Context, input *publicShareEntriesInput) (*publicShareEntriesOutput, error) {
		svc := resolveSharesService(deps)
		if svc == nil {
			return nil, publicUnavailableProblem(ctx)
		}
		page, err := svc.ListPublicFolder(ctx, input.Token, ClientInfoFromContext(ctx).IP, input.Unlock, input.Path, input.Filter, input.Cursor, input.Limit)
		if errors.Is(err, context.Canceled) {
			return nil, nil
		}
		if err != nil {
			return nil, mapPublicShareProblem(ctx, deps, err)
		}
		return &publicShareEntriesOutput{
			CacheControl:        publicShareCacheControl,
			ReferrerPolicy:      publicShareReferrer,
			XRobotsTag:          publicShareRobots,
			XContentTypeOptions: "nosniff",
			Body:                page,
		}, nil
	})
	huma.Register(api, huma.Operation{
		OperationID: "resolvePublicShareReference",
		Method:      http.MethodGet,
		Path:        publicSharesBasePath + "/reference",
		Summary:     "Resolve a bare wikilink within a shared folder",
		Tags:        []string{publicSharesTag},
		Security:    []map[string][]string{},
		Errors:      []int{401, 404, 429, 500},
	}, func(ctx context.Context, input *publicShareReferenceInput) (*publicShareReferenceOutput, error) {
		svc := resolveSharesService(deps)
		if svc == nil {
			return nil, publicUnavailableProblem(ctx)
		}
		relative, err := svc.ResolvePublicReference(ctx, input.Token, ClientInfoFromContext(ctx).IP, input.Unlock, input.Note, input.Name, input.Embed)
		if errors.Is(err, context.Canceled) {
			return nil, nil
		}
		if err != nil {
			return nil, mapPublicShareProblem(ctx, deps, err)
		}
		result := &publicShareReferenceOutput{
			CacheControl:        publicShareCacheControl,
			ReferrerPolicy:      publicShareReferrer,
			XRobotsTag:          publicShareRobots,
			XContentTypeOptions: "nosniff",
		}
		result.Body.Path = relative
		return result, nil
	})
	root.Get(publicShareArchivePath, func(w http.ResponseWriter, r *http.Request) {
		setPublicSharePrivacyHeaders(w)
		ctx := r.Context()
		svc := resolveSharesService(deps)
		if svc == nil {
			writePublicShareProblem(w, r, publicUnavailableProblem(ctx))
			return
		}
		archive, err := svc.PreparePublicArchive(ctx, chi.URLParam(r, "token"), ClientInfoFromContext(ctx).IP, publicUnlockCookie(r), r.URL.Query().Get("path"))
		if errors.Is(err, context.Canceled) {
			return
		}
		if err != nil {
			var archiveName *drive.ArchiveNameError
			var p *Problem
			switch {
			case errors.Is(err, drive.ErrArchiveLimit):
				p = NewProblem(http.StatusRequestEntityTooLarge, "archive_limit_exceeded", "The ZIP exceeds the file, folder, or byte limit. Download a smaller folder or individual files.")
			case errors.As(err, &archiveName):
				p = NewProblem(http.StatusUnprocessableEntity, "invalid_archive_name", "The ZIP contains an incompatible or conflicting filename. Download the files individually.")
			default:
				p = mapPublicShareProblem(ctx, deps, err)
			}
			writePublicShareProblem(w, r, p)
			return
		}
		defer archive.Close()
		if downloadCheck(r) {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		setAttachmentHeaders(w, archive.Name, "application/zip")
		w.Header().Set("Accept-Ranges", "none")
		w.WriteHeader(http.StatusOK)
		if err := archive.Write(ctx, publicArchiveWriter{w, http.NewResponseController(w)}); err != nil {
			panic(http.ErrAbortHandler)
		}
		svc.RecordDownload(archive.ShareID)
	})
	documentPublicShareArchive(api)
}

// Renew the socket deadline on progress so a stalled client frees its ZIP
// slot while a large download can continue as long as it is making progress.
type publicArchiveWriter struct {
	writer     http.ResponseWriter
	controller *http.ResponseController
}

func (w publicArchiveWriter) Write(data []byte) (int, error) {
	if err := w.controller.SetWriteDeadline(time.Now().Add(30 * time.Second)); err != nil {
		return 0, err
	}
	return w.writer.Write(data)
}

const publicShareArchivePath = publicSharesBasePath + "/archive"

func documentPublicShareArchive(api huma.API) {
	stringType := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringType}
	}
	headers := map[string]*huma.Header{
		"Accept-Ranges":           header("none."),
		"Cache-Control":           header("private, no-store."),
		"Content-Disposition":     header("Attachment filename."),
		"Content-Security-Policy": header("default-src 'none'; sandbox."),
		"Referrer-Policy":         header("no-referrer."),
		"X-Content-Type-Options":  header("nosniff."),
		"X-Robots-Tag":            header("noindex, nofollow."),
	}
	responses := map[string]*huma.Response{
		"200": {
			Description: "Streamed folder ZIP.", Headers: headers,
			Content: map[string]*huma.MediaType{"application/zip": {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}},
		},
		"204": {Description: "The ZIP can be streamed. Returned when check is true."},
	}
	problem := &huma.Schema{Ref: "#/components/schemas/Problem"}
	for _, status := range []int{401, 404, 413, 422, 429, 500} {
		responses[strconv.Itoa(status)] = &huma.Response{
			Description: http.StatusText(status),
			Content:     map[string]*huma.MediaType{ProblemContentType: {Schema: problem}},
		}
	}
	responses["429"].Headers = map[string]*huma.Header{"Retry-After": header("Seconds until another attempt is allowed.")}
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "downloadPublicShareArchive", Method: http.MethodGet, Path: publicShareArchivePath,
		Summary: "Stream a bounded ZIP of a shared folder",
		Tags:    []string{publicSharesTag}, Security: []map[string][]string{},
		Parameters: []*huma.Param{
			{Name: "token", In: "path", Required: true, Schema: stringType, Description: "Opaque 128-bit Share Link token."},
			{Name: publicShareUnlockCookie, In: "cookie", Schema: stringType, Description: "Unlock cookie for a password-protected Share Link."},
			{Name: "path", In: "query", Schema: stringType, Description: "Folder path relative to the shared root. Omit for the root."},
			{Name: "check", In: "query", Schema: &huma.Schema{Type: huma.TypeBoolean}, Description: "Validate the ZIP without streaming it."},
		},
		Responses: responses,
	})
}
