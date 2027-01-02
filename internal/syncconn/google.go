package syncconn

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

var errGoogleContactsNotAsked = errors.New("Outpost's Google sign-in option no longer asks for contacts. Ask an Admin to add the Contacts scope, then sign in again.")

// DiscoverGoogle tests a completed Google OAuth sign-in and lists its
// Calendars and Contacts access status.
func (s *Service) DiscoverGoogle(ctx context.Context, p *authctx.Principal, oauthGrantID string) (GoogleDiscoverResult, error) {
	var out GoogleDiscoverResult
	account, policy, err := s.PrepareAccountForDiscovery(ctx, p, AccountInput{
		Provider: providersync.ProviderGoogle, OAuthGrantID: oauthGrantID,
	})
	if err != nil {
		return out, err
	}
	release, ok := s.BeginUserTest(p.UserID)
	if !ok {
		return out, httpx.NewProblem(429, "feed_test_busy", "Another connection test is still running. Try again when it finishes.")
	}
	defer release()
	client := providersync.NewGoogleClient(policy, account.Server, Authorizer(account.AuthKind, account.Credential))
	calendars, err := client.Calendars(ctx)
	if err != nil {
		return out, httpx.NewProblem(422, "google_discovery_failed", err.Error())
	}
	out.AddressBooks = []DiscoveredAddressBook{}
	out.ContactsAccess, out.ContactsDetail = googleContactsAccess(ctx, client, account.App)
	if out.ContactsAccess == ContactsAvailable {
		out.AddressBooks = append(out.AddressBooks, DiscoveredAddressBook{Href: client.ContactsHref(), Name: providersync.GoogleContactsName})
	}
	out.Calendars = make([]DiscoveredCalendar, 0, len(calendars))
	for _, c := range calendars {
		name := c.Name()
		if len([]rune(name)) > 128 {
			name = string([]rune(name)[:128])
		}
		out.Calendars = append(out.Calendars, DiscoveredCalendar{
			Href: client.CalendarHref(c.ID), Name: name, Color: providersync.NormalizeColor(c.BackgroundColor), Writable: c.Writable(),
		})
	}
	return out, nil
}

// ConnectGoogleTx connects a signed-in Google account and follows the chosen
// Calendars and Google Contacts Address Book inside the caller's creation
// transaction.
func (s *Service) ConnectGoogleTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, oauthGrantID string, calendars []DiscoveredCalendar, books []DiscoveredAddressBook) (string, error) {
	if p == nil {
		return "", authctx.ErrUnauthenticated
	}
	account, err := s.ReadAccountTx(ctx, q, p.WorkspaceID, p.UserID, AccountInput{
		Provider: providersync.ProviderGoogle, OAuthGrantID: oauthGrantID,
	})
	if err != nil {
		return "", err
	}
	for _, book := range books {
		if account.App == nil || !GoogleAppAsksForContacts(account.App.Scopes) || book.Href != providersync.GoogleContactsHref(account.Server) {
			return "", httpx.NewProblem(422, "invalid_address_book_selection", "Choose Address Books from the connection test.")
		}
	}
	return s.ConnectAccountTx(ctx, q, p, KindGoogle, account, calendars, books)
}

// CreateGoogleCalendar creates a new Calendar in a connected Google account
// and immediately follows it in Outpost. Google assigns the calendar's ID, so
// this asks Google directly instead of queueing.
func (s *Service) CreateGoogleCalendar(ctx context.Context, p *authctx.Principal, connectionID, rawName string) (CollectionResource, error) {
	name := strings.TrimSpace(rawName)
	if name == "" {
		return CollectionResource{}, httpx.NewProblem(422, "invalid_calendar", "Enter a Calendar name.")
	}
	if p == nil {
		return CollectionResource{}, authctx.ErrUnauthenticated
	}
	var row sqlcgen.GetDAVConnectionRow
	var settings sqlcgen.SyncProviderSetting
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorize(ctx, q, p, false, false); err != nil {
			return err
		}
		kind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: p.WorkspaceID, ID: connectionID})
		if err != nil {
			return err
		}
		if kind != KindGoogle {
			return httpx.NewProblem(409, "unsupported_provider", "Only Google accounts can create Calendars from Outpost.")
		}
		if row, err = q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: p.WorkspaceID, ID: connectionID}); err != nil {
			return err
		}
		switch {
		case row.CredentialCipher == "" || row.State == StateReauthorize:
			return httpx.NewProblem(409, "reauthorization_required", "Reauthorize the connection before creating a Calendar.")
		case row.GrantReadOnly:
			return httpx.NewProblem(409, "read_only_provider", "Outpost can only read this Google account. Reauthorize it to create Calendars.")
		case row.ReadOnly:
			return httpx.NewProblem(409, "read_only_provider", "Allow changes to this account before creating a Calendar.")
		}
		settings, err = q.GetSyncProviderSettings(ctx)
		return err
	})
	if err != nil {
		return CollectionResource{}, calendar.MapError(err)
	}
	session, err := s.OpenSession(ctx, settings, row)
	if err != nil {
		return CollectionResource{}, googleCalendarError(err)
	}
	if !providersync.GoogleGrantCalendars(session.Credential.Scope) {
		return CollectionResource{}, httpx.NewProblem(409, "read_only_provider", "This Google sign-in can change events but not create Calendars. Reauthorize it with full Calendar access.")
	}
	var created providersync.Collection
	err = session.DoGoogle(ctx, func(client *providersync.GoogleClient) error {
		c, err := client.InsertCalendar(ctx, name, "")
		if err != nil {
			return err
		}
		if c.Summary == "" {
			c.Summary = name
		}
		created = providersync.Collection{
			Pillar: providersync.PillarCalendar, Href: client.CalendarHref(c.ID), Name: c.Name(),
			Color: providersync.NormalizeColor(c.BackgroundColor), Writable: true,
		}
		return nil
	})
	if err != nil {
		return CollectionResource{}, googleCalendarError(err)
	}
	return s.FollowCreatedCalendar(ctx, p, row.ID, created)
}

// googleCalendarError explains a failed request to Google to the User.
func googleCalendarError(err error) error {
	var rejected providersync.RejectedError
	switch {
	case errors.Is(err, providersync.ErrUnauthorized):
		return httpx.NewProblem(409, "reauthorization_required", "Google no longer accepts this sign-in. Reauthorize the connection.")
	case errors.As(err, &rejected):
		return httpx.NewProblem(409, "provider_rejected", rejected.Error())
	case errors.Is(err, sql.ErrNoRows):
		return httpx.NewProblem(404, "not_found", "Calendar item not found.")
	}
	return httpx.NewProblem(502, "provider_unavailable", "Google Calendar could not be reached. Try again later.")
}

// googleAccountChanged checks that reauthorizing a Google connection signed in
// to the account it already follows. Google's account chooser lets a User pick
// another account, which would mix two accounts' Calendars in one connection.
// The account is known once a sync has named it after the primary calendar.
func (s *Service) googleAccountChanged(ctx context.Context, policy outbound.Policy,
	app provideroauth.Application, grant provideroauth.Grant, accessToken string) string {
	row, err := s.store.Queries().GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: grant.WorkspaceID, ID: grant.ConnectionID})
	if err != nil {
		return "expired"
	}
	if row.Kind != KindGoogle || row.LastSuccessAt == "" || !strings.Contains(row.AccountLabel, "@") {
		return ""
	}
	server, err := OAuthServer(app)
	if err != nil {
		return "unavailable"
	}
	calendars, err := providersync.NewGoogleClient(policy, server, providersync.BearerToken(accessToken)).Calendars(ctx)
	if err != nil {
		return "unavailable"
	}
	for _, c := range calendars {
		if c.Primary {
			if c.ID == row.AccountLabel {
				return ""
			}
			break
		}
	}
	return "account"
}

