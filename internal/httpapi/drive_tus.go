package httpapi

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const (
	tusUploadsPath      = "/api/v1/uploads"
	tusUploadItemPath   = tusUploadsPath + "/{id}"
	tusResumableVersion = "1.0.0"
	tusExtensions       = "creation,termination,expiration"
	tusPatchContentType = "application/offset+octet-stream"
	tusItemIDHeader     = "X-Outpost-Item-Id"
)

func maxSimpleUploadBytes(deps Dependencies) int64 {
	if deps.Config != nil {
		if cfg := deps.Config(); cfg != nil && cfg.DriveMaxSimpleUploadBytes > 0 {
			return cfg.DriveMaxSimpleUploadBytes
		}
	}
	return drive.MaxSimpleUploadBytes
}

func tusChunkBytes(deps Dependencies) int64 {
	if deps.Config != nil {
		if cfg := deps.Config(); cfg != nil && cfg.DriveTUSChunkBytes > 0 {
			return cfg.DriveTUSChunkBytes
		}
	}
	return drive.DefaultTUSChunkBytes
}

func registerDriveTUS(root chi.Router, api huma.API, deps Dependencies) {
	authed := root.With(RequireAuthMiddleware(deps.Authenticator, deps.Config))

	authed.Options(tusUploadsPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Tus-Resumable", tusResumableVersion)
		w.Header().Set("Tus-Version", tusResumableVersion)
		w.Header().Set("Tus-Extension", tusExtensions)
		w.Header().Set("Cache-Control", "private, no-store")
		w.WriteHeader(http.StatusNoContent)
	})

	authed.Post(tusUploadsPath, func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		if !checkTUSVersion(w, r, true) {
			return
		}
		w.Header().Set("Tus-Resumable", tusResumableVersion)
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
		length, ok := parseNonNegativeIntHeader(r.Header.Values("Upload-Length"))
		if !ok {
			problem(http.StatusBadRequest, "invalid_upload_length", "Supply one non-negative integer Upload-Length header.")
			return
		}
		meta, err := parseTUSMetadata(r.Header.Values("Upload-Metadata"))
		if err != nil {
			problem(http.StatusBadRequest, "invalid_upload_metadata", err.Error())
			return
		}
		name, hasName := meta["filename"]
		if !hasName || name == "" {
			problem(http.StatusUnprocessableEntity, "invalid_upload_metadata", "Supply a filename in Upload-Metadata.")
			return
		}
		parentID := meta["parent_id"]
		policy := meta["collision"]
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
		if deps.Store == nil || deps.Store() == nil || key != "" && (deps.Crypto == nil || deps.Crypto() == nil) {
			problem(http.StatusServiceUnavailable, "storage_unavailable", "Drive storage is unavailable.")
			return
		}

		in := drive.CreateTUSUploadInput{
			WorkspaceID: principal.WorkspaceID,
			ParentID:    parentID,
			Name:        name,
			Collision:   policy,
			IfMatch:     ifMatch,
			TotalBytes:  length,
			AuthorizeTx: func(ctx context.Context, q *sqlcgen.Queries) error {
				if err := accounts.AuthorizeMutation(ctx, q, principal, false, false); err != nil {
					return mapAuthError(ctx, deps.Logger, err)
				}
				return nil
			},
		}
		if key != "" {
			rawSpec, _ := json.Marshal(struct {
				Length    int64  `json:"length"`
				ParentID  string `json:"parent_id"`
				Name      string `json:"name"`
				Collision string `json:"collision"`
				IfMatch   string `json:"if_match"`
			}{length, parentID, name, policy, ifMatch})
			sum := sha256.Sum256(rawSpec)
			hash := hex.EncodeToString(sum[:])
			cacheKey := sqlcgen.GetIdempotencyKeyParams{
				WorkspaceID: principal.WorkspaceID,
				Method:      r.Method,
				Path:        r.URL.Path,
				Key:         key,
			}
			in.ReplayTx = func(ctx context.Context, q *sqlcgen.Queries) (*drive.TUSCreateReplay, error) {
				return replayTUSCreate(ctx, deps, q, principal.UserID, cacheKey, hash)
			}
			in.RememberTx = func(ctx context.Context, q *sqlcgen.Queries, session drive.UploadSession) error {
				return rememberTUSCreate(ctx, deps, q, cacheKey, principal.UserID, hash, drive.TUSCreateReplay{
					ID:        session.ID,
					ExpiresAt: session.ExpiresAt.UTC().Format(http.TimeFormat),
				})
			}
		}

		session, replayed, err := svc.CreateTUSUpload(ctx, in)
		if err != nil {
			WriteProblem(w, r, tusProblem(ctx, deps, err))
			return
		}
		if replayed != nil {
			w.Header().Set("Location", tusUploadsPath+"/"+replayed.ID)
			if live, liveErr := svc.GetTUSUpload(ctx, principal.WorkspaceID, replayed.ID); liveErr == nil && live.CommittedItemID == "" {
				w.Header().Set("Upload-Expires", live.ExpiresAt.UTC().Format(http.TimeFormat))
			}
			w.Header().Set("Cache-Control", "private, no-store")
			w.WriteHeader(http.StatusCreated)
			return
		}

		w.Header().Set("Location", tusUploadsPath+"/"+session.ID)
		w.Header().Set("Upload-Offset", "0")
		w.Header().Set("Upload-Expires", session.ExpiresAt.UTC().Format(http.TimeFormat))
		w.Header().Set("Cache-Control", "private, no-store")
		w.WriteHeader(http.StatusCreated)
	})

	authed.Head(tusUploadItemPath, func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		if !checkTUSVersion(w, r, false) {
			return
		}
		w.Header().Set("Tus-Resumable", tusResumableVersion)
		w.Header().Set("Cache-Control", "no-store")
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			w.WriteHeader(err.(*Problem).Status)
			return
		}
		session, err := svc.GetTUSUpload(ctx, principal.WorkspaceID, chi.URLParam(r, "id"))
		if err != nil {
			w.WriteHeader(tusProblem(ctx, deps, err).Status)
			return
		}
		w.Header().Set("Upload-Offset", strconv.FormatInt(session.OffsetBytes, 10))
		w.Header().Set("Upload-Length", strconv.FormatInt(session.TotalBytes, 10))
		if session.CommittedItemID != "" {
			w.Header().Set("ETag", session.CommittedETag)
			w.Header().Set(tusItemIDHeader, session.CommittedItemID)
		} else {
			w.Header().Set("Upload-Expires", session.ExpiresAt.UTC().Format(http.TimeFormat))
		}
		w.WriteHeader(http.StatusOK)
	})

	authed.Patch(tusUploadItemPath, func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		if !checkTUSVersion(w, r, true) {
			return
		}
		w.Header().Set("Tus-Resumable", tusResumableVersion)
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
		if media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); media != tusPatchContentType {
			problem(http.StatusUnsupportedMediaType, "unsupported_media_type", "Send tus upload chunks as application/offset+octet-stream.")
			return
		}
		offset, ok := parseNonNegativeIntHeader(r.Header.Values("Upload-Offset"))
		if !ok {
			problem(http.StatusBadRequest, "invalid_upload_offset", "Supply one non-negative integer Upload-Offset header.")
			return
		}
		result, err := svc.PatchTUSUpload(
			ctx,
			principal.WorkspaceID,
			chi.URLParam(r, "id"),
			offset,
			r.ContentLength,
			r.Body,
			func(ctx context.Context, q *sqlcgen.Queries) error {
				if err := accounts.AuthorizeMutation(ctx, q, principal, false, false); err != nil {
					return mapAuthError(ctx, deps.Logger, err)
				}
				return nil
			},
		)
		if err != nil {
			WriteProblem(w, r, tusProblem(ctx, deps, err))
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Upload-Offset", strconv.FormatInt(result.Offset, 10))
		if result.Completed {
			w.Header().Set("ETag", result.Committed.ETag)
			w.Header().Set(tusItemIDHeader, result.Committed.ID)
		} else if !result.ExpiresAt.IsZero() {
			w.Header().Set("Upload-Expires", result.ExpiresAt.UTC().Format(http.TimeFormat))
		}
		w.WriteHeader(http.StatusNoContent)
	})

	authed.Delete(tusUploadItemPath, func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		if !checkTUSVersion(w, r, true) {
			return
		}
		w.Header().Set("Tus-Resumable", tusResumableVersion)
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
		err = svc.CancelTUSUpload(ctx, principal.WorkspaceID, chi.URLParam(r, "id"), func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := accounts.AuthorizeMutation(ctx, q, principal, false, false); err != nil {
				return mapAuthError(ctx, deps.Logger, err)
			}
			return nil
		})
		if err != nil {
			WriteProblem(w, r, tusProblem(ctx, deps, err))
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		w.WriteHeader(http.StatusNoContent)
	})

	registerDriveTUSOpenAPI(api)
}

