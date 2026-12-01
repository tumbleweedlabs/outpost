package mail

import (
	"log/slog"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

// RouteDeps supplies the HTTP router groups and runtime accessors needed to
// mount all Mail JSON, streaming, and Admin routes from one entry point.
type RouteDeps struct {
	Root           chi.Router
	API            huma.API
	AuthedAPI      huma.API
	StepUpAPI      huma.API
	AdminAPI       huma.API
	AdminStepUpAPI huma.API
	RequireAuth    func(http.Handler) http.Handler
	Service        func() *Service
	Config         func() *config.Config
	Logger         *slog.Logger
	Clock          clock.Clock
}

// RegisterRoutes mounts all Mail HTTP endpoints. Called once from
// internal/httpapi/router.go so later Mail tickets register routes inside
// internal/mail without modifying router.go.
func RegisterRoutes(_ RouteDeps) {
	// Mail endpoints are added here by downstream Phase 3 tickets.
}