// googleContactsAccess checks whether a signed-in Google account lets Outpost
// read its contacts. Contacts are optional: Calendars connect either way.
func googleContactsAccess(ctx context.Context, client *providersync.GoogleClient, app *provideroauth.Application) (string, string) {
	if app == nil || !GoogleAppAsksForContacts(app.Scopes) {
		return ContactsAdminRequired, ""
	}
	_, err := client.ContactGroups(ctx)
	switch {
	case err == nil:
		return ContactsAvailable, ""
	case errors.Is(err, providersync.ErrContactsScope):
		return ContactsSignInAgain, ""
	default:
		return ContactsUnavailable, err.Error()
	}
}

// googleContactUpdate is the change to an Address Book's stored Google
// contacts.
type googleContactUpdate struct {
	replace bool // drop every stored contact first
	upserts []providersync.GoogleContact
	deletes []string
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

// googleSyncWriteBatch bounds how many events or items are persisted in a
// single SQLite write transaction during Google Calendar sync so other Apps
// (Email, Notes, Drive) never stall behind one giant transaction.
const googleSyncWriteBatch = 200

var (
	errGoogleConnectionFenced      = errors.New("google connection fenced")
	errGoogleCollectionUnfollowed  = errors.New("google collection unfollowed")
	errGoogleOutboundPolicyChanged = errors.New("The Instance outbound policy changed during refresh. Try Sync now again.")
)

// googleProviderError marks an error returned by the Google Calendar HTTP
// client (as opposed to an internal SQLite/DB error) so syncGoogleCalendar
// records only provider/transport failures on the collection while letting
// internal storage errors fail the sync job cleanly.
type googleProviderError struct{ err error }

func (e googleProviderError) Error() string { return e.err.Error() }
func (e googleProviderError) Unwrap() error { return e.err }

// googleInternalError marks an internal storage error during streaming Google
// Calendar sync so runDAVJob fails the job rather than showing raw database
// errors in collection or connection details.
type googleInternalError struct{ err error }

func (e googleInternalError) Error() string { return e.err.Error() }
func (e googleInternalError) Unwrap() error { return e.err }

func isGoogleConnectionAbort(err error) bool {
	var internalErr googleInternalError
	return errors.Is(err, providersync.ErrUnauthorized) ||
		errors.Is(err, jobs.ErrLeaseLost) ||
		errors.Is(err, errGoogleConnectionFenced) ||
		errors.Is(err, errGoogleOutboundPolicyChanged) ||
		errors.As(err, &internalErr)
}

type googleSyncFence struct {
	job          jobs.Job
	connectionID string
	session      *Session
	settings     sqlcgen.SyncProviderSetting
}

func (s *Service) googleCollectionWriteTx(
	ctx context.Context,
	fence googleSyncFence,
	collection sqlcgen.DavCollection,
	fn func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error,
) error {
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		ok, err := s.davJobCurrent(ctx, q, fence.job, fence.connectionID, fence.session.Cipher)
		if err != nil {
			return err
		}
		if !ok {
			return errGoogleConnectionFenced
		}
		latest, err := q.GetSyncProviderSettings(ctx)
		if err != nil {
			return err
		}
		if fence.settings.Revision != latest.Revision && fence.settings.PrivateOriginsJson != latest.PrivateOriginsJson {
			return errGoogleOutboundPolicyChanged
		}
		fresh, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{
			WorkspaceID: collection.WorkspaceID,
			ID:          collection.ID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return errGoogleCollectionUnfollowed
		}
		if err != nil {
			return err
		}
		if fresh.CalendarID != collection.CalendarID || !fresh.CalendarID.Valid {
			return errGoogleCollectionUnfollowed
		}
		return fn(ctx, q, fresh)
	})
	if err == nil ||
		errors.Is(err, jobs.ErrLeaseLost) ||
		errors.Is(err, errGoogleConnectionFenced) ||
		errors.Is(err, errGoogleCollectionUnfollowed) ||
		errors.Is(err, errGoogleOutboundPolicyChanged) {
		return err
	}
	return googleInternalError{err: err}
}

