package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const syncCollectionsPath = "/api/v1/sync/collections"

// SyncCollectionResource is one remote collection of a DAV Sync Connection.
type SyncCollectionResource struct {
	ID             string `json:"id"`
	Pillar         string `json:"pillar" enum:"calendar,contacts" doc:"Whether the collection holds events or contacts."`
	Name           string `json:"name" doc:"Name reported by the provider."`
	Color          string `json:"color,omitempty" doc:"Color reported by the provider as #rrggbb."`
	RemoteWritable bool   `json:"remote_writable" doc:"Whether the provider lets this account change the collection."`
	ReadOnly       bool   `json:"read_only" doc:"True when the User stopped Outpost from changing this Calendar or Address Book."`
	Writable       bool   `json:"writable" doc:"Whether local edits upload to the provider: the provider allows writes and neither the account nor this collection is read-only."`
	Available      bool   `json:"available" doc:"False when the provider no longer lists the collection. A followed collection keeps its cached events or contacts until removed."`
	Followed       bool   `json:"followed"`
	DAVExposed     bool   `json:"dav_exposed" doc:"Whether native CalDAV and CardDAV clients see this followed collection through Outpost. Off until the User turns it on."`
	CalendarID     string `json:"calendar_id,omitempty"`
	AddressBookID  string `json:"address_book_id,omitempty"`
	State          string `json:"state,omitempty" enum:"error,empty_guard"`
	Detail         string `json:"detail,omitempty"`
}

type davAccountInput struct {
	Provider     string `json:"provider" enum:"icloud,fastmail,generic"`
	ServerURL    string `json:"server_url,omitempty" maxLength:"4096" doc:"Discovery URL. Required for generic CalDAV servers."`
	Username     string `json:"username,omitempty" maxLength:"320"`
	Password     string `json:"password,omitempty" maxLength:"1024" writeOnly:"true" doc:"App-specific password."`
	OAuthGrantID string `json:"oauth_grant_id,omitempty" maxLength:"64" doc:"Completed OAuth authorization to use instead of a password."`
}

type DiscoveredCalendar struct {
	Href     string `json:"href" maxLength:"4096"`
	Name     string `json:"name" maxLength:"128"`
	Color    string `json:"color,omitempty" maxLength:"7"`
	Writable bool   `json:"writable,omitempty"`
}

// DiscoveredAddressBook is a remote address book found by a connection test.
// Outpost mirrors it read-only whatever the provider allows.
type DiscoveredAddressBook struct {
	Href string `json:"href" maxLength:"4096"`
	Name string `json:"name" maxLength:"128"`
}

type davDiscoverOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Calendars    []DiscoveredCalendar    `json:"calendars"`
		AddressBooks []DiscoveredAddressBook `json:"address_books"`
		// Google only: whether the sign-in lets Outpost read contacts.
		ContactsAccess string `json:"contacts_access,omitempty" enum:"available,sign_in_again,admin_required,unavailable" doc:"Google accounts only. sign_in_again: the account did not allow Outpost to see its contacts. admin_required: the Google sign-in option does not ask for contacts, so an Admin must add the Contacts scope first. unavailable: Google Contacts could not be reached; contacts_detail says why."`
		ContactsDetail string `json:"contacts_detail,omitempty" doc:"Google accounts only: why Google Contacts could not be reached."`
	}
}

// davAccount is a validated account request with usable credentials.
type davAccount struct {
	provider   string
	server     *url.URL
	authKind   string
	label      string
	credential davCredential
	app        *provideroauth.Application
	grantID    string
}

func (a davAccount) scope() providersync.Scope { return providersync.ScopeFor(a.provider, a.server) }

