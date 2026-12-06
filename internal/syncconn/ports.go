// Package syncconn owns stateful Sync Connections: iCalendar subscriptions,
// CalDAV/CardDAV and Google provider accounts, credential sealing, OAuth
// callback completion, collection and object sync state, outbound push queues
// (implementing both calendar.ProviderOutbox and contacts.ProviderOutbox),
// Sync Conflict resolution, and background polling/sync jobs.
package syncconn

import (
	"context"
	"errors"
	"net/url"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

const (
	// Sync Connection kinds stored in sync_connections.kind.
	KindDAV    = "caldav"
	KindGoogle = "google"

	// CredentialPurpose is the persisted AEAD purpose string for sealing Sync
	// Connection credentials. It MUST remain byte-identical across releases so
	// existing Databases decrypt cleanly without migration.
	CredentialPurpose = "dav_connection_credentials"

	// Auth kinds stored in dav_connections.auth_kind.
	AuthBasic = "basic"
	AuthOAuth = "oauth"

	// Sync Connection / collection states.
	StateReauthorize = "reauthorization_required"
	StateEmptyGuard  = "empty_guard"

	// Queued push / conflict item kinds.
	ItemEvent   = "event"
	ItemContact = "contact"
	ItemGroup   = "group"

	// Queued push operations.
	PushPut    = "put"
	PushDelete = "delete"

	// Conflict resolution policies of a provider connection.
	PolicyReview     = "review"
	PolicyRemoteWins = "remote_wins"
	PolicyLocalWins  = "local_wins"

	// Sync Conflict reasons.
	ConflictChanged  = "changed_remotely"
	ConflictDeleted  = "deleted_remotely"
	ConflictRejected = "rejected"

	// Durable job kinds owned by Sync Connections.
	DAVJobKind     = "sync.caldav"
	GoogleJobKind  = "sync.google"
	PollDAVJobKind = "maintenance.poll_dav_connections"

	// GoogleWebhookSpacing is the shortest gap between two syncs a burst of
	// Google notifications can cause.
	GoogleWebhookSpacing = 30 * time.Second

	// SyncSettingsPage is the web app redirect target for Sync OAuth callbacks.
	SyncSettingsPage = "/settings/sync-dav"

	// Google Contacts access status strings.
	ContactsAvailable     = "available"
	ContactsSignInAgain   = "sign_in_again"
	ContactsAdminRequired = "admin_required"
	ContactsUnavailable   = "unavailable"

	// oauthRenewMargin renews an access token shortly before it expires.
	oauthRenewMargin = provideroauth.DefaultRenewMargin

	// maxPushesPerRun bounds one sync job so polling still runs.
	maxPushesPerRun = 500
	pushBaseBackoff = 30 * time.Second
	pushMaxBackoff  = time.Hour

	// maxOverrides bounds how often local_wins resends one change before the
	// collision is kept for review.
	maxOverrides = 3
)

// ErrPushMoved means a queued change now belongs at another member URL: the
// Contact or Contact Group it creates already reached the provider, and a sync
// attached it there. Recording moves the change, which then goes out as an edit.
var ErrPushMoved = errors.New("The Contact already reached Google.")

// AuthorizeMutationFunc verifies that p is still authorized to mutate state
// inside the active SQLite transaction (and optionally requires Admin / Step-up).
type AuthorizeMutationFunc func(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error

// GoogleBridge is the temporary seam connecting Google Calendar/Contacts sync,
// push, and webhook handlers (still in internal/httpapi until #501) into
// syncconn.Service. Ticket #501 moves Google into internal/syncconn directly
// and deletes this bridge.
type GoogleBridge interface {
	WebhookAddress(cfg *config.Config) (address, reason string)
	WebhookStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, connectionID string, webhooksOn bool, collections []sqlcgen.DavCollection, now string) (state, detail string, err error)
	StopChannelsOnDisconnectTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, connectionID string) error
	AccountChangedOnReauth(ctx context.Context, policy outbound.Policy, app provideroauth.Application, grant provideroauth.Grant, accessToken string) string
	FetchAndSyncChannels(ctx context.Context, session *Session, settings sqlcgen.SyncProviderSetting, row sqlcgen.GetDAVConnectionRow, snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (FetchResult, error)
	SendPush(ctx context.Context, session *Session, collection sqlcgen.DavCollection, push sqlcgen.DavPush) PushResult
}

// ConnectionResource is the domain view of one Sync Connection (iCalendar feed
// or provider account) returned by ListConnections.
type ConnectionResource struct {
	ID               string
	Kind             string
	CalendarID       string
	Name             string
	Origin           string
	Provider         string
	AuthKind         string
	AccountLabel     string
	State            string
	Detail           string
	LastSuccessAt    string
	JobID            string
	JobStatus        string
	Refreshable      bool
	Collections      []CollectionResource
	ReadOnly         bool
	NeedsWriteAccess bool
	PendingChanges   int64
	FailedChanges    int64
	Conflicts        int64
	Webhooks         string
	WebhooksDetail   string
	ContactsAccess   string
	ConflictPolicy   string
}

// CollectionResource is one remote collection of a provider Sync Connection.
type CollectionResource struct {
	ID             string
	Pillar         string
	Name           string
	Color          string
	RemoteWritable bool
	ReadOnly       bool
	Writable       bool
	Available      bool
	Followed       bool
	DAVExposed     bool
	CalendarID     string
	AddressBookID  string
	State          string
	Detail         string
}

// AccountInput specifies credentials or an OAuth grant for discovering or
// connecting a provider account.
type AccountInput struct {
	Provider     string
	ServerURL    string
	Username     string
	Password     string
	OAuthGrantID string
}

// DiscoveredCalendar is a remote Calendar found by discovery.
type DiscoveredCalendar struct {
	Href     string
	Name     string
	Color    string
	Writable bool
}

// DiscoveredAddressBook is a remote Address Book found by discovery.
type DiscoveredAddressBook struct {
	Href string
	Name string
}

// DiscoverResult holds Calendars and Address Books returned by CalDAV/CardDAV
// discovery.
type DiscoverResult struct {
	Calendars    []DiscoveredCalendar
	AddressBooks []DiscoveredAddressBook
}

// PreparedAccount is a validated provider account request with usable credentials.
type PreparedAccount struct {
	Provider   string
	Server     *url.URL
	AuthKind   string
	Label      string
	Credential Credential
	App        *provideroauth.Application
	GrantID    string
}

// Scope returns the provider URL scope for the prepared account.
func (a PreparedAccount) Scope() providersync.Scope {
	return providersync.ScopeFor(a.Provider, a.Server)
}

// DisconnectCounts summarizes the local copies affected by disconnecting a
// connection or unfollowing a collection.
type DisconnectCounts struct {
	Events   int64
	Contacts int64
}

// ProviderSettings holds the Instance-level sync provider settings.
type ProviderSettings struct {
	FeedPollMinutes         int64
	ActivePollMinutes       int64
	IdlePollMinutes         int64
	PrivateOrigins          []string
	GoogleWebhooks          bool
	GoogleWebhooksAvailable bool
	GoogleWebhooksReason    string
	GoogleWebhookURL        string
}

// ProviderSettingsInput carries Admin updates to Instance sync settings.
type ProviderSettingsInput struct {
	FeedPollMinutes   int64
	ActivePollMinutes *int64
	IdlePollMinutes   *int64
	PrivateOrigins    []string
	GoogleWebhooks    *bool
}

// ProviderSettingsResult pairs ProviderSettings with its ETag.
type ProviderSettingsResult struct {
	Settings ProviderSettings
	ETag     string
}

// ConflictChange is one field that differs between the provider's copy and the
// local edit of a Sync Conflict.
type ConflictChange struct {
	Field  string
	Label  string
	Remote string
	Local  string
}

// ConflictResource is a summary of one open Sync Conflict.
type ConflictResource struct {
	ID           string
	ConnectionID string
	CollectionID string
	Kind         string
	ItemID       string
	EventID      string
	Summary      string
	Reason       string
	Detail       string
	LocalOp      string
	CreatedAt    string
	ETag         string
}

// ConflictDocument is the full detail of one open Sync Conflict.
type ConflictDocument struct {
	ConflictResource
	CalendarID      string
	AddressBookID   string
	Writable        bool
	LocalICalendar  string
	RemoteICalendar string
	Changes         []ConflictChange
}

// FetchedCollection is the network result for one followed collection.
type FetchedCollection struct {
	Collection sqlcgen.DavCollection
	Err        error
	Full       bool // Members lists the whole collection
	Members    []providersync.Member
	Removed    []string // incremental removals
	Objects    []providersync.Object
	Token      string
	CTag       string
	Unchanged  bool
	// AfterApplyTx runs inside the apply transaction once collection changes
	// succeed (used by Google sync to persist google_calendar_items /
	// google_contacts alongside the cursor).
	AfterApplyTx func(ctx context.Context, q *sqlcgen.Queries) error
}

// FetchResult is the network result for one provider account sync run.
type FetchResult struct {
	Discovered []providersync.Collection
	Home       string
	// Listed reports which pillars the provider listed in this fetch. A pillar
	// that could not be listed keeps its collections as they are.
	Listed      map[providersync.Pillar]bool
	BookHome    string
	Collections []FetchedCollection
	Label       string // account name the provider reported
	// ContactsScopeMissing is set once a Google fetch learned whether the
	// sign-in lets Outpost read contacts.
	ContactsScopeMissing *bool
}

// PushResult is the provider's answer to one upload or removal.
type PushResult struct {
	ETag   string
	Remote *providersync.Object // the provider copy, when Outpost had to read it
	Err    error
	// Progress reports whether any request of a multi-request change already
	// landed (Google Calendar / Contact Groups).
	Progress bool
	// Href is the provider member URL Google assigned to a new/renamed Contact
	// or Contact Group.
	Href string
	// MirrorCard requests mirroring Remote into the local Contact/Group after
	// recording a successful upload.
	MirrorCard bool
	// AfterApplyTx persists provider-specific state (such as Google event
	// pieces or Google contact copies) inside the recordPush transaction.
	AfterApplyTx func(ctx context.Context, q *sqlcgen.Queries) error
}
