package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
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

func registerSyncConnections(api huma.API, deps Dependencies) {
	huma.Register(api, syncOperation("listSyncConnections", http.MethodGet, syncConnectionsPath, "List Sync Connections"), func(ctx context.Context, in *CalendarPageInput) (*calendarPage[SyncConnectionResource], error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		cursor, err := readCalendarCursor(in.After, id.PrefixSyncConnection)
		if err != nil {
			return nil, err
		}
		var items []SyncConnectionResource
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			rows, err := q.ListSyncConnections(ctx, sqlcgen.ListSyncConnectionsParams{
				WorkspaceID: p.WorkspaceID, AfterID: cursor.ID, PageSize: int64(in.Limit + 1),
			})
			if err != nil {
				return err
			}
			for _, row := range rows {
				items = append(items, SyncConnectionResource{
					ID: row.ID, Kind: row.Kind, CalendarID: row.CalendarID, Name: row.Name, Origin: row.Origin,
					State: row.State, Detail: row.Detail, LastSuccessAt: row.LastSuccessAt,
					JobID: row.JobID.String, JobStatus: row.JobStatus.String, Refreshable: row.Refreshable,
				})
			}
			settings, err := q.GetSyncProviderSettings(ctx)
			if err != nil {
				return err
			}
			_, webhooks := googleWebhooksOn(deps, settings)
			accounts, err := listDAVConnectionResources(ctx, q, p.WorkspaceID, cursor.ID, in.Limit+1, webhooks, davNow(deps))
			items = append(items, accounts...)
			return err
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		// Both kinds share the UUIDv7 key order, so one merged page is exact.
		slices.SortFunc(items, func(a, b SyncConnectionResource) int { return strings.Compare(a.ID, b.ID) })
		page, err := pagination.BuildPage(items, in.Limit, func(row SyncConnectionResource) pagination.Cursor {
			return pagination.Cursor{ID: row.ID, Timestamp: row.ID}
		})
		return &calendarPage[SyncConnectionResource]{CacheControl: privateCalendar, Body: page}, calendarError(ctx, deps, err)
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

// feedTestsInFlight allows one outbound feed test per User at a time, so the
// endpoint cannot be used to fan out requests from the Instance.
var feedTestsInFlight sync.Map

func registerCalendarSubscriptionSetup(api huma.API, deps Dependencies) {
	test := syncOperation("testCalendarSubscription", http.MethodPost, syncConnectionsPath+"/calendar-feed/test", "Test an iCalendar subscription URL")
	test.Errors = append(test.Errors, http.StatusTooManyRequests)
	huma.Register(api, test, func(ctx context.Context, in *struct {
		Body syncFeedURL
	}) (*feedTestOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		source, err := outbound.FeedURL(in.Body.URL)
		if err != nil {
			return nil, NewProblem(422, "invalid_feed_url", err.Error())
		}
		var settings sqlcgen.SyncProviderSetting
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := accounts.AuthorizeMutation(ctx, q, p, false, false); err != nil {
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
			return nil, NewProblem(429, "feed_test_busy", "Another feed test is still running. Try again when it finishes.")
		}
		defer feedTestsInFlight.Delete(p.UserID)
		feed, err := providersync.FetchFeed(ctx, policy, source, providersync.Validators{})
		if err != nil {
			return nil, NewProblem(422, "feed_test_failed", err.Error())
		}
		out := &feedTestOutput{CacheControl: privateCalendar}
		out.Body.Events = int64(len(feed.Events))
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
		source, err := outbound.FeedURL(in.Body.URL)
		if err != nil {
			return nil, NewProblem(422, "invalid_feed_url", err.Error())
		}
		name := strings.TrimSpace(in.Body.Name)
		if name == "" {
			return nil, NewProblem(422, "invalid_calendar_name", "Enter a Calendar name.")
		}
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		connectionID, err := id.New(id.PrefixSyncConnection)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		calendarID, err := id.New(id.PrefixCalendar)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		cipher, err := deps.Crypto().EncryptWithExistingUserDEK(ctx, p.UserID, connectionID, calendar.FeedURLPurpose, []byte(source.String()))
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		err = q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{ID: connectionID, WorkspaceID: p.WorkspaceID, Kind: calendar.FeedKind})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		err = q.CreateCalendarSubscription(ctx, sqlcgen.CreateCalendarSubscriptionParams{ConnectionID: connectionID, Origin: outbound.Origin(source), SourceCipher: cipher})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if _, err := calendar.CreateCalendarRowTx(ctx, q, p.WorkspaceID, calendarID, name, ""); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		row, err := q.LinkSubscriptionCalendar(ctx, sqlcgen.LinkSubscriptionCalendarParams{
			ID: calendarID, WorkspaceID: p.WorkspaceID, ConnectionID: sql.NullString{String: connectionID, Valid: true},
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		job, err := calendar.EnqueueFeedTx(ctx, q, deps.Jobs(), p.WorkspaceID, connectionID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if err := recordCalendarChange(ctx, deps, q, p.WorkspaceID, "calendar", row.ID, "", calendarETag(row.ID, row.Version), wsync.OpUpsert); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		err = recordCalendarChange(ctx, deps, q, p.WorkspaceID, "sync_connection", connectionID, "", "", wsync.OpUpsert)
		return acceptedSyncJob(job.ID), calendarError(ctx, deps, err)
	})
}

func registerSyncConnectionActions(api huma.API, deps Dependencies) {
	run := syncOperation("refreshSyncConnection", http.MethodPost, syncConnectionsPath+"/{id}/refresh", "Run Sync now as a job")
	run.DefaultStatus = http.StatusAccepted
	huma.Register(api, run, func(ctx context.Context, in *CalendarPath) (*syncJobOutput, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*syncJobOutput, error) {
			kind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if kind == davKind || kind == googleKind {
				row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: in.ID})
				if err != nil {
					return nil, err
				}
				if row.CredentialCipher == "" || row.State == stateReauthorize {
					return nil, NewProblem(409, "reauthorization_required", "Reauthorize the connection before syncing.")
				}
				// Sync now also retries changes waiting out a backoff.
				now := davNow(deps)
				if err := q.RetryDAVPushes(ctx, sqlcgen.RetryDAVPushesParams{Now: now, ConnectionID: in.ID}); err != nil {
					return nil, err
				}
				job, err := enqueueDAV(ctx, q, deps.Jobs(), workspace, in.ID)
				if err != nil {
					return nil, err
				}
				return acceptedSyncJob(job.ID), nil
			}
			row, err := q.GetCalendarSubscription(ctx, sqlcgen.GetCalendarSubscriptionParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if row.SourceCipher == "" {
				return nil, NewProblem(409, "feed_url_unavailable", "The feed URL could not be recovered. Disconnect and add the subscription again.")
			}
			job, err := calendar.EnqueueFeedTx(ctx, q, deps.Jobs(), workspace, in.ID)
			if err != nil {
				return nil, err
			}
			return acceptedSyncJob(job.ID), nil
		})
	})

	path := syncConnectionsPath + "/{id}/disconnect"
	huma.Register(api, syncOperation("previewSyncDisconnect", http.MethodGet, path, "Count the local copies affected by disconnect"), func(ctx context.Context, in *CalendarPath) (*disconnectPreviewOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		out := &disconnectPreviewOutput{CacheControl: privateCalendar}
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: p.WorkspaceID, ID: in.ID}); err != nil {
				return err
			}
			linked := sql.NullString{String: in.ID, Valid: true}
			out.Body.Events, err = q.CountSyncConnectionEvents(ctx, sqlcgen.CountSyncConnectionEventsParams{WorkspaceID: p.WorkspaceID, SyncConnectionID: linked})
			if err != nil {
				return err
			}
			out.Body.Contacts, err = q.CountSyncConnectionContacts(ctx, sqlcgen.CountSyncConnectionContactsParams{WorkspaceID: p.WorkspaceID, SyncConnectionID: linked})
			return err
		})
		return out, calendarError(ctx, deps, err)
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
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			if _, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: workspace, ID: in.ID}); err != nil {
				return nil, err
			}
			linked := sql.NullString{String: in.ID, Valid: true}
			count, err := q.CountSyncConnectionEvents(ctx, sqlcgen.CountSyncConnectionEventsParams{WorkspaceID: workspace, SyncConnectionID: linked})
			if err != nil {
				return nil, err
			}
			if count != in.Body.ExpectedEvents {
				return nil, NewProblem(409, "disconnect_count_changed", "The number of events changed. Review the updated count.")
			}
			people, err := q.CountSyncConnectionContacts(ctx, sqlcgen.CountSyncConnectionContactsParams{WorkspaceID: workspace, SyncConnectionID: linked})
			if err != nil {
				return nil, err
			}
			if people != in.Body.ExpectedContacts {
				return nil, NewProblem(409, "disconnect_count_changed", "The number of contacts changed. Review the updated count.")
			}
			books, err := q.ListSyncConnectionAddressBooks(ctx, sqlcgen.ListSyncConnectionAddressBooksParams{WorkspaceID: workspace, SyncConnectionID: linked})
			if err != nil {
				return nil, err
			}
			for _, book := range books {
				if err := disconnectSyncedAddressBook(ctx, deps, q, workspace, book.ID, in.Body.KeepCopies); err != nil {
					return nil, err
				}
			}
			calendars, err := q.ListSyncConnectionCalendars(ctx, sqlcgen.ListSyncConnectionCalendarsParams{WorkspaceID: workspace, SyncConnectionID: linked})
			if err != nil {
				return nil, err
			}
			// Deleting the connection row below also ends any queued or
			// running sync: a job re-reads it before every write.
			for _, cal := range calendars {
				if err := disconnectSubscriptionCalendar(ctx, deps, q, workspace, cal.ID, in.Body.KeepCopies); err != nil {
					return nil, err
				}
			}
			if err := stopGoogleChannelsOnDisconnect(ctx, deps, q, workspace, in.ID); err != nil {
				return nil, err
			}
			if err := q.DeleteSyncConnection(ctx, sqlcgen.DeleteSyncConnectionParams{WorkspaceID: workspace, ID: in.ID}); err != nil {
				return nil, err
			}
			return nil, recordCalendarChange(ctx, deps, q, workspace, "sync_connection", in.ID, "", "", wsync.OpDelete)
		})
	})
}

