package httpapi

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

// googleSyncBridge temporarily connects the Google Calendar/Contacts sync,
// push, and webhook code remaining in httpapi into syncconn.Service until
// Ticket #501 moves Google into internal/syncconn directly.
type googleSyncBridge struct {
	deps Dependencies
}

// NewGoogleSyncBridge returns a syncconn.GoogleBridge backed by httpapi's
// Google sync/push/webhook handlers until #501 moves them into syncconn.
func NewGoogleSyncBridge(deps Dependencies) syncconn.GoogleBridge {
	return googleSyncBridge{deps: deps}
}

func (b googleSyncBridge) WebhookAddress(cfg *config.Config) (string, string) {
	return googleWebhookAddress(cfg)
}

func (b googleSyncBridge) WebhookStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, connectionID string, webhooksOn bool, collections []sqlcgen.DavCollection, now string) (string, string, error) {
	return googleWebhookState(ctx, q, workspaceID, connectionID, webhooksOn, collections, now)
}

func (b googleSyncBridge) StopChannelsOnDisconnectTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, connectionID string) error {
	return stopGoogleChannelsOnDisconnect(ctx, b.deps, q, workspaceID, connectionID)
}

func (b googleSyncBridge) AccountChangedOnReauth(ctx context.Context, policy outbound.Policy, app provideroauth.Application, grant provideroauth.Grant, accessToken string) string {
	return googleAccountChanged(ctx, b.deps, policy, app, grant, accessToken)
}

func (b googleSyncBridge) FetchAndSyncChannels(ctx context.Context, session *syncconn.Session, settings sqlcgen.SyncProviderSetting, row sqlcgen.GetDAVConnectionRow, snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (syncconn.FetchResult, error) {
	var fetched syncconn.FetchResult
	err := session.DoGoogle(ctx, func(client *providersync.GoogleClient) error {
		var err error
		fetched, err = fetchGoogleCollections(ctx, b.deps, client, syncconn.GoogleAppAsksForContacts(session.App.Scopes),
			providersync.GoogleGrantContactWrites(session.Credential.Scope), snapshot, known)
		if err != nil {
			return err
		}
		syncGoogleChannels(ctx, b.deps, client, settings, row, fetched)
		return nil
	})
	return fetched, err
}

func (b googleSyncBridge) SendPush(ctx context.Context, session *syncconn.Session, collection sqlcgen.DavCollection, push sqlcgen.DavPush) syncconn.PushResult {
	switch push.ItemKind {
	case syncconn.ItemContact:
		return sendGoogleContactPush(ctx, b.deps, session, collection, push)
	case syncconn.ItemGroup:
		return sendGoogleGroupPush(ctx, b.deps, session, collection, push)
	default:
		return sendGooglePush(ctx, b.deps, session, collection, push)
	}
}
