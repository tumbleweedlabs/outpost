package httpapi

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"reflect"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const driveUploadPath = driveItemsPath + "/upload"

func registerDriveUpload(root chi.Router, api huma.API, deps Dependencies) {
	root.With(RequireAuthMiddleware(deps.Authenticator, deps.Config)).Post(driveUploadPath, func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		problem := func(status int, code, detail string) {
			WriteProblem(w, r, NewProblem(status, code, detail))
		}
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			WriteProblem(w, r, err.(*Problem))
			return
		}
		accounts, _, err := accountService(ctx, deps)
		if err != nil {
			WriteProblem(w, r, err.(*Problem))
			return
		}
		query, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil || len(query["name"]) != 1 || len(query["parent_id"]) > 1 || len(query["collision"]) > 1 {
			problem(http.StatusUnprocessableEntity, "invalid_upload_destination", "Supply one name and at most one parent_id and collision policy.")
			return
		}
		policy := query.Get("collision")
		if policy != "" && policy != "keep_both" && policy != "replace" {
			problem(http.StatusUnprocessableEntity, "invalid_collision_policy", "Choose keep_both or replace.")
			return
		}
		match := r.Header.Values("If-Match")
		ifMatch := r.Header.Get("If-Match")
		if policy == "replace" && len(match) == 0 {
			problem(http.StatusPreconditionRequired, "if_match_required", "Send the current strong ETag in If-Match to replace a file.")
			return
		}
		if len(match) > 0 && (len(match) != 1 || !strongUploadETag(ifMatch) || policy == "keep_both") {
			problem(http.StatusUnprocessableEntity, "invalid_if_match", "Supply one strong ETag for replacement.")
			return
		}
		key, valid := idempotencyKey(r.Header.Values("Idempotency-Key"))
		if !valid {
			problem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
			return
		}
		if media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); media != "application/octet-stream" {
			problem(http.StatusUnsupportedMediaType, "unsupported_media_type", "Send file bytes as application/octet-stream.")
			return
		}
		maxSimple := maxSimpleUploadBytes(deps)
		if r.ContentLength > maxSimple {
			problem(http.StatusRequestEntityTooLarge, "body_too_large", "The file exceeds the simple upload limit.")
			return
		}

		name, parent := query.Get("name"), query.Get("parent_id")
		if deps.Store == nil || deps.Store() == nil || key != "" && (deps.Crypto == nil || deps.Crypto() == nil) {
			problem(http.StatusServiceUnavailable, "storage_unavailable", "Drive storage is unavailable.")
			return
		}
		store := deps.Store()
		status := http.StatusCreated
		if ifMatch != "" {
			status = http.StatusOK
		}
		var source io.Reader = http.MaxBytesReader(w, r.Body, maxSimple)
		options := drive.FileCommitOptions{
			KeepBoth: policy == "keep_both",
			IfMatch:  ifMatch,
			Before: func(ctx context.Context) (*drive.UploadResult, error) {
				if err := accounts.AuthorizeMutation(ctx, store.Queries(), principal, false, false); err != nil {
					return nil, mapAuthError(ctx, deps.Logger, err)
				}
				return nil, nil
			},
		}
		if key != "" {
			digest := sha256.New()
			// NUL-delimited metadata are disjoint from the unstructured bytes.
			// JSON escapes NULs in supplied fields and provides field boundaries.
			metadata, _ := json.Marshal([4]string{parent, name, policy, ifMatch})
			_, _ = digest.Write(metadata)
			_, _ = digest.Write([]byte{0})
			source = io.TeeReader(source, digest)
			cacheKey := sqlcgen.GetIdempotencyKeyParams{WorkspaceID: principal.WorkspaceID, Method: r.Method, Path: r.URL.Path, Key: key}
			authorize := options.Before
			options.Before = func(ctx context.Context) (*drive.UploadResult, error) {
				if _, err := authorize(ctx); err != nil {
					return nil, err
				}
				return replayDriveUpload(ctx, deps, principal.UserID, cacheKey, hex.EncodeToString(digest.Sum(nil)))
			}
			options.Remember = func(ctx context.Context, q *sqlcgen.Queries, result drive.UploadResult) error {
				return rememberDriveUpload(ctx, deps, q, cacheKey, principal.UserID,
					hex.EncodeToString(digest.Sum(nil)), status, result)
			}
		}
		result, err := svc.CommitFile(ctx, principal.WorkspaceID, parent, name, source, options)
		if err != nil {
			WriteProblem(w, r, uploadProblem(ctx, deps, err))
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("ETag", result.ETag)
		writeJSON(w, status, result)
	})
	registerDriveUploadOpenAPI(api)
}

func strongUploadETag(tag string) bool {
	if len(tag) < 2 || tag[0] != '"' || tag[len(tag)-1] != '"' {
		return false
	}
	return !strings.ContainsFunc(tag[1:len(tag)-1], func(r rune) bool {
		return r <= ' ' || r == '"' || r == 0x7f
	})
}

func uploadProblem(ctx context.Context, deps Dependencies, err error) *Problem {
	var tooLarge *http.MaxBytesError
	var conflict *drive.UploadConflict
	var problem *Problem
	switch {
	case errors.As(err, &problem) && !errors.Is(err, drive.ErrPartialMutation):
		return problem
	case errors.As(err, &tooLarge):
		problem = NewProblem(http.StatusRequestEntityTooLarge, "body_too_large", "The file exceeds the simple upload limit.")
	case errors.Is(err, io.ErrUnexpectedEOF):
		problem = NewProblem(http.StatusBadRequest, "invalid_body", "The upload ended before all bytes arrived.")
	case errors.As(err, &conflict) && !errors.Is(err, drive.ErrPartialMutation):
		problem = NewProblem(http.StatusConflict, "already_exists", "An item with this name already exists in the destination.")
		if conflict.Stale {
			problem = NewProblem(http.StatusPreconditionFailed, "version_conflict", "The existing file changed. Choose how to handle the latest version.")
		}
		if conflict.Name != "" {
			problem.WithExtension("existing_name", conflict.Name)
		}
		if conflict.ETag != "" {
			problem.WithExtension("etag", conflict.ETag).WithExtension("updated_at", conflict.ModifiedAt)
			problem.WithHeader("ETag", conflict.ETag)
		}
	default:
		return mapDriveError(ctx, deps, err).(*Problem)
	}
	problem.RequestID = logging.RequestIDFromContext(ctx)
	return problem
}

