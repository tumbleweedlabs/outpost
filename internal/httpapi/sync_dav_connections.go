package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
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

func toDomainCalendars(in []DiscoveredCalendar) []syncconn.DiscoveredCalendar {
	out := make([]syncconn.DiscoveredCalendar, len(in))
	for i, c := range in {
		out[i] = syncconn.DiscoveredCalendar{Href: c.Href, Name: c.Name, Color: c.Color, Writable: c.Writable}
	}
	return out
}

func toDomainAddressBooks(in []DiscoveredAddressBook) []syncconn.DiscoveredAddressBook {
	out := make([]syncconn.DiscoveredAddressBook, len(in))
	for i, b := range in {
		out[i] = syncconn.DiscoveredAddressBook{Href: b.Href, Name: b.Name}
	}
	return out
}

func registerDAVConnections(api huma.API, deps Dependencies) {
	discover := syncOperation("discoverCalDAVCalendars", http.MethodPost, syncConnectionsPath+"/caldav/discover", "Test a CalDAV or CardDAV account and list its Calendars and Address Books")
	discover.Errors = append(discover.Errors, http.StatusTooManyRequests)
	huma.Register(api, discover, func(ctx context.Context, in *struct{ Body davAccountInput }) (*davDiscoverOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		found, err := svc.DiscoverCalDAV(ctx, p, syncconn.AccountInput{
			Provider:     in.Body.Provider,
			ServerURL:    in.Body.ServerURL,
			Username:     in.Body.Username,
			Password:     in.Body.Password,
			OAuthGrantID: in.Body.OAuthGrantID,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &davDiscoverOutput{CacheControl: privateCalendar}
		out.Body.Calendars = make([]DiscoveredCalendar, 0, len(found.Calendars))
		for _, c := range found.Calendars {
			out.Body.Calendars = append(out.Body.Calendars, DiscoveredCalendar{Href: c.Href, Name: c.Name, Color: c.Color, Writable: c.Writable})
		}
		out.Body.AddressBooks = make([]DiscoveredAddressBook, 0, len(found.AddressBooks))
		for _, c := range found.AddressBooks {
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
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		body := in.Body
		account, err := svc.ReadAccountTx(ctx, q, p.WorkspaceID, p.UserID, syncconn.AccountInput{
			Provider: body.Provider, ServerURL: body.ServerURL, Username: body.Username, Password: body.Password, OAuthGrantID: body.OAuthGrantID,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		jobID, err := svc.ConnectAccountTx(ctx, q, p, syncconn.KindDAV, account, toDomainCalendars(body.Calendars), toDomainAddressBooks(body.AddressBooks))
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return acceptedSyncJob(jobID), nil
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
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		jobID, err := svc.ReauthorizePassword(ctx, p, in.ID, in.Body.Username, in.Body.Password)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return acceptedSyncJob(jobID), nil
	})

	registerDAVCollections(api, deps)
	registerDAVConflicts(api, deps)
	registerDAVExposure(api, deps)
}

func registerDAVCollections(api huma.API, deps Dependencies) {
	follow := syncOperation("followSyncCollection", http.MethodPost, syncCollectionsPath+"/{id}/follow", "Mirror an available remote collection")
	follow.DefaultStatus = http.StatusAccepted
	huma.Register(api, follow, func(ctx context.Context, in *CalendarPath) (*syncJobOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		jobID, err := svc.FollowCollection(ctx, p, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return acceptedSyncJob(jobID), nil
	})

	unfollowPath := syncCollectionsPath + "/{id}/unfollow"
	huma.Register(api, syncOperation("previewSyncCollectionUnfollow", http.MethodGet, unfollowPath, "Count the local copies affected by unfollowing a collection"), func(ctx context.Context, in *CalendarPath) (*disconnectPreviewOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		counts, err := svc.PreviewCollectionUnfollow(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &disconnectPreviewOutput{
			CacheControl: privateCalendar,
			Body:         disconnectCounts{Events: counts.Events, Contacts: counts.Contacts},
		}, nil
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
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		err = svc.UnfollowCollection(ctx, p, in.ID, in.Body.ExpectedEvents, in.Body.ExpectedContacts, in.Body.KeepCopies)
		return nil, calendarError(ctx, deps, err)
	})

	allow := syncOperation("allowSyncCollectionEmpty", http.MethodPost, syncCollectionsPath+"/{id}/allow-empty", "Confirm that a collection is really empty and remove its local copies")
	allow.DefaultStatus = http.StatusAccepted
	huma.Register(api, allow, func(ctx context.Context, in *CalendarPath) (*syncJobOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		jobID, err := svc.AllowCollectionEmpty(ctx, p, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return acceptedSyncJob(jobID), nil
	})
}
