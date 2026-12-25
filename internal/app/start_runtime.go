package app

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
	"github.com/tumbleweedlabs/outpost/internal/system"
)

// runCardDAVUIDStartupRepair runs the one-time idempotent startup repair for
// pre-bare-UID local and Google-mirrored person cards and Apple-style Contact
// Group member references when the marker setting is pending, marking it done
// only after both local and Google repairs succeed. Errors are logged and leave
// the marker pending so a bad row never blocks Instance startup.
func (i *Instance) runCardDAVUIDStartupRepair(
	ctx context.Context,
	store *db.Store,
	contactsSvc *contacts.Service,
	syncConnSvc *syncconn.Service,
) {
	row, err := store.Queries().GetSetting(ctx, contacts.CardDAVUIDRepairMarkerKey)
	if errors.Is(err, sql.ErrNoRows) {
		return
	}
	if err != nil {
		i.logger.WarnContext(ctx, "CardDAV UID startup repair skipped: failed to read marker", "error", err)
		return
	}
	if row.Value != "pending" {
		return
	}
	localReport, err := contactsSvc.RepairLocalCardDAVUIDs(ctx)
	if err != nil {
		i.logger.WarnContext(ctx, "CardDAV UID startup repair failed during local pass; leaving marker pending", "error", err)
		return
	}
	googleReport, err := syncConnSvc.RepairGoogleCardDAVUIDs(ctx)
	if err != nil {
		i.logger.WarnContext(ctx, "CardDAV UID startup repair failed during Google pass; leaving marker pending", "error", err)
		return
	}
	if err := store.SetOperationalSetting(ctx, contacts.CardDAVUIDRepairMarkerKey, "done"); err != nil {
		i.logger.WarnContext(ctx, "CardDAV UID startup repair completed but failed to update marker", "error", err)
		return
	}
	if localReport.ContactsRepaired > 0 || localReport.GroupsRepaired > 0 ||
		googleReport.ContactsRepaired > 0 || googleReport.GroupsRepaired > 0 {
		i.logger.InfoContext(ctx, "completed one-time CardDAV UID startup repair",
			"local_contacts_repaired", localReport.ContactsRepaired,
			"local_groups_repaired", localReport.GroupsRepaired,
			"google_contacts_repaired", googleReport.ContactsRepaired,
			"google_groups_repaired", googleReport.GroupsRepaired,
		)
	}
}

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
			if !adminStream.HasSubscribersFor(adminstream.EventSystemOverview) {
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
