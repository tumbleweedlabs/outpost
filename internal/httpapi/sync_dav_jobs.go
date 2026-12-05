package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/system"
)

const davJob = "sync.caldav"

// googleJob syncs a Google Calendar account through the same runner.
const googleJob = "sync.google"

// oauthRenewMargin renews an access token shortly before it expires.
const oauthRenewMargin = provideroauth.DefaultRenewMargin
const pollDAVJob = "maintenance.poll_dav_connections"

// RegisterDAVJobs adds the CalDAV/Google sync jobs and adaptive poller.
func RegisterDAVJobs(manager *jobs.Manager, deps Dependencies) error {
	for _, kind := range []string{davJob, googleJob} {
		if err := manager.Register(kind, jobs.PoolIO, func(ctx context.Context, rc jobs.RunContext) error {
			return runDAVJob(ctx, deps, rc)
		}); err != nil {
			return err
		}
	}
	if err := manager.Register(pollDAVJob, jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		return deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if deps.ProviderOAuth != nil && deps.ProviderOAuth() != nil {
				if err := deps.ProviderOAuth().PruneExpiredGrantsTx(ctx, q); err != nil {
					return err
				}
			} else if err := q.DeleteExpiredSyncOAuthGrants(ctx, davNow(deps)); err != nil {
				return err
			}
			settings, err := q.GetSyncProviderSettings(ctx)
			if err != nil {
				return err
			}
			rows, err := q.ListDueDAVConnections(ctx, sqlcgen.ListDueDAVConnectionsParams{
				DueBefore: davDue(deps, settings.ActivePollMinutes), Now: davNow(deps),
				WebhookDueBefore: deps.Clock.Now().Add(-googleWebhookSpacing).UTC().Format(db.TimestampFormat),
			})
			if err != nil {
				return err
			}
			idleDue := davDue(deps, settings.IdlePollMinutes)
			var hub *sse.Hub
			if deps.SSE != nil {
				hub = deps.SSE()
			}
			for _, row := range rows {
				// A User with Outpost open polls at the active interval. A
				// Google notification makes the account due at once.
				active := hub != nil && hub.WorkspaceConnected(row.WorkspaceID)
				if !active && !row.PushDue && !row.WebhookDue && row.LastAttemptAt > idleDue {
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
	// googleContacts are the Google contacts to store once the result applies.
	googleContacts *googleContactUpdate
}

type davFetch struct {
	discovered []providersync.Collection
	home       string
	// listed reports which pillars the provider listed in this fetch. A
	// pillar that could not be listed keeps its collections as they are.
	listed      map[providersync.Pillar]bool
	bookHome    string
	collections []fetchedCollection
	label       string // account name the provider reported
	// contactsScopeMissing is set once a Google fetch learned whether the
	// sign-in lets Outpost read contacts.
	contactsScopeMissing *bool
}

func runDAVJob(ctx context.Context, deps Dependencies, rc jobs.RunContext) error {
	job := rc.Job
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
	// The webhook notifications this run answers: any that arrive later
	// leave the account due again.
	var webhookSeq int64
	if current.Kind == googleKind {
		if webhookSeq, err = store.Queries().GetGoogleWebhookSeq(ctx, connectionID); err != nil {
			return err
		}
	}
	// Local changes go out first, so the fetch below sees the provider
	// versions they produced and any remaining collision is a real one.
	var fetched davFetch
	session, fetchErr := openDAVSession(ctx, deps, settings, current)
	if fetchErr == nil {
		fetchErr = pushDAV(ctx, deps, job, session)
	}
	if fetchErr == nil {
		snapshot, known, err := davSnapshot(ctx, store.Queries(), job.WorkspaceID, connectionID)
		if err != nil {
			return err
		}
		if current.Kind == googleKind {
			fetchErr = session.doGoogle(ctx, func(client *providersync.GoogleClient) error {
				var err error
				fetched, err = fetchGoogleCollections(ctx, deps, client, googleAppAsksForContacts(session.app.Scopes),
					providersync.GoogleGrantContactWrites(session.credential.Scope), snapshot, known)
				if err != nil {
					return err
				}
				syncGoogleChannels(ctx, deps, client, settings, current, fetched)
				return nil
			})
		} else {
			fetchErr = session.do(ctx, func(client *providersync.DAVClient) error {
				var err error
				fetched, err = fetchDAVCollections(ctx, client, current, session.server, snapshot, known)
				return err
			})
		}
	}
	if errors.Is(fetchErr, jobs.ErrLeaseLost) {
		return fetchErr
	}
	expectedCipher := current.CredentialCipher
	if session != nil {
		expectedCipher = session.cipher
	}

	var resultErr error
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// The connection, credentials, job lease, account and outbound policy
		// must still authorize this write after the network round trips.
		if ok, err := davJobCurrent(ctx, deps, q, job, connectionID, expectedCipher); !ok || err != nil {
			return err
		}
		fresh, err := q.GetDAVConnection(ctx, key)
		if err != nil {
			return err
		}
		now := davNow(deps)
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
		var syncCounts davSyncCounts
		switch {
		case errors.Is(fetchErr, providersync.ErrUnauthorized):
			attempt.State, attempt.Detail = stateReauthorize, fetchErr.Error()
			resultErr = fetchErr
		case fetchErr != nil:
			attempt.State, attempt.Detail = "error", fetchErr.Error()
			resultErr = fetchErr
			// Changes the job could not reach wait out a backoff too, so the
			// poller does not retry a failing connection on every tick.
			if err := delayDuePushes(ctx, deps, q, connectionID, now, fetchErr); err != nil {
				return err
			}
		default:
			calendars, books, counts, err := applyDAVFetch(ctx, deps, q, fresh, fetched)
			if err != nil {
				return err
			}
			syncCounts = counts
			attempt.LastSuccessAt = now
			// Count again: the fetch may have settled a change whose reply
			// was lost.
			failed, err := q.CountFailedDAVPushes(ctx, connectionID)
			if err != nil {
				return err
			}
			var details []string
			if problems := davProblemsDetail(calendars, books); problems != "" {
				details = append(details, problems)
			}
			if failed > 0 {
				details = append(details, pushSummary(int(failed)))
			}
			attempt.Detail = strings.Join(details, " ")
		}
		if err := q.FinishSyncConnectionAttempt(ctx, attempt); err != nil {
			return err
		}
		// A failed run answers its notifications too: polling retries it.
		if current.Kind == googleKind {
			if err := q.SetGoogleWebhookSynced(ctx, sqlcgen.SetGoogleWebhookSyncedParams{
				WebhookSyncedSeq: webhookSeq, ConnectionID: connectionID,
			}); err != nil {
				return err
			}
		}
		db.AfterCommit(ctx, func() {
			if deps.SystemCounters != nil {
				if resultErr != nil {
					deps.SystemCounters.AddSyncErrors(1)
				} else {
					deps.SystemCounters.AddSyncItems(system.SyncPillarCalendar, syncCounts.calendarItems)
					deps.SystemCounters.AddSyncItems(system.SyncPillarContacts, syncCounts.contactItems)
					deps.SystemCounters.AddSyncErrors(syncCounts.errors)
				}
			}
			if hub := deps.SSE(); hub != nil {
				for _, pillar := range []string{"calendar", "contacts"} {
					hub.PublishSyncStatus(job.WorkspaceID, sse.SyncStatusEvent{
						Pillar: pillar, ConnectionID: connectionID, State: attempt.State, Detail: attempt.Detail,
					})
				}
			}
		})
		if err := recordCalendarChange(ctx, deps, q, job.WorkspaceID, "sync_connection", connectionID, "", "", wsync.OpUpsert); err != nil {
			return err
		}
		if resultErr != nil {
			return nil
		}
		// Finish in this commit, so a local change saved from now on queues a
		// new run instead of joining this one. A change saved while this job
		// ran found it already running: queue the next run for it here.
		if err := rc.CompleteTx(ctx, q, nil); err != nil {
			return err
		}
		if _, err := q.NextDuePush(ctx, sqlcgen.NextDuePushParams{ConnectionID: connectionID, NextAttemptAt: now}); errors.Is(err, sql.ErrNoRows) {
			return nil
		} else if err != nil {
			return err
		}
		_, err = enqueueDAV(ctx, q, deps.Jobs(), job.WorkspaceID, connectionID)
		return err
	})
	if err != nil {
		return err
	}
	if resultErr != nil {
		return jobs.Permanent(resultErr)
	}
	return nil
}

// davSnapshot lists a connection's collections and the provider versions
// Outpost holds for each followed one.
func davSnapshot(ctx context.Context, q *sqlcgen.Queries, workspace, connectionID string) ([]sqlcgen.DavCollection, map[string]map[string]string, error) {
	snapshot, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: workspace, ConnectionID: connectionID})
	if err != nil {
		return nil, nil, err
	}
	known := make(map[string]map[string]string)
	for _, collection := range snapshot {
		switch {
		case collection.CalendarID.Valid:
			objects, err := q.ListDAVObjects(ctx, collection.ID)
			if err != nil {
				return nil, nil, err
			}
			known[collection.ID] = make(map[string]string, len(objects))
			for _, object := range objects {
				known[collection.ID][object.Href] = object.Etag
			}
		case collection.AddressBookID.Valid:
			cards, err := q.ListDAVCards(ctx, collection.ID)
			if err != nil {
				return nil, nil, err
			}
			known[collection.ID] = make(map[string]string, len(cards))
			for _, card := range cards {
				known[collection.ID][card.Href] = card.Etag
			}
		}
	}
	return snapshot, known, nil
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
			OauthApplicationID: fresh.OauthApplicationID, AccountLabel: fresh.AccountLabel, GrantReadOnly: googleGrantReadOnly(fresh.Kind, credential),
		}); err != nil {
			return err
		}
		saved = cipher
		return nil
	})
	return saved, err
}

