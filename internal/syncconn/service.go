package syncconn

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Compile-time checks that Service implements both ProviderOutbox interfaces.
var (
	_ calendar.ProviderOutbox = (*Service)(nil)
	_ contacts.ProviderOutbox = (*Service)(nil)
)

// Options configures the stateful Sync Connections Service. All collaborators
// and callbacks (except Clock, Logger, and WorkspaceConnected) are required so
// callers cannot pass partial dependency structs with nil fields.
type Options struct {
	Store              *db.Store
	Crypto             *crypto.Service
	Jobs               *jobs.Manager
	ProviderOAuth      *provideroauth.Service
	Calendar           *calendar.Service
	Contacts           *contacts.Service
	Config             func() *config.Config
	Clock              clock.Clock
	Logger             *slog.Logger
	AuthorizeMutation  AuthorizeMutationFunc
	ProviderNetwork    outbound.Network
	OnSyncStatus       func(workspaceID, connectionID, state, detail string)
	OnSyncActivity     func(calendarItems, contactItems, errs int64)
	WorkspaceConnected func(workspaceID string) bool
	// GoogleBridge is an optional temporary seam wiring Google sync/push/webhooks
	// from httpapi until Ticket #501 moves Google directly into syncconn.
	GoogleBridge GoogleBridge
}

// Service owns Sync Connection CRUD, credential sealing, OAuth callback
// completion, collection/object sync state, outbound push queues, Sync Conflict
// resolution, and background polling/sync jobs.
type Service struct {
	store              *db.Store
	crypto             *crypto.Service
	jobs               *jobs.Manager
	oauth              *provideroauth.Service
	calendar           *calendar.Service
	contacts           *contacts.Service
	config             func() *config.Config
	clock              clock.Clock
	logger             *slog.Logger
	authorize          AuthorizeMutationFunc
	providerNetwork    outbound.Network
	onSyncStatus       func(workspaceID, connectionID, state, detail string)
	onSyncActivity     func(calendarItems, contactItems, errs int64)
	workspaceConnected func(workspaceID string) bool
	google             GoogleBridge

	// testsInFlight allows one outbound feed or connection test per User at a
	// time, so test endpoints cannot be used to fan out requests from the
	// Instance.
	testsInFlight sync.Map
}

// NewService constructs a Sync Connections Service with explicit typed
// dependencies.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("syncconn: db store is required")
	}
	if opts.Crypto == nil {
		return nil, errors.New("syncconn: crypto service is required")
	}
	if opts.Jobs == nil {
		return nil, errors.New("syncconn: jobs manager is required")
	}
	if opts.ProviderOAuth == nil {
		return nil, errors.New("syncconn: provider oauth service is required")
	}
	if opts.Calendar == nil {
		return nil, errors.New("syncconn: calendar service is required")
	}
	if opts.Contacts == nil {
		return nil, errors.New("syncconn: contacts service is required")
	}
	if opts.Config == nil {
		return nil, errors.New("syncconn: config getter is required")
	}
	if opts.AuthorizeMutation == nil {
		return nil, errors.New("syncconn: authorize mutation callback is required")
	}
	if opts.OnSyncStatus == nil {
		return nil, errors.New("syncconn: onSyncStatus callback is required")
	}
	if opts.OnSyncActivity == nil {
		return nil, errors.New("syncconn: onSyncActivity callback is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	wsConnected := opts.WorkspaceConnected
	if wsConnected == nil {
		wsConnected = func(string) bool { return false }
	}
	return &Service{
		store:              opts.Store,
		crypto:             opts.Crypto,
		jobs:               opts.Jobs,
		oauth:              opts.ProviderOAuth,
		calendar:           opts.Calendar,
		contacts:           opts.Contacts,
		config:             opts.Config,
		clock:              clk,
		logger:             logger,
		authorize:          opts.AuthorizeMutation,
		providerNetwork:    opts.ProviderNetwork,
		onSyncStatus:       opts.OnSyncStatus,
		onSyncActivity:     opts.OnSyncActivity,
		workspaceConnected: wsConnected,
		google:             opts.GoogleBridge,
	}, nil
}

func (s *Service) googleBridge() GoogleBridge {
	return s.google
}

// Store returns the Service's underlying database Store.
func (s *Service) Store() *db.Store { return s.store }

// Clock returns the Service's Clock.
func (s *Service) Clock() clock.Clock { return s.clock }

// Now formats the Service's current UTC timestamp in db.TimestampFormat.
func (s *Service) Now() string {
	return s.clock.Now().UTC().Format(db.TimestampFormat)
}

// Due formats the cutoff timestamp minutes ago in db.TimestampFormat.
func (s *Service) Due(minutes int64) string {
	return s.clock.Now().Add(-time.Duration(minutes) * time.Minute).UTC().Format(db.TimestampFormat)
}

// BeginUserTest claims the single per-User outbound test slot. When ok is true,
// the caller must invoke release when the test finishes.
func (s *Service) BeginUserTest(userID string) (release func(), ok bool) {
	if _, busy := s.testsInFlight.LoadOrStore(userID, struct{}{}); busy {
		return nil, false
	}
	return func() { s.testsInFlight.Delete(userID) }, true
}

// writeTx authorizes p inside a SQLite write transaction and executes work.
func (s *Service) writeTx(ctx context.Context, p *authctx.Principal, admin, stepUp bool, work func(context.Context, *sqlcgen.Queries, string) error) error {
	if p == nil {
		return authctx.ErrUnauthenticated
	}
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorize(ctx, q, p, admin, stepUp); err != nil {
			return err
		}
		return work(ctx, q, p.WorkspaceID)
	})
	return calendar.MapError(err)
}

// recordChangeTx appends a Sync Connection or Calendar change to
// workspace_changes inside the caller's write transaction via Calendar's change
// recorder (preserving the "calendar" pillar and post-commit SSE fan-out).
func (s *Service) recordChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind, resourceID, parent, etag string, op wsync.Op) error {
	return s.calendar.RecordChangeTx(ctx, q, workspaceID, kind, resourceID, parent, etag, op)
}

func (s *Service) googleWebhookAddress() (string, string) {
	b := s.googleBridge()
	if b == nil {
		return "", ""
	}
	return b.WebhookAddress(s.config())
}

func (s *Service) googleWebhooksOn(settings sqlcgen.SyncProviderSetting) (string, bool) {
	if !settings.GoogleWebhooks {
		return "", false
	}
	address, _ := s.googleWebhookAddress()
	return address, address != ""
}