func disconnectSubscriptionCalendar(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, calendarID string, keep bool) error {
	calSvc, err := requireCalendarService(deps)
	if err != nil {
		return err
	}
	rows, err := q.ListSubscriptionEvents(ctx, sqlcgen.ListSubscriptionEventsParams{WorkspaceID: workspace, CalendarID: calendarID})
	if err != nil {
		return err
	}
	if keep {
		cal, err := q.DetachSubscriptionCalendar(ctx, sqlcgen.DetachSubscriptionCalendarParams{WorkspaceID: workspace, ID: calendarID})
		if err != nil {
			return err
		}
		for _, event := range rows {
			if err := calSvc.RecordEventUpsertTx(ctx, q, event); err != nil {
				return err
			}
		}
		return recordCalendarChange(ctx, deps, q, workspace, "calendar", cal.ID, "", calendarETag(cal.ID, cal.Version), wsync.OpUpsert)
	}
	// Removing local copies must never remove the provider's events.
	for _, event := range rows {
		if err := calSvc.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
			return err
		}
	}
	if err := q.DeleteSubscriptionCalendar(ctx, sqlcgen.DeleteSubscriptionCalendarParams{WorkspaceID: workspace, ID: calendarID}); err != nil {
		return err
	}
	return recordCalendarChange(ctx, deps, q, workspace, "calendar", calendarID, "", "", wsync.OpDelete)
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

