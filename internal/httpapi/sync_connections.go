package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

const syncConnectionsPath = "/api/v1/sync/connections"

type SyncConnectionResource struct {
	ID               string                   `json:"id"`
	Kind             string                   `json:"kind" enum:"ical_feed,caldav,google"`
	CalendarID       string                   `json:"calendar_id" doc:"The feed's Calendar. Empty for provider accounts, whose Calendars are listed in collections."`
	Name             string                   `json:"name"`
	Origin           string                   `json:"origin"`
	Provider         string                   `json:"provider,omitempty" enum:"icloud,fastmail,generic,google"`
	AuthKind         string                   `json:"auth_kind,omitempty" enum:"basic,oauth"`
	AccountLabel     string                   `json:"account_label,omitempty"`
	State            string                   `json:"state" enum:"pending,ready,error,empty_guard,reauthorization_required"`
	Detail           string                   `json:"detail,omitempty"`
	LastSuccessAt    string                   `json:"last_success_at,omitempty"`
	JobID            string                   `json:"job_id,omitempty"`
	JobStatus        string                   `json:"job_status,omitempty"`
	Refreshable      bool                     `json:"refreshable" doc:"Whether Sync now can run. False after Master Key recovery cleared the saved feed URL or credentials."`
	Collections      []SyncCollectionResource `json:"collections,omitempty" doc:"Remote Calendars of a provider account."`
	ReadOnly         bool                     `json:"read_only,omitempty" doc:"Provider accounts only. True when the User stopped Outpost from changing any of the account's Calendars and Address Books, or when the account only granted reading."`
	NeedsWriteAccess bool                     `json:"needs_write_access,omitempty" doc:"Google accounts only. True when the account was signed in with read-only access. Reauthorize it to edit its events."`
	PendingChanges   int64                    `json:"pending_changes,omitempty" doc:"Local changes saved but not yet accepted by the provider."`
	FailedChanges    int64                    `json:"failed_changes,omitempty" doc:"Pending changes whose last upload failed and will be retried."`
	Conflicts        int64                    `json:"conflicts,omitempty" doc:"Local changes the provider did not take. The provider copy is live; review them with listSyncConflicts."`
	Webhooks         string                   `json:"webhooks,omitempty" enum:"off,pending,active,failed" doc:"Google accounts only. Whether Google notifies Outpost of changes: off, pending until the next sync opens the channels, active, or failed (polling continues)."`
	WebhooksDetail   string                   `json:"webhooks_detail,omitempty" doc:"Why Google refused to notify Outpost, when webhooks failed."`
	ContactsAccess   string                   `json:"contacts_access,omitempty" enum:"available,sign_in_again,admin_required" doc:"Google accounts only. available: Outpost can read the account's contacts. sign_in_again: the account did not allow Outpost to see its contacts; sign in again with startSyncOAuth and connection_id to add them. admin_required: the Google sign-in option does not ask for contacts; an Admin must add the Contacts scope to it first."`
	ConflictPolicy   string                   `json:"conflict_policy,omitempty" enum:"review,remote_wins,local_wins" doc:"Provider accounts only. How a version collision is settled: review keeps the provider copy and saves the local edit as a Sync Conflict, remote_wins keeps the provider copy without saving the edit, and local_wins sends the edit again against the provider's new version. A change the provider refuses is always kept for review."`
}

type syncFeedURL struct {
	URL string `json:"url" minLength:"1" maxLength:"4096"`
}

type syncJobOutput struct {
	Location     string `header:"Location"`
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		JobID string `json:"job_id"`
	}
}

func acceptedSyncJob(jobID string) *syncJobOutput {
	out := &syncJobOutput{Location: "/api/v1/jobs/" + jobID, CacheControl: privateCalendar}
	out.Body.JobID = jobID
	return out
}

type disconnectCounts struct {
	Events   int64 `json:"events"`
	Contacts int64 `json:"contacts" doc:"Contacts in Address Books the connection mirrors."`
}

type disconnectPreviewOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         disconnectCounts
}

func syncOperation(operationID, method, path, summary string) huma.Operation {
	op := calendarOperation(operationID, method, path, summary)
	op.Tags = []string{"Sync & DAV"}
	return op
}

func syncConnService(ctx context.Context, deps Dependencies) (*syncconn.Service, *authctx.Principal, error) {
	p, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	if deps.SyncConn != nil {
		if svc := deps.SyncConn(); svc != nil {
			return svc, p, nil
		}
	}
	return nil, nil, NewProblem(503, "service_unavailable", "Calendar storage unavailable.")
}

