package httpx_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

var cachedMigratedDB = sync.OnceValues(func() ([]byte, error) {
	dir, err := os.MkdirTemp("", "httpx-migrated-db-")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()

	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: dir,
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		return nil, err
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		return nil, err
	}
	if _, err := store.Writer().ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
		_ = store.Close()
		return nil, fmt.Errorf("checkpoint: %w", err)
	}
	if err := store.Close(); err != nil {
		return nil, err
	}
	return os.ReadFile(filepath.Join(dir, "outpost.db"))
})

type idempotencyFixture struct {
	store  *db.Store
	crypto *crypto.Service
	clock  *clock.FakeClock
	userID string
	wsID   string
}

func newIdempotencyFixture(t *testing.T) *idempotencyFixture {
	t.Helper()
	data, err := cachedMigratedDB()
	if err != nil {
		t.Fatalf("build migrated db: %v", err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "outpost.db"), data, 0o600); err != nil {
		t.Fatalf("seed db: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC))
	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: dir,
		Clock:   clk,
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	keyBytes := make([]byte, crypto.KeySize)
	if _, err := rand.Read(keyBytes); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	ring, err := crypto.ParseKeyRing("k1:" + base64.StdEncoding.EncodeToString(keyBytes))
	if err != nil {
		t.Fatalf("ParseKeyRing: %v", err)
	}
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(func() { crypt.Close() })

	userID := "usr_test_httpx"
	if err := crypt.EnsureUserDEK(ctx, userID); err != nil {
		t.Fatalf("EnsureUserDEK: %v", err)
	}
	return &idempotencyFixture{
		store:  store,
		crypto: crypt,
		clock:  clk,
		userID: userID,
		wsID:   "ws_test_httpx",
	}
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestParseIdempotencyKey(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		values    []string
		wantKey   string
		wantValid bool
	}{
		{name: "absent", values: nil, wantKey: "", wantValid: true},
		{name: "valid lowercase uuid", values: []string{"550e8400-e29b-41d4-a716-446655440000"}, wantKey: "550e8400-e29b-41d4-a716-446655440000", wantValid: true},
		{name: "valid uppercase uuid normalized", values: []string{"550E8400-E29B-41D4-A716-446655440000"}, wantKey: "550e8400-e29b-41d4-a716-446655440000", wantValid: true},
		{name: "malformed", values: []string{"not-a-uuid"}, wantKey: "", wantValid: false},
		{name: "wrong length compact uuid", values: []string{"550e8400e29b41d4a716446655440000"}, wantKey: "", wantValid: false},
		{name: "multiple values", values: []string{"550e8400-e29b-41d4-a716-446655440000", "550e8400-e29b-41d4-a716-446655440001"}, wantKey: "", wantValid: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, ok := httpx.ParseIdempotencyKey(tc.values)
			if got != tc.wantKey || ok != tc.wantValid {
				t.Fatalf("ParseIdempotencyKey(%v) = (%q, %v), want (%q, %v)", tc.values, got, ok, tc.wantKey, tc.wantValid)
			}
		})
	}
}

func TestCreationTxMissingFailsLoudly(t *testing.T) {
	t.Parallel()
	httpx.ConfigureHumaErrors()

	cases := []struct {
		name string
		ctx  func() context.Context
	}{
		{name: "empty background context", ctx: func() context.Context { return context.Background() }},
		{name: "typed nil queries attached", ctx: func() context.Context { return httpx.WithCreationTx(context.Background(), nil) }},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var logBuf bytes.Buffer
			logger := slog.New(slog.NewJSONHandler(&logBuf, nil))

			q, err := httpx.CreationTx(tc.ctx(), logger)
			if q != nil {
				t.Fatalf("expected nil queries, got %v", q)
			}
			var prob *httpx.Problem
			if !errors.As(err, &prob) {
				t.Fatalf("expected *httpx.Problem, got %T (%v)", err, err)
			}
			if prob.Status != http.StatusInternalServerError || prob.Code != "internal_error" {
				t.Fatalf("got status=%d code=%q, want 500 internal_error", prob.Status, prob.Code)
			}
			logged := logBuf.String()
			if !strings.Contains(logged, "ERROR") || !strings.Contains(logged, "invariant violation") {
				t.Fatalf("expected ERROR invariant violation log, got %q", logged)
			}
		})
	}

	// End-to-end misconfigured Huma route without TransactionalCreation middleware.
	t.Run("misconfigured huma route returns 500 problem and logs invariant", func(t *testing.T) {
		t.Parallel()
		var logBuf bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logBuf, nil))

		root := chi.NewRouter()
		root.Use(logging.RequestIDMiddleware(nil, nil))
		cfg := huma.DefaultConfig("Test", "1.0.0")
		cfg.CreateHooks = nil
		cfg.Transformers = nil
		api := humachi.New(root, cfg)

		huma.Register(api, huma.Operation{
			OperationID: "misconfiguredCreate",
			Method:      http.MethodPost,
			Path:        "/misconfigured",
		}, func(ctx context.Context, _ *struct{}) (*struct{}, error) {
			if _, err := httpx.CreationTx(ctx, logger); err != nil {
				return nil, err
			}
			return &struct{}{}, nil
		})

		rec := httptest.NewRecorder()
		root.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/misconfigured", nil))
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("status = %d, want 500 (body=%s)", rec.Code, rec.Body.String())
		}
		if ct := rec.Header().Get("Content-Type"); ct != httpx.ProblemContentType {
			t.Fatalf("Content-Type = %q, want %q", ct, httpx.ProblemContentType)
		}
		var prob httpx.Problem
		if err := json.Unmarshal(rec.Body.Bytes(), &prob); err != nil {
			t.Fatalf("unmarshal problem: %v", err)
		}
		if prob.Code != "internal_error" || prob.RequestID == "" {
			t.Fatalf("unexpected problem: %+v", prob)
		}
		if !strings.Contains(logBuf.String(), "invariant violation") {
			t.Fatalf("expected invariant violation log, got %q", logBuf.String())
		}
	})
}

