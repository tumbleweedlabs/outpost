package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const davJob = "sync.caldav"

// googleJob syncs a Google Calendar account through the same runner.
const googleJob = "sync.google"

// oauthRenewMargin renews an access token shortly before it expires.
const oauthRenewMargin = time.Minute
const pollDAVJob = "maintenance.poll_dav_connections"

// registerDAVJobs adds the CalDAV sync job and its adaptive poller.
func registerDAVJobs(manager *jobs.Manager, deps Dependencies) error {
	for _, kind := range []string{davJob, googleJob} {
		if err := manager.Register(kind, jobs.PoolIO, func(ctx context.Context, rc jobs.RunContext) error {
			return runDAVJob(ctx, deps, rc.Job)
		}); err != nil {
			return err
		}
	}
	if err := manager.Register(pollDAVJob, jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		return deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := q.DeleteExpiredSyncOAuthGrants(ctx, davNow(deps)); err != nil {
				return err
			}
			settings, err := q.GetSyncProviderSettings(ctx)
			if err != nil {
				return err
			}
			rows, err := q.ListDueDAVConnections(ctx, davDue(deps, settings.ActivePollMinutes))
			if err != nil {
				return err
			}
			idleDue := davDue(deps, settings.IdlePollMinutes)
			var hub *sse.Hub
			if deps.SSE != nil {
				hub = deps.SSE()
			}
			for _, row := range rows {
				// A User with Outpost open polls at the active interval.
				active := hub != nil && hub.WorkspaceConnected(row.WorkspaceID)
				if !active && row.LastAttemptAt > idleDue {
					continue
				}
				if _, err := enqueueDAV(ctx, q, manager, row.WorkspaceID, row.ID); err != nil {
					return err
				}
			}
			return nil
		})
	}); err != nil {
		return err
	}
	return manager.SchedulePeriodic(jobs.PeriodicSpec{
		Kind: pollDAVJob, Pool: jobs.PoolMaintenance, Interval: time.Minute, DedupeKey: "periodic:" + pollDAVJob, MaxAttempts: 1,
	})
}

func enqueueDAV(ctx context.Context, q *sqlcgen.Queries, manager *jobs.Manager, workspace, connectionID string) (jobs.Job, error) {
	payload, err := json.Marshal(connectionID)
	if err != nil {
		return jobs.Job{}, err
	}
	connectionKind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: workspace, ID: connectionID})
	if err != nil {
		return jobs.Job{}, err
	}
	kind := davJob
	if connectionKind == googleKind {
		kind = googleJob
	}
	job, err := manager.EnqueueTx(ctx, q, jobs.EnqueueInput{
		Kind: kind, WorkspaceID: workspace, Payload: payload, DedupeKey: kind + ":" + connectionID, MaxAttempts: 1,
	})
	if err != nil {
		return jobs.Job{}, err
	}
	return job, q.SetSyncConnectionJob(ctx, sqlcgen.SetSyncConnectionJobParams{
		ID: connectionID, WorkspaceID: workspace, JobID: sql.NullString{String: job.ID, Valid: true},
	})
}

// fetchedCollection is the network result for one followed collection.
type fetchedCollection struct {
	collection sqlcgen.DavCollection
	err        error
	full       bool // members lists the whole collection
	members    []providersync.Member
	removed    []string // incremental removals
	objects    []providersync.Object
	token      string
	ctag       string
	unchanged  bool
	google     *googleItemUpdate // Google pieces to store once the result applies
}

type davFetch struct {
	discovered  []providersync.Collection
	home        string
	collections []fetchedCollection
	credential  *davCredential // renewed OAuth credential to save
	label       string         // account name the provider reported
}