func checkTUSVersion(w http.ResponseWriter, r *http.Request, writeBody bool) bool {
	values := r.Header.Values("Tus-Resumable")
	if len(values) == 1 && strings.TrimSpace(values[0]) == tusResumableVersion {
		return true
	}
	w.Header().Set("Tus-Version", tusResumableVersion)
	w.Header().Set("Cache-Control", "no-store")
	if !writeBody {
		w.WriteHeader(http.StatusPreconditionFailed)
		return false
	}
	WriteProblem(w, r, NewProblem(http.StatusPreconditionFailed, "tus_version_unsupported", "Supply Tus-Resumable: 1.0.0."))
	return false
}

func parseNonNegativeIntHeader(values []string) (int64, bool) {
	if len(values) != 1 {
		return 0, false
	}
	raw := strings.TrimSpace(values[0])
	if raw == "" || strings.HasPrefix(raw, "+") || strings.HasPrefix(raw, "-") {
		return 0, false
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return 0, false
	}
	return n, true
}

func parseTUSMetadata(values []string) (map[string]string, error) {
	if len(values) == 0 {
		return map[string]string{}, nil
	}
	joined := strings.Join(values, ",")
	out := make(map[string]string)
	for part := range strings.SplitSeq(joined, ",") {
		pair := strings.TrimSpace(part)
		if pair == "" {
			return nil, errors.New("Upload-Metadata contains an empty entry.")
		}
		key, encoded, hasVal := strings.Cut(pair, " ")
		if key == "" || strings.ContainsAny(key, " \t\r\n,") {
			return nil, errors.New("Upload-Metadata keys must be non-empty ASCII tokens.")
		}
		for i := range len(key) {
			if key[i] <= 0x20 || key[i] >= 0x7f {
				return nil, errors.New("Upload-Metadata keys must be ASCII.")
			}
		}
		if _, dup := out[key]; dup {
			return nil, errors.New("Upload-Metadata keys must be unique.")
		}
		if !hasVal {
			out[key] = ""
			continue
		}
		if strings.ContainsAny(encoded, " \t\r\n") {
			return nil, errors.New("Upload-Metadata values must be single base64 tokens.")
		}
		decoded, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			return nil, errors.New("Upload-Metadata values must be valid base64.")
		}
		out[key] = string(decoded)
	}
	return out, nil
}