func TestIdempotencyEngineDirect(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fx := newIdempotencyFixture(t)
	engine := httpx.IdempotencyEngine{Cipher: fx.crypto, Clock: fx.clock}

	type testCase struct {
		name             string
		protectHash      bool
		reuseDetail      string
		wantCustomDetail string
	}
	cases := []testCase{
		{
			name:             "unsealed request hash",
			protectHash:      false,
			wantCustomDetail: "Idempotency-Key was already used with a different request body",
		},
		{
			name:             "sealed request hash with custom reuse detail",
			protectHash:      true,
			reuseDetail:      "Idempotency-Key was already used with a different upload.",
			wantCustomDetail: "Idempotency-Key was already used with a different upload.",
		},
	}

	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			key := httpx.IdempotencyKey{
				WorkspaceID: fx.wsID,
				Method:      http.MethodPost,
				Path:        fmt.Sprintf("/api/v1/direct/%d", i),
				Key:         fmt.Sprintf("11111111-1111-4111-8111-11111111111%d", i),
			}
			hashA := sha256Hex("payload-A")
			hashB := sha256Hex("payload-B")

			// 1. Cache miss returns (nil, nil) on read-only Queries().
			beforeCalled := false
			got, err := engine.LoadReplay(ctx, fx.store.Queries(), httpx.ReplayRequest{
				UserID:      fx.userID,
				Key:         key,
				RequestHash: hashA,
				BeforeVerify: func(context.Context) error {
					beforeCalled = true
					return nil
				},
			})
			if err != nil || got != nil || beforeCalled {
				t.Fatalf("miss: got=(%v, %v) beforeCalled=%v, want (nil, nil, false)", got, err, beforeCalled)
			}

			// 2. Remember commits encrypted response (and sealed hash when configured).
			headers := make(http.Header)
			headers.Set("ETag", `"e1"`)
			headers.Set("Location", "/items/1")
			payload := []byte(`{"id":"item_1","secret":"sensitive-value"}`)
			err = fx.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return engine.Remember(ctx, q, httpx.RememberRequest{
					UserID:             fx.userID,
					Key:                key,
					RequestHash:        hashA,
					ProtectRequestHash: tc.protectHash,
					Status:             http.StatusCreated,
					Headers:            headers,
					Body:               payload,
				})
			})
			if err != nil {
				t.Fatalf("Remember: %v", err)
			}

			// Inspect stored SQLite row directly to verify encryption and timestamp format.
			row, err := fx.store.Queries().GetIdempotencyKey(ctx, sqlcgen.GetIdempotencyKeyParams{
				WorkspaceID: key.WorkspaceID, Method: key.Method, Path: key.Path, Key: key.Key,
			})
			if err != nil {
				t.Fatalf("GetIdempotencyKey: %v", err)
			}
			if bytes.Contains(row.ResponseBody, []byte("sensitive-value")) {
				t.Fatalf("response body stored in plaintext!")
			}
			if tc.protectHash {
				if !strings.HasPrefix(row.RequestHash, httpx.SealedRequestHashPrefix) || strings.Contains(row.RequestHash, hashA) {
					t.Fatalf("expected sealed request hash, got %q", row.RequestHash)
				}
			} else if row.RequestHash != hashA {
				t.Fatalf("stored RequestHash = %q, want %q", row.RequestHash, hashA)
			}
			if wantExp := db.FormatTime(fx.clock.Now().Add(httpx.IdempotencyTTL)); row.ExpiresAt != wantExp {
				t.Fatalf("ExpiresAt = %q, want %q (must match db.TimestampFormat)", row.ExpiresAt, wantExp)
			}

			// 3. BeforeVerify error aborts before hash comparison (prevents probing).
			authErr := httpx.NewProblem(http.StatusUnauthorized, "unauthenticated", "revoked")
			_, err = engine.LoadReplay(ctx, fx.store.Queries(), httpx.ReplayRequest{
				UserID:      fx.userID,
				Key:         key,
				RequestHash: hashB,
				BeforeVerify: func(context.Context) error {
					return authErr
				},
			})
			var prob *httpx.Problem
			if !errors.As(err, &prob) || prob.Status != http.StatusUnauthorized {
				t.Fatalf("BeforeVerify error = %v, want 401", err)
			}

			// 4. Matching hash replays exact status, headers, and decrypted body.
			replayed, err := engine.LoadReplay(ctx, fx.store.Queries(), httpx.ReplayRequest{
				UserID:      fx.userID,
				Key:         key,
				RequestHash: hashA,
				ReuseDetail: tc.reuseDetail,
			})
			if err != nil || replayed == nil {
				t.Fatalf("LoadReplay match: got=(%v, %v)", replayed, err)
			}
			if replayed.Status != http.StatusCreated || replayed.Headers.Get("ETag") != `"e1"` || string(replayed.Body) != string(payload) {
				t.Fatalf("unexpected replay: %+v", replayed)
			}

			// 5. Mismatched hash returns 422 idempotency_key_reused with expected detail.
			_, err = engine.LoadReplay(ctx, fx.store.Queries(), httpx.ReplayRequest{
				UserID:      fx.userID,
				Key:         key,
				RequestHash: hashB,
				ReuseDetail: tc.reuseDetail,
			})
			if !errors.As(err, &prob) || prob.Status != http.StatusUnprocessableEntity || prob.Code != "idempotency_key_reused" || prob.Detail != tc.wantCustomDetail {
				t.Fatalf("hash mismatch err = %v, want 422 idempotency_key_reused (%q)", err, tc.wantCustomDetail)
			}

			// 6. Expiry via FakeClock treats record as expired on read-only LoadReplay,
			//    and subsequent Remember prunes expired row and stores new response.
			fx.clock.Advance(httpx.IdempotencyTTL)
			expiredReplay, err := engine.LoadReplay(ctx, fx.store.Queries(), httpx.ReplayRequest{
				UserID:      fx.userID,
				Key:         key,
				RequestHash: hashB,
			})
			if err != nil || expiredReplay != nil {
				t.Fatalf("expired LoadReplay = (%v, %v), want (nil, nil)", expiredReplay, err)
			}
			newPayload := []byte(`{"id":"item_2"}`)
			err = fx.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return engine.Remember(ctx, q, httpx.RememberRequest{
					UserID:             fx.userID,
					Key:                key,
					RequestHash:        hashB,
					ProtectRequestHash: tc.protectHash,
					Status:             http.StatusOK,
					Body:               newPayload,
				})
			})
			if err != nil {
				t.Fatalf("Remember after expiry: %v", err)
			}
			replayed2, err := engine.LoadReplay(ctx, fx.store.Queries(), httpx.ReplayRequest{
				UserID:      fx.userID,
				Key:         key,
				RequestHash: hashB,
			})
			if err != nil || replayed2 == nil || replayed2.Status != http.StatusOK || string(replayed2.Body) != string(newPayload) {
				t.Fatalf("replay after expiry = (%+v, %v), want 200 %s", replayed2, err, newPayload)
			}
		})
	}

	// Verify corrupted sealed hash, empty body, and corrupted response body all return 409 idempotency_response_unavailable.
	t.Run("corrupted or empty stored records return 409 unavailable", func(t *testing.T) {
		corruptCases := []struct {
			name         string
			requestHash  string
			responseBody []byte
		}{
			{name: "corrupted sealed hash", requestHash: httpx.SealedRequestHashPrefix + "not-valid-ciphertext", responseBody: []byte("anything")},
			{name: "empty response body", requestHash: sha256Hex("ok"), responseBody: []byte{}},
			{name: "corrupted response body", requestHash: sha256Hex("ok"), responseBody: []byte("corrupt-envelope")},
		}
		for idx, cc := range corruptCases {
			t.Run(cc.name, func(t *testing.T) {
				key := httpx.IdempotencyKey{
					WorkspaceID: fx.wsID,
					Method:      http.MethodPost,
					Path:        fmt.Sprintf("/api/v1/corrupt/%d", idx),
					Key:         fmt.Sprintf("22222222-2222-4222-8222-22222222222%d", idx),
				}
				now := fx.clock.Now().UTC()
				err := fx.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
					return q.InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
						WorkspaceID:         key.WorkspaceID,
						Method:              key.Method,
						Path:                key.Path,
						Key:                 key.Key,
						RequestHash:         cc.requestHash,
						ResponseStatus:      http.StatusCreated,
						ResponseHeadersJson: "{}",
						ResponseBody:        cc.responseBody,
						CreatedAt:           db.FormatTime(now),
						ExpiresAt:           db.FormatTime(now.Add(httpx.IdempotencyTTL)),
					})
				})
				if err != nil {
					t.Fatalf("seed corrupt row: %v", err)
				}
				_, err = engine.LoadReplay(ctx, fx.store.Queries(), httpx.ReplayRequest{
					UserID:      fx.userID,
					Key:         key,
					RequestHash: sha256Hex("ok"),
				})
				var prob *httpx.Problem
				if !errors.As(err, &prob) || prob.Status != http.StatusConflict || prob.Code != "idempotency_response_unavailable" {
					t.Fatalf("got err = %v, want 409 idempotency_response_unavailable", err)
				}
			})
		}
	})
}