func runDAVJob(ctx context.Context, deps Dependencies, job jobs.Job) error {
	var connectionID string
	if err := json.Unmarshal(job.Payload, &connectionID); err != nil {
		return jobs.Permanent(errors.New("Invalid CalDAV sync job."))
	}
	store := deps.Store()
	key := sqlcgen.GetDAVConnectionParams{WorkspaceID: job.WorkspaceID, ID: connectionID}
	current, err := store.Queries().GetDAVConnection(ctx, key)
	if errors.Is(err, sql.ErrNoRows) {
		return nil // Disconnected after enqueue.
	}
	if err != nil {
		return err
	}
	if current.UserStatus != "active" || current.CredentialCipher == "" || current.JobID.String != job.ID {
		return nil
	}
	settings, err := store.Queries().GetSyncProviderSettings(ctx)
	if err != nil {
		return err
	}
	snapshot, err := store.Queries().ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: job.WorkspaceID, ConnectionID: connectionID})
	if err != nil {
		return err
	}
	known := make(map[string]map[string]string)
	for _, collection := range snapshot {
		if !collection.CalendarID.Valid {
			continue
		}
		objects, err := store.Queries().ListDAVObjects(ctx, collection.ID)
		if err != nil {
			return err
		}
		known[collection.ID] = make(map[string]string, len(objects))
		for _, object := range objects {
			known[collection.ID][object.Href] = object.Etag
		}
	}
	fetched, fetchErr := fetchDAV(ctx, deps, settings, current, snapshot, known)
	// A renewed OAuth token is saved even when the sync result below is
	// discarded, because providers that rotate refresh tokens revoke the old one.
	expectedCipher := current.CredentialCipher
	if fetched.credential != nil {
		renewed, err := saveRenewedDAVCredential(ctx, deps, current, *fetched.credential)
		if err != nil {
			return err
		}
		if renewed != "" {
			expectedCipher = renewed
		}
	}

	var resultErr error
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// The connection, credentials, job lease, account and outbound policy
		// must still authorize this write after the network round trips.
		fresh, err := q.GetDAVConnection(ctx, key)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if fresh.UserStatus != "active" || fresh.CredentialCipher != expectedCipher || fresh.JobID.String != job.ID {
			return nil
		}
		running, err := q.GetJobByIDAndWorkspace(ctx, sqlcgen.GetJobByIDAndWorkspaceParams{
			ID: job.ID, WorkspaceID: sql.NullString{String: job.WorkspaceID, Valid: true},
		})
		if err != nil {
			return err
		}
		now := davNow(deps)
		if running.Status != string(jobs.StatusRunning) || running.LeaseOwner.String != job.LeaseOwner || running.Attempts != job.Attempts || running.LeaseExpiresAt.String <= now {
			return jobs.ErrLeaseLost
		}
		latest, err := q.GetSyncProviderSettings(ctx)
		if err != nil {
			return err
		}
		if settings.Revision != latest.Revision && settings.PrivateOriginsJson != latest.PrivateOriginsJson {
			fetchErr = errors.New("The Instance outbound policy changed during refresh. Try Sync now again.")
		}
		attempt := sqlcgen.FinishSyncConnectionAttemptParams{
			ID: connectionID, WorkspaceID: job.WorkspaceID, State: "ready", LastAttemptAt: now, LastSuccessAt: fresh.LastSuccessAt,
		}
		switch {
		case errors.Is(fetchErr, providersync.ErrUnauthorized):
			attempt.State, attempt.Detail = stateReauthorize, fetchErr.Error()
			resultErr = fetchErr
		case fetchErr != nil:
			attempt.State, attempt.Detail = "error", fetchErr.Error()
			resultErr = fetchErr
		default:
			problems, err := applyDAVFetch(ctx, deps, q, fresh, fetched)
			if err != nil {
				return err
			}
			attempt.LastSuccessAt = now
			if problems > 0 {
				attempt.Detail = fmt.Sprintf("%d %s need attention.", problems, plural(problems, "Calendar", "Calendars"))
			}
		}
		if err := q.FinishSyncConnectionAttempt(ctx, attempt); err != nil {
			return err
		}
		db.AfterCommit(ctx, func() {
			if hub := deps.SSE(); hub != nil {
				hub.PublishSyncStatus(job.WorkspaceID, sse.SyncStatusEvent{
					Pillar: "calendar", ConnectionID: connectionID, State: attempt.State, Detail: attempt.Detail,
				})
			}
		})
		return recordCalendarChange(ctx, deps, q, job.WorkspaceID, "sync_connection", connectionID, "", "", wsync.OpUpsert)
	})
	if err != nil {
		return err
	}
	if resultErr != nil {
		return jobs.Permanent(resultErr)
	}
	return nil
}