func (s *Service) fetchGoogleAndSyncChannels(ctx context.Context, job jobs.Job, session *Session, settings sqlcgen.SyncProviderSetting,
	row sqlcgen.GetDAVConnectionRow, snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (FetchResult, error) {
	fence := googleSyncFence{job: job, connectionID: row.ID, session: session, settings: settings}
	var fetched FetchResult
	err := session.DoGoogle(ctx, func(client *providersync.GoogleClient) error {
		var err error
		fetched, err = s.fetchGoogleCollections(ctx, fence, client, row.AccountLabel, GoogleAppAsksForContacts(session.App.Scopes),
			providersync.GoogleGrantContactWrites(session.Credential.Scope), snapshot, known)
		if err != nil {
			return err
		}
		s.syncGoogleChannels(ctx, client, settings, row, fetched)
		return nil
	})
	return fetched, err
}

// fetchGoogleCollections lists the account's calendars and Address Book and
// syncs every followed one. Google Calendars stream page by page in bounded
// SQLite write batches; Google Contacts still reconciles through FetchResult.
func (s *Service) fetchGoogleCollections(ctx context.Context, fence googleSyncFence, client *providersync.GoogleClient, accountLabel string,
	contacts, contactWrites bool, snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (FetchResult, error) {
	result := FetchResult{Discovered: []providersync.Collection{}, Listed: map[providersync.Pillar]bool{}}
	calendars, err := client.Calendars(ctx)
	if err != nil {
		return result, err
	}
	result.Listed[providersync.PillarCalendar] = true
	listed := make(map[string]providersync.GoogleCalendar, len(calendars))
	for _, c := range calendars {
		href := client.CalendarHref(c.ID)
		listed[href] = c
		result.Discovered = append(result.Discovered, providersync.Collection{
			Pillar: providersync.PillarCalendar, Href: href, Name: c.Name(), Color: providersync.NormalizeColor(c.BackgroundColor), Writable: c.Writable(),
			CTag: googleRemindersTag(c.DefaultReminders),
		})
		if c.Primary {
			result.Label = c.ID // Google names the primary calendar after the account address.
		}
	}
	account := result.Label
	if account == "" {
		account = accountLabel
	}
	for _, collection := range snapshot {
		remote, available := listed[collection.Href]
		if !collection.CalendarID.Valid || !available || collection.Pillar != string(providersync.PillarCalendar) {
			continue
		}
		item, err := s.syncGoogleCalendar(ctx, fence, client, collection, remote, account)
		if errors.Is(err, errGoogleCollectionUnfollowed) {
			continue
		}
		if err != nil {
			return result, err
		}
		result.Collections = append(result.Collections, item)
	}
	if err := s.fetchGoogleAddressBook(ctx, client, contacts, contactWrites, snapshot, known, &result); err != nil {
		return result, err
	}
	return result, nil
}

// fetchGoogleAddressBook adds the account's one Address Book, Google
// Contacts, to a fetch. Contacts need their own scope, which older sign-ins
// lack: without it the Address Book is neither listed nor removed, and the
// connection records that signing in again would add it. It is writable only
// when the account granted the full Contacts scope.
func (s *Service) fetchGoogleAddressBook(ctx context.Context, client *providersync.GoogleClient, contacts, contactWrites bool,
	snapshot []sqlcgen.DavCollection, known map[string]map[string]string, result *FetchResult) error {
	href := client.ContactsHref()
	var followed *sqlcgen.DavCollection
	for i, collection := range snapshot {
		if collection.Pillar == string(providersync.PillarContacts) && collection.Href == href && collection.AddressBookID.Valid {
			followed = &snapshot[i]
		}
	}
	if !contacts {
		// The token cannot read contacts, so Google is not asked.
		if followed != nil {
			result.Collections = append(result.Collections, FetchedCollection{Collection: *followed, Err: errGoogleContactsNotAsked})
		}
		return nil
	}
	groups, err := client.ContactGroups(ctx)
	if errors.Is(err, providersync.ErrUnauthorized) {
		return err
	}
	missing := errors.Is(err, providersync.ErrContactsScope)
	if err == nil || missing {
		result.ContactsScopeMissing = &missing
	}
	if err != nil {
		if followed != nil {
			result.Collections = append(result.Collections, FetchedCollection{Collection: *followed, Err: err})
		}
		return nil
	}
	result.Listed[providersync.PillarContacts] = true
	result.Discovered = append(result.Discovered, providersync.Collection{
		Pillar: providersync.PillarContacts, Href: href, Name: providersync.GoogleContactsName, Writable: contactWrites,
	})
	if followed == nil {
		return nil
	}
	item := s.fetchGoogleContacts(ctx, client, *followed, groups, known[followed.ID])
	if errors.Is(item.Err, providersync.ErrUnauthorized) {
		return item.Err
	}
	result.Collections = append(result.Collections, item)
	return nil
}

// fetchGoogleContacts reads the account's contact changes and rebuilds every
// card from the stored contacts merged with them, like fetchGoogleCollection.
// Cards keep their hrefs and UIDs across full listings, so an expired cursor
// relists and matches the Contacts Outpost already has.
func (s *Service) fetchGoogleContacts(ctx context.Context, client *providersync.GoogleClient,
	collection sqlcgen.DavCollection, groups []providersync.GoogleContactGroup, known map[string]string) FetchedCollection {
	item := FetchedCollection{Collection: collection, Full: true}
	rows, err := s.store.Queries().ListGoogleContacts(ctx, collection.ID)
	if err != nil {
		item.Err = errors.New("Could not read the saved Google contacts.")
		return item
	}
	token := collection.SyncToken
	changes, err := client.Contacts(ctx, token)
	full := token == ""
	if (errors.Is(err, providersync.ErrInvalidSyncToken) || errors.Is(err, providersync.ErrTooManyChanges)) && token != "" {
		changes, err = client.Contacts(ctx, "")
		full = true
	}
	if err != nil {
		item.Err = err
		return item
	}
	item.Token = changes.Token

	people := make(map[string]providersync.GoogleContact)
	if !full {
		for _, row := range rows {
			var person providersync.GoogleContact
			if json.Unmarshal([]byte(row.Data), &person) != nil {
				continue
			}
			person.ResourceName = row.ResourceName
			people[person.ResourceName] = person
		}
	}
	changed, deleted := make(map[string]bool), make(map[string]bool)
	for _, person := range changes.Contacts {
		if person.Deleted() {
			delete(people, person.ResourceName)
			delete(changed, person.ResourceName)
			deleted[person.ResourceName] = true
			continue
		}
		people[person.ResourceName] = person
		changed[person.ResourceName] = true
		delete(deleted, person.ResourceName)
	}
	if len(people) > providersync.MaxCollectionMembers {
		item.Err = errors.New("This Google account has more contacts than Outpost follows (" + strconv.Itoa(providersync.MaxCollectionMembers) + ").")
		return item
	}
	update := googleContactUpdate{replace: full}
	list := make([]providersync.GoogleContact, 0, len(people))
	for name, person := range people {
		list = append(list, person)
		if full || changed[name] {
			update.upserts = append(update.upserts, person)
		}
	}
	if !full {
		for name := range deleted {
			update.deletes = append(update.deletes, name)
		}
	}
	slices.SortFunc(update.upserts, func(a, b providersync.GoogleContact) int { return strings.Compare(a.ResourceName, b.ResourceName) })
	slices.Sort(update.deletes)
	item.AfterApplyTx = func(ctx context.Context, q *sqlcgen.Queries) error {
		return applyGoogleContacts(ctx, q, collection.ID, update)
	}

	item.Members = []providersync.Member{}
	for _, object := range providersync.GoogleCards(client.PeopleBase(), list, groups) {
		item.Members = append(item.Members, providersync.Member{Href: object.Href, ETag: object.ETag})
		if etag, ok := known[object.Href]; !ok || etag != object.ETag {
			item.Objects = append(item.Objects, object)
		}
	}
	return item
}

// applyGoogleContacts stores the Google contacts behind an applied sync
// result.
func applyGoogleContacts(ctx context.Context, q *sqlcgen.Queries, collectionID string, update googleContactUpdate) error {
	if update.replace {
		if err := q.DeleteGoogleContacts(ctx, collectionID); err != nil {
			return err
		}
	}
	for _, person := range update.upserts {
		data, err := person.Data()
		if err != nil {
			return err
		}
		if err := q.UpsertGoogleContact(ctx, sqlcgen.UpsertGoogleContactParams{
			CollectionID: collectionID, ResourceName: person.ResourceName, Data: string(data),
		}); err != nil {
			return err
		}
	}
	for _, name := range update.deletes {
		if err := q.DeleteGoogleContact(ctx, sqlcgen.DeleteGoogleContactParams{CollectionID: collectionID, ResourceName: name}); err != nil {
			return err
		}
	}
	return nil
}

// syncGoogleCalendar syncs one followed Google Calendar directly in bounded
// SQLite write batches. When a syncToken is saved, it performs a scoped
// incremental sync touching only the iCalUIDs in the delta; on an empty token
// or HTTP 410 (ErrInvalidSyncToken), it streams a full listing page by page.
func (s *Service) syncGoogleCalendar(
	ctx context.Context,
	fence googleSyncFence,
	client *providersync.GoogleClient,
	collection sqlcgen.DavCollection,
	remote providersync.GoogleCalendar,
	account string,
) (FetchedCollection, error) {
	ctag := googleRemindersTag(remote.DefaultReminders)
	item := FetchedCollection{
		Collection:     collection,
		CTag:           ctag,
		AlreadyApplied: true,
	}
	if collection.SyncToken != "" {
		res, err := s.syncGoogleCalendarIncremental(ctx, fence, client, collection, remote, account, ctag)
		var providerErr googleProviderError
		switch {
		case err == nil:
			return res, nil
		case errors.Is(err, providersync.ErrInvalidSyncToken):
			// Google expired the cursor (410 Gone): fall back to a full
			// streaming resync.
		case errors.Is(err, errGoogleCollectionUnfollowed) || isGoogleConnectionAbort(err):
			return item, err
		case errors.As(err, &providerErr):
			item.Err = providerErr.err
			return item, nil
		default:
			return item, googleInternalError{err: err}
		}
	}
	res, err := s.syncGoogleCalendarFull(ctx, fence, client, collection, remote, account, ctag)
	var providerErr googleProviderError
	switch {
	case err == nil:
		return res, nil
	case errors.Is(err, errGoogleCollectionUnfollowed) || isGoogleConnectionAbort(err):
		return item, err
	case errors.As(err, &providerErr):
		item.Err = providerErr.err
		return item, nil
	default:
		return item, googleInternalError{err: err}
	}
}

func decodeGoogleItemRow(row sqlcgen.GoogleCalendarItem) (providersync.GoogleEvent, bool) {
	var event providersync.GoogleEvent
	if json.Unmarshal([]byte(row.Data), &event) != nil {
		return providersync.GoogleEvent{}, false
	}
	event.ID, event.ICalUID = row.GoogleID, row.IcalUid
	return event, true
}

func upsertGoogleItemTx(ctx context.Context, q *sqlcgen.Queries, collectionID string, event providersync.GoogleEvent) error {
	data, err := event.Data()
	if err != nil {
		return err
	}
	return q.UpsertGoogleItem(ctx, sqlcgen.UpsertGoogleItemParams{
		CollectionID: collectionID,
		GoogleID:     event.ID,
		IcalUid:      event.ICalUID,
		Data:         string(data),
	})
}

func googleObjectHrefs(pieces []providersync.GoogleEvent) []string {
	objs := providersync.GoogleObjects(pieces, nil, "")
	hrefs := make([]string, 0, len(objs))
	for _, obj := range objs {
		hrefs = append(hrefs, obj.Href)
	}
	return hrefs
}

func googleSkippedDetail(skipped int) (string, string) {
	if skipped <= 0 {
		return "", ""
	}
	return "error", fmt.Sprintf("%d %s could not be read and %s skipped.", skipped, plural(skipped, "event", "events"), plural(skipped, "was", "were"))
}

// applyGoogleObjectTx mirrors one rebuilt Google iCalendar object if its
// digest changed from dav_objects. Returns (applied, ok, err): applied is true
// when the object differed from dav_objects and was applied or settled; ok is
// false when the object could not be read and was skipped.
func (s *Service) applyGoogleObjectTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	collection sqlcgen.DavCollection,
	accountAddress string,
	pending map[string]sqlcgen.DavPush,
	hasConflicts bool,
	object providersync.Object,
	attached, attachedTrash map[string]string,
) (bool, bool, error) {
	stored := make(map[string]sqlcgen.DavObject, 1)
	existing, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{
		CollectionID: collection.ID,
		Href:         object.Href,
	})
	switch {
	case err == nil:
		stored[existing.Href] = existing
		if existing.Etag == object.ETag {
			if existing.EventID.Valid {
				attached[existing.EventID.String] = object.Href
			}
			if existing.TrashEventID.Valid {
				attachedTrash[existing.TrashEventID.String] = object.Href
			}
			return false, true, nil
		}
	case !errors.Is(err, sql.ErrNoRows):
		return false, false, err
	}
	if settled, err := s.settleIncomingTx(ctx, q, collection, pending, object.Href, &object); settled || err != nil {
		if err != nil {
			return false, false, err
		}
		if kept, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{CollectionID: collection.ID, Href: object.Href}); err == nil {
			if kept.EventID.Valid {
				attached[kept.EventID.String] = object.Href
			}
			if kept.TrashEventID.Valid {
				attachedTrash[kept.TrashEventID.String] = object.Href
			}
		}
		return true, true, nil
	}
	ok, err := s.applyRemoteObjectTx(ctx, q, collection, collection.CalendarID.String, accountAddress, stored, object, attached, attachedTrash)
	if err != nil {
		return false, false, err
	}
	if hasConflicts {
		if err := refreshFetchedConflicts(ctx, q, collection.ID, object); err != nil {
			return false, false, err
		}
	}
	return true, ok, nil
}