func tusProblem(ctx context.Context, deps Dependencies, err error) *Problem {
	var mismatch *drive.UploadOffsetMismatchError
	switch {
	case errors.As(err, &mismatch):
		p := NewProblem(http.StatusConflict, "upload_offset_mismatch", "Upload-Offset does not match the server's saved offset.").
			WithHeader("Upload-Offset", strconv.FormatInt(mismatch.Offset, 10)).
			WithExtension("upload_offset", mismatch.Offset)
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrUploadLengthExceeded):
		p := NewProblem(http.StatusRequestEntityTooLarge, "upload_length_exceeded", "Chunk bytes exceed the declared Upload-Length.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	default:
		return uploadProblem(ctx, deps, err)
	}
}

func replayTUSCreate(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, userID string, cacheKey sqlcgen.GetIdempotencyKeyParams, hash string) (*drive.TUSCreateReplay, error) {
	row, err := q.GetIdempotencyKey(ctx, cacheKey)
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
	var rec drive.TUSCreateReplay
	if err := json.Unmarshal(body, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func rememberTUSCreate(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, cacheKey sqlcgen.GetIdempotencyKeyParams, userID, hash string, rec drive.TUSCreateReplay) error {
	now := deps.Clock.Now().UTC()
	nowStr := db.FormatTime(now)
	raw, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	body, err := deps.Crypto().EncryptWithExistingUserDEK(ctx, userID, retryRecordID(cacheKey), retryResponsePurpose, raw)
	if err != nil {
		return err
	}
	if err := q.DeleteExpiredIdempotencyKey(ctx, sqlcgen.DeleteExpiredIdempotencyKeyParams{
		WorkspaceID: cacheKey.WorkspaceID,
		Method:      cacheKey.Method,
		Path:        cacheKey.Path,
		Key:         cacheKey.Key,
		ExpiresAt:   nowStr,
	}); err != nil {
		return err
	}
	return q.InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID:         cacheKey.WorkspaceID,
		Method:              cacheKey.Method,
		Path:                cacheKey.Path,
		Key:                 cacheKey.Key,
		RequestHash:         hash,
		ResponseStatus:      http.StatusCreated,
		ResponseHeadersJson: "{}",
		ResponseBody:        []byte(body),
		CreatedAt:           nowStr,
		ExpiresAt:           db.FormatTime(now.Add(idempotencyTTL)),
	})
}