// readDAVAccount validates an account request. Password accounts need no
// database state; OAuth accounts read their completed grant.
func readDAVAccount(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, userID string, in davAccountInput) (davAccount, error) {
	account := davAccount{provider: in.Provider, authKind: authBasic}
	if in.OAuthGrantID == "" && in.Provider == providersync.ProviderGoogle {
		return account, NewProblem(422, "invalid_oauth_grant", "Sign in with Google to connect a Google account.")
	}
	if in.OAuthGrantID == "" {
		server, err := davServer(in.Provider, in.ServerURL)
		if err != nil {
			return account, err
		}
		username := strings.TrimSpace(in.Username)
		if username == "" || in.Password == "" {
			return account, NewProblem(422, "invalid_credentials", "Enter the account username and app password.")
		}
		account.server, account.label = server, username
		account.credential = davCredential{Username: username, Password: in.Password}
		return account, nil
	}
	oauthSvc, err := availableProviderOAuth(deps)
	if err != nil {
		return account, err
	}
	claimed, err := oauthSvc.ClaimGrant(ctx, q, provideroauth.ClaimRequest{
		Purpose:     provideroauth.PurposeSync,
		WorkspaceID: workspace,
		UserID:      userID,
		GrantID:     in.OAuthGrantID,
		Provider:    in.Provider,
	})
	if err != nil {
		switch {
		case errors.Is(err, provideroauth.ErrGrantExpired):
			return account, NewProblem(422, "invalid_oauth_grant", "The provider sign-in expired. Sign in again.")
		case errors.Is(err, provideroauth.ErrProviderMismatch):
			return account, NewProblem(422, "invalid_oauth_grant", "The provider sign-in belongs to another provider.")
		case errors.Is(err, provideroauth.ErrGrantUnreadable):
			return account, NewProblem(422, "invalid_oauth_grant", "The provider sign-in could not be read. Sign in again.")
		default:
			return account, err
		}
	}
	app := claimed.Application
	server, err := oauthServer(app)
	if err != nil {
		return account, err
	}
	account.server, account.authKind, account.label, account.credential = server, authOAuth, app.Name, davCredentialFromToken(claimed.Token)
	account.app, account.grantID = &app, claimed.Grant.ID
	return account, nil
}

func registerDAVConnections(api huma.API, deps Dependencies) {
	discover := syncOperation("discoverCalDAVCalendars", http.MethodPost, syncConnectionsPath+"/caldav/discover", "Test a CalDAV or CardDAV account and list its Calendars and Address Books")
	discover.Errors = append(discover.Errors, http.StatusTooManyRequests)
	huma.Register(api, discover, func(ctx context.Context, in *struct{ Body davAccountInput }) (*davDiscoverOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		var account davAccount
		var settings sqlcgen.SyncProviderSetting
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := accounts.AuthorizeMutation(ctx, q, p, false, false); err != nil {
				return err
			}
			account, err = readDAVAccount(ctx, deps, q, p.WorkspaceID, p.UserID, in.Body)
			if err != nil {
				return err
			}
			settings, err = q.GetSyncProviderSettings(ctx)
			return err
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		policy, err := providerPolicy(settings, deps.ProviderNetwork)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if _, busy := feedTestsInFlight.LoadOrStore(p.UserID, struct{}{}); busy {
			return nil, NewProblem(429, "feed_test_busy", "Another connection test is still running. Try again when it finishes.")
		}
		defer feedTestsInFlight.Delete(p.UserID)
		client := providersync.NewDAVClient(policy, account.scope(), davAuthorizer(account.authKind, account.credential))
		found, err := client.Discover(ctx, account.server)
		books, bookErr := client.DiscoverAddressBooks(ctx, providersync.ContactsStart(account.provider, account.server))
		// An account, or an app password, may reach only one pillar. The
		// test fails only when neither pillar can be listed.
		if err != nil && bookErr != nil {
			return nil, NewProblem(422, "caldav_discovery_failed", err.Error())
		}
		out := &davDiscoverOutput{CacheControl: privateCalendar}
		out.Body.Calendars = make([]DiscoveredCalendar, 0, len(found.Calendars))
		for _, c := range found.Calendars {
			out.Body.Calendars = append(out.Body.Calendars, DiscoveredCalendar{Href: c.Href, Name: c.Name, Color: c.Color, Writable: c.Writable})
		}
		out.Body.AddressBooks = make([]DiscoveredAddressBook, 0, len(books.Calendars))
		for _, c := range books.Calendars {
			out.Body.AddressBooks = append(out.Body.AddressBooks, DiscoveredAddressBook{Href: c.Href, Name: c.Name})
		}
		return out, nil
	})

	create := syncOperation("createCalDAVConnection", http.MethodPost, syncConnectionsPath+"/caldav", "Connect a CalDAV or CardDAV account and follow Calendars and Address Books")
	create.DefaultStatus = http.StatusAccepted
	create.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, false, false, creationOptions{protectRequestHash: true})}
	huma.Register(api, create, func(ctx context.Context, in *struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false"`
		Body           struct {
			Provider     string                  `json:"provider" enum:"icloud,fastmail,generic"`
			ServerURL    string                  `json:"server_url,omitempty" maxLength:"4096"`
			Username     string                  `json:"username,omitempty" maxLength:"320"`
			Password     string                  `json:"password,omitempty" maxLength:"1024" writeOnly:"true"`
			OAuthGrantID string                  `json:"oauth_grant_id,omitempty" maxLength:"64"`
			Calendars    []DiscoveredCalendar    `json:"calendars,omitempty" maxItems:"200" doc:"Calendars from discovery to follow. Others stay available in Settings."`
			AddressBooks []DiscoveredAddressBook `json:"address_books,omitempty" maxItems:"200" doc:"Address Books from discovery to follow as read-only copies. Others stay available in Settings."`
		}
	}) (*syncJobOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		body := in.Body
		account, err := readDAVAccount(ctx, deps, q, p.WorkspaceID, p.UserID, davAccountInput{
			Provider: body.Provider, ServerURL: body.ServerURL, Username: body.Username, Password: body.Password, OAuthGrantID: body.OAuthGrantID,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return connectProviderAccount(ctx, deps, q, p, davKind, account, in.Body.Calendars, in.Body.AddressBooks)
	})

	reauthorize := syncOperation("reauthorizeSyncConnection", http.MethodPost, syncConnectionsPath+"/{id}/reauthorize", "Replace the saved app password and resume sync")
	reauthorize.DefaultStatus = http.StatusAccepted
	huma.Register(api, reauthorize, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			Username string `json:"username" minLength:"1" maxLength:"320"`
			Password string `json:"password" minLength:"1" maxLength:"1024" writeOnly:"true"`
		}
	}) (*syncJobOutput, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*syncJobOutput, error) {
			row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if row.AuthKind != authBasic {
				return nil, NewProblem(409, "reauthorize_with_oauth", "This connection signs in with the provider. Sign in again instead.")
			}
			username := strings.TrimSpace(in.Body.Username)
			if username == "" {
				return nil, NewProblem(422, "invalid_credentials", "Enter the account username and app password.")
			}
			cipher, err := sealDAVCredential(ctx, deps, row.UserID, row.ID, davCredentialPurpose, davCredential{Username: username, Password: in.Body.Password})
			if err != nil {
				return nil, err
			}
			return reauthorizedDAV(ctx, deps, q, row, cipher, sql.NullString{}, username, false)
		})
	})

	registerDAVCollections(api, deps)
	registerDAVConflicts(api, deps)
	registerDAVExposure(api, deps)
}

