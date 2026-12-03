package httpapi

import (
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
)

// registerAdminSMTP mounts Admin Outbound SMTP settings and test email routes.
//
// Mount read routes on adminAPI and mutating settings routes on adminStepUpAPI
// (Step-up Re-authentication required). Raw chi routes can use adminRoot (already
// wrapped with Admin auth middleware) with OpenAPI schemas documented on api.
func registerAdminSMTP(adminRoot chi.Router, api, adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
}