func TestTransactionalCreationMiddleware(t *testing.T) {
	t.Parallel()
	httpx.ConfigureHumaErrors()

	type createInput struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false"`
		Body           struct {
			Name string `json:"name" minLength:"1"`
			Fail bool   `json:"fail,omitempty"`
		}
	}
	type createOutput struct {
		Location string `header:"Location"`
		Body     struct {
			Seq  int64  `json:"seq"`
			Name string `json:"name"`
		}
	}

	cases := []struct {
		name        string
		protectHash bool
	}{
		{name: "standard request hash", protectHash: false},
		{name: "sealed request hash", protectHash: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fx := newIdempotencyFixture(t)
			var execCount atomic.Int64
			var replayAuthCount atomic.Int64
			var mutationAuthCount atomic.Int64

			principal := &authctx.Principal{
				UserID:      fx.userID,
				WorkspaceID: fx.wsID,
				AuthKind:    authctx.AuthKindSession,
			}

			root := chi.NewRouter()
			root.Use(logging.RequestIDMiddleware(nil, nil))
			cfg := huma.DefaultConfig("Test", "1.0.0")
			cfg.CreateHooks = nil
			cfg.Transformers = nil
			api := humachi.New(root, cfg)

			op := httpx.AuthenticatedOperation("createThing", http.MethodPost, "/api/v1/things", "Create thing", "Things")
			op.DefaultStatus = http.StatusCreated
			op.Middlewares = huma.Middlewares{
				func(hc huma.Context, next func(huma.Context)) {
					next(huma.WithContext(hc, authctx.WithPrincipal(hc.Context(), principal)))
				},
				httpx.TransactionalCreation(httpx.TransactionalCreationConfig{
					Cipher: func() httpx.IdempotencyCipher { return fx.crypto },
					Clock:  fx.clock,
					WriteTx: func(_ string) httpx.WriteTxFunc {
						return fx.store.WriteTx
					},
					AuthorizeReplay: func(_ context.Context, _ *sqlcgen.Queries, _ *authctx.Principal) error {
						replayAuthCount.Add(1)
						return nil
					},
					AuthorizeMutation: func(_ context.Context, _ *sqlcgen.Queries, _ *authctx.Principal) error {
						mutationAuthCount.Add(1)
						return nil
					},
					ProtectRequestHash: tc.protectHash,
				}),
			}

			huma.Register(api, op, func(ctx context.Context, in *createInput) (*createOutput, error) {
				q, err := httpx.CreationTx(ctx, nil)
				if err != nil {
					return nil, err
				}
				seq := execCount.Add(1)
				// Insert an observable row inside the creation transaction so we can
				// prove rollback on non-2xx responses.
				if err := q.InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
					WorkspaceID: fx.wsID, Method: "MARKER", Path: fmt.Sprintf("/marker/%d", seq), Key: "marker",
					RequestHash: in.Body.Name, ResponseStatus: 200, ResponseHeadersJson: "{}", ResponseBody: []byte("ok"),
					CreatedAt: db.FormatTime(fx.clock.Now()), ExpiresAt: db.FormatTime(fx.clock.Now().Add(time.Hour)),
				}); err != nil {
					return nil, err
				}
				if in.Body.Fail {
					return nil, httpx.NewProblemWithContext(ctx, http.StatusConflict, "forced_conflict", "rollback please")
				}
				out := &createOutput{Location: fmt.Sprintf("/api/v1/things/%d", seq)}
				out.Body.Seq = seq
				out.Body.Name = in.Body.Name
				return out, nil
			})

			doPost := func(key, body string) *httptest.ResponseRecorder {
				req := httptest.NewRequest(http.MethodPost, "/api/v1/things", strings.NewReader(body))
				req.Header.Set("Content-Type", "application/json")
				if key != "" {
					req.Header.Set("Idempotency-Key", key)
				}
				rec := httptest.NewRecorder()
				root.ServeHTTP(rec, req)
				return rec
			}

			// 1. Invalid Idempotency-Key -> 422 before touching handler.
			recBadKey := doPost("not-a-uuid", `{"name":"alpha"}`)
			if recBadKey.Code != http.StatusUnprocessableEntity {
				t.Fatalf("bad key status = %d, want 422", recBadKey.Code)
			}
			if execCount.Load() != 0 {
				t.Fatalf("handler ran on invalid key")
			}

			// 2. Non-2xx handler response rolls back transaction and stores no idempotency key.
			idemFail := "33333333-3333-4333-8333-333333333331"
			recFail := doPost(idemFail, `{"name":"rollback","fail":true}`)
			if recFail.Code != http.StatusConflict {
				t.Fatalf("fail status = %d, want 409 (body=%s)", recFail.Code, recFail.Body.String())
			}
			_, err := fx.store.Queries().GetIdempotencyKey(context.Background(), sqlcgen.GetIdempotencyKeyParams{
				WorkspaceID: fx.wsID, Method: "MARKER", Path: "/marker/1", Key: "marker",
			})
			if !errors.Is(err, sql.ErrNoRows) {
				t.Fatalf("expected marker row rolled back on 409, got err=%v", err)
			}

			// 3. Successful creation with Idempotency-Key commits and caches encrypted response.
			idemKey := "33333333-3333-4333-8333-333333333332"
			rec1 := doPost(idemKey, `{"name":"alpha"}`)
			if rec1.Code != http.StatusCreated {
				t.Fatalf("create status = %d, want 201 (body=%s)", rec1.Code, rec1.Body.String())
			}
			if rec1.Header().Get("Location") != "/api/v1/things/2" {
				t.Fatalf("Location = %q, want /api/v1/things/2", rec1.Header().Get("Location"))
			}
			stored, err := fx.store.Queries().GetIdempotencyKey(context.Background(), sqlcgen.GetIdempotencyKeyParams{
				WorkspaceID: fx.wsID, Method: http.MethodPost, Path: "/api/v1/things", Key: idemKey,
			})
			if err != nil {
				t.Fatalf("GetIdempotencyKey: %v", err)
			}
			if tc.protectHash != strings.HasPrefix(stored.RequestHash, httpx.SealedRequestHashPrefix) {
				t.Fatalf("protectHash=%v but stored RequestHash=%q", tc.protectHash, stored.RequestHash)
			}

			// 4. Replay with same key & body returns byte-identical body + headers without re-running handler.
			beforeExec := execCount.Load()
			beforeMutAuth := mutationAuthCount.Load()
			rec2 := doPost(idemKey, `{"name":"alpha"}`)
			if rec2.Code != http.StatusCreated || rec2.Body.String() != rec1.Body.String() || rec2.Header().Get("Location") != rec1.Header().Get("Location") {
				t.Fatalf("replay mismatch: status=%d loc=%q body=%q vs %q", rec2.Code, rec2.Header().Get("Location"), rec2.Body.String(), rec1.Body.String())
			}
			if execCount.Load() != beforeExec {
				t.Fatalf("handler executed during replay")
			}
			if replayAuthCount.Load() != 1 || mutationAuthCount.Load() != beforeMutAuth {
				t.Fatalf("replayAuth=%d mutationAuth=%d (want 1 and %d)", replayAuthCount.Load(), mutationAuthCount.Load(), beforeMutAuth)
			}

			// 5. Same key with different body -> 422 idempotency_key_reused.
			recMismatch := doPost(idemKey, `{"name":"beta"}`)
			if recMismatch.Code != http.StatusUnprocessableEntity {
				t.Fatalf("mismatch status = %d, want 422 (body=%s)", recMismatch.Code, recMismatch.Body.String())
			}
			var prob httpx.Problem
			if err := json.Unmarshal(recMismatch.Body.Bytes(), &prob); err != nil || prob.Code != "idempotency_key_reused" {
				t.Fatalf("unexpected mismatch problem: %+v (err=%v)", prob, err)
			}
			if execCount.Load() != beforeExec {
				t.Fatalf("handler executed on hash mismatch")
			}

			// 6. Expiry via FakeClock allows re-execution and overwrites expired entry.
			fx.clock.Advance(httpx.IdempotencyTTL)
			recAfterExpiry := doPost(idemKey, `{"name":"gamma"}`)
			if recAfterExpiry.Code != http.StatusCreated {
				t.Fatalf("after-expiry status = %d, want 201 (body=%s)", recAfterExpiry.Code, recAfterExpiry.Body.String())
			}
			if execCount.Load() != beforeExec+1 {
				t.Fatalf("expected handler re-execution after expiry")
			}
			if !strings.Contains(recAfterExpiry.Body.String(), `"gamma"`) {
				t.Fatalf("expected new body after expiry, got %s", recAfterExpiry.Body.String())
			}

			// 7. Request without Idempotency-Key runs inside tx and commits without caching.
			recNoKey := doPost("", `{"name":"no-key"}`)
			if recNoKey.Code != http.StatusCreated || !strings.Contains(recNoKey.Body.String(), `"no-key"`) {
				t.Fatalf("no-key status=%d body=%s", recNoKey.Code, recNoKey.Body.String())
			}
		})
	}
}

