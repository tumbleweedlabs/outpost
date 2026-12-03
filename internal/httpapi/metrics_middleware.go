package httpapi

import (
	"io"
	"net/http"

	"github.com/tumbleweedlabs/outpost/internal/system"
)

// metricsMiddleware counts aggregate HTTP responses by status class and
// request/response body bytes into counters. It records totals only — never
// client addresses, paths, query parameters, or User IDs.
func metricsMiddleware(counters *system.Counters) func(http.Handler) http.Handler {
	if counters == nil {
		return func(next http.Handler) http.Handler { return next }
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Body != nil && r.Body != http.NoBody {
				r.Body = &countingReadCloser{
					ReadCloser: r.Body,
					counters:   counters,
				}
			}
			cw := &countingResponseWriter{
				ResponseWriter: w,
				counters:       counters,
			}
			defer cw.finish()
			next.ServeHTTP(cw, r)
		})
	}
}

type countingReadCloser struct {
	io.ReadCloser
	counters *system.Counters
}

func (c *countingReadCloser) Read(p []byte) (int, error) {
	n, err := c.ReadCloser.Read(p)
	if n > 0 {
		c.counters.AddBytesIn(int64(n))
	}
	return n, err
}

type countingResponseWriter struct {
	http.ResponseWriter
	counters       *system.Counters
	statusRecorded bool
}

func (w *countingResponseWriter) WriteHeader(code int) {
	w.ResponseWriter.WriteHeader(code)
	// Ignore 1xx interim responses (except 101 Switching Protocols) because the
	// handler will still send a final response status.
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		return
	}
	if !w.statusRecorded {
		w.statusRecorded = true
		w.counters.RecordRequestStatus(code)
	}
}

func (w *countingResponseWriter) Write(p []byte) (int, error) {
	if !w.statusRecorded {
		w.statusRecorded = true
		w.counters.RecordRequestStatus(http.StatusOK)
	}
	n, err := w.ResponseWriter.Write(p)
	if n > 0 {
		w.counters.AddBytesOut(int64(n))
	}
	return n, err
}

func (w *countingResponseWriter) finish() {
	if !w.statusRecorded {
		w.statusRecorded = true
		w.counters.RecordRequestStatus(http.StatusOK)
	}
}

// Unwrap exposes the underlying ResponseWriter for http.ResponseController
// (used by SSE Flush and SetWriteDeadline).
func (w *countingResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}