// saveRenewedDAVCredential stores a refreshed OAuth credential unless the
// connection was removed or its credentials were replaced meanwhile. It
// returns the stored cipher, or "" when nothing was saved.
func saveRenewedDAVCredential(ctx context.Context, deps Dependencies, row sqlcgen.GetDAVConnectionRow, credential davCredential) (string, error) {
	cipher, err := sealDAVCredential(ctx, deps, row.UserID, row.ID, davCredentialPurpose, credential)
	if err != nil {
		return "", err
	}
	saved := ""
	err = deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: row.WorkspaceID, ID: row.ID})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if fresh.CredentialCipher != row.CredentialCipher || fresh.AuthKind != authOAuth {
			return nil
		}
		if err := q.UpdateDAVCredentials(ctx, sqlcgen.UpdateDAVCredentialsParams{
			ConnectionID: fresh.ID, WorkspaceID: fresh.WorkspaceID, CredentialCipher: cipher,
			OauthApplicationID: fresh.OauthApplicationID, AccountLabel: fresh.AccountLabel,
		}); err != nil {
			return err
		}
		saved = cipher
		return nil
	})
	return saved, err
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

// fetchDAV performs every provider request for one sync outside the write
// transaction.
func fetchDAV(ctx context.Context, deps Dependencies, settings sqlcgen.SyncProviderSetting, row sqlcgen.GetDAVConnectionRow,
	snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (davFetch, error) {
	var result davFetch
	credential, err := openDAVCredential(ctx, deps, row.UserID, row.ID, davCredentialPurpose, row.CredentialCipher)
	if err != nil {
		return result, providersync.ErrUnauthorized
	}
	server, err := outbound.URL(row.ServerUrl)
	if err != nil {
		return result, err
	}
	policy, err := providerPolicy(settings, deps.ProviderNetwork)
	if err != nil {
		return result, errors.New("The Instance outbound policy is unavailable.")
	}
	var app sqlcgen.SyncOauthApplication
	if row.AuthKind == authOAuth {
		if !row.OauthApplicationID.Valid {
			return result, providersync.ErrUnauthorized
		}
		app, err = deps.Store().Queries().GetSyncOAuthApplication(ctx, row.OauthApplicationID.String)
		if err != nil {
			return result, providersync.ErrUnauthorized
		}
		if !credential.Expiry.IsZero() && !credential.Expiry.After(deps.Clock.Now().Add(oauthRenewMargin)) {
			renewed, err := refreshDAVToken(ctx, deps, policy, app, credential)
			if err != nil {
				return result, err
			}
			credential, result.credential = renewed, &renewed
		}
	}
	scope := providersync.ScopeFor(row.Provider, server)
	attempt := func() error {
		var err error
		if row.Kind == googleKind {
			client := providersync.NewGoogleClient(policy, server, davAuthorizer(row.AuthKind, credential))
			result, err = fetchGoogleCollections(ctx, deps, client, snapshot, known, result.credential)
			return err
		}
		client := providersync.NewDAVClient(policy, scope, davAuthorizer(row.AuthKind, credential))
		result, err = fetchDAVCollections(ctx, client, server, row.CalendarHomeUrl, snapshot, known, result.credential)
		return err
	}
	err = attempt()
	if errors.Is(err, providersync.ErrUnauthorized) && row.AuthKind == authOAuth && result.credential == nil {
		// The provider may revoke an access token before its expiry.
		renewed, refreshErr := refreshDAVToken(ctx, deps, policy, app, credential)
		if refreshErr != nil {
			return result, refreshErr
		}
		credential, result.credential = renewed, &renewed
		err = attempt()
	}
	return result, err
}

func fetchDAVCollections(ctx context.Context, client *providersync.DAVClient, server *url.URL, homeURL string,
	snapshot []sqlcgen.DavCollection, known map[string]map[string]string, renewed *davCredential) (davFetch, error) {
	result := davFetch{credential: renewed}
	var discovered []providersync.Collection
	var err error
	if home, parseErr := url.Parse(homeURL); homeURL != "" && parseErr == nil {
		discovered, err = client.Calendars(ctx, home)
		result.home = homeURL
	}
	if homeURL == "" || (err != nil && !errors.Is(err, providersync.ErrUnauthorized)) {
		// Discover again when the saved home moved or was never found.
		found, discoverErr := client.Discover(ctx, server)
		if discoverErr != nil {
			return result, discoverErr
		}
		discovered, result.home, err = found.Calendars, found.Home, nil
	}
	if err != nil {
		return result, err
	}
	result.discovered = discovered
	listed := make(map[string]providersync.Collection, len(discovered))
	for _, c := range discovered {
		listed[c.Href] = c
	}
	for _, collection := range snapshot {
		remote, available := listed[collection.Href]
		if !collection.CalendarID.Valid || !available {
			continue
		}
		item := fetchCollection(ctx, client, collection, remote, known[collection.ID])
		if errors.Is(item.err, providersync.ErrUnauthorized) {
			return result, item.err
		}
		result.collections = append(result.collections, item)
	}
	return result, nil
}

func fetchCollection(ctx context.Context, client *providersync.DAVClient, collection sqlcgen.DavCollection,
	remote providersync.Collection, known map[string]string) fetchedCollection {
	item := fetchedCollection{collection: collection, ctag: remote.CTag}
	var want []string
	if remote.SupportsSync {
		changes, err := client.Sync(ctx, collection.Href, collection.SyncToken)
		switch {
		case errors.Is(err, providersync.ErrInvalidSyncToken):
			// Cursor expiry: list the whole collection and reconcile by UID.
			changes, err = client.Sync(ctx, collection.Href, "")
			item.full = true
		case err == nil && collection.SyncToken == "":
			item.full = true
		}
		if err != nil {
			item.err = err
			return item
		}
		item.token = changes.Token
		if item.full {
			item.members = changes.Changed
		} else {
			item.removed = changes.Removed
		}
		for _, member := range changes.Changed {
			if etag, ok := known[member.Href]; !ok || etag != member.ETag || member.ETag == "" {
				want = append(want, member.Href)
			}
		}
	} else {
		if collection.Ctag != "" && remote.CTag != "" && collection.Ctag == remote.CTag && collection.State != stateEmptyGuard {
			item.unchanged = true
			return item
		}
		members, err := client.Members(ctx, collection.Href)
		if err != nil {
			item.err = err
			return item
		}
		item.full, item.members = true, members
		for _, member := range members {
			if etag, ok := known[member.Href]; !ok || etag != member.ETag || member.ETag == "" {
				want = append(want, member.Href)
			}
		}
	}
	if len(want) > 0 {
		objects, err := client.Multiget(ctx, collection.Href, want)
		if err != nil {
			item.err = err
			return item
		}
		item.objects = objects
	}
	return item
}

// applyDAVFetch commits one sync. It returns how many collections need the
// User's attention.
func applyDAVFetch(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.GetDAVConnectionRow, fetched davFetch) (int, error) {
	if fetched.label != "" && fetched.label != row.AccountLabel {
		if err := q.SetDAVAccountLabel(ctx, sqlcgen.SetDAVAccountLabelParams{AccountLabel: fetched.label, ConnectionID: row.ID}); err != nil {
			return 0, err
		}
	}
	if fetched.home != "" && fetched.home != row.CalendarHomeUrl {
		if err := q.SetDAVCalendarHome(ctx, sqlcgen.SetDAVCalendarHomeParams{CalendarHomeUrl: fetched.home, ConnectionID: row.ID}); err != nil {
			return 0, err
		}
	}
	listed := make(map[string]bool, len(fetched.discovered))
	for _, remote := range fetched.discovered {
		listed[remote.Href] = true
		collection, err := upsertDAVCollection(ctx, q, row.WorkspaceID, row.ID, remote)
		if err != nil {
			return 0, err
		}
		if err := applyRemoteDisplay(ctx, deps, q, collection); err != nil {
			return 0, err
		}
	}
	collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: row.WorkspaceID, ConnectionID: row.ID})
	if err != nil {
		return 0, err
	}
	current := make(map[string]sqlcgen.DavCollection, len(collections))
	problems := 0
	for _, collection := range collections {
		current[collection.ID] = collection
		switch {
		case listed[collection.Href]:
		case !collection.CalendarID.Valid:
			// Nothing local depends on a collection nobody followed.
			if err := q.DeleteDAVCollection(ctx, sqlcgen.DeleteDAVCollectionParams{WorkspaceID: row.WorkspaceID, ID: collection.ID}); err != nil {
				return 0, err
			}
		case collection.Available:
			// Keep the cached copy until the User removes it.
			if err := q.MarkDAVCollectionUnavailable(ctx, sqlcgen.MarkDAVCollectionUnavailableParams{WorkspaceID: row.WorkspaceID, ID: collection.ID}); err != nil {
				return 0, err
			}
		}
	}
	for _, item := range fetched.collections {
		collection, ok := current[item.collection.ID]
		if !ok || collection.CalendarID != item.collection.CalendarID {
			continue // Unfollowed or followed again during the fetch.
		}
		state, err := applyFetchedCollection(ctx, deps, q, collection, item)
		if err != nil {
			return 0, err
		}
		if state != "" {
			problems++
		}
	}
	return problems, nil
}

