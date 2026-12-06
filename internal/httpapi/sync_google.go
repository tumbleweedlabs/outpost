package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

type googleAccountInput struct {
	OAuthGrantID string `json:"oauth_grant_id" minLength:"1" maxLength:"64" doc:"Completed Google sign-in from the shared OAuth flow."`
}

// registerGoogleConnections adds the Google Calendar account endpoints. A
// Google account is a provider account like CalDAV: it shares the OAuth
// applications, credential storage, followed collections and sync job.
func registerGoogleConnections(api huma.API, deps Dependencies) {
	discover := syncOperation("discoverGoogleCalendars", http.MethodPost, syncConnectionsPath+"/google/discover", "List the Calendars of a signed-in Google account")
	discover.Errors = append(discover.Errors, http.StatusTooManyRequests)
	huma.Register(api, discover, func(ctx context.Context, in *struct{ Body googleAccountInput }) (*davDiscoverOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		found, err := svc.DiscoverGoogle(ctx, p, in.Body.OAuthGrantID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &davDiscoverOutput{CacheControl: privateCalendar}
		out.Body.ContactsAccess = found.ContactsAccess
		out.Body.ContactsDetail = found.ContactsDetail
		out.Body.AddressBooks = make([]DiscoveredAddressBook, 0, len(found.AddressBooks))
		for _, book := range found.AddressBooks {
			out.Body.AddressBooks = append(out.Body.AddressBooks, DiscoveredAddressBook{Href: book.Href, Name: book.Name})
		}
		out.Body.Calendars = make([]DiscoveredCalendar, 0, len(found.Calendars))
		for _, c := range found.Calendars {
			out.Body.Calendars = append(out.Body.Calendars, DiscoveredCalendar{
				Href: c.Href, Name: c.Name, Color: c.Color, Writable: c.Writable,
			})
		}
		return out, nil
	})

	create := syncOperation("createGoogleConnection", http.MethodPost, syncConnectionsPath+"/google", "Connect a Google account and follow Calendars and Contacts")
	create.DefaultStatus = http.StatusAccepted
	create.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, false, false, creationOptions{protectRequestHash: true})}
	huma.Register(api, create, func(ctx context.Context, in *struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false"`
		Body           struct {
			OAuthGrantID string                  `json:"oauth_grant_id" minLength:"1" maxLength:"64" doc:"Completed Google sign-in from the shared OAuth flow."`
			Calendars    []DiscoveredCalendar    `json:"calendars" maxItems:"200" doc:"Calendars from discovery to follow. Others stay available in Settings."`
			AddressBooks []DiscoveredAddressBook `json:"address_books,omitempty" maxItems:"1" doc:"The Google Contacts Address Book from discovery, to follow it."`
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
		jobID, err := svc.ConnectGoogleTx(ctx, q, p, in.Body.OAuthGrantID, toDomainCalendars(in.Body.Calendars), toDomainAddressBooks(in.Body.AddressBooks))
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return acceptedSyncJob(jobID), nil
	})
}
