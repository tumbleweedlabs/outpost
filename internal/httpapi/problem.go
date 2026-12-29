package httpapi

import (
	"errors"
	"net/http"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const ProblemContentType = httpx.ProblemContentType

// FieldError is aliased from httpx so callers outside httpapi keep compiling
// without changing imports.
type FieldError = httpx.FieldError

// Problem is aliased from httpx so callers outside httpapi keep compiling
// without changing imports.
type Problem = httpx.Problem

// NewProblem constructs an RFC 9457 Problem with a canonical code and type URI.
func NewProblem(status int, code, detail string) *Problem {
	return httpx.NewProblem(status, code, detail)
}

// DefaultCodeForStatus maps standard HTTP status codes to stable snake_case codes.
func DefaultCodeForStatus(status int) string {
	return httpx.DefaultCodeForStatus(status)
}

// WriteProblem writes an RFC 9457 application/problem+json response on raw chi handlers.
func WriteProblem(w http.ResponseWriter, r *http.Request, p *Problem) {
	httpx.WriteProblem(w, r, p)
}

func problemFromError(err error) *Problem {
	var p *Problem
	if errors.As(err, &p) {
		return p
	}
	return NewProblem(http.StatusInternalServerError, "internal_error", "an internal error occurred")
}

func configureHumaErrors() {
	httpx.ConfigureHumaErrors()
}