// davProblemsDetail summarizes the collections that need the User's attention.
func davProblemsDetail(calendars, books int) string {
	switch {
	case calendars > 0 && books > 0:
		return fmt.Sprintf("%d %s and %d %s need attention.", calendars, plural(calendars, "Calendar", "Calendars"),
			books, plural(books, "Address Book", "Address Books"))
	case calendars > 0:
		return fmt.Sprintf("%d %s need attention.", calendars, plural(calendars, "Calendar", "Calendars"))
	case books > 0:
		return fmt.Sprintf("%d %s need attention.", books, plural(books, "Address Book", "Address Books"))
	}
	return ""
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

// davSession holds one sync's provider credentials. A renewed OAuth token is
// saved at once, because providers that rotate refresh tokens revoke the old
// one; cipher is the stored credential every write of the sync requires.
type davSession struct {
	deps       Dependencies
	row        sqlcgen.GetDAVConnectionRow
	policy     outbound.Policy
	server     *url.URL
	app        provideroauth.Application
	credential davCredential
	cipher     string
	renewed    bool
	google     *googleSessionInfo // read once per run before Google writes
}

func openDAVSession(ctx context.Context, deps Dependencies, settings sqlcgen.SyncProviderSetting, row sqlcgen.GetDAVConnectionRow) (*davSession, error) {
	s := &davSession{deps: deps, row: row, cipher: row.CredentialCipher}
	credential, err := openDAVCredential(ctx, deps, row.UserID, row.ID, davCredentialPurpose, row.CredentialCipher)
	if err != nil {
		return s, providersync.ErrUnauthorized
	}
	s.credential = credential
	if s.server, err = outbound.URL(row.ServerUrl); err != nil {
		return s, err
	}
	if s.policy, err = providerPolicy(settings, deps.ProviderNetwork); err != nil {
		return s, errors.New("The Instance outbound policy is unavailable.")
	}
	if row.AuthKind == authOAuth {
		if !row.OauthApplicationID.Valid {
			return s, providersync.ErrUnauthorized
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return s, errors.New("The OAuth service is unavailable.")
		}
		if s.app, err = oauthSvc.GetApplication(ctx, row.OauthApplicationID.String); err != nil {
			if errors.Is(err, provideroauth.ErrApplicationNotFound) {
				return s, providersync.ErrUnauthorized
			}
			return s, err
		}
		if credential.oauthToken().ExpiresSoon(deps.Clock.Now(), oauthRenewMargin) {
			if err := s.renew(ctx); err != nil {
				return s, err
			}
		}
	}
	return s, nil
}

func (s *davSession) renew(ctx context.Context) error {
	renewed, err := refreshDAVToken(ctx, s.deps, s.policy, s.app, s.credential)
	if err != nil {
		return err
	}
	s.credential, s.renewed = renewed, true
	row := s.row
	row.CredentialCipher = s.cipher
	saved, err := saveRenewedDAVCredential(ctx, s.deps, row, renewed)
	if err != nil {
		return err
	}
	if saved != "" {
		s.cipher = saved
	}
	return nil
}

// do runs provider requests, renewing an OAuth access token the provider
// revoked before its expiry once.
func (s *davSession) do(ctx context.Context, fn func(*providersync.DAVClient) error) error {
	return s.retry(ctx, func() error {
		return fn(providersync.NewDAVClient(s.policy, providersync.ScopeFor(s.row.Provider, s.server), davAuthorizer(s.row.AuthKind, s.credential)))
	})
}

// doGoogle runs Google Calendar API requests like do.
func (s *davSession) doGoogle(ctx context.Context, fn func(*providersync.GoogleClient) error) error {
	return s.retry(ctx, func() error {
		return fn(providersync.NewGoogleClient(s.policy, s.server, davAuthorizer(s.row.AuthKind, s.credential)))
	})
}

func (s *davSession) retry(ctx context.Context, attempt func() error) error {
	err := attempt()
	if errors.Is(err, providersync.ErrUnauthorized) && s.row.AuthKind == authOAuth && !s.renewed {
		if err := s.renew(ctx); err != nil {
			return err
		}
		err = attempt()
	}
	return err
}

// listDAVPillar lists one pillar's collections from the saved home, and
// discovers the home again when it moved or was never found.
func listDAVPillar(ctx context.Context, homeURL string, list func(*url.URL) ([]providersync.Collection, error),
	discover func() (providersync.Discovery, error)) ([]providersync.Collection, string, error) {
	var discovered []providersync.Collection
	var err error
	if home, parseErr := url.Parse(homeURL); homeURL != "" && parseErr == nil {
		discovered, err = list(home)
	}
	if homeURL == "" || (err != nil && !errors.Is(err, providersync.ErrUnauthorized)) {
		found, discoverErr := discover()
		if discoverErr != nil {
			return nil, homeURL, discoverErr
		}
		return found.Calendars, found.Home, nil
	}
	return discovered, homeURL, err
}

func fetchDAVCollections(ctx context.Context, client *providersync.DAVClient, row sqlcgen.GetDAVConnectionRow, server *url.URL,
	snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (davFetch, error) {
	result := davFetch{listed: map[providersync.Pillar]bool{}}
	followed := map[providersync.Pillar]bool{}
	for _, collection := range snapshot {
		if davFollowed(collection) {
			followed[providersync.Pillar(collection.Pillar)] = true
		}
	}
	calendars, home, calendarErr := listDAVPillar(ctx, row.CalendarHomeUrl, func(home *url.URL) ([]providersync.Collection, error) {
		return client.Calendars(ctx, home)
	}, func() (providersync.Discovery, error) { return client.Discover(ctx, server) })
	books, bookHome, bookErr := listDAVPillar(ctx, row.AddressbookHomeUrl, func(home *url.URL) ([]providersync.Collection, error) {
		return client.AddressBooks(ctx, home)
	}, func() (providersync.Discovery, error) {
		return client.DiscoverAddressBooks(ctx, providersync.ContactsStart(row.Provider, server))
	})
	// A pillar the account does not offer, or that the credential cannot
	// read (an app password scoped to CalDAV), is skipped unless the User
	// follows one of its collections or neither pillar could be listed.
	switch {
	case calendarErr != nil && (followed[providersync.PillarCalendar] || bookErr != nil):
		return result, calendarErr
	case bookErr != nil && followed[providersync.PillarContacts]:
		return result, bookErr
	}
	if calendarErr == nil {
		result.listed[providersync.PillarCalendar], result.home = true, home
		result.discovered = append(result.discovered, calendars...)
	}
	if bookErr == nil {
		result.listed[providersync.PillarContacts], result.bookHome = true, bookHome
		result.discovered = append(result.discovered, books...)
	}
	listed := make(map[string]providersync.Collection, len(result.discovered))
	for _, c := range result.discovered {
		listed[c.Href] = c
	}
	for _, collection := range snapshot {
		remote, available := listed[collection.Href]
		if !davFollowed(collection) || !available || string(remote.Pillar) != collection.Pillar {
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
		objects, err := client.Multiget(ctx, providersync.Pillar(collection.Pillar), collection.Href, want)
		if err != nil {
			item.err = err
			return item
		}
		item.objects = objects
	}
	return item
}

type davSyncCounts struct {
	calendarItems int64
	contactItems  int64
	errors        int64
}

// applyDAVFetch commits one sync. It returns how many Calendars and Address
// Books need the User's attention, plus aggregate counts of applied items and
// collection errors for Instance monitoring.
func applyDAVFetch(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.GetDAVConnectionRow, fetched davFetch) (int, int, davSyncCounts, error) {
	if fetched.label != "" && fetched.label != row.AccountLabel {
		if err := q.SetDAVAccountLabel(ctx, sqlcgen.SetDAVAccountLabelParams{AccountLabel: fetched.label, ConnectionID: row.ID}); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	if fetched.home != "" && fetched.home != row.CalendarHomeUrl {
		if err := q.SetDAVCalendarHome(ctx, sqlcgen.SetDAVCalendarHomeParams{CalendarHomeUrl: fetched.home, ConnectionID: row.ID}); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	if fetched.bookHome != "" && fetched.bookHome != row.AddressbookHomeUrl {
		if err := q.SetDAVAddressBookHome(ctx, sqlcgen.SetDAVAddressBookHomeParams{AddressbookHomeUrl: fetched.bookHome, ConnectionID: row.ID}); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	if missing := fetched.contactsScopeMissing; missing != nil && *missing != row.ContactsScopeMissing {
		if err := q.SetDAVContactsScopeMissing(ctx, sqlcgen.SetDAVContactsScopeMissingParams{ContactsScopeMissing: *missing, ConnectionID: row.ID}); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	listed := make(map[string]bool, len(fetched.discovered))
	for _, remote := range fetched.discovered {
		listed[remote.Href] = true
		collection, err := upsertDAVCollection(ctx, q, row.WorkspaceID, row.ID, remote)
		if err != nil {
			return 0, 0, davSyncCounts{}, err
		}
		if collection.Pillar != string(remote.Pillar) {
			continue // One URL cannot serve both pillars; keep the first.
		}
		if err := applyRemoteDisplay(ctx, deps, q, collection); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
		if err := applyRemoteAddressBookName(ctx, deps, q, collection); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
		if err := applyDAVAccess(ctx, deps, q, collection, davAccountReadOnly(row.ReadOnly, row.GrantReadOnly)); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: row.WorkspaceID, ConnectionID: row.ID})
	if err != nil {
		return 0, 0, davSyncCounts{}, err
	}
	current := make(map[string]sqlcgen.DavCollection, len(collections))
	for _, collection := range collections {
		current[collection.ID] = collection
		switch {
		case listed[collection.Href] || !fetched.listed[providersync.Pillar(collection.Pillar)]:
		case !davFollowed(collection):
			// Nothing local depends on a collection nobody followed.
			if err := q.DeleteDAVCollection(ctx, sqlcgen.DeleteDAVCollectionParams{WorkspaceID: row.WorkspaceID, ID: collection.ID}); err != nil {
				return 0, 0, davSyncCounts{}, err
			}
		case collection.Available:
			// Keep the cached copy until the User removes it.
			if err := q.MarkDAVCollectionUnavailable(ctx, sqlcgen.MarkDAVCollectionUnavailableParams{WorkspaceID: row.WorkspaceID, ID: collection.ID}); err != nil {
				return 0, 0, davSyncCounts{}, err
			}
		}
	}
	calendars, books := 0, 0
	var counts davSyncCounts
	for _, item := range fetched.collections {
		collection, ok := current[item.collection.ID]
		if !ok || collection.CalendarID != item.collection.CalendarID || collection.AddressBookID != item.collection.AddressBookID {
			continue // Unfollowed or followed again during the fetch.
		}
		if davContacts(collection) {
			state, err := applyFetchedAddressBook(ctx, deps, q, collection, item)
			if err != nil {
				return 0, 0, davSyncCounts{}, err
			}
			if state != "" {
				books++
			}
			switch {
			case item.err != nil:
				counts.errors++
			case !item.unchanged && state != stateEmptyGuard:
				counts.contactItems += int64(len(item.objects) + len(item.removed))
			}
			continue
		}
		state, err := applyFetchedCollection(ctx, deps, q, collection, item)
		if err != nil {
			return 0, 0, davSyncCounts{}, err
		}
		if state != "" {
			calendars++
		}
		switch {
		case item.err != nil:
			counts.errors++
		case !item.unchanged && state != stateEmptyGuard:
			counts.calendarItems += int64(len(item.objects) + len(item.removed))
		}
	}
	return calendars, books, counts, nil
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
	pending, err := pendingPushes(ctx, q, collection.ID)
	if err != nil {
		return "", err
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
		// A provider change to a member with an unsent local change is a
		// collision: the provider copy stays live and the local edit is kept.
		if settled, err := settleIncoming(ctx, deps, q, collection, pending, object.Href, &object); settled || err != nil {
			if err != nil {
				return "", err
			}
			if kept, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{CollectionID: collection.ID, Href: object.Href}); err == nil && kept.EventID.Valid {
				attached[kept.EventID.String] = true
			}
			continue
		}
		ok, err := applyRemoteObject(ctx, deps, q, collection, calendarID, stored, object, attached)
		if err != nil {
			return "", err
		}
		if !ok {
			skipped++
		}
		if err := refreshFetchedConflicts(ctx, q, collection.ID, object); err != nil {
			return "", err
		}
	}
	for _, href := range removed {
		object := stored[href]
		if settled, err := settleIncoming(ctx, deps, q, collection, pending, href, nil); settled || err != nil {
			if err != nil {
				return "", err
			}
			continue
		}
		if err := q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: href}); err != nil {
			return "", err
		}
		if err := refreshConflicts(ctx, q, collection.ID, href, "", "", ""); err != nil {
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
		calSvc, err := requireCalendarService(deps)
		if err != nil {
			return "", err
		}
		if err := calSvc.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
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

// refreshFetchedConflicts shows a fetched provider copy in the open conflicts
// of its member, linked to the event that now mirrors it.
func refreshFetchedConflicts(ctx context.Context, q *sqlcgen.Queries, collectionID string, object providersync.Object) error {
	mirror, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{CollectionID: collectionID, Href: object.Href})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return refreshConflicts(ctx, q, collectionID, object.Href, calendar.NormalizeRemote(object.Data), object.ETag, mirror.EventID.String)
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
	calSvc, err := requireCalendarService(deps)
	if err != nil {
		return false, err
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
				if err := calSvc.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
					return false, err
				}
			}
			event = match
		case errors.Is(err, sql.ErrNoRows):
			if event.ID != "" {
				if err := calSvc.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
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
		if event, err = calSvc.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), collection.WorkspaceID, calendarID, eventID, "", payload); err != nil {
			return false, err
		}
	} else if event.Ical != payload.Raw {
		if event, err = calSvc.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), event, calendarID, payload); err != nil {
			return false, err
		}
	}
	attached[event.ID] = true
	record.Kind, record.EventID = "event", sql.NullString{String: event.ID, Valid: true}
	return true, q.UpsertDAVObject(ctx, record)
}