func syncConnectionFromDomain(c syncconn.ConnectionResource) SyncConnectionResource {
	var collections []SyncCollectionResource
	if c.Collections != nil {
		collections = make([]SyncCollectionResource, 0, len(c.Collections))
		for _, col := range c.Collections {
			collections = append(collections, syncCollectionFromDomain(col))
		}
	}
	return SyncConnectionResource{
		ID:               c.ID,
		Kind:             c.Kind,
		CalendarID:       c.CalendarID,
		Name:             c.Name,
		Origin:           c.Origin,
		Provider:         c.Provider,
		AuthKind:         c.AuthKind,
		AccountLabel:     c.AccountLabel,
		State:            c.State,
		Detail:           c.Detail,
		LastSuccessAt:    c.LastSuccessAt,
		JobID:            c.JobID,
		JobStatus:        c.JobStatus,
		Refreshable:      c.Refreshable,
		Collections:      collections,
		ReadOnly:         c.ReadOnly,
		NeedsWriteAccess: c.NeedsWriteAccess,
		PendingChanges:   c.PendingChanges,
		FailedChanges:    c.FailedChanges,
		Conflicts:        c.Conflicts,
		Webhooks:         c.Webhooks,
		WebhooksDetail:   c.WebhooksDetail,
		ContactsAccess:   c.ContactsAccess,
		ConflictPolicy:   c.ConflictPolicy,
	}
}

func syncCollectionFromDomain(c syncconn.CollectionResource) SyncCollectionResource {
	return SyncCollectionResource{
		ID:             c.ID,
		Pillar:         c.Pillar,
		Name:           c.Name,
		Color:          c.Color,
		RemoteWritable: c.RemoteWritable,
		ReadOnly:       c.ReadOnly,
		Writable:       c.Writable,
		Available:      c.Available,
		Followed:       c.Followed,
		DAVExposed:     c.DAVExposed,
		CalendarID:     c.CalendarID,
		AddressBookID:  c.AddressBookID,
		State:          c.State,
		Detail:         c.Detail,
	}
}

func registerSyncConnections(api huma.API, deps Dependencies) {
	huma.Register(api, syncOperation("listSyncConnections", http.MethodGet, syncConnectionsPath, "List Sync Connections"), func(ctx context.Context, in *CalendarPageInput) (*calendarPage[SyncConnectionResource], error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListConnections(ctx, p.WorkspaceID, in.After, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]SyncConnectionResource, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, syncConnectionFromDomain(item))
		}
		return &calendarPage[SyncConnectionResource]{
			CacheControl: privateCalendar,
			Body: pagination.Page[SyncConnectionResource]{
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})
	registerCalendarSubscriptionSetup(api, deps)
	registerDAVConnections(api, deps)
	registerGoogleConnections(api, deps)
	registerGoogleCalendarCreation(api, deps)
	registerSyncConnectionActions(api, deps)
}

type feedTestOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Events int64 `json:"events" doc:"Number of distinct events (by UID) the feed contains."`
	}
}

func registerCalendarSubscriptionSetup(api huma.API, deps Dependencies) {
	test := syncOperation("testCalendarSubscription", http.MethodPost, syncConnectionsPath+"/calendar-feed/test", "Test an iCalendar subscription URL")
	test.Errors = append(test.Errors, http.StatusTooManyRequests)
	huma.Register(api, test, func(ctx context.Context, in *struct {
		Body syncFeedURL
	}) (*feedTestOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		events, err := svc.TestCalendarSubscription(ctx, p, in.Body.URL)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &feedTestOutput{CacheControl: privateCalendar}
		out.Body.Events = events
		return out, nil
	})

	create := syncOperation("createCalendarSubscription", http.MethodPost, syncConnectionsPath+"/calendar-feed", "Subscribe to a read-only iCalendar feed")
	create.DefaultStatus = http.StatusAccepted
	create.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, false, false, creationOptions{protectRequestHash: true})}
	huma.Register(api, create, func(ctx context.Context, in *struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false"`
		Body           struct {
			URL  string `json:"url" minLength:"1" maxLength:"4096"`
			Name string `json:"name" minLength:"1" maxLength:"128"`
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
		jobID, err := svc.CreateCalendarSubscriptionTx(ctx, q, p, in.Body.URL, in.Body.Name)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return acceptedSyncJob(jobID), nil
	})
}

func registerSyncConnectionActions(api huma.API, deps Dependencies) {
	run := syncOperation("refreshSyncConnection", http.MethodPost, syncConnectionsPath+"/{id}/refresh", "Run Sync now as a job")
	run.DefaultStatus = http.StatusAccepted
	huma.Register(api, run, func(ctx context.Context, in *CalendarPath) (*syncJobOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		jobID, err := svc.RefreshConnection(ctx, p, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return acceptedSyncJob(jobID), nil
	})

	path := syncConnectionsPath + "/{id}/disconnect"
	huma.Register(api, syncOperation("previewSyncDisconnect", http.MethodGet, path, "Count the local copies affected by disconnect"), func(ctx context.Context, in *CalendarPath) (*disconnectPreviewOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		counts, err := svc.PreviewDisconnect(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &disconnectPreviewOutput{
			CacheControl: privateCalendar,
			Body:         disconnectCounts{Events: counts.Events, Contacts: counts.Contacts},
		}, nil
	})

	disconnect := syncOperation("disconnectSyncConnection", http.MethodPost, path, "Remove or detach a Sync Connection's local copies")
	disconnect.DefaultStatus = http.StatusNoContent
	huma.Register(api, disconnect, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			ExpectedEvents   int64 `json:"expected_events" minimum:"0"`
			ExpectedContacts int64 `json:"expected_contacts,omitempty" minimum:"0" doc:"Contacts the preview counted."`
			KeepCopies       bool  `json:"keep_copies,omitempty"`
		}
	}) (*struct{}, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		err = svc.DisconnectConnection(ctx, p, in.ID, in.Body.ExpectedEvents, in.Body.ExpectedContacts, in.Body.KeepCopies)
		return nil, calendarError(ctx, deps, err)
	})
}