// removeGoogleHrefTx deletes one mirrored dav_object and its calendar event,
// honoring pending local pushes and attached IDs.
func (s *Service) removeGoogleHrefTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	collection sqlcgen.DavCollection,
	pending map[string]sqlcgen.DavPush,
	href string,
	attached, attachedTrash map[string]string,
) (bool, error) {
	object, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{
		CollectionID: collection.ID,
		Href:         href,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if settled, err := s.settleIncomingTx(ctx, q, collection, pending, href, nil); settled || err != nil {
		return settled, err
	}
	if err := q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: href}); err != nil {
		return false, err
	}
	if err := refreshConflicts(ctx, q, collection.ID, href, "", "", ""); err != nil {
		return false, err
	}
	if object.Kind != "event" {
		return true, nil
	}
	var eventID, trashEventID string
	if object.EventID.Valid {
		if owner, claimed := attached[object.EventID.String]; !claimed || owner == href {
			eventID = object.EventID.String
		}
	}
	if object.TrashEventID.Valid {
		if owner, claimed := attachedTrash[object.TrashEventID.String]; !claimed || owner == href {
			trashEventID = object.TrashEventID.String
		}
	}
	if err := s.calendar.DeleteRemoteEventTx(ctx, q, calendar.DeleteRemoteEventInput{
		WorkspaceID:  collection.WorkspaceID,
		CalendarID:   collection.CalendarID.String,
		DavHref:      href,
		EventID:      eventID,
		TrashEventID: trashEventID,
	}); err != nil {
		return false, err
	}
	return true, nil
}

