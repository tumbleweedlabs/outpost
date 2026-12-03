package httpapi

import (
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
)

// registerAdminBackups mounts Admin Backups routes (backup listing, schedule
// view, and Back up now).
//
// Mount JSON routes on adminAPI (or adminStepUpAPI when Step-up Re-authentication
// is required). Raw chi routes can use adminRoot (already wrapped with Admin auth
// middleware) with OpenAPI schemas documented on api.
func registerAdminBackups(adminRoot chi.Router, api, adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
}