func syncProviderSettingsJSON(deps Dependencies, row sqlcgen.SyncProviderSetting) (*syncProviderSettingsOutput, error) {
	policy, err := providerPolicy(row, outbound.Network{})
	if err != nil {
		return nil, err
	}
	tag := calendarETag("sync-settings", row.Revision)
	out := &syncProviderSettingsOutput{ETag: tag, CacheControl: privateCalendar}
	out.Body.SyncProviderSettings = SyncProviderSettings{
		FeedPollMinutes: row.FeedPollMinutes, ActivePollMinutes: row.ActivePollMinutes, IdlePollMinutes: row.IdlePollMinutes,
		PrivateOrigins: policy.PrivateOrigins, GoogleWebhooks: row.GoogleWebhooks,
	}
	var cfg *config.Config
	if deps.Config != nil {
		cfg = deps.Config()
	}
	settings := &out.Body.SyncProviderSettings
	settings.GoogleWebhookURL, settings.GoogleWebhooksReason = googleWebhookAddress(cfg)
	settings.GoogleWebhooksAvailable = settings.GoogleWebhookURL != ""
	out.Body.ETag = tag
	return out, nil
}

func providerPolicy(row sqlcgen.SyncProviderSetting, network outbound.Network) (outbound.Policy, error) {
	return calendar.ProviderPolicy(row, network)
}

