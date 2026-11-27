package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const idempotencyTTL = 24 * time.Hour

type writeQueriesContextKey struct{}

func creationQueries(ctx context.Context) *sqlcgen.Queries {
	q, _ := ctx.Value(writeQueriesContextKey{}).(*sqlcgen.Queries)
	return q
}

type creationWriter func(context.Context, func(context.Context, *sqlcgen.Queries) error) error

// transactionalCreation wraps small creation endpoints. The mutation and the
// encrypted byte-for-byte success response commit together, before any bytes
// go to the client. Validation errors roll the transaction back.
type creationOptions struct {
	writer             func(string) creationWriter
	protectRequestHash bool
}

func transactionalCreation(deps Dependencies, admin, stepUp bool) func(huma.Context, func(huma.Context)) {
	return transactionalCreationWithOptions(deps, admin, stepUp, creationOptions{})
}

func transactionalCreationWithOptions(deps Dependencies, admin, stepUp bool, opts creationOptions) func(huma.Context, func(huma.Context)) {
	return func(hc huma.Context, next func(huma.Context)) {
		r, w := humachi.Unwrap(hc)
		ctx := hc.Context()
		svc, principal, err := accountService(ctx, deps)
		if err != nil {
			WriteProblem(w, r, err.(*Problem))
			return
		}
		// A committed step-up-gated response can contain a credential.
		if stepUp && principal.AuthKind != authctx.AuthKindSession {
			WriteProblem(w, r, NewProblem(http.StatusForbidden, "step_up_required", auth.ErrStepUpRequired.Error()))
			return
		}
		if deps.Store == nil || deps.Crypto == nil {
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "storage unavailable"))
			return
		}
		store, crypt := deps.Store(), deps.Crypto()
		if store == nil || crypt == nil {
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "storage unavailable"))
			return
		}
		key, valid := idempotencyKey(r.Header.Values("Idempotency-Key"))
		if !valid {
			WriteProblem(w, r, NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "supply one Idempotency-Key in UUID format"))
			return
		}
		if hc.Operation().BodyReadTimeout > 0 {
			_ = hc.SetReadDeadline(time.Now().Add(hc.Operation().BodyReadTimeout))
		}
		r.Body = http.MaxBytesReader(w, r.Body, hc.Operation().MaxBodyBytes)
		raw, err := io.ReadAll(r.Body)
		_ = r.Body.Close()
		_ = hc.SetReadDeadline(time.Time{})
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				WriteProblem(w, r, NewProblem(http.StatusRequestEntityTooLarge, "body_too_large", err.Error()))
			} else {
				WriteProblem(w, r, NewProblem(http.StatusBadRequest, "invalid_body", "could not read request body"))
			}
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		digest := sha256.Sum256(raw)
		hash := hex.EncodeToString(digest[:])
		cacheKey := sqlcgen.GetIdempotencyKeyParams{
			WorkspaceID: principal.WorkspaceID, Method: r.Method, Path: r.URL.Path, Key: key,
		}

		var response *creationResponse
		var replay *sqlcgen.IdempotencyKey
		var replayHeaders http.Header
		var replayBody []byte
		rejected := errors.New("creation rejected")
		write := creationWriter(store.WriteTx)
		if opts.writer != nil {
			write = opts.writer(principal.WorkspaceID)
			if write == nil {
				WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "storage_unavailable", "storage unavailable"))
				return
			}
		}
		err = write(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			now := deps.Clock.Now()
			nowStr := db.FormatTime(now)
			if key != "" {
				row, err := q.GetIdempotencyKey(ctx, cacheKey)
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				if err == nil && row.ExpiresAt > nowStr {
					// Replaying a committed creation requires a current authorized
					// session but does not perform a new step-up-gated mutation.
					if err := svc.AuthorizeMutation(ctx, q, principal, admin, false); err != nil {
						return err
					}
					requestHash := row.RequestHash
					if envelope, encrypted := strings.CutPrefix(requestHash, sealedRequestHashPrefix); encrypted {
						plain, err := crypt.DecryptForUser(ctx, principal.UserID, retryRecordID(cacheKey), retryRequestHashPurpose, envelope)
						if err != nil {
							return NewProblem(http.StatusConflict, "idempotency_response_unavailable", "The request completed, but its saved response could not be recovered")
						}
						requestHash = string(plain)
					}
					if requestHash != hash {
						return NewProblem(http.StatusUnprocessableEntity, "idempotency_key_reused", "Idempotency-Key was already used with a different request body")
					}
					if len(row.ResponseBody) == 0 {
						return NewProblem(http.StatusConflict, "idempotency_response_unavailable", "The request completed, but its saved response could not be recovered")
					}
					if err := json.Unmarshal([]byte(row.ResponseHeadersJson), &replayHeaders); err != nil {
						return err
					}
					replayBody, err = crypt.DecryptForUser(ctx, principal.UserID, retryRecordID(cacheKey), retryResponsePurpose, string(row.ResponseBody))
					replay = &row
					return err
				}
				if err == nil {
					if err := q.DeleteExpiredIdempotencyKey(ctx, sqlcgen.DeleteExpiredIdempotencyKeyParams{
						WorkspaceID: cacheKey.WorkspaceID, Method: cacheKey.Method, Path: cacheKey.Path, Key: key, ExpiresAt: nowStr,
					}); err != nil {
						return err
					}
				}
			}
			if err := svc.AuthorizeMutation(ctx, q, principal, admin, stepUp); err != nil {
				return err
			}
			response = &creationResponse{headers: make(http.Header), status: http.StatusOK}
			next(humachi.NewContext(hc.Operation(), r.WithContext(context.WithValue(ctx, writeQueriesContextKey{}, q)), response))
			if response.status < 200 || response.status >= 300 {
				return rejected
			}
			if key == "" {
				return nil
			}
			headers, err := json.Marshal(response.headers)
			if err != nil {
				return err
			}
			body, err := crypt.EncryptWithExistingUserDEK(ctx, principal.UserID, retryRecordID(cacheKey), retryResponsePurpose, response.body.Bytes())
			if err != nil {
				return err
			}
			// A bare request digest can serve as an offline password verifier
			// when the other fields are known. Seal digests for secret inputs.
			storedHash := hash
			if opts.protectRequestHash {
				encrypted, err := crypt.EncryptWithExistingUserDEK(ctx, principal.UserID, retryRecordID(cacheKey), retryRequestHashPurpose, []byte(hash))
				if err != nil {
					return err
				}
				storedHash = sealedRequestHashPrefix + encrypted
			}
			return q.InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
				WorkspaceID: cacheKey.WorkspaceID, Method: cacheKey.Method, Path: cacheKey.Path, Key: key,
				RequestHash: storedHash, ResponseStatus: int64(response.status), ResponseHeadersJson: string(headers),
				ResponseBody: []byte(body), CreatedAt: nowStr, ExpiresAt: db.FormatTime(now.Add(idempotencyTTL)),
			})
		})
		var problem *Problem
		switch {
		case errors.As(err, &problem):
			WriteProblem(w, r, problem)
		case err != nil && !errors.Is(err, rejected):
			WriteProblem(w, r, mapAuthError(ctx, deps.Logger, err))
		case replay != nil:
			writeCreationResponse(w, int(replay.ResponseStatus), replayHeaders, replayBody)
		default:
			writeCreationResponse(w, response.status, response.headers, response.body.Bytes())
		}
	}
}

func idempotencyKey(values []string) (string, bool) {
	if len(values) == 0 {
		return "", true
	}
	if len(values) != 1 || len(values[0]) != 36 {
		return "", false
	}
	key, err := uuid.Parse(values[0])
	if err != nil {
		return "", false
	}
	return key.String(), true
}

const (
	retryResponsePurpose    = "idempotency_response"
	retryRequestHashPurpose = "idempotency_request_hash"
	sealedRequestHashPrefix = "sealed:"
)

func retryRecordID(key sqlcgen.GetIdempotencyKeyParams) string {
	return strings.Join([]string{key.WorkspaceID, key.Method, key.Path, key.Key}, "\x00")
}

type creationResponse struct {
	headers http.Header
	status  int
	body    bytes.Buffer
}

func (r *creationResponse) Header() http.Header         { return r.headers }
func (r *creationResponse) WriteHeader(status int)      { r.status = status }
func (r *creationResponse) Write(p []byte) (int, error) { return r.body.Write(p) }

func writeCreationResponse(w http.ResponseWriter, status int, headers http.Header, body []byte) {
	for name, values := range headers {
		for _, value := range values {
			w.Header().Add(name, value)
		}
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}
