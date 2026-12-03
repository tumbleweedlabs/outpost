package httpapi

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/system"
)

func TestMetricsMiddlewareCountsStatusClassesAndBytes(t *testing.T) {
	t.Parallel()

	counters := system.NewCounters()
	mux := http.NewServeMux()
	mux.HandleFunc("/ok", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte("hello world"))
	})
	mux.HandleFunc("/implicit-ok", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("abc"))
	})
	mux.HandleFunc("/empty-ok", func(http.ResponseWriter, *http.Request) {})
	mux.HandleFunc("/redirect", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/ok", http.StatusFound)
	})
	mux.HandleFunc("/missing", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("nope"))
	})
	mux.HandleFunc("/boom", func(w http.ResponseWriter, _ *http.Request) {
		panic("boom")
	})
	mux.HandleFunc("/flush", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("chunk"))
		if err := http.NewResponseController(w).Flush(); err != nil {
			t.Errorf("ResponseController.Flush failed through metricsMiddleware: %v", err)
		}
	})

	handler := metricsMiddleware(counters)(recoverMiddleware(nil)(mux))

	do := func(method, path, body string) {
		t.Helper()
		var reader io.Reader
		if body != "" {
			reader = strings.NewReader(body)
		}
		req := httptest.NewRequest(method, path, reader)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
	}

	do(http.MethodPost, "/ok", "1234567890")
	do(http.MethodGet, "/implicit-ok", "")
	do(http.MethodGet, "/empty-ok", "")
	do(http.MethodGet, "/redirect", "")
	do(http.MethodGet, "/missing", "")
	do(http.MethodGet, "/boom", "")
	do(http.MethodGet, "/flush", "")

	got := counters.Snapshot()
	if got.Requests2xx != 4 {
		t.Fatalf("Requests2xx = %d, want 4", got.Requests2xx)
	}
	if got.Requests3xx != 1 {
		t.Fatalf("Requests3xx = %d, want 1", got.Requests3xx)
	}
	if got.Requests4xx != 1 {
		t.Fatalf("Requests4xx = %d, want 1", got.Requests4xx)
	}
	if got.Requests5xx != 1 {
		t.Fatalf("Requests5xx = %d, want 1", got.Requests5xx)
	}
	if got.BytesIn != 10 {
		t.Fatalf("BytesIn = %d, want 10", got.BytesIn)
	}
	if got.BytesOut < int64(len("hello world")+len("abc")+len("nope")+len("chunk")) {
		t.Fatalf("BytesOut = %d, expected at least written bodies", got.BytesOut)
	}
}