// syncGoogleCalendarFull streams events.list page by page with no arbitrary
// event count cap, committing google_calendar_items and mirrored calendar
// events in bounded SQLite write batches. Recurring series masters and
// instances (which may span different pages in any order) are persisted as
// they arrive and assembled from ListGoogleItemsForUID once all pages finish.
// Stale events are pruned only after the final page returns nextSyncToken,
// honoring the empty-collection safety guard.
func (s *Service) syncGoogleCalendarFull(
	ctx context.Context,
	fence googleSyncFence,
	client *providersync.GoogleClient,
	collection sqlcgen.DavCollection,
	remote providersync.GoogleCalendar,
	account, ctag string,
) (FetchedCollection, error) {
	item := FetchedCollection{
		Collection:     collection,
		CTag:           ctag,
		Full:           true,
		AlreadyApplied: true,
	}
	seenGoogleIDs := make(map[string]struct{})
	seenHrefs := make(map[string]struct{})
	seenStandaloneUIDs := make(map[string]struct{})
	deferredUIDs := make(map[string]struct{})
	instancesByMaster := make(map[string][]string)
	attached := make(map[string]string)
	attachedTrash := make(map[string]string)
	var skipped int
	var appliedItems int64
	var mirroredObjects int

	var cbErr error
	nextSyncToken, err := client.StreamEvents(ctx, collection.Href, "", func(page []providersync.GoogleEvent) error {
		for start := 0; start < len(page); start += googleSyncWriteBatch {
			chunk := page[start:min(start+googleSyncWriteBatch, len(page))]
			if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
				pending, err := pendingPushes(ctx, q, collection.ID)
				if err != nil {
					return err
				}
				hasConflicts, err := q.HasCollectionSyncConflicts(ctx, collection.ID)
				if err != nil {
					return err
				}
				for _, event := range chunk {
					if event.ID == "" {
						continue
					}
					if !event.Instance() && event.Cancelled() {
						continue
					}
					seenGoogleIDs[event.ID] = struct{}{}
					if event.ICalUID == "" {
						event.ICalUID = event.ID + "@google.com"
					}
					if err := upsertGoogleItemTx(ctx, q, collection.ID, event); err != nil {
						return err
					}
					if event.Instance() {
						instancesByMaster[event.RecurringEventID] = append(instancesByMaster[event.RecurringEventID], event.ID)
						continue
					}
					if len(event.Recurrence) > 0 || len(instancesByMaster[event.ID]) > 0 {
						deferredUIDs[event.ICalUID] = struct{}{}
						continue
					}
					if _, dup := seenStandaloneUIDs[event.ICalUID]; dup {
						deferredUIDs[event.ICalUID] = struct{}{}
						continue
					}
					if _, deferred := deferredUIDs[event.ICalUID]; deferred {
						continue
					}
					seenStandaloneUIDs[event.ICalUID] = struct{}{}
					for _, obj := range providersync.GoogleObjects([]providersync.GoogleEvent{event}, remote.DefaultReminders, account) {
						seenHrefs[obj.Href] = struct{}{}
						applied, ok, err := s.applyGoogleObjectTx(ctx, q, fresh, account, pending, hasConflicts, obj, attached, attachedTrash)
						if err != nil {
							return err
						}
						if applied {
							appliedItems++
							mirroredObjects++
							if !ok {
								skipped++
							}
						}
					}
				}
				return nil
			}); err != nil {
				cbErr = err
				return err
			}
		}
		return nil
	})
	if err != nil {
		if cbErr != nil {
			return item, cbErr
		}
		return item, googleProviderError{err: err}
	}

	// Phase 2a: Link cross-page recurring instances to their master's iCalUID
	// (or drop cancelled orphan instances whose master was not seen) in
	// bounded write batches.
	type instanceRef struct {
		masterID   string
		instanceID string
	}
	var instanceRefs []instanceRef
	for _, masterID := range slices.Sorted(maps.Keys(instancesByMaster)) {
		ids := instancesByMaster[masterID]
		slices.Sort(ids)
		ids = slices.Compact(ids)
		for _, instID := range ids {
			instanceRefs = append(instanceRefs, instanceRef{masterID: masterID, instanceID: instID})
		}
	}
	for start := 0; start < len(instanceRefs); start += googleSyncWriteBatch {
		chunk := instanceRefs[start:min(start+googleSyncWriteBatch, len(instanceRefs))]
		if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, _ sqlcgen.DavCollection) error {
			masterUIDCache := make(map[string]string)
			for _, ref := range chunk {
				if _, masterSeen := seenGoogleIDs[ref.masterID]; masterSeen {
					masterUID, cached := masterUIDCache[ref.masterID]
					if !cached {
						masterRow, err := q.GetGoogleItem(ctx, sqlcgen.GetGoogleItemParams{
							CollectionID: collection.ID,
							GoogleID:     ref.masterID,
						})
						if err != nil {
							return err
						}
						masterUID = masterRow.IcalUid
						masterUIDCache[ref.masterID] = masterUID
					}
					deferredUIDs[masterUID] = struct{}{}
					instRow, err := q.GetGoogleItem(ctx, sqlcgen.GetGoogleItemParams{
						CollectionID: collection.ID,
						GoogleID:     ref.instanceID,
					})
					if err != nil {
						return err
					}
					if instRow.IcalUid != masterUID {
						if inst, ok := decodeGoogleItemRow(instRow); ok {
							inst.ICalUID = masterUID
							if err := upsertGoogleItemTx(ctx, q, collection.ID, inst); err != nil {
								return err
							}
						}
					}
					continue
				}
				instRow, err := q.GetGoogleItem(ctx, sqlcgen.GetGoogleItemParams{
					CollectionID: collection.ID,
					GoogleID:     ref.instanceID,
				})
				if errors.Is(err, sql.ErrNoRows) {
					continue
				}
				if err != nil {
					return err
				}
				inst, ok := decodeGoogleItemRow(instRow)
				if !ok || inst.Cancelled() {
					delete(seenGoogleIDs, ref.instanceID)
					if err := q.DeleteGoogleItem(ctx, sqlcgen.DeleteGoogleItemParams{
						CollectionID: collection.ID,
						GoogleID:     ref.instanceID,
					}); err != nil {
						return err
					}
					continue
				}
				deferredUIDs[instRow.IcalUid] = struct{}{}
			}
			return nil
		}); err != nil {
			return item, err
		}
	}

	// Phase 2b: Rebuild every deferred recurring series / multi-piece UID from
	// ListGoogleItemsForUID (filtered to pieces seen in this pass) in bounded
	// write batches.
	sortedUIDs := slices.Sorted(maps.Keys(deferredUIDs))
	for start := 0; start < len(sortedUIDs); start += googleSyncWriteBatch {
		chunk := sortedUIDs[start:min(start+googleSyncWriteBatch, len(sortedUIDs))]
		if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
			pending, err := pendingPushes(ctx, q, collection.ID)
			if err != nil {
				return err
			}
			hasConflicts, err := q.HasCollectionSyncConflicts(ctx, collection.ID)
			if err != nil {
				return err
			}
			for _, uid := range chunk {
				rows, err := q.ListGoogleItemsForUID(ctx, sqlcgen.ListGoogleItemsForUIDParams{
					CollectionID: collection.ID,
					IcalUid:      uid,
				})
				if err != nil {
					return err
				}
				pieces := make([]providersync.GoogleEvent, 0, len(rows))
				for _, row := range rows {
					if _, seen := seenGoogleIDs[row.GoogleID]; !seen {
						continue
					}
					if ev, ok := decodeGoogleItemRow(row); ok {
						pieces = append(pieces, ev)
					}
				}
				for _, obj := range providersync.GoogleObjects(pieces, remote.DefaultReminders, account) {
					seenHrefs[obj.Href] = struct{}{}
					applied, ok, err := s.applyGoogleObjectTx(ctx, q, fresh, account, pending, hasConflicts, obj, attached, attachedTrash)
					if err != nil {
						return err
					}
					if applied {
						appliedItems++
						mirroredObjects++
						if !ok {
							skipped++
						}
					}
				}
			}
			return nil
		}); err != nil {
			return item, err
		}
	}

	// Phase 3: Scan for absent dav_objects, enforce empty-collection safety
	// guard, prune absent dav_objects and google_calendar_items in bounded
	// batches, and save the new sync_token + ctag.
	var removedHrefs []string
	var removedLiveEvents int64
	afterHref := ""
	for {
		page, err := s.store.Queries().ListGoogleDAVObjectsPage(ctx, sqlcgen.ListGoogleDAVObjectsPageParams{
			CollectionID: collection.ID,
			AfterHref:    afterHref,
			PageLimit:    googleSyncWriteBatch,
		})
		if err != nil {
			return item, googleInternalError{err: err}
		}
		for _, obj := range page {
			if _, present := seenHrefs[obj.Href]; !present {
				removedHrefs = append(removedHrefs, obj.Href)
				if obj.Kind == "event" && obj.EventID.Valid {
					removedLiveEvents++
				}
			}
			afterHref = obj.Href
		}
		if len(page) < googleSyncWriteBatch {
			break
		}
	}

	if len(removedHrefs) > 0 {
		var emptyGuarded bool
		if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
			liveEvents, err := q.CountLiveDAVEventObjects(ctx, collection.ID)
			if err != nil {
				return err
			}
			if liveEvents > 0 && removedLiveEvents == liveEvents && mirroredObjects == 0 && !fresh.AllowEmpty {
				emptyGuarded = true
				return q.SetDAVCollectionState(ctx, sqlcgen.SetDAVCollectionStateParams{
					WorkspaceID: fresh.WorkspaceID,
					ID:          fresh.ID,
					State:       StateEmptyGuard,
					Detail:      "The provider unexpectedly reported this Calendar as empty. Local events were kept.",
				})
			}
			return nil
		}); err != nil {
			return item, err
		}
		if emptyGuarded {
			item.AppliedState = StateEmptyGuard
			return item, nil
		}
		for start := 0; start < len(removedHrefs); start += googleSyncWriteBatch {
			chunk := removedHrefs[start:min(start+googleSyncWriteBatch, len(removedHrefs))]
			if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
				pending, err := pendingPushes(ctx, q, collection.ID)
				if err != nil {
					return err
				}
				for _, href := range chunk {
					removed, err := s.removeGoogleHrefTx(ctx, q, fresh, pending, href, attached, attachedTrash)
					if err != nil {
						return err
					}
					if removed {
						appliedItems++
					}
				}
				return nil
			}); err != nil {
				return item, err
			}
		}
	}

	var staleGoogleIDs []string
	afterID := ""
	for {
		page, err := s.store.Queries().ListGoogleItemIDsPage(ctx, sqlcgen.ListGoogleItemIDsPageParams{
			CollectionID: collection.ID,
			AfterID:      afterID,
			PageLimit:    1000,
		})
		if err != nil {
			return item, googleInternalError{err: err}
		}
		for _, googleID := range page {
			if _, seen := seenGoogleIDs[googleID]; !seen {
				staleGoogleIDs = append(staleGoogleIDs, googleID)
			}
			afterID = googleID
		}
		if len(page) < 1000 {
			break
		}
	}
	for start := 0; start < len(staleGoogleIDs); start += googleSyncWriteBatch {
		chunk := staleGoogleIDs[start:min(start+googleSyncWriteBatch, len(staleGoogleIDs))]
		if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, _ sqlcgen.DavCollection) error {
			for _, googleID := range chunk {
				if err := q.DeleteGoogleItem(ctx, sqlcgen.DeleteGoogleItemParams{
					CollectionID: collection.ID,
					GoogleID:     googleID,
				}); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return item, err
		}
	}

	state, detail := googleSkippedDetail(skipped)
	if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
		return q.SaveDAVCollectionCursor(ctx, sqlcgen.SaveDAVCollectionCursorParams{
			WorkspaceID: fresh.WorkspaceID,
			ID:          fresh.ID,
			SyncToken:   nextSyncToken,
			Ctag:        ctag,
			State:       state,
			Detail:      detail,
		})
	}); err != nil {
		return item, err
	}
	item.Token = nextSyncToken
	item.AppliedState = state
	item.AppliedItems = appliedItems
	return item, nil
}