// applyRemoteDisplay follows the provider's name and color unless the User
// set their own in Outpost.
func applyRemoteDisplay(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection) error {
	if !collection.CalendarID.Valid {
		return nil
	}
	cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: collection.WorkspaceID, ID: collection.CalendarID.String})
	if err != nil {
		return err
	}
	name, color := cal.Name, cal.Color
	if !collection.NamePreference && collection.RemoteName != "" {
		name = collection.RemoteName
	}
	if !collection.ColorPreference && collection.RemoteColor != "" {
		color = collection.RemoteColor
	}
	if name == cal.Name && color == cal.Color {
		return nil
	}
	cal, err = q.SetSyncedCalendarDisplay(ctx, sqlcgen.SetSyncedCalendarDisplayParams{WorkspaceID: cal.WorkspaceID, ID: cal.ID, Name: name, Color: color})
	if err != nil {
		return err
	}
	return recordCalendarChange(ctx, deps, q, cal.WorkspaceID, "calendar", cal.ID, "", calendarETag(cal.ID, cal.Version), wsync.OpUpsert)
}

func applyFetchedCollection(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, item fetchedCollection) (string, error) {
	key := sqlcgen.SetDAVCollectionStateParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}
	if item.err != nil {
		key.State, key.Detail = "error", item.err.Error()
		return key.State, q.SetDAVCollectionState(ctx, key)
	}
	if item.unchanged {
		return collection.State, nil
	}
	calendarID := collection.CalendarID.String
	objects, err := q.ListDAVObjects(ctx, collection.ID)
	if err != nil {
		return "", err
	}
	stored := make(map[string]sqlcgen.DavObject, len(objects))
	liveEvents := 0
	for _, object := range objects {
		stored[object.Href] = object
		if object.Kind == "event" && object.EventID.Valid {
			liveEvents++
		}
	}
	var removed []string
	if item.full {
		present := make(map[string]bool, len(item.members))
		for _, member := range item.members {
			present[member.Href] = true
		}
		for href := range stored {
			if !present[href] {
				removed = append(removed, href)
			}
		}
	} else {
		for _, href := range item.removed {
			if _, ok := stored[href]; ok {
				removed = append(removed, href)
			}
		}
	}
	// A previously populated collection that suddenly reports no events
	// keeps its local copies until the User confirms.
	removedEvents := 0
	for _, href := range removed {
		if object := stored[href]; object.Kind == "event" && object.EventID.Valid {
			removedEvents++
		}
	}
	if liveEvents > 0 && removedEvents == liveEvents && len(item.objects) == 0 && !collection.AllowEmpty {
		key.State, key.Detail = stateEmptyGuard, "The provider unexpectedly reported this Calendar as empty. Local events were kept."
		return key.State, q.SetDAVCollectionState(ctx, key)
	}

	skipped := 0
	attached := make(map[string]bool)
	for _, object := range item.objects {
		ok, err := applyRemoteObject(ctx, deps, q, collection, calendarID, stored, object, attached)
		if err != nil {
			return "", err
		}
		if !ok {
			skipped++
		}
	}
	for _, href := range removed {
		object := stored[href]
		if err := q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: href}); err != nil {
			return "", err
		}
		if object.Kind != "event" || !object.EventID.Valid || attached[object.EventID.String] {
			continue // A renamed member kept its event.
		}
		event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: collection.WorkspaceID, ID: object.EventID.String})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return "", err
		}
		if err := deleteCalendarEventTx(ctx, deps, q, event); err != nil {
			return "", err
		}
	}
	state, detail := "", ""
	if skipped > 0 {
		state, detail = "error", fmt.Sprintf("%d %s could not be read and %s skipped.", skipped, plural(skipped, "event", "events"), plural(skipped, "was", "were"))
	}
	if item.google != nil {
		if err := applyGoogleItems(ctx, q, collection.ID, *item.google); err != nil {
			return "", err
		}
	}
	return state, q.SaveDAVCollectionCursor(ctx, sqlcgen.SaveDAVCollectionCursorParams{
		WorkspaceID: collection.WorkspaceID, ID: collection.ID, SyncToken: item.token, Ctag: item.ctag, State: state, Detail: detail,
	})
}

