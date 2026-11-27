package httpapi

import (
	"net/http"
	"reflect"
	"strconv"

	"github.com/danielgtaylor/huma/v2"
)

func registerDriveTUSOpenAPI(api huma.API) {
	oas := api.OpenAPI()
	reg := oas.Components.Schemas
	problem := reg.Schema(reflect.TypeFor[Problem](), true, "Problem")
	conflict := reg.Map()["DriveUploadConflictProblem"]
	stringSchema := &huma.Schema{Type: huma.TypeString}
	intSchema := &huma.Schema{Type: huma.TypeInteger, Format: "int64"}
	header := func(desc string, schema *huma.Schema) *huma.Header {
		return &huma.Header{Description: desc, Schema: schema}
	}
	param := func(name, in, desc string, required bool, schema *huma.Schema) *huma.Param {
		return &huma.Param{Name: name, In: in, Description: desc, Required: required, Schema: schema}
	}
	tusResumableParam := param("Tus-Resumable", "header", "tus protocol version (must be 1.0.0).", true, stringSchema)
	tusResumableHeader := header("tus protocol version (1.0.0).", stringSchema)
	tusVersionHeader := header("Supported tus protocol versions (1.0.0).", stringSchema)
	uploadOffsetHeader := header("Current persisted byte offset.", intSchema)
	uploadExpiresHeader := header("RFC 7231 expiration timestamp for abandoned partial uploads (24 hours from last activity).", stringSchema)
	etagHeader := header("Strong ETag of the committed or conflicting Drive file.", stringSchema)
	itemIDHeader := header("Type-prefixed Drive item ID (itm_...) set when the final chunk commits.", stringSchema)

	addErrors := func(op *huma.Operation, headOnly bool, statuses ...int) {
		for _, status := range statuses {
			resp := &huma.Response{Description: http.StatusText(status)}
			if !headOnly {
				resp.Content = map[string]*huma.MediaType{
					ProblemContentType: {Schema: problem},
				}
				if (status == http.StatusConflict || status == http.StatusPreconditionFailed) && conflict != nil {
					resp.Content[ProblemContentType].Schema = conflict
					resp.Headers = map[string]*huma.Header{"ETag": etagHeader}
				}
			}
			if status == http.StatusPreconditionFailed {
				if resp.Headers == nil {
					resp.Headers = make(map[string]*huma.Header)
				}
				resp.Headers["Tus-Version"] = tusVersionHeader
			}
			op.Responses[strconv.Itoa(status)] = resp
		}
	}

	// OPTIONS /api/v1/uploads
	optionsOp := &huma.Operation{
		OperationID: "optionsUploads",
		Method:      http.MethodOptions,
		Path:        tusUploadsPath,
		Summary:     "Discover tus v1.0 resumable upload capabilities",
		Tags:        []string{"Uploads"},
		Security:    authenticatedSecurity,
		Responses: map[string]*huma.Response{
			"204": {
				Description: "tus server capabilities.",
				Headers: map[string]*huma.Header{
					"Tus-Resumable": tusResumableHeader,
					"Tus-Version":   tusVersionHeader,
					"Tus-Extension": header("Supported tus extensions (creation,termination,expiration).", stringSchema),
				},
			},
		},
	}
	addErrors(optionsOp, false, 401, 403, 500)
	oas.AddOperation(optionsOp)

	// POST /api/v1/uploads
	createOp := &huma.Operation{
		OperationID: "createUpload",
		Method:      http.MethodPost,
		Path:        tusUploadsPath,
		Summary:     "Create a tus v1.0 resumable upload session",
		Description: "Creates a Workspace-scoped tus v1.0 upload session staged privately outside the Workspace. Upload-Metadata carries base64-encoded filename (required), optional parent_id, and optional collision (keep_both or replace). Send If-Match when replacing and an optional UUID Idempotency-Key for safe create retries.",
		Tags:        []string{"Uploads"},
		Security:    authenticatedSecurity,
		Parameters: []*huma.Param{
			tusResumableParam,
			param("Upload-Length", "header", "Total size of the file in bytes.", true, intSchema),
			param("Upload-Metadata", "header", "Comma-separated base64 tus metadata pairs including filename and optional parent_id and collision.", true, stringSchema),
			param("If-Match", "header", "One strong ETag required when replacing an existing file.", false, stringSchema),
			param("Idempotency-Key", "header", "Optional UUID retry key retained for 24 hours.", false, stringSchema),
		},
		Responses: map[string]*huma.Response{
			"201": {
				Description: "Upload session created.",
				Headers: map[string]*huma.Header{
					"Location":       header("Relative URL of the created upload session (/api/v1/uploads/upl_...).", stringSchema),
					"Tus-Resumable":  tusResumableHeader,
					"Upload-Offset":  uploadOffsetHeader,
					"Upload-Expires": uploadExpiresHeader,
				},
			},
		},
	}
	addErrors(createOp, false, 400, 401, 403, 404, 409, 412, 422, 428, 500, 503)
	oas.AddOperation(createOp)

	idParam := param("id", "path", "Type-prefixed upload session identifier (upl_...).", true, stringSchema)

	// HEAD /api/v1/uploads/{id}
	headOp := &huma.Operation{
		OperationID: "headUpload",
		Method:      http.MethodHead,
		Path:        tusUploadItemPath,
		Summary:     "Recover the saved byte offset of a tus upload session",
		Description: "Returns the persisted byte offset and total length for a Workspace-scoped tus upload session so clients can resume after an interruption.",
		Tags:        []string{"Uploads"},
		Security:    authenticatedSecurity,
		Parameters:  []*huma.Param{idParam, tusResumableParam},
		Responses: map[string]*huma.Response{
			"200": {
				Description: "Upload session status headers.",
				Headers: map[string]*huma.Header{
					"Tus-Resumable":  tusResumableHeader,
					"Upload-Offset":  uploadOffsetHeader,
					"Upload-Length":  header("Declared total size of the file in bytes.", intSchema),
					"Upload-Expires": uploadExpiresHeader,
					"ETag":           etagHeader,
					tusItemIDHeader:  itemIDHeader,
					"Cache-Control":  header("no-store.", stringSchema),
				},
			},
		},
	}
	addErrors(headOp, true, 401, 403, 404, 412, 500, 503)
	oas.AddOperation(headOp)

	// PATCH /api/v1/uploads/{id}
	patchOp := &huma.Operation{
		OperationID: "patchUpload",
		Method:      http.MethodPatch,
		Path:        tusUploadItemPath,
		Summary:     "Append a byte chunk to a tus upload session",
		Description: "Streams application/offset+octet-stream bytes at the expected Upload-Offset. Commits atomically into the Workspace via the shared Drive mutation path once the final byte arrives.",
		Tags:        []string{"Uploads"},
		Security:    authenticatedSecurity,
		Parameters: []*huma.Param{
			idParam,
			tusResumableParam,
			param("Upload-Offset", "header", "Expected current byte offset.", true, intSchema),
		},
		RequestBody: &huma.RequestBody{
			Required: true,
			Content: map[string]*huma.MediaType{
				tusPatchContentType: {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}},
			},
		},
		Responses: map[string]*huma.Response{
			"204": {
				Description: "Chunk persisted; when Upload-Offset equals Upload-Length the file was committed atomically.",
				Headers: map[string]*huma.Header{
					"Tus-Resumable":  tusResumableHeader,
					"Upload-Offset":  uploadOffsetHeader,
					"Upload-Expires": uploadExpiresHeader,
					"ETag":           etagHeader,
					tusItemIDHeader:  itemIDHeader,
				},
			},
		},
	}
	addErrors(patchOp, false, 400, 401, 403, 404, 409, 412, 413, 415, 500, 503)
	oas.AddOperation(patchOp)

	// DELETE /api/v1/uploads/{id}
	deleteOp := &huma.Operation{
		OperationID: "deleteUpload",
		Method:      http.MethodDelete,
		Path:        tusUploadItemPath,
		Summary:     "Cancel and remove an incomplete tus upload session",
		Description: "Terminates an incomplete Workspace-scoped tus upload session and immediately removes its private staged bytes.",
		Tags:        []string{"Uploads"},
		Security:    authenticatedSecurity,
		Parameters:  []*huma.Param{idParam, tusResumableParam},
		Responses: map[string]*huma.Response{
			"204": {
				Description: "Upload session terminated.",
				Headers: map[string]*huma.Header{
					"Tus-Resumable": tusResumableHeader,
				},
			},
		},
	}
	addErrors(deleteOp, false, 401, 403, 404, 412, 500, 503)
	oas.AddOperation(deleteOp)
}
