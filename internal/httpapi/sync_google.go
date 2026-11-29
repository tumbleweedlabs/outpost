package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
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
			account, err = readDAVAccount(ctx, deps, q, p.WorkspaceID, p.UserID, davAccountInput{
				Provider: providersync.ProviderGoogle, OAuthGrantID: in.Body.OAuthGrantID,
			})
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
		client := providersync.NewGoogleClient(policy, account.server, davAuthorizer(account.authKind, account.credential))
		calendars, err := client.Calendars(ctx)
		if err != nil {
			return nil, NewProblem(422, "google_discovery_failed", err.Error())
		}
		out := &davDiscoverOutput{CacheControl: privateCalendar}
		out.Body.AddressBooks = []DiscoveredAddressBook{} // Google contacts are not synced.
		out.Body.Calendars = make([]DiscoveredCalendar, 0, len(calendars))
		for _, c := range calendars {
			name := c.Name()
			if len([]rune(name)) > 128 {
				name = string([]rune(name)[:128])
			}
			out.Body.Calendars = append(out.Body.Calendars, DiscoveredCalendar{
				Href: client.CalendarHref(c.ID), Name: name, Color: providersync.NormalizeColor(c.BackgroundColor), Writable: c.Writable(),
			})
		}
		return out, nil
	})

	create := syncOperation("createGoogleConnection", http.MethodPost, syncConnectionsPath+"/google", "Connect a Google account and follow Calendars")
	create.DefaultStatus = http.StatusAccepted
	create.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, false, false, creationOptions{protectRequestHash: true})}
	huma.Register(api, create, func(ctx context.Context, in *struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false"`
		Body           struct {
			OAuthGrantID string               `json:"oauth_grant_id" minLength:"1" maxLength:"64" doc:"Completed Google sign-in from the shared OAuth flow."`
			Calendars    []DiscoveredCalendar `json:"calendars" maxItems:"200" doc:"Calendars from discovery to follow. Others stay available in Settings."`
		}
	}) (*syncJobOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		q := creationQueries(ctx)
		account, err := readDAVAccount(ctx, deps, q, p.WorkspaceID, p.UserID, davAccountInput{
			Provider: providersync.ProviderGoogle, OAuthGrantID: in.Body.OAuthGrantID,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return connectProviderAccount(ctx, deps, q, p, googleKind, account, in.Body.Calendars, nil)
	})
}

// googleItemUpdate is the change to a collection's stored Google pieces.
type googleItemUpdate struct {
	replace bool // drop every stored piece first
	upserts []providersync.GoogleEvent
	deletes []string
}

// googleRemindersTag summarizes a calendar's default reminders, which events
// that use the defaults inherit.
func googleRemindersTag(defaults []providersync.GoogleReminder) string {
	data, _ := json.Marshal(defaults)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:8])
}