func registerSyncProviderSettings(adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	const path = "/api/v1/admin/settings/sync"
	huma.Register(adminAPI, accountOperation("getSyncProviderSettings", http.MethodGet, path, "Get Instance sync settings", adminTag), func(ctx context.Context, _ *struct{}) (*syncProviderSettingsOutput, error) {
		store, _, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := store.Queries().GetSyncProviderSettings(ctx)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out, err := syncProviderSettingsJSON(deps, row)
		return out, calendarError(ctx, deps, err)
	})
	update := accountOperation("updateSyncProviderSettings", http.MethodPut, path, "Update Instance sync settings", adminTag)
	update.Errors = append(update.Errors, http.StatusPreconditionFailed, http.StatusPreconditionRequired)
	huma.Register(adminStepUpAPI, update, func(ctx context.Context, in *struct {
		IfMatch string `header:"If-Match" required:"false"`
		Body    syncProviderSettingsInput
	}) (*syncProviderSettingsOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		origins := make([]string, 0, len(in.Body.PrivateOrigins))
		seen := make(map[string]bool)
		for _, raw := range in.Body.PrivateOrigins {
			origin, err := outbound.PrivateOrigin(strings.TrimSpace(raw))
			if err != nil {
				return nil, NewProblem(422, "invalid_private_origin", err.Error())
			}
			if !seen[origin] {
				origins = append(origins, origin)
				seen[origin] = true
			}
		}
		sort.Strings(origins)
		encoded, err := json.Marshal(origins)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		var out *syncProviderSettingsOutput
		err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := accounts.AuthorizeMutation(ctx, q, p, true, true); err != nil {
				return err
			}
			current, err := q.GetSyncProviderSettings(ctx)
			if err != nil {
				return err
			}
			if err := calendarMatch(in.IfMatch, calendarETag("sync-settings", current.Revision)); err != nil {
				return err
			}
			active, idle := current.ActivePollMinutes, current.IdlePollMinutes
			if in.Body.ActivePollMinutes != nil {
				active = *in.Body.ActivePollMinutes
			}
			if in.Body.IdlePollMinutes != nil {
				idle = *in.Body.IdlePollMinutes
			}
			if idle < active {
				return NewProblem(422, "invalid_poll_interval", "The idle polling interval cannot be shorter than the active one.")
			}
			webhooks := current.GoogleWebhooks
			if in.Body.GoogleWebhooks != nil {
				webhooks = *in.Body.GoogleWebhooks
			}
			if webhooks && !current.GoogleWebhooks {
				var cfg *config.Config
				if deps.Config != nil {
					cfg = deps.Config()
				}
				if _, reason := googleWebhookAddress(cfg); reason != "" {
					return NewProblem(422, "google_webhooks_unavailable", "Google Calendar webhooks cannot be turned on. "+reason)
				}
			}
			row, err := q.UpdateSyncProviderSettings(ctx, sqlcgen.UpdateSyncProviderSettingsParams{
				FeedPollMinutes: in.Body.FeedPollMinutes, PrivateOriginsJson: string(encoded),
				ActivePollMinutes: active, IdlePollMinutes: idle, GoogleWebhooks: webhooks,
			})
			if err != nil {
				return err
			}
			if webhooks != current.GoogleWebhooks {
				// Open or close every account's channels now, not at its next poll.
				accounts, err := q.ListSyncableGoogleConnections(ctx)
				if err != nil {
					return err
				}
				for _, account := range accounts {
					if _, err := enqueueDAV(ctx, q, deps.Jobs(), account.WorkspaceID, account.ID); err != nil {
						return err
					}
				}
			}
			out, err = syncProviderSettingsJSON(deps, row)
			return err
		})
		return out, calendarError(ctx, deps, err)
	})
}