func TestTransactionalCreationPreTxHookAndReplay(t *testing.T) {
	t.Parallel()
	httpx.ConfigureHumaErrors()

	fx := newIdempotencyFixture(t)
	principal := &authctx.Principal{
		UserID:      fx.userID,
		WorkspaceID: fx.wsID,
		AuthKind:    authctx.AuthKindSession,
	}

	type preparedKey struct{}
	type preTxInput struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false"`
		Body           struct {
			Name          string `json:"name" minLength:"1"`
			RequireStepUp bool   `json:"require_step_up,omitempty"`
			FailPreTx     bool   `json:"fail_pre_tx,omitempty"`
		}
	}
	type preTxOutput struct {
		Body struct {
			Seq      int64  `json:"seq"`
			Name     string `json:"name"`
			Prepared string `json:"prepared"`
		}
	}

	var preTxCount atomic.Int64
	var writeTxCount atomic.Int64
	var inWriteTx atomic.Bool
	var stepUpActive atomic.Bool
	stepUpActive.Store(true)

	root := chi.NewRouter()
	root.Use(logging.RequestIDMiddleware(nil, nil))
	cfg := huma.DefaultConfig("Test", "1.0.0")
	cfg.CreateHooks = nil
	cfg.Transformers = nil
	api := humachi.New(root, cfg)

	errStepUp := errors.New("step up required")
	errPreTx := errors.New("pre-tx probe failed")

	needsStepUp := func(raw []byte) bool {
		var b struct {
			RequireStepUp bool `json:"require_step_up"`
		}
		return json.Unmarshal(raw, &b) == nil && b.RequireStepUp
	}

	op := httpx.AuthenticatedOperation("createPreTxThing", http.MethodPost, "/api/v1/pretx", "Create with pre-tx hook", "Things")
	op.DefaultStatus = http.StatusCreated
	op.Middlewares = huma.Middlewares{
		func(hc huma.Context, next func(huma.Context)) {
			next(huma.WithContext(hc, authctx.WithPrincipal(hc.Context(), principal)))
		},
		httpx.TransactionalCreation(httpx.TransactionalCreationConfig{
			Cipher:      func() httpx.IdempotencyCipher { return fx.crypto },
			Clock:       fx.clock,
			ReadQueries: func() *sqlcgen.Queries { return fx.store.Queries() },
			WriteTx: func(_ string) httpx.WriteTxFunc {
				return func(ctx context.Context, fn func(context.Context, *sqlcgen.Queries) error) error {
					writeTxCount.Add(1)
					inWriteTx.Store(true)
					defer inWriteTx.Store(false)
					return fx.store.WriteTx(ctx, fn)
				}
			},
			BeforeTx: func(ctx context.Context, _ *authctx.Principal, _ *http.Request, rawBody []byte) (context.Context, error) {
				if inWriteTx.Load() {
					t.Error("BeforeTx ran while WriteTx was open")
				}
				preTxCount.Add(1)
				var b struct {
					Name          string `json:"name"`
					RequireStepUp bool   `json:"require_step_up"`
					FailPreTx     bool   `json:"fail_pre_tx"`
				}
				if err := json.Unmarshal(rawBody, &b); err != nil {
					return ctx, nil
				}
				if b.RequireStepUp && !stepUpActive.Load() {
					return nil, errStepUp
				}
				if b.FailPreTx {
					return nil, errPreTx
				}
				return context.WithValue(ctx, preparedKey{}, "prep:"+b.Name), nil
			},
			AuthorizeReplayRequest: func(_ context.Context, _ *sqlcgen.Queries, _ *authctx.Principal, _ *http.Request, rawBody []byte) error {
				if needsStepUp(rawBody) && !stepUpActive.Load() {
					return errStepUp
				}
				return nil
			},
			AuthorizeMutationRequest: func(_ context.Context, _ *sqlcgen.Queries, _ *authctx.Principal, _ *http.Request, rawBody []byte) error {
				if needsStepUp(rawBody) && !stepUpActive.Load() {
					return errStepUp
				}
				return nil
			},
			MapError: func(ctx context.Context, err error) *httpx.Problem {
				switch {
				case errors.Is(err, errStepUp):
					return httpx.NewProblemWithContext(ctx, http.StatusForbidden, "step_up_required", err.Error())
				case errors.Is(err, errPreTx):
					return httpx.NewProblemWithContext(ctx, http.StatusBadGateway, "probe_failed", err.Error())
				default:
					return httpx.NewProblemWithContext(ctx, http.StatusInternalServerError, "internal_error", err.Error())
				}
			},
			ProtectRequestHash: true,
		}),
	}

	var seq atomic.Int64
	huma.Register(api, op, func(ctx context.Context, in *preTxInput) (*preTxOutput, error) {
		if _, err := httpx.CreationTx(ctx, nil); err != nil {
			return nil, err
		}
		out := &preTxOutput{}
		out.Body.Seq = seq.Add(1)
		out.Body.Name = in.Body.Name
		if v, ok := ctx.Value(preparedKey{}).(string); ok {
			out.Body.Prepared = v
		}
		return out, nil
	})

	doPost := func(key, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/pretx", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if key != "" {
			req.Header.Set("Idempotency-Key", key)
		}
		rec := httptest.NewRecorder()
		root.ServeHTTP(rec, req)
		return rec
	}

	// 1. BeforeTx failure aborts before WriteTx opens and maps error cleanly.
	recFail := doPost("44444444-4444-4444-8444-444444444441", `{"name":"bad","fail_pre_tx":true}`)
	if recFail.Code != http.StatusBadGateway {
		t.Fatalf("pre-tx failure status = %d, want 502 (body=%s)", recFail.Code, recFail.Body.String())
	}
	if preTxCount.Load() != 1 || writeTxCount.Load() != 0 {
		t.Fatalf("preTx=%d writeTx=%d, want 1 and 0", preTxCount.Load(), writeTxCount.Load())
	}

	// 2. Successful creation runs BeforeTx before WriteTx and propagates context.
	idemKey := "44444444-4444-4444-8444-444444444442"
	bodyStepUp := `{"name":"custom","require_step_up":true}`
	rec1 := doPost(idemKey, bodyStepUp)
	if rec1.Code != http.StatusCreated || !strings.Contains(rec1.Body.String(), `"prepared":"prep:custom"`) {
		t.Fatalf("create status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	if preTxCount.Load() != 2 || writeTxCount.Load() != 1 {
		t.Fatalf("after create: preTx=%d writeTx=%d, want 2 and 1", preTxCount.Load(), writeTxCount.Load())
	}

	// 3. Replay with valid step-up returns cached response WITHOUT running BeforeTx or opening WriteTx.
	rec2 := doPost(idemKey, bodyStepUp)
	if rec2.Code != http.StatusCreated || rec2.Body.String() != rec1.Body.String() {
		t.Fatalf("replay mismatch: status=%d body=%s vs %s", rec2.Code, rec2.Body.String(), rec1.Body.String())
	}
	if preTxCount.Load() != 2 || writeTxCount.Load() != 1 {
		t.Fatalf("replay unexpectedly ran BeforeTx or WriteTx: preTx=%d writeTx=%d", preTxCount.Load(), writeTxCount.Load())
	}

	// 4. Replay when step-up expired is rejected with 403 step_up_required and never returns cached body.
	stepUpActive.Store(false)
	recNoStepUp := doPost(idemKey, bodyStepUp)
	if recNoStepUp.Code != http.StatusForbidden || !strings.Contains(recNoStepUp.Body.String(), `"step_up_required"`) {
		t.Fatalf("replay without step-up: status=%d body=%s", recNoStepUp.Code, recNoStepUp.Body.String())
	}
	if strings.Contains(recNoStepUp.Body.String(), `"prep:custom"`) {
		t.Fatalf("replay without step-up leaked cached body: %s", recNoStepUp.Body.String())
	}
	if preTxCount.Load() != 2 || writeTxCount.Load() != 1 {
		t.Fatalf("rejected replay unexpectedly ran BeforeTx or WriteTx: preTx=%d writeTx=%d", preTxCount.Load(), writeTxCount.Load())
	}

	// 5. Non-step-up request still works without step-up.
	recDefault := doPost("44444444-4444-4444-8444-444444444443", `{"name":"plain"}`)
	if recDefault.Code != http.StatusCreated || !strings.Contains(recDefault.Body.String(), `"prepared":"prep:plain"`) {
		t.Fatalf("plain create without step-up: status=%d body=%s", recDefault.Code, recDefault.Body.String())
	}
}
