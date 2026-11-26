package logging_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func TestLoggerRedactsSensitiveKeysAndValues(t *testing.T) {
	t.Parallel()

	var buf bytes.Buffer
	logger, err := logging.New(logging.Options{
		Writer: &buf,
		Level:  "debug",
		Format: "json",
	})
	if err != nil {
		t.Fatalf("logging.New() error = %v", err)
	}

	logger.With("master_key", "super-secret-master-key").Info("auth check",
		"password", "hunter2",
		"access_token", "tok_12345",
		"authorization", "Bearer eyJabc",
		"cookie", "outpost_session=xyz",
		"client_secret", "oidc-secret-val",
		"header_val", "Bearer leaked-bearer-token",
		"dav_val", "op_dav_abc_def",
		"user_id", "usr_safe",
		slog.Group("oidc",
			"issuer", "https://idp.example.com",
			"client_secret", "nested-secret",
		),
	)

	raw := buf.String()
	for _, leaked := range []string{
		"super-secret-master-key",
		"hunter2",
		"tok_12345",
		"eyJabc",
		"outpost_session=xyz",
		"oidc-secret-val",
		"leaked-bearer-token",
		"op_dav_abc_def",
		"nested-secret",
	} {
		if strings.Contains(raw, leaked) {
			t.Fatalf("log output leaked sensitive value %q: %s", leaked, raw)
		}
	}

	var parsed map[string]any
	if err := json.Unmarshal(buf.Bytes(), &parsed); err != nil {
		t.Fatalf("invalid JSON log line: %v", err)
	}
	if parsed["user_id"] != "usr_safe" {
		t.Fatalf("expected non-sensitive field user_id to survive, got %v", parsed["user_id"])
	}
	if parsed["password"] != logging.RedactedValue {
		t.Fatalf("expected password=%q, got %v", logging.RedactedValue, parsed["password"])
	}
	oidcMap, ok := parsed["oidc"].(map[string]any)
	if !ok {
		t.Fatalf("expected oidc group in log, got %T", parsed["oidc"])
	}
	if oidcMap["issuer"] != "https://idp.example.com" || oidcMap["client_secret"] != logging.RedactedValue {
		t.Fatalf("unexpected oidc group: %#v", oidcMap)
	}
}

func TestRequestIDMiddlewareAttachesHeaderContextAndLogs(t *testing.T) {
	t.Parallel()

	var buf bytes.Buffer
	logger, err := logging.New(logging.Options{Writer: &buf, Level: "info", Format: "json"})
	if err != nil {
		t.Fatalf("logging.New() error = %v", err)
	}

	var seenCtxID string
	h := logging.RequestIDMiddleware(logger, nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenCtxID = logging.RequestIDFromContext(r.Context())
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte("ok"))
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/meta?secret=should-not-appear", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	headerID := rec.Header().Get("X-Request-Id")
	if headerID == "" || !strings.HasPrefix(headerID, "req_") {
		t.Fatalf("unexpected X-Request-Id header: %q", headerID)
	}
	if seenCtxID != headerID {
		t.Fatalf("context request_id %q != header %q", seenCtxID, headerID)
	}

	var parsed map[string]any
	if err := json.Unmarshal(buf.Bytes(), &parsed); err != nil {
		t.Fatalf("invalid JSON log: %v (%s)", err, buf.String())
	}
	if parsed["request_id"] != headerID {
		t.Fatalf("logged request_id = %v, want %q", parsed["request_id"], headerID)
	}
	if strings.Contains(buf.String(), "should-not-appear") {
		t.Fatalf("query string leaked into request log: %s", buf.String())
	}
}
