package mail

import (
	"context"
	"errors"
	"mime"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const attachmentsZipPath = mailMessagesPath + "/{id}/attachments.zip"

type getMailMessagePartMetadataInput struct {
	ID     string `path:"id" doc:"Mail Message identifier (msg_...)."`
	PartID string `path:"part_id" pattern:"^[1-9][0-9]{0,4}$" doc:"The part_id from the message's attachments list."`
}

type mailMessagePartMetadataOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.PreviewDetails
}

// registerAttachmentRoutes mounts what the reader's attachment list needs
// beyond the raw part download: preview metadata for the Drive lightbox and
// Download all as a .zip.
func registerAttachmentRoutes(deps RouteDeps) {
	op := mailOperation("getMailMessagePartMetadata", http.MethodGet, messagePartPath+"/metadata",
		"Describe how to preview an attachment of a mail message")
	op.Description = "Inspects the part's bytes with the Drive preview pipeline and returns the same preview details as a Drive file, " +
		"so the Drive lightbox can show it. The declared type is not trusted. " +
		"When the message body is not stored on the Instance it is downloaded first, without marking the message read. " +
		"Load the bytes from getMailMessagePart with disposition=inline."
	huma.Register(deps.AuthedAPI, op, func(ctx context.Context, in *getMailMessagePartMetadataInput) (*mailMessagePartMetadataOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		meta, err := svc.InspectMessagePart(ctx, principal.WorkspaceID, in.ID, in.PartID)
		if err != nil {
			return nil, mapAttachmentError(ctx, deps, err)
		}
		return &mailMessagePartMetadataOutput{CacheControl: privateNoStore, Body: meta}, nil
	})

	documentAttachmentsZipRoute(deps.AuthedAPI)
	if deps.Root == nil || deps.RequireAuth == nil {
		return
	}
	deps.Root.With(deps.RequireAuth).Get(attachmentsZipPath, func(w http.ResponseWriter, r *http.Request) {
		serveAttachmentsZip(w, r, deps)
	})
}

func mapAttachmentError(ctx context.Context, deps RouteDeps, err error) error {
	if errors.Is(err, ErrPartNotFound) || errors.Is(err, ErrNoAttachments) {
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	}
	return mapMessageError(ctx, deps, err)
}

func serveAttachmentsZip(w http.ResponseWriter, r *http.Request, deps RouteDeps) {
	ctx := r.Context()
	h := w.Header()
	h.Set("Cache-Control", privateNoStore)
	svc, principal, err := requireMailService(ctx, deps)
	if err != nil {
		writeRawProblem(w, r, err)
		return
	}
	messageID := chi.URLParam(r, "id")
	if r.URL.Query().Get("check") == "true" {
		if err := svc.CheckAttachmentsArchive(ctx, principal.WorkspaceID, messageID); err != nil {
			writeRawProblem(w, r, mapAttachmentError(ctx, deps, err))
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	archive, err := svc.OpenAttachmentsArchive(ctx, principal.WorkspaceID, messageID)
	if err != nil {
		writeRawProblem(w, r, mapAttachmentError(ctx, deps, err))
		return
	}
	defer func() { _ = archive.Close() }()
	disposition := mime.FormatMediaType("attachment", map[string]string{"filename": archive.Name})
	if disposition == "" {
		disposition = `attachment; filename="attachments.zip"`
	}
	h.Set("Content-Type", "application/zip")
	h.Set("Content-Disposition", disposition)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	w.WriteHeader(http.StatusOK)
	if _, err := archive.WriteTo(w); err != nil {
		if deps.Logger != nil && ctx.Err() == nil {
			deps.Logger.WarnContext(ctx, "mail: attachments zip stopped", "error", err)
		}
		// End the response without the zip's closing record, so the
		// browser reports a failed download instead of a short archive.
		panic(http.ErrAbortHandler)
	}
}

func documentAttachmentsZipRoute(api huma.API) {
	if api == nil {
		return
	}
	stringSchema := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringSchema}
	}
	problem := map[string]*huma.MediaType{httpx.ProblemContentType: {Schema: &huma.Schema{Ref: "#/components/schemas/Problem"}}}
	op := mailOperation("getMailMessageAttachmentsZip", http.MethodGet, attachmentsZipPath,
		"Download every attachment of a mail message as a .zip")
	op.Description = "Streams a .zip of every attachment the message's attachments list names, decoded. " +
		"Entry names are the attachments' file names without any folder, with characters file systems refuse replaced, " +
		"and with (2), (3) and so on added to names that would collide. " +
		"When the message body is not stored on the Instance it is downloaded first, without marking the message read. " +
		"With check=true it answers 204 once the message body is stored and has attachments, without building the archive. Returns 404 when the message has no attachments."
	op.Errors = nil
	op.MaxBodyBytes = 0
	op.Parameters = []*huma.Param{
		{Name: "id", In: "path", Required: true, Description: "Mail Message identifier (msg_...).", Schema: stringSchema},
		{Name: "check", In: "query", Description: "true to check the download would succeed, answering 204 with no body.",
			Schema: &huma.Schema{Type: huma.TypeBoolean}},
	}
	op.Responses = map[string]*huma.Response{
		"200": {Description: "The .zip archive.", Headers: map[string]*huma.Header{
			"Cache-Control":                header("Private, no-store."),
			"Content-Disposition":          header("attachment, named after the message subject."),
			"Cross-Origin-Resource-Policy": header("same-origin."),
			"X-Content-Type-Options":       header("nosniff."),
		}, Content: map[string]*huma.MediaType{"application/zip": {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}}},
		"204": {Description: "check=true: the archive is ready."},
	}
	for _, status := range []int{401, 404, 422, 500, 503} {
		op.Responses[strconv.Itoa(status)] = &huma.Response{Description: http.StatusText(status), Content: problem}
	}
	api.OpenAPI().AddOperation(&op)
}