func replayDriveUpload(ctx context.Context, deps Dependencies, userID string, cacheKey sqlcgen.GetIdempotencyKeyParams, hash string) (*drive.UploadResult, error) {
	row, err := deps.Store().Queries().GetIdempotencyKey(ctx, cacheKey)
	if errors.Is(err, sql.ErrNoRows) || err == nil && row.ExpiresAt <= db.FormatTime(deps.Clock.Now()) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if row.RequestHash != hash {
		return nil, NewProblem(http.StatusUnprocessableEntity, "idempotency_key_reused", "Idempotency-Key was already used with a different upload.")
	}
	body, err := deps.Crypto().DecryptForUser(ctx, userID, retryRecordID(cacheKey), retryResponsePurpose, string(row.ResponseBody))
	if err != nil {
		return nil, err
	}
	var result drive.UploadResult
	if err := json.Unmarshal(body, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func rememberDriveUpload(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, cacheKey sqlcgen.GetIdempotencyKeyParams, userID, hash string, status int, result drive.UploadResult) error {
	now := deps.Clock.Now()
	nowStr := db.FormatTime(now)
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	body, err := deps.Crypto().EncryptWithExistingUserDEK(ctx, userID, retryRecordID(cacheKey), retryResponsePurpose, raw)
	if err != nil {
		return err
	}
	if err := q.DeleteExpiredIdempotencyKey(ctx, sqlcgen.DeleteExpiredIdempotencyKeyParams{
		WorkspaceID: cacheKey.WorkspaceID, Method: cacheKey.Method, Path: cacheKey.Path, Key: cacheKey.Key, ExpiresAt: nowStr,
	}); err != nil {
		return err
	}
	return q.InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID: cacheKey.WorkspaceID, Method: cacheKey.Method, Path: cacheKey.Path, Key: cacheKey.Key, RequestHash: hash,
		ResponseStatus: int64(status), ResponseHeadersJson: "{}", ResponseBody: []byte(body),
		CreatedAt: nowStr, ExpiresAt: db.FormatTime(now.Add(idempotencyTTL)),
	})
}

func registerDriveUploadOpenAPI(api huma.API) {
	oas := api.OpenAPI()
	reg := oas.Components.Schemas
	problem := reg.Schema(reflect.TypeFor[Problem](), true, "Problem")
	type uploadConflictProblem struct {
		Problem
		ExistingName string `json:"existing_name,omitempty"`
		ETag         string `json:"etag,omitempty" doc:"Live strong ETag, when the destination is a replaceable file."`
		UpdatedAt    string `json:"updated_at,omitempty" format:"date-time"`
	}
	conflict := registerNamedSchema[uploadConflictProblem](reg, "DriveUploadConflictProblem")
	param := func(name, in, description string, required bool) *huma.Param {
		return &huma.Param{Name: name, In: in, Description: description, Required: required, Schema: &huma.Schema{Type: huma.TypeString}}
	}
	op := driveWriteOperation("uploadDriveFile", http.MethodPost, driveUploadPath, "Upload a small Drive file")
	op.Description = "Streams file bytes up to the advertised simple upload limit. Create-only by default. Use keep_both to choose a numbered name or send the live ETag in If-Match to replace the existing file. A UUID Idempotency-Key safely replays a successful result for 24 hours."
	op.Parameters = []*huma.Param{
		param("name", "query", "Filename, without directories.", true),
		param("parent_id", "query", "Destination folder ID. Omit for the Workspace root.", false),
		param("collision", "query", "Use keep_both or replace. Omit for create-only or send If-Match to replace.", false),
		param("If-Match", "header", "One strong ETag from an upload result or a collision response. Required with replace.", false),
		param("Idempotency-Key", "header", "Optional UUID retry key, retained for 24 hours.", false),
	}
	op.RequestBody = &huma.RequestBody{Required: true, Content: map[string]*huma.MediaType{
		"application/octet-stream": {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}},
	}}
	op.Responses = make(map[string]*huma.Response)
	etag := &huma.Header{Description: "The current strong file ETag.", Schema: &huma.Schema{Type: huma.TypeString}}
	result := registerNamedSchema[drive.UploadResult](reg, "DriveUploadResult")
	for code, description := range map[string]string{"200": "File replaced", "201": "File created"} {
		op.Responses[code] = &huma.Response{Description: description, Headers: map[string]*huma.Header{"ETag": etag},
			Content: map[string]*huma.MediaType{"application/json": {Schema: result}}}
	}
	for _, status := range []int{400, 401, 403, 404, 409, 412, 413, 415, 422, 428, 500, 503} {
		response := &huma.Response{Description: http.StatusText(status), Content: map[string]*huma.MediaType{
			ProblemContentType: {Schema: problem},
		}}
		if status == http.StatusConflict || status == http.StatusPreconditionFailed {
			response.Content[ProblemContentType].Schema = conflict
			response.Headers = map[string]*huma.Header{"ETag": etag}
		}
		op.Responses[strconv.Itoa(status)] = response
	}
	oas.AddOperation(&op)
}