// connectProviderAccount stores a new provider account, follows the chosen
// Calendars and Address Books and queues the first sync.
func connectProviderAccount(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, p *authctx.Principal, kind string,
	account davAccount, calendars []DiscoveredCalendar, addressBooks []DiscoveredAddressBook) (*syncJobOutput, error) {
	scope := account.scope()
	for _, selected := range calendars {
		href, err := url.Parse(selected.Href)
		if err != nil || !href.IsAbs() || !scope.Allows(href) || strings.TrimSpace(selected.Name) == "" {
			return nil, NewProblem(422, "invalid_calendar_selection", "Choose Calendars from the connection test.")
		}
	}
	for _, selected := range addressBooks {
		href, err := url.Parse(selected.Href)
		if err != nil || !href.IsAbs() || !scope.Allows(href) || strings.TrimSpace(selected.Name) == "" {
			return nil, NewProblem(422, "invalid_address_book_selection", "Choose Address Books from the connection test.")
		}
	}
	connectionID, err := id.New(id.PrefixSyncConnection)
	if err != nil {
		return nil, calendarError(ctx, deps, err)
	}
	cipher, err := sealDAVCredential(ctx, deps, p.UserID, connectionID, davCredentialPurpose, account.credential)
	if err != nil {
		return nil, calendarError(ctx, deps, err)
	}
	if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{ID: connectionID, WorkspaceID: p.WorkspaceID, Kind: kind}); err != nil {
		return nil, calendarError(ctx, deps, err)
	}
	var appID sql.NullString
	if account.app != nil {
		appID = sql.NullString{String: account.app.ID, Valid: true}
	}
	err = q.CreateDAVConnection(ctx, sqlcgen.CreateDAVConnectionParams{
		ConnectionID: connectionID, Provider: account.provider, AccountLabel: account.label,
		ServerUrl: account.server.String(), Origin: outbound.Origin(account.server), AuthKind: account.authKind,
		OauthApplicationID: appID, CredentialCipher: cipher, GrantReadOnly: googleGrantReadOnly(kind, account.credential),
	})
	if err != nil {
		return nil, calendarError(ctx, deps, err)
	}
	if kind == googleKind && (account.app == nil || !googleAppAsksForContacts(account.app.Scopes)) {
		// The sign-in never asked for Contacts. The first sync confirms the
		// grant once it does.
		err := q.SetDAVContactsScopeMissing(ctx, sqlcgen.SetDAVContactsScopeMissingParams{ContactsScopeMissing: true, ConnectionID: connectionID})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
	}
	if account.grantID != "" {
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		if _, err := oauthSvc.ConsumeGrantTx(ctx, q, provideroauth.PurposeSync, p.WorkspaceID, account.grantID); err != nil {
			if errors.Is(err, provideroauth.ErrGrantExpired) {
				return nil, NewProblem(422, "invalid_oauth_grant", "The provider sign-in expired. Sign in again.")
			}
			return nil, calendarError(ctx, deps, err)
		}
	}
	for _, selected := range calendars {
		collection, err := upsertDAVCollection(ctx, q, p.WorkspaceID, connectionID, providersync.Collection{
			// Writability waits for the first server-side discovery.
			Href: selected.Href, Name: strings.TrimSpace(selected.Name), Color: providersync.NormalizeColor(selected.Color),
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if davFollowed(collection) {
			continue // Listed twice.
		}
		if err := followDAVCollection(ctx, deps, q, collection); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
	}
	for _, selected := range addressBooks {
		collection, err := upsertDAVCollection(ctx, q, p.WorkspaceID, connectionID, providersync.Collection{
			Pillar: providersync.PillarContacts, Href: selected.Href, Name: strings.TrimSpace(selected.Name),
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if davFollowed(collection) || !davContacts(collection) {
			continue // Listed twice.
		}
		if err := followDAVAddressBook(ctx, deps, q, collection); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
	}
	job, err := enqueueDAV(ctx, q, deps.Jobs(), p.WorkspaceID, connectionID)
	if err != nil {
		return nil, calendarError(ctx, deps, err)
	}
	err = recordCalendarChange(ctx, deps, q, p.WorkspaceID, "sync_connection", connectionID, "", "", wsync.OpUpsert)
	return acceptedSyncJob(job.ID), calendarError(ctx, deps, err)
}

// reauthorizedDAV stores new credentials and starts a sync with them.
// grantReadOnly records that the provider only granted reading.
func reauthorizedDAV(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.GetDAVConnectionRow, cipher string, app sql.NullString,
	label string, grantReadOnly bool) (*syncJobOutput, error) {
	if err := q.UpdateDAVCredentials(ctx, sqlcgen.UpdateDAVCredentialsParams{
		ConnectionID: row.ID, WorkspaceID: row.WorkspaceID, CredentialCipher: cipher, OauthApplicationID: app, AccountLabel: label,
		GrantReadOnly: grantReadOnly,
	}); err != nil {
		return nil, err
	}
	if grantReadOnly != row.GrantReadOnly {
		// Signing in again with more or less access changes at once
		// whether the account's Calendars can be edited.
		collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: row.WorkspaceID, ConnectionID: row.ID})
		if err != nil {
			return nil, err
		}
		for _, collection := range collections {
			if err := applyDAVAccess(ctx, deps, q, collection, davAccountReadOnly(row.ReadOnly, grantReadOnly)); err != nil {
				return nil, err
			}
		}
	}
	if err := q.SetSyncConnectionState(ctx, sqlcgen.SetSyncConnectionStateParams{
		WorkspaceID: row.WorkspaceID, ID: row.ID, State: "pending", Detail: "",
	}); err != nil {
		return nil, err
	}
	job, err := enqueueDAV(ctx, q, deps.Jobs(), row.WorkspaceID, row.ID)
	if err != nil {
		return nil, err
	}
	if err := recordCalendarChange(ctx, deps, q, row.WorkspaceID, "sync_connection", row.ID, "", "", wsync.OpUpsert); err != nil {
		return nil, err
	}
	return acceptedSyncJob(job.ID), nil
}

func upsertDAVCollection(ctx context.Context, q *sqlcgen.Queries, workspace, connectionID string, c providersync.Collection) (sqlcgen.DavCollection, error) {
	pillar := c.Pillar
	if pillar == "" {
		pillar = providersync.PillarCalendar
	}
	collectionID, err := id.New(id.PrefixSyncCollection)
	if err != nil {
		return sqlcgen.DavCollection{}, err
	}
	return q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
		ID: collectionID, ConnectionID: connectionID, WorkspaceID: workspace, Pillar: string(pillar), Href: c.Href,
		RemoteName: c.Name, RemoteColor: c.Color, RemoteWritable: c.Writable,
	})
}

