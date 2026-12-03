package httpapi

import (
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
)

// registerAdminSystem mounts Admin System routes (overview, monitoring readings,
// log tail, and the Admin event stream).
//
// Mount JSON routes on adminAPI (or adminStepUpAPI when Step-up Re-authentication
// is required). Mount raw streaming routes on adminRoot (already wrapped with
// Admin auth middleware) and document their OpenAPI schemas on api if needed.
func registerAdminSystem(adminRoot chi.Router, api, adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
}
