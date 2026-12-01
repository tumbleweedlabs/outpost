package mail

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const problemContentType = "application/problem+json"

// apiProblem implements huma.StatusError and huma.ContentTypeFilter so routes
// registered inside internal/mail emit the exact RFC 9457 Problem Details JSON
// format defined by ADR-0013 without creating an import cycle with internal/httpapi.
type apiProblem struct {
	Type       string         `json:"type"`
	Title      string         `json:"title"`
	Status     int            `json:"status"`
	Detail     string         `json:"detail,omitempty"`
	RequestID  string         `json:"request_id,omitempty"`
	Code       string         `json:"code"`
	Extensions map[string]any `json:"-"`
	Headers    http.Header    `json:"-"`
}

func newProblem(ctx context.Context, status int, code, detail string) *apiProblem {
	title := http.StatusText(status)
	if title == "" {
		title = "Error"
	}
	return &apiProblem{
		Type:      "urn:outpost:error:" + code,
		Title:     title,
		Status:    status,
		Detail:    detail,
		RequestID: logging.RequestIDFromContext(ctx),
		Code:      code,
	}
}

func (p *apiProblem) withExtension(key string, val any) *apiProblem {
	if p.Extensions == nil {
		p.Extensions = make(map[string]any)
	}
	p.Extensions[key] = val
	return p
}

func (p *apiProblem) GetStatus() int          { return p.Status }
func (p *apiProblem) GetHeaders() http.Header { return p.Headers }
func (p *apiProblem) ContentType(string) string {
	return problemContentType
}

func (p *apiProblem) Error() string {
	if p.Detail != "" {
		return p.Detail
	}
	return p.Title
}

func (p apiProblem) MarshalJSON() ([]byte, error) {
	if len(p.Extensions) == 0 {
		type plain apiProblem
		return json.Marshal(plain(p))
	}
	obj := make(map[string]any, 6+len(p.Extensions))
	for k, v := range p.Extensions {
		obj[k] = v
	}
	obj["type"] = p.Type
	obj["title"] = p.Title
	obj["status"] = p.Status
	if p.Detail != "" {
		obj["detail"] = p.Detail
	}
	if p.RequestID != "" {
		obj["request_id"] = p.RequestID
	}
	obj["code"] = p.Code
	return json.Marshal(obj)
}