// followDAVCollection creates the local mirror of a collection. It is
// two-way when the provider grants write access and the User has not turned
// writing off.
func followDAVCollection(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection) error {
	connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
	if err != nil {
		return err
	}
	calendarID, err := id.New(id.PrefixCalendar)
	if err != nil {
		return err
	}
	created, err := calendar.CreateCalendarRowTx(ctx, q, collection.WorkspaceID, calendarID, collection.RemoteName, collection.RemoteColor)
	if err != nil {
		return err
	}
	color := created.Color
	cal, err := q.LinkDAVCalendar(ctx, sqlcgen.LinkDAVCalendarParams{
		WorkspaceID: collection.WorkspaceID, ID: calendarID, Color: color, ReadOnly: davReadOnly(collection, connectionReadOnly),
		ConnectionID: sql.NullString{String: collection.ConnectionID, Valid: true},
	})
	if err != nil {
		return err
	}
	if _, err := q.FollowDAVCollection(ctx, sqlcgen.FollowDAVCollectionParams{
		WorkspaceID: collection.WorkspaceID, ID: collection.ID, CalendarID: sql.NullString{String: calendarID, Valid: true},
	}); err != nil {
		return err
	}
	return recordCalendarChange(ctx, deps, q, collection.WorkspaceID, "calendar", cal.ID, "", calendarETag(cal.ID, cal.Version), wsync.OpUpsert)
}

