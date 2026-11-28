package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

const (
	driveContentPath  = driveItemsPath + "/{id}/content"
	driveMetadataPath = driveItemsPath + "/{id}/metadata"
)

type drivePreviewMetadataOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         drive.PreviewMetadata
}

func registerDrivePreview(root chi.Router, authedAPI huma.API, api huma.API, deps Dependencies) {
	meta := accountOperation("getDriveItemMetadata", http.MethodGet, driveMetadataPath, "Inspect preview metadata for a Drive file", "Drive")
	meta.Errors = append(meta.Errors, http.StatusNotFound, http.StatusServiceUnavailable)
	huma.Register(authedAPI, meta, func(ctx context.Context, input *driveBrowsableItemInput) (*drivePreviewMetadataOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		info, err := svc.InspectPreview(ctx, principal.WorkspaceID, input.ID, input.ShowHidden)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &drivePreviewMetadataOutput{
			CacheControl: privateDownload,
			ETag:         info.ETag,
			Body:         info,
		}, nil
	})

	authed := root.With(RequireAuthMiddleware(deps.Authenticator, deps.Config))
	authed.Get(driveContentPath, func(w http.ResponseWriter, r *http.Request) {
		serveDrivePreviewContent(w, r, deps)
	})
	authed.Head(driveContentPath, func(w http.ResponseWriter, r *http.Request) {
		serveDrivePreviewContent(w, r, deps)
	})
	documentDrivePreviewContent(api)
}

func serveDrivePreviewContent(w http.ResponseWriter, r *http.Request, deps Dependencies) {
	w.Header().Set("Cache-Control", privateDownload)
	svc, principal, err := driveRequest(r.Context(), deps)
	if err != nil {
		writeDownloadProblem(w, r, deps, err)
		return
	}
	showHidden := r.URL.Query().Get("show_hidden") == "true"
	content, meta, err := svc.OpenPreviewContent(r.Context(), principal.WorkspaceID, chi.URLParam(r, "id"), showHidden)
	if err != nil {
		writeDownloadProblem(w, r, deps, err)
		return
	}
	serveInlinePreviewContent(w, r, content, meta.PreviewDetails)
}

func serveInlinePreviewContent(w http.ResponseWriter, r *http.Request, content *drive.Content, meta drive.PreviewDetails) {
	defer content.Reader.Close()

	// Native media elements cannot set If-Match. The URL pins every
	// request from a player to the version inspected by the lightbox.
	if version := r.URL.Query().Get("version"); version != "" && version != content.ETag {
		w.Header().Set("ETag", content.ETag)
		WriteProblem(w, r, NewProblem(http.StatusPreconditionFailed, "version_conflict", "The file has a newer version"))
		return
	}

	contentType := meta.InlineContentType()
	if meta.Handler == "svg" {
		w.Header().Add("Vary", "Sec-Fetch-Dest")
	}
	if meta.RequiresAttachment(r.Header.Get("Sec-Fetch-Dest")) {
		setAttachmentHeaders(w, content.Name, contentType)
	} else {
		setInlinePreviewHeaders(w, contentType)
	}
	serveByteContent(w, r, content)
}

func setInlinePreviewHeaders(w http.ResponseWriter, contentType string) {
	w.Header().Set("Content-Disposition", "inline")
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
}