// syncGoogleCalendarIncremental applies an incremental syncToken delta by
// loading only the stored google_calendar_items for affected iCalUIDs via
// GetGoogleItem / ListGoogleItemsForUID, never scanning the entire calendar.
// Removals are deferred until the final page returns nextSyncToken so the
// empty-collection guard stays atomic across multi-page deltas.
func (s *Service) syncGoogleCalendarIncremental(
	ctx context.Context,
	fence googleSyncFence,
	client *providersync.GoogleClient,
	collection sqlcgen.DavCollection,
	remote providersync.GoogleCalendar,
	account, ctag string,
) (FetchedCollection, error) {
	item := FetchedCollection{
		Collection:     collection,
		CTag:           ctag,
		AlreadyApplied: true,
	}
	pendingDeletes := make(map[string]struct{})
	pendingRemovals := make(map[string]struct{})
	deferredInstances := make(map[string][]providersync.GoogleEvent)
	attached := make(map[string]string)
	attachedTrash := make(map[string]string)
	var skipped int
	var appliedItems int64
	var upsertedObjects int

	applyUIDDeltaTx := func(
		ctx context.Context,
		q *sqlcgen.Queries,
		fresh sqlcgen.DavCollection,
		pending map[string]sqlcgen.DavPush,
		hasConflicts bool,
		uid string,
		delta []providersync.GoogleEvent,
	) error {
		rows, err := q.ListGoogleItemsForUID(ctx, sqlcgen.ListGoogleItemsForUIDParams{
			CollectionID: collection.ID,
			IcalUid:      uid,
		})
		if err != nil {
			return err
		}
		items := make(map[string]providersync.GoogleEvent, len(rows))
		beforePieces := make([]providersync.GoogleEvent, 0, len(rows))
		for _, row := range rows {
			if _, queuedDel := pendingDeletes[row.GoogleID]; queuedDel {
				continue
			}
			if ev, ok := decodeGoogleItemRow(row); ok {
				items[ev.ID] = ev
				beforePieces = append(beforePieces, ev)
			}
		}
		beforeHrefs := googleObjectHrefs(beforePieces)
		changed, deleted := mergeGoogleChanges(items, delta)
		afterPieces := make([]providersync.GoogleEvent, 0, len(items))
		for _, ev := range items {
			afterPieces = append(afterPieces, ev)
		}
		afterObjects := providersync.GoogleObjects(afterPieces, remote.DefaultReminders, account)
		afterHrefs := make(map[string]bool, len(afterObjects))
		for _, obj := range afterObjects {
			afterHrefs[obj.Href] = true
		}

		changedIDs := slices.Sorted(maps.Keys(changed))
		for _, googleID := range changedIDs {
			delete(pendingDeletes, googleID)
			if err := upsertGoogleItemTx(ctx, q, collection.ID, items[googleID]); err != nil {
				return err
			}
		}
		deletedIDs := slices.Sorted(maps.Keys(deleted))
		for _, googleID := range deletedIDs {
			if len(afterObjects) > 0 {
				delete(pendingDeletes, googleID)
				if err := q.DeleteGoogleItem(ctx, sqlcgen.DeleteGoogleItemParams{
					CollectionID: collection.ID,
					GoogleID:     googleID,
				}); err != nil {
					return err
				}
			} else {
				pendingDeletes[googleID] = struct{}{}
			}
		}
		for _, obj := range afterObjects {
			delete(pendingRemovals, obj.Href)
			applied, ok, err := s.applyGoogleObjectTx(ctx, q, fresh, account, pending, hasConflicts, obj, attached, attachedTrash)
			if err != nil {
				return err
			}
			if applied {
				appliedItems++
				upsertedObjects++
				if !ok {
					skipped++
				}
			}
		}
		for _, href := range beforeHrefs {
			if afterHrefs[href] {
				continue
			}
			if len(afterObjects) > 0 {
				// Replacement/supersession (e.g. a series master replacing a
				// previously stored lone-instance href): remove the superseded
				// href atomically in this same transaction so an interrupted
				// later page cannot leave a permanent duplicate.
				delete(pendingRemovals, href)
				removed, err := s.removeGoogleHrefTx(ctx, q, fresh, pending, href, attached, attachedTrash)
				if err != nil {
					return err
				}
				if removed {
					appliedItems++
				}
				continue
			}
			pendingRemovals[href] = struct{}{}
		}
		return nil
	}

	var cbErr error
	nextSyncToken, err := client.StreamEvents(ctx, collection.Href, collection.SyncToken, func(page []providersync.GoogleEvent) error {
		for start := 0; start < len(page); start += googleSyncWriteBatch {
			chunk := page[start:min(start+googleSyncWriteBatch, len(page))]
			if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
				pending, err := pendingPushes(ctx, q, collection.ID)
				if err != nil {
					return err
				}
				hasConflicts, err := q.HasCollectionSyncConflicts(ctx, collection.ID)
				if err != nil {
					return err
				}
				// Index masters arriving in this chunk so instances arriving
				// alongside them resolve the master's iCalUID immediately.
				batchMasterUID := make(map[string]string)
				for _, ev := range chunk {
					if ev.ID == "" || ev.Instance() || ev.Cancelled() {
						continue
					}
					uid := ev.ICalUID
					if uid == "" {
						if prevRow, err := q.GetGoogleItem(ctx, sqlcgen.GetGoogleItemParams{
							CollectionID: collection.ID,
							GoogleID:     ev.ID,
						}); err == nil {
							uid = prevRow.IcalUid
						} else if !errors.Is(err, sql.ErrNoRows) {
							return err
						}
					}
					if uid == "" {
						uid = ev.ID + "@google.com"
					}
					batchMasterUID[ev.ID] = uid
				}

				deltaByUID := make(map[string][]providersync.GoogleEvent)
				movedOut := make(map[string]map[string]bool) // oldUID -> set of googleIDs moving out
				for _, ev := range chunk {
					if ev.ID == "" {
						continue
					}
					var prevEv providersync.GoogleEvent
					hasPrev := false
					prevRow, err := q.GetGoogleItem(ctx, sqlcgen.GetGoogleItemParams{
						CollectionID: collection.ID,
						GoogleID:     ev.ID,
					})
					switch {
					case err == nil:
						if _, queuedDel := pendingDeletes[ev.ID]; !queuedDel {
							if decoded, ok := decodeGoogleItemRow(prevRow); ok {
								prevEv, hasPrev = decoded, true
							}
						}
					case !errors.Is(err, sql.ErrNoRows):
						return err
					}

					if ev.Cancelled() {
						if hasPrev && prevEv.Instance() {
							if ev.RecurringEventID == "" {
								ev.RecurringEventID = prevEv.RecurringEventID
							}
							if ev.OriginalStartTime == nil {
								ev.OriginalStartTime = prevEv.OriginalStartTime
							}
						}
						if !ev.Instance() {
							delete(deferredInstances, ev.ID)
							if hasPrev {
								deltaByUID[prevEv.ICalUID] = append(deltaByUID[prevEv.ICalUID], ev)
								continue
							}
							// A cancelled series master not stored locally can
							// still have stored lone occurrences referencing it.
							loneUIDs, err := q.ListGoogleItemUIDsByRecurringEventID(ctx, sqlcgen.ListGoogleItemUIDsByRecurringEventIDParams{
								CollectionID:     collection.ID,
								RecurringEventID: ev.ID,
							})
							if err != nil {
								return err
							}
							for _, uid := range loneUIDs {
								deltaByUID[uid] = append(deltaByUID[uid], ev)
							}
							continue
						}
						uid := ""
						switch {
						case hasPrev:
							uid = prevEv.ICalUID
						case batchMasterUID[ev.RecurringEventID] != "":
							uid = batchMasterUID[ev.RecurringEventID]
						default:
							masterRow, err := q.GetGoogleItem(ctx, sqlcgen.GetGoogleItemParams{
								CollectionID: collection.ID,
								GoogleID:     ev.RecurringEventID,
							})
							switch {
							case err == nil:
								if _, queuedDel := pendingDeletes[masterRow.GoogleID]; !queuedDel {
									uid = masterRow.IcalUid
								}
							case !errors.Is(err, sql.ErrNoRows):
								return err
							}
						}
						if uid == "" {
							deferredInstances[ev.RecurringEventID] = append(deferredInstances[ev.RecurringEventID], ev)
							continue
						}
						deltaByUID[uid] = append(deltaByUID[uid], ev)
						continue
					}

					if ev.Instance() {
						uid := batchMasterUID[ev.RecurringEventID]
						if uid == "" {
							masterRow, err := q.GetGoogleItem(ctx, sqlcgen.GetGoogleItemParams{
								CollectionID: collection.ID,
								GoogleID:     ev.RecurringEventID,
							})
							switch {
							case err == nil:
								if _, queuedDel := pendingDeletes[masterRow.GoogleID]; !queuedDel {
									uid = masterRow.IcalUid
								}
							case !errors.Is(err, sql.ErrNoRows):
								return err
							}
						}
						if uid == "" {
							deferredInstances[ev.RecurringEventID] = append(deferredInstances[ev.RecurringEventID], ev)
							continue
						}
						ev.ICalUID = uid
						if hasPrev && prevEv.ICalUID != uid {
							if movedOut[prevEv.ICalUID] == nil {
								movedOut[prevEv.ICalUID] = make(map[string]bool)
							}
							movedOut[prevEv.ICalUID][ev.ID] = true
						}
						deltaByUID[uid] = append(deltaByUID[uid], ev)
						continue
					}

					uid := batchMasterUID[ev.ID]
					ev.ICalUID = uid
					if hasPrev && prevEv.ICalUID != uid {
						if movedOut[prevEv.ICalUID] == nil {
							movedOut[prevEv.ICalUID] = make(map[string]bool)
						}
						movedOut[prevEv.ICalUID][ev.ID] = true
					}
					deltaByUID[uid] = append(deltaByUID[uid], ev)
					if waiting := deferredInstances[ev.ID]; len(waiting) > 0 {
						delete(deferredInstances, ev.ID)
						deltaByUID[uid] = append(deltaByUID[uid], waiting...)
					}
				}

				// Capture beforeHrefs for any UID losing a moved piece before
				// UpsertGoogleItem rewrites its ical_uid.
				movedBeforeHrefs := make(map[string][]string, len(movedOut))
				for oldUID := range movedOut {
					rows, err := q.ListGoogleItemsForUID(ctx, sqlcgen.ListGoogleItemsForUIDParams{
						CollectionID: collection.ID,
						IcalUid:      oldUID,
					})
					if err != nil {
						return err
					}
					pieces := make([]providersync.GoogleEvent, 0, len(rows))
					for _, row := range rows {
						if _, queuedDel := pendingDeletes[row.GoogleID]; queuedDel {
							continue
						}
						if ev, ok := decodeGoogleItemRow(row); ok {
							pieces = append(pieces, ev)
						}
					}
					movedBeforeHrefs[oldUID] = googleObjectHrefs(pieces)
				}

				for _, uid := range slices.Sorted(maps.Keys(deltaByUID)) {
					if err := applyUIDDeltaTx(ctx, q, fresh, pending, hasConflicts, uid, deltaByUID[uid]); err != nil {
						return err
					}
				}

				// Reconcile any oldUID from which a piece moved to a new UID.
				for _, oldUID := range slices.Sorted(maps.Keys(movedBeforeHrefs)) {
					if _, already := deltaByUID[oldUID]; !already {
						if err := applyUIDDeltaTx(ctx, q, fresh, pending, hasConflicts, oldUID, nil); err != nil {
							return err
						}
					}
					rows, err := q.ListGoogleItemsForUID(ctx, sqlcgen.ListGoogleItemsForUIDParams{
						CollectionID: collection.ID,
						IcalUid:      oldUID,
					})
					if err != nil {
						return err
					}
					pieces := make([]providersync.GoogleEvent, 0, len(rows))
					for _, row := range rows {
						if _, queuedDel := pendingDeletes[row.GoogleID]; queuedDel {
							continue
						}
						if ev, ok := decodeGoogleItemRow(row); ok {
							pieces = append(pieces, ev)
						}
					}
					after := make(map[string]bool)
					for _, href := range googleObjectHrefs(pieces) {
						after[href] = true
					}
					for _, href := range movedBeforeHrefs[oldUID] {
						if after[href] {
							continue
						}
						delete(pendingRemovals, href)
						removed, err := s.removeGoogleHrefTx(ctx, q, fresh, pending, href, attached, attachedTrash)
						if err != nil {
							return err
						}
						if removed {
							appliedItems++
						}
					}
				}
				return nil
			}); err != nil {
				cbErr = err
				return err
			}
		}
		return nil
	})
	if err != nil {
		if cbErr != nil {
			return item, cbErr
		}
		return item, googleProviderError{err: err}
	}

	// Phase 2: Reconcile any incremental instances whose master was never seen
	// (lone invitations or cancelled orphan instances) in bounded batches.
	var remainingInstances []providersync.GoogleEvent
	for _, masterID := range slices.Sorted(maps.Keys(deferredInstances)) {
		remainingInstances = append(remainingInstances, deferredInstances[masterID]...)
	}
	for start := 0; start < len(remainingInstances); start += googleSyncWriteBatch {
		chunk := remainingInstances[start:min(start+googleSyncWriteBatch, len(remainingInstances))]
		if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
			pending, err := pendingPushes(ctx, q, collection.ID)
			if err != nil {
				return err
			}
			hasConflicts, err := q.HasCollectionSyncConflicts(ctx, collection.ID)
			if err != nil {
				return err
			}
			deltaByUID := make(map[string][]providersync.GoogleEvent)
			for _, inst := range chunk {
				prevRow, err := q.GetGoogleItem(ctx, sqlcgen.GetGoogleItemParams{
					CollectionID: collection.ID,
					GoogleID:     inst.ID,
				})
				hasPrev := err == nil
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				if inst.Cancelled() {
					if !hasPrev {
						continue
					}
					deltaByUID[prevRow.IcalUid] = append(deltaByUID[prevRow.IcalUid], inst)
					continue
				}
				uid := inst.ICalUID
				if uid == "" && hasPrev {
					uid = prevRow.IcalUid
				}
				if uid == "" {
					uid = inst.ID + "@google.com"
				}
				inst.ICalUID = uid
				deltaByUID[uid] = append(deltaByUID[uid], inst)
			}
			for _, uid := range slices.Sorted(maps.Keys(deltaByUID)) {
				if err := applyUIDDeltaTx(ctx, q, fresh, pending, hasConflicts, uid, deltaByUID[uid]); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return item, err
		}
	}

	// Phase 3: If the calendar's default reminders (CTag) changed, rebuild
	// stored UIDs in bounded SQLite batches so events inheriting defaults pick
	// up the new reminder triggers. Normal incremental syncs skip this step.
	if collection.Ctag != "" && ctag != collection.Ctag {
		afterUID := ""
		for {
			uids, err := s.store.Queries().ListGoogleItemUIDsPage(ctx, sqlcgen.ListGoogleItemUIDsPageParams{
				CollectionID: collection.ID,
				AfterUid:     afterUID,
				PageLimit:    googleSyncWriteBatch,
			})
			if err != nil {
				return item, googleInternalError{err: err}
			}
			if len(uids) == 0 {
				break
			}
			afterUID = uids[len(uids)-1]
			if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
				pending, err := pendingPushes(ctx, q, collection.ID)
				if err != nil {
					return err
				}
				hasConflicts, err := q.HasCollectionSyncConflicts(ctx, collection.ID)
				if err != nil {
					return err
				}
				for _, uid := range uids {
					rows, err := q.ListGoogleItemsForUID(ctx, sqlcgen.ListGoogleItemsForUIDParams{
						CollectionID: collection.ID,
						IcalUid:      uid,
					})
					if err != nil {
						return err
					}
					pieces := make([]providersync.GoogleEvent, 0, len(rows))
					for _, row := range rows {
						if _, queuedDel := pendingDeletes[row.GoogleID]; queuedDel {
							continue
						}
						if ev, ok := decodeGoogleItemRow(row); ok {
							pieces = append(pieces, ev)
						}
					}
					for _, obj := range providersync.GoogleObjects(pieces, remote.DefaultReminders, account) {
						applied, ok, err := s.applyGoogleObjectTx(ctx, q, fresh, account, pending, hasConflicts, obj, attached, attachedTrash)
						if err != nil {
							return err
						}
						if applied {
							appliedItems++
							upsertedObjects++
							if !ok {
								skipped++
							}
						}
					}
				}
				return nil
			}); err != nil {
				return item, err
			}
			if len(uids) < googleSyncWriteBatch {
				break
			}
		}
	}

	// Phase 4: Enforce empty-collection safety guard across all deferred
	// removals, then apply deletions and save the updated cursor in bounded
	// write batches.
	if len(pendingRemovals) > 0 {
		removedHrefs := slices.Sorted(maps.Keys(pendingRemovals))
		var emptyGuarded bool
		if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
			if upsertedObjects > 0 || fresh.AllowEmpty {
				return nil
			}
			liveEvents, err := q.CountLiveDAVEventObjects(ctx, collection.ID)
			if err != nil {
				return err
			}
			if liveEvents == 0 || liveEvents > int64(len(removedHrefs)) {
				return nil
			}
			var removedLiveEvents int64
			for _, href := range removedHrefs {
				obj, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{
					CollectionID: collection.ID,
					Href:         href,
				})
				if errors.Is(err, sql.ErrNoRows) {
					continue
				}
				if err != nil {
					return err
				}
				if obj.Kind == "event" && obj.EventID.Valid {
					removedLiveEvents++
				}
			}
			if removedLiveEvents == liveEvents {
				emptyGuarded = true
				return q.SetDAVCollectionState(ctx, sqlcgen.SetDAVCollectionStateParams{
					WorkspaceID: fresh.WorkspaceID,
					ID:          fresh.ID,
					State:       StateEmptyGuard,
					Detail:      "The provider unexpectedly reported this Calendar as empty. Local events were kept.",
				})
			}
			return nil
		}); err != nil {
			return item, err
		}
		if emptyGuarded {
			item.AppliedState = StateEmptyGuard
			return item, nil
		}
		for start := 0; start < len(removedHrefs); start += googleSyncWriteBatch {
			chunk := removedHrefs[start:min(start+googleSyncWriteBatch, len(removedHrefs))]
			if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
				pending, err := pendingPushes(ctx, q, collection.ID)
				if err != nil {
					return err
				}
				for _, href := range chunk {
					removed, err := s.removeGoogleHrefTx(ctx, q, fresh, pending, href, attached, attachedTrash)
					if err != nil {
						return err
					}
					if removed {
						appliedItems++
					}
				}
				return nil
			}); err != nil {
				return item, err
			}
		}
	}

	if len(pendingDeletes) > 0 {
		deleteIDs := slices.Sorted(maps.Keys(pendingDeletes))
		for start := 0; start < len(deleteIDs); start += googleSyncWriteBatch {
			chunk := deleteIDs[start:min(start+googleSyncWriteBatch, len(deleteIDs))]
			if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, _ sqlcgen.DavCollection) error {
				for _, googleID := range chunk {
					if err := q.DeleteGoogleItem(ctx, sqlcgen.DeleteGoogleItemParams{
						CollectionID: collection.ID,
						GoogleID:     googleID,
					}); err != nil {
						return err
					}
				}
				return nil
			}); err != nil {
				return item, err
			}
		}
	}

	state, detail := googleSkippedDetail(skipped)
	if err := s.googleCollectionWriteTx(ctx, fence, collection, func(ctx context.Context, q *sqlcgen.Queries, fresh sqlcgen.DavCollection) error {
		return q.SaveDAVCollectionCursor(ctx, sqlcgen.SaveDAVCollectionCursorParams{
			WorkspaceID: fresh.WorkspaceID,
			ID:          fresh.ID,
			SyncToken:   nextSyncToken,
			Ctag:        ctag,
			State:       state,
			Detail:      detail,
		})
	}); err != nil {
		return item, err
	}
	item.Token = nextSyncToken
	item.AppliedState = state
	item.AppliedItems = appliedItems
	return item, nil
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
		data, err := event.Data()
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