func collectionJSON(row sqlcgen.DavCollection, connectionReadOnly bool) SyncCollectionResource {
	return SyncCollectionResource{
		ID: row.ID, Pillar: row.Pillar, Name: row.RemoteName, Color: row.RemoteColor, RemoteWritable: row.RemoteWritable,
		ReadOnly: row.ReadOnly, Writable: !davReadOnly(row, connectionReadOnly),
		Available: row.Available, Followed: davFollowed(row), CalendarID: row.CalendarID.String,
		AddressBookID: row.AddressBookID.String, State: row.State, Detail: row.Detail,
	}
}

// davCollectionNoun names a collection in messages for the User.
func davCollectionNoun(row sqlcgen.DavCollection) string {
	if davContacts(row) {
		return "Address Book"
	}
	return "Calendar"
}

func registerDAVCollections(api huma.API, deps Dependencies) {
	follow := syncOperation("followSyncCollection", http.MethodPost, syncCollectionsPath+"/{id}/follow", "Mirror an available remote collection")
	follow.DefaultStatus = http.StatusAccepted
	huma.Register(api, follow, func(ctx context.Context, in *CalendarPath) (*syncJobOutput, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*syncJobOutput, error) {
			collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if !collection.Available {
				return nil, NewProblem(409, "collection_unavailable", "The provider no longer lists this "+davCollectionNoun(collection)+".")
			}
			switch {
			case davFollowed(collection):
			case davContacts(collection):
				if err := requireGoogleContactsAccess(ctx, deps, q, workspace, collection.ConnectionID); err != nil {
					return nil, err
				}
				if err := followDAVAddressBook(ctx, deps, q, collection); err != nil {
					return nil, err
				}
			default:
				if err := followDAVCollection(ctx, deps, q, collection); err != nil {
					return nil, err
				}
			}
			job, err := enqueueDAV(ctx, q, deps.Jobs(), workspace, collection.ConnectionID)
			if err != nil {
				return nil, err
			}
			if err := recordCalendarChange(ctx, deps, q, workspace, "sync_connection", collection.ConnectionID, "", "", wsync.OpUpsert); err != nil {
				return nil, err
			}
			return acceptedSyncJob(job.ID), nil
		})
	})

	unfollowPath := syncCollectionsPath + "/{id}/unfollow"
	huma.Register(api, syncOperation("previewSyncCollectionUnfollow", http.MethodGet, unfollowPath, "Count the local copies affected by unfollowing a collection"), func(ctx context.Context, in *CalendarPath) (*disconnectPreviewOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		out := &disconnectPreviewOutput{CacheControl: privateCalendar}
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
			if err != nil {
				return err
			}
			if collection.CalendarID.Valid {
				out.Body.Events, err = q.CountSubscriptionEvents(ctx, sqlcgen.CountSubscriptionEventsParams{WorkspaceID: p.WorkspaceID, CalendarID: collection.CalendarID.String})
			}
			if err == nil && collection.AddressBookID.Valid {
				out.Body.Contacts, err = q.CountAddressBookContacts(ctx, sqlcgen.CountAddressBookContactsParams{WorkspaceID: p.WorkspaceID, AddressBookID: collection.AddressBookID.String})
			}
			return err
		})
		return out, calendarError(ctx, deps, err)
	})
	unfollow := syncOperation("unfollowSyncCollection", http.MethodPost, unfollowPath, "Stop mirroring a collection and remove or keep its local copy")
	unfollow.DefaultStatus = http.StatusNoContent
	huma.Register(api, unfollow, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			ExpectedEvents   int64 `json:"expected_events" minimum:"0"`
			ExpectedContacts int64 `json:"expected_contacts,omitempty" minimum:"0" doc:"Contacts the preview counted. Required when unfollowing an Address Book."`
			KeepCopies       bool  `json:"keep_copies,omitempty"`
		}
	}) (*struct{}, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if collection.CalendarID.Valid {
				count, err := q.CountSubscriptionEvents(ctx, sqlcgen.CountSubscriptionEventsParams{WorkspaceID: workspace, CalendarID: collection.CalendarID.String})
				if err != nil {
					return nil, err
				}
				if count != in.Body.ExpectedEvents {
					return nil, NewProblem(409, "disconnect_count_changed", "The number of events changed. Review the updated count.")
				}
				// Unsent changes and saved conflicts belong to the mirror.
				if err := q.DeleteCollectionPushes(ctx, collection.ID); err != nil {
					return nil, err
				}
				if err := q.DeleteCollectionConflicts(ctx, collection.ID); err != nil {
					return nil, err
				}
				if err := q.DeleteDAVObjects(ctx, collection.ID); err != nil {
					return nil, err
				}
				if err := q.DeleteGoogleItems(ctx, collection.ID); err != nil {
					return nil, err
				}
				if err := disconnectSubscriptionCalendar(ctx, deps, q, workspace, collection.CalendarID.String, in.Body.KeepCopies); err != nil {
					return nil, err
				}
			}
			if collection.AddressBookID.Valid {
				count, err := q.CountAddressBookContacts(ctx, sqlcgen.CountAddressBookContactsParams{WorkspaceID: workspace, AddressBookID: collection.AddressBookID.String})
				if err != nil {
					return nil, err
				}
				if count != in.Body.ExpectedContacts {
					return nil, NewProblem(409, "disconnect_count_changed", "The number of contacts changed. Review the updated count.")
				}
				if err := q.DeleteCollectionPushes(ctx, collection.ID); err != nil {
					return nil, err
				}
				if err := q.DeleteCollectionConflicts(ctx, collection.ID); err != nil {
					return nil, err
				}
				if err := q.DeleteDAVCards(ctx, collection.ID); err != nil {
					return nil, err
				}
				if err := q.DeleteGoogleContacts(ctx, collection.ID); err != nil {
					return nil, err
				}
				if err := disconnectSyncedAddressBook(ctx, deps, q, workspace, collection.AddressBookID.String, in.Body.KeepCopies); err != nil {
					return nil, err
				}
			}
			if collection.Available {
				err = q.UnfollowDAVCollection(ctx, sqlcgen.UnfollowDAVCollectionParams{WorkspaceID: workspace, ID: collection.ID})
			} else {
				err = q.DeleteDAVCollection(ctx, sqlcgen.DeleteDAVCollectionParams{WorkspaceID: workspace, ID: collection.ID})
			}
			if err != nil {
				return nil, err
			}
			return nil, recordCalendarChange(ctx, deps, q, workspace, "sync_connection", collection.ConnectionID, "", "", wsync.OpUpsert)
		})
	})

	allow := syncOperation("allowSyncCollectionEmpty", http.MethodPost, syncCollectionsPath+"/{id}/allow-empty", "Confirm that a collection is really empty and remove its local copies")
	allow.DefaultStatus = http.StatusAccepted
	huma.Register(api, allow, func(ctx context.Context, in *CalendarPath) (*syncJobOutput, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*syncJobOutput, error) {
			collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if collection.State != stateEmptyGuard {
				return nil, NewProblem(409, "not_guarded", "This "+davCollectionNoun(collection)+" is not waiting for an empty-collection review.")
			}
			if err := q.AllowDAVCollectionEmpty(ctx, sqlcgen.AllowDAVCollectionEmptyParams{WorkspaceID: workspace, ID: collection.ID}); err != nil {
				return nil, err
			}
			job, err := enqueueDAV(ctx, q, deps.Jobs(), workspace, collection.ConnectionID)
			if err != nil {
				return nil, err
			}
			return acceptedSyncJob(job.ID), nil
		})
	})
}

