package app

import (
	"context"
	"fmt"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/system"
)

// runHeadlessBootstrap performs optional idempotent Admin bootstrap from
// environment config when the Instance is not yet initialized and CLI
// bootstrap has not opted out.
func (i *Instance) runHeadlessBootstrap(ctx context.Context, cfg *config.Config, authSvc *auth.Service) error {
	if i.opts.SkipEnvBootstrap || cfg.BootstrapAdminEmail == "" || cfg.BootstrapAdminPassword == "" {
		return nil
	}
	user, created, berr := authSvc.BootstrapHeadless(ctx, auth.SetupInput{
		Email:       cfg.BootstrapAdminEmail,
		Username:    cfg.BootstrapAdminUsername,
		DisplayName: cfg.BootstrapAdminDisplayName,
		Password:    cfg.BootstrapAdminPassword,
		Source:      "env",
	}, true)
	if berr != nil {
		return fmt.Errorf("app: headless env bootstrap: %w", berr)
	}
	if created && user != nil {
		i.logger.InfoContext(ctx, "bootstrapped initial Admin user from environment config",
			"user_id", user.ID,
			"username", user.Username,
		)
	} else {
		i.logger.InfoContext(ctx, "instance already initialized; skipping headless env bootstrap")
	}
	return nil
}

// newSystemMonitoring creates the Admin system overview service and its
// in-memory metrics sampler wired to adminStream without starting the sampler.
func (i *Instance) newSystemMonitoring(
	store *db.Store,
	driveSvc *drive.Service,
	adminStream *adminstream.Hub,
) (*system.Service, *system.Sampler) {
	startedAt := i.clock.Now().UTC()
	systemSvc := system.NewService(system.Options{
		Config:    i.Config,
		Store:     store,
		Drive:     driveSvc,
		Clock:     i.clock,
		StartedAt: startedAt,
		IsReady:   i.IsReady,
	})
	systemSampler := system.NewSampler(system.SamplerOptions{
		Clock:      i.clock,
		StartedAt:  startedAt,
		Counters:   i.systemCounters,
		DiskReader: systemSvc.DiskStats,
		OnReading: func(r system.Reading) {
			adminStream.Publish(adminstream.EventSystemReading, "", r)
		},
		OnTick: func(tickCtx context.Context) {
			if adminStream.ActiveConnections() == 0 {
				return
			}
			overviewCtx, cancel := context.WithTimeout(tickCtx, 15*time.Second)
			defer cancel()
			if overview, err := systemSvc.Overview(overviewCtx); err == nil {
				adminStream.Publish(adminstream.EventSystemOverview, "", overview)
			}
		},
	})
	systemSvc.SetSampler(systemSampler)
	return systemSvc, systemSampler
}