// fetchGoogleCollections lists the account's calendars and the changes of
// every followed one. known maps each followed collection's object hrefs to
// the etags already applied.
func fetchGoogleCollections(ctx context.Context, deps Dependencies, client *providersync.GoogleClient,
	snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (davFetch, error) {
	// A Google account only has Calendars; it never lists Address Books.
	result := davFetch{discovered: []providersync.Collection{}, listed: map[providersync.Pillar]bool{}}
	calendars, err := client.Calendars(ctx)
	if err != nil {
		return result, err
	}
	result.listed[providersync.PillarCalendar] = true
	listed := make(map[string]providersync.GoogleCalendar, len(calendars))
	for _, c := range calendars {
		href := client.CalendarHref(c.ID)
		listed[href] = c
		result.discovered = append(result.discovered, providersync.Collection{
			Pillar: providersync.PillarCalendar, Href: href, Name: c.Name(), Color: providersync.NormalizeColor(c.BackgroundColor), Writable: c.Writable(),
			CTag: googleRemindersTag(c.DefaultReminders),
		})
		if c.Primary {
			result.label = c.ID // Google names the primary calendar after the account address.
		}
	}
	for _, collection := range snapshot {
		remote, available := listed[collection.Href]
		if !collection.CalendarID.Valid || !available || collection.Pillar != string(providersync.PillarCalendar) {
			continue
		}
		item := fetchGoogleCollection(ctx, deps, client, collection, remote, result.label, known[collection.ID])
		if errors.Is(item.err, providersync.ErrUnauthorized) {
			return result, item.err
		}
		result.collections = append(result.collections, item)
	}
	return result, nil
}

// fetchGoogleCollection reads one calendar's changes and rebuilds its
// iCalendar objects from the stored pieces merged with those changes. The
// result always lists every object, so the shared apply step removes what
// disappeared and the empty-collection guard sees the whole Calendar.
func fetchGoogleCollection(ctx context.Context, deps Dependencies, client *providersync.GoogleClient,
	collection sqlcgen.DavCollection, remote providersync.GoogleCalendar, account string, known map[string]string) fetchedCollection {
	item := fetchedCollection{collection: collection, ctag: googleRemindersTag(remote.DefaultReminders), full: true}
	rows, err := deps.Store().Queries().ListGoogleItems(ctx, collection.ID)
	if err != nil {
		item.err = errors.New("Could not read the saved Google events.")
		return item
	}
	token := collection.SyncToken
	changes, err := client.Events(ctx, collection.Href, token)
	full := token == ""
	if (errors.Is(err, providersync.ErrInvalidSyncToken) || errors.Is(err, providersync.ErrTooManyChanges)) && token != "" {
		// Google expired the cursor, or too much changed since it: list
		// everything and reconcile by UID.
		changes, err = client.Events(ctx, collection.Href, "")
		full = true
	}
	if err != nil {
		item.err = err
		return item
	}
	item.token = changes.Token

	items := make(map[string]providersync.GoogleEvent)
	update := &googleItemUpdate{replace: full}
	if !full {
		for _, row := range rows {
			var event providersync.GoogleEvent
			if json.Unmarshal([]byte(row.Data), &event) != nil {
				continue
			}
			event.ID, event.ICalUID = row.GoogleID, row.IcalUid
			items[event.ID] = event
		}
	}
	changed, deleted := mergeGoogleChanges(items, changes.Events)
	if len(items) > providersync.MaxCollectionMembers {
		item.err = errors.New("This Google Calendar has more events than Outpost follows (" + strconv.Itoa(providersync.MaxCollectionMembers) + ").")
		return item
	}
	if full {
		changed = make(map[string]bool, len(items))
		for googleID := range items {
			changed[googleID] = true
		}
	}
	for googleID := range changed {
		update.upserts = append(update.upserts, items[googleID])
	}
	for googleID := range deleted {
		update.deletes = append(update.deletes, googleID)
	}
	slices.SortFunc(update.upserts, func(a, b providersync.GoogleEvent) int { return strings.Compare(a.ID, b.ID) })
	slices.Sort(update.deletes)
	item.google = update

	groups := make(map[string][]providersync.GoogleEvent)
	for _, event := range items {
		groups[event.ICalUID] = append(groups[event.ICalUID], event)
	}
	uids := make([]string, 0, len(groups))
	for uid := range groups {
		uids = append(uids, uid)
	}
	slices.Sort(uids)
	item.members = []providersync.Member{}
	for _, uid := range uids {
		for _, object := range providersync.GoogleObjects(groups[uid], remote.DefaultReminders, account) {
			item.members = append(item.members, providersync.Member{Href: object.Href, ETag: object.ETag})
			if etag, ok := known[object.Href]; !ok || etag != object.ETag {
				item.objects = append(item.objects, object)
			}
		}
	}
	return item
}

// mergeGoogleChanges applies one events.list result to the stored pieces in
// items. Deleting a series deletes its instances; a cancelled instance is
// kept because it becomes the series' EXDATE. It returns the pieces to store
// and to delete.
func mergeGoogleChanges(items map[string]providersync.GoogleEvent, events []providersync.GoogleEvent) (map[string]bool, map[string]bool) {
	changed := make(map[string]bool)
	deleted := make(map[string]bool)
	drop := func(googleID string) {
		delete(items, googleID)
		delete(changed, googleID)
		deleted[googleID] = true
	}
	for _, event := range events {
		previous, had := items[event.ID]
		if event.Cancelled() {
			// Google may send only the id and status of a deleted event.
			if had && previous.Instance() {
				if event.RecurringEventID == "" {
					event.RecurringEventID = previous.RecurringEventID
				}
				if event.OriginalStartTime == nil {
					event.OriginalStartTime = previous.OriginalStartTime
				}
			}
			if !event.Instance() {
				if had {
					drop(event.ID)
				}
				for googleID, other := range items {
					if other.RecurringEventID == event.ID {
						drop(googleID)
					}
				}
				continue
			}
		}
		if event.ICalUID == "" && had {
			event.ICalUID = previous.ICalUID
		}
		if event.ICalUID == "" && event.RecurringEventID != "" {
			event.ICalUID = items[event.RecurringEventID].ICalUID
		}
		if event.ICalUID == "" {
			event.ICalUID = event.ID + "@google.com"
		}
		items[event.ID] = event
		changed[event.ID] = true
		delete(deleted, event.ID)
	}
	for googleID, event := range items {
		if !event.Instance() {
			continue
		}
		master, ok := items[event.RecurringEventID]
		switch {
		case !ok && event.Cancelled():
			// A deleted occurrence of a series this account cannot see.
			drop(googleID)
		case ok && master.ICalUID != event.ICalUID:
			// A series master that arrived after its instances names their UID.
			event.ICalUID = master.ICalUID
			items[googleID] = event
			changed[googleID] = true
		}
	}
	return changed, deleted
}

// applyGoogleItems stores the Google pieces behind an applied sync result.
func applyGoogleItems(ctx context.Context, q *sqlcgen.Queries, collectionID string, update googleItemUpdate) error {
	if update.replace {
		if err := q.DeleteGoogleItems(ctx, collectionID); err != nil {
			return err
		}
	}
	for _, event := range update.upserts {
		data, err := json.Marshal(event)
		if err != nil {
			return err
		}
		if err := q.UpsertGoogleItem(ctx, sqlcgen.UpsertGoogleItemParams{
			CollectionID: collectionID, GoogleID: event.ID, IcalUid: event.ICalUID, Data: string(data),
		}); err != nil {
			return err
		}
	}
	for _, googleID := range update.deletes {
		if err := q.DeleteGoogleItem(ctx, sqlcgen.DeleteGoogleItemParams{CollectionID: collectionID, GoogleID: googleID}); err != nil {
			return err
		}
	}
	return nil
}