// listDAVConnectionResources returns a page of DAV connections with their collections.
// webhooks reports whether Google Calendar webhooks are on for the Instance.
func listDAVConnectionResources(ctx context.Context, q *sqlcgen.Queries, workspace, after string, limit int,
	webhooks bool, now string) ([]SyncConnectionResource, error) {
	rows, err := q.ListDAVConnections(ctx, sqlcgen.ListDAVConnectionsParams{WorkspaceID: workspace, AfterID: after, PageSize: int64(limit)})
	if err != nil {
		return nil, err
	}
	items := make([]SyncConnectionResource, 0, len(rows))
	for _, row := range rows {
		collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: workspace, ConnectionID: row.ID})
		if err != nil {
			return nil, err
		}
		resource := SyncConnectionResource{
			ID: row.ID, Kind: row.Kind, Name: davConnectionName(row.Provider, row.Origin, row.AccountLabel), Origin: row.Origin,
			Provider: row.Provider, AuthKind: row.AuthKind, AccountLabel: row.AccountLabel,
			State: row.State, Detail: row.Detail, LastSuccessAt: row.LastSuccessAt,
			JobID: row.JobID.String, JobStatus: row.JobStatus.String, Refreshable: row.Refreshable,
			Collections: make([]SyncCollectionResource, 0, len(collections)),
			ReadOnly:    davAccountReadOnly(row.ReadOnly, row.GrantReadOnly), NeedsWriteAccess: row.GrantReadOnly, PendingChanges: row.PendingChanges, FailedChanges: row.FailedChanges, Conflicts: row.Conflicts,
			ContactsAccess: googleConnectionContactsAccess(row.Kind, row.OauthScopes, row.ContactsScopeMissing),
			ConflictPolicy: row.ConflictPolicy,
		}
		exposed, err := q.ListDAVExposedCollectionIDs(ctx, sqlcgen.ListDAVExposedCollectionIDsParams{WorkspaceID: workspace, ConnectionID: row.ID})
		if err != nil {
			return nil, err
		}
		for _, collection := range collections {
			item := collectionJSON(collection, davAccountReadOnly(row.ReadOnly, row.GrantReadOnly))
			item.DAVExposed = slices.Contains(exposed, collection.ID)
			resource.Collections = append(resource.Collections, item)
		}
		if row.Kind == googleKind {
			resource.Webhooks, resource.WebhooksDetail, err = googleWebhookState(ctx, q, workspace, row.ID, webhooks, collections, now)
			if err != nil {
				return nil, err
			}
		}
		items = append(items, resource)
	}
	return items, nil
}

func davConnectionName(provider, origin, label string) string {
	name := strings.TrimPrefix(strings.TrimPrefix(origin, "https://"), "http://")
	if preset, ok := providersync.Presets[provider]; ok {
		name = preset.Name
	}
	if provider == providersync.ProviderGoogle {
		name = "Google"
	}
	return name + " · " + label
}

const stateEmptyGuard = "empty_guard"

func davNow(deps Dependencies) string { return deps.Clock.Now().UTC().Format(db.TimestampFormat) }

func davDue(deps Dependencies, minutes int64) string {
	return deps.Clock.Now().Add(-time.Duration(minutes) * time.Minute).UTC().Format(db.TimestampFormat)
}
