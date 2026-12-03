package httpapi

import (
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
)

// registerAdminAuditLog mounts Admin Audit Log routes (filtered listing and
// JSON/CSV export).
//
// Mount JSON routes on adminAPI (or adminStepUpAPI when Step-up Re-authentication
// is required). Streaming export routes can use adminRoot (already wrapped with
// Admin auth middleware) with OpenAPI schemas documented on api.
func registerAdminAuditLog(adminRoot chi.Router, api, adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
}