type SyncProviderSettings struct {
	FeedPollMinutes   int64    `json:"feed_poll_minutes" minimum:"5" maximum:"1440"`
	ActivePollMinutes int64    `json:"active_poll_minutes" minimum:"1" maximum:"60" doc:"Provider polling interval while the User has Outpost open."`
	IdlePollMinutes   int64    `json:"idle_poll_minutes" minimum:"5" maximum:"240" doc:"Provider polling interval while the User is away."`
	PrivateOrigins    []string `json:"private_origins" maxItems:"50"`
	GoogleWebhooks    bool     `json:"google_webhooks" doc:"Whether Google Calendar accounts ask Google to notify Outpost of changes. Polling continues either way."`
	// The webhook fields below are read-only and come from OUTPOST_PUBLIC_URL.
	GoogleWebhooksAvailable bool   `json:"google_webhooks_available" readOnly:"true" doc:"Whether Google can reach this Instance. Webhooks need a public HTTPS OUTPOST_PUBLIC_URL."`
	GoogleWebhooksReason    string `json:"google_webhooks_unavailable_reason,omitempty" readOnly:"true" doc:"Why webhooks cannot be turned on, when they cannot."`
	GoogleWebhookURL        string `json:"google_webhook_url,omitempty" readOnly:"true" doc:"The address Google sends notifications to."`
}

type syncProviderSettingsInput struct {
	FeedPollMinutes   int64    `json:"feed_poll_minutes" minimum:"5" maximum:"1440"`
	ActivePollMinutes *int64   `json:"active_poll_minutes,omitempty" minimum:"1" maximum:"60" doc:"Omit to keep the current value."`
	IdlePollMinutes   *int64   `json:"idle_poll_minutes,omitempty" minimum:"5" maximum:"240" doc:"Omit to keep the current value."`
	PrivateOrigins    []string `json:"private_origins" maxItems:"50"`
	GoogleWebhooks    *bool    `json:"google_webhooks,omitempty" doc:"Omit to keep the current value. Turning webhooks on needs a public HTTPS OUTPOST_PUBLIC_URL."`
}

type syncProviderSettingsOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		SyncProviderSettings
		ETag string `json:"etag"`
	}
}

func syncProviderSettingsOutputFromDomain(res syncconn.ProviderSettingsResult) *syncProviderSettingsOutput {
	out := &syncProviderSettingsOutput{ETag: res.ETag, CacheControl: privateCalendar}
	out.Body.SyncProviderSettings = SyncProviderSettings{
		FeedPollMinutes:         res.Settings.FeedPollMinutes,
		ActivePollMinutes:       res.Settings.ActivePollMinutes,
		IdlePollMinutes:         res.Settings.IdlePollMinutes,
		PrivateOrigins:          res.Settings.PrivateOrigins,
		GoogleWebhooks:          res.Settings.GoogleWebhooks,
		GoogleWebhooksAvailable: res.Settings.GoogleWebhooksAvailable,
		GoogleWebhooksReason:    res.Settings.GoogleWebhooksReason,
		GoogleWebhookURL:        res.Settings.GoogleWebhookURL,
	}
	out.Body.ETag = res.ETag
	return out
}

func registerSyncProviderSettings(adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	const path = "/api/v1/admin/settings/sync"
	huma.Register(adminAPI, accountOperation("getSyncProviderSettings", http.MethodGet, path, "Get Instance sync settings", adminTag), func(ctx context.Context, _ *struct{}) (*syncProviderSettingsOutput, error) {
		svc, _, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.GetProviderSettings(ctx)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return syncProviderSettingsOutputFromDomain(res), nil
	})
	update := accountOperation("updateSyncProviderSettings", http.MethodPut, path, "Update Instance sync settings", adminTag)
	update.Errors = append(update.Errors, http.StatusPreconditionFailed, http.StatusPreconditionRequired)
	huma.Register(adminStepUpAPI, update, func(ctx context.Context, in *struct {
		IfMatch string `header:"If-Match" required:"false"`
		Body    syncProviderSettingsInput
	}) (*syncProviderSettingsOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.UpdateProviderSettings(ctx, p, in.IfMatch, syncconn.ProviderSettingsInput{
			FeedPollMinutes:   in.Body.FeedPollMinutes,
			ActivePollMinutes: in.Body.ActivePollMinutes,
			IdlePollMinutes:   in.Body.IdlePollMinutes,
			PrivateOrigins:    in.Body.PrivateOrigins,
			GoogleWebhooks:    in.Body.GoogleWebhooks,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return syncProviderSettingsOutputFromDomain(res), nil
	})
}
