package app

import (
	"context"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// authorizeMutation delegates mutation authorization to the active auth service
// once published on the Instance, failing closed when auth is not yet wired.
func (i *Instance) authorizeMutation(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error {
	svc := i.Auth()
	if svc == nil {
		return authctx.ErrUnauthenticated
	}
	return svc.AuthorizeMutation(ctx, q, p, admin, stepUp)
}

// startCoreServices constructs the mailer, settings, auth, and provider OAuth
// services and returns them to Start without assigning Instance fields early.
func (i *Instance) startCoreServices(
	store *db.Store,
	cryptoSvc *crypto.Service,
	driveSvc *drive.Service,
	syncSvc *wsync.Service,
	sseHub *sse.Hub,
	adminStream *adminstream.Hub,
) (*mailer.Sender, *settings.Service, *auth.Service, *provideroauth.Service, error) {
	mailerSvc := mailer.New(mailer.Options{
		Config:          i.Config,
		Store:           store,
		Crypto:          cryptoSvc,
		Clock:           i.clock,
		Logger:          logging.WithSubsystem(i.logger, "mailer"),
		ProviderNetwork: i.opts.ProviderNetwork,
	})
	settingsSvc, err := settings.NewService(settings.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Drive:             driveSvc,
		Clock:             i.clock,
		Config:            i.Config,
		ApplyConfig:       i.applyConfig,
		Logger:            logging.WithSubsystem(i.logger, "settings"),
		AuthorizeMutation: i.authorizeMutation,
		OnWorkspaceChange: syncSvc.NotifyChange,
		Mailer:            mailerSvc,
	})
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("app: init settings service: %w", err)
	}
	driveSvc.SetNoteAutoUpdateLinks(func(ctx context.Context, workspaceID string) (bool, error) {
		prefs, err := settingsSvc.Preferences(ctx, workspaceID)
		if err != nil {
			return false, err
		}
		return prefs.NotesAutoUpdateLinks, nil
	})
	authSvc, err := auth.NewService(auth.Options{
		Store:          store,
		Crypto:         cryptoSvc,
		Drive:          driveSvc,
		Provisioners:   startingCollections(i.clock),
		Clock:          i.clock,
		Config:         i.Config,
		ReloadConfig:   i.ReloadConfig,
		ApplyConfig:    i.applyConfig,
		SettingsLock:   settingsSvc,
		OIDCHTTPClient: i.oidcHTTPClient,
		Logger:         logging.WithSubsystem(i.logger, "auth"),
		Argon2Params: auth.Argon2Params{
			Memory:      i.argon2.Memory,
			Iterations:  i.argon2.Iterations,
			Parallelism: i.argon2.Parallelism,
			SaltLength:  i.argon2.SaltLength,
			KeyLength:   i.argon2.KeyLength,
		},
		RateLimit: i.opts.LoginRateLimit,
		OnSessionRevoked: func(tokenID string) {
			sseHub.DisconnectToken(tokenID)
			adminStream.DisconnectToken(tokenID)
		},
		OnWorkspaceRevoked: func(workspaceID string) {
			sseHub.DisconnectWorkspace(workspaceID)
			adminStream.DisconnectWorkspace(workspaceID)
			if svc := i.Mail(); svc != nil {
				svc.RevokeWorkspace(workspaceID)
			}
		},
		OnAdminRevoked:    adminStream.DisconnectWorkspace,
		OnWorkspaceChange: syncSvc.NotifyChange,
	})
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("app: init auth service: %w", err)
	}
	providerOAuthSvc, err := provideroauth.NewService(provideroauth.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Clock:             i.clock,
		Config:            i.Config,
		Logger:            logging.WithSubsystem(i.logger, "provideroauth"),
		ProviderNetwork:   i.opts.ProviderNetwork,
		AuthorizeMutation: i.authorizeMutation,
	})
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("app: init provider oauth service: %w", err)
	}
	return mailerSvc, settingsSvc, authSvc, providerOAuthSvc, nil
}