// applyRemoteObject mirrors one fetched member. It returns false when the
// member could not be used.
func applyRemoteObject(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, calendarID string,
	stored map[string]sqlcgen.DavObject, object providersync.Object, attached map[string]bool) (bool, error) {
	raw := calendar.NormalizeRemote(object.Data)
	payload, isEvent, err := calendar.InspectRemote(raw)
	record := sqlcgen.UpsertDAVObjectParams{CollectionID: collection.ID, Href: object.Href, Etag: object.ETag, Kind: "ignored"}
	if !isEvent {
		// Tasks and journals are remembered so they are never fetched or changed.
		return true, q.UpsertDAVObject(ctx, record)
	}
	if err != nil {
		return false, q.UpsertDAVObject(ctx, record)
	}
	previous, known := stored[object.Href]
	var event sqlcgen.CalendarEvent
	if known && previous.Kind == "event" && previous.EventID.Valid {
		event, err = q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: collection.WorkspaceID, ID: previous.EventID.String})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
	}
	if event.ID != "" && attached[event.ID] {
		return false, q.UpsertDAVObject(ctx, record) // Another member already claimed this event.
	}
	if event.ID == "" || event.Uid != payload.UID {
		// Match by UID so a refreshed or renamed member keeps its identity.
		match, err := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{WorkspaceID: collection.WorkspaceID, CalendarID: calendarID, Uid: payload.UID})
		switch {
		case err == nil:
			if attached[match.ID] {
				return false, q.UpsertDAVObject(ctx, record) // Two members share a UID.
			}
			if event.ID != "" && event.ID != match.ID {
				if err := deleteCalendarEventTx(ctx, deps, q, event); err != nil {
					return false, err
				}
			}
			event = match
		case errors.Is(err, sql.ErrNoRows):
			if event.ID != "" {
				if err := deleteCalendarEventTx(ctx, deps, q, event); err != nil {
					return false, err
				}
				event = sqlcgen.CalendarEvent{}
			}
		default:
			return false, err
		}
	}
	if event.ID == "" {
		eventID, err := id.New(id.PrefixEvent)
		if err != nil {
			return false, err
		}
		if event, err = createCalendarEventTx(ctx, deps, q, collection.WorkspaceID, calendarID, eventID, "", payload); err != nil {
			return false, err
		}
	} else if event.Ical != payload.Raw {
		if event, err = replaceCalendarEventTx(ctx, deps, q, event, calendarID, payload); err != nil {
			return false, err
		}
	}
	attached[event.ID] = true
	record.Kind, record.EventID = "event", sql.NullString{String: event.ID, Valid: true}
	return true, q.UpsertDAVObject(ctx, record)
}
