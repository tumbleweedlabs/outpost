package logging_test

import (
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func TestSummarizeErrorAuthClassification(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		raw            string
		wantContains   string
		wantNotContain string
	}{
		{
			name:           "loopback port starting with 401 on timeout",
			raw:            `Post "http://127.0.0.1:40123/v1/embeddings": context deadline exceeded (Client.Timeout exceeded while awaiting headers)`,
			wantContains:   "timed out",
			wantNotContain: "authentication failed",
		},
		{
			name:           "loopback port ending in 401 on timeout",
			raw:            `Post "http://127.0.0.1:34019/v1/embeddings": context deadline exceeded`,
			wantContains:   "timed out",
			wantNotContain: "authentication failed",
		},
		{
			name:           "cipher message authentication failure does not classify as credential error",
			raw:            "crypto: decryption failed: cipher: message authentication failed",
			wantContains:   "request failed",
			wantNotContain: "authentication failed",
		},
		{
			name:           "http 401 status classifies as auth failure",
			raw:            "embeddings request returned HTTP 401",
			wantContains:   "authentication failed",
			wantNotContain: "timed out",
		},
		{
			name:           "status 401 classifies as auth failure",
			raw:            "upstream status 401",
			wantContains:   "authentication failed",
			wantNotContain: "upstream",
		},
		{
			name:           "failed colon 401 classifies as auth failure",
			raw:            "GET https://example.test/api failed: 401",
			wantContains:   "authentication failed",
			wantNotContain: "example.test",
		},
		{
			name:           "endpoint authentication failed classifies as auth failure",
			raw:            "embeddings: endpoint authentication failed: HTTP 403",
			wantContains:   "authentication failed",
			wantNotContain: "HTTP 403",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := logging.SummarizeError(tc.raw, "request failed")
			if !strings.Contains(got, tc.wantContains) {
				t.Fatalf("SummarizeError(%q) = %q, want substring %q", tc.raw, got, tc.wantContains)
			}
			if strings.Contains(got, tc.wantNotContain) {
				t.Fatalf("SummarizeError(%q) = %q, must not contain %q", tc.raw, got, tc.wantNotContain)
			}
			if !strings.Contains(got, logging.RedactedValue) {
				t.Fatalf("SummarizeError(%q) = %q, want redaction marker", tc.raw, got)
			}
		})
	}
}
