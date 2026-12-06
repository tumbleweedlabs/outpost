package syncconn

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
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

func (s *Service) fetchGoogleAndSyncChannels(ctx context.Context, session *Session, settings sqlcgen.SyncProviderSetting,
	row sqlcgen.GetDAVConnectionRow, snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (FetchResult, error) {
	var fetched FetchResult
	err := session.DoGoogle(ctx, func(client *providersync.GoogleClient) error {
		var err error
		fetched, err = s.fetchGoogleCollections(ctx, client, GoogleAppAsksForContacts(session.App.Scopes),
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
// the changes of every followed one. contacts reports whether the sign-in
// option asks for contacts, and contactWrites whether the account let Outpost
// change them. known maps each followed collection's object hrefs to the
// etags already applied.
func (s *Service) fetchGoogleCollections(ctx context.Context, client *providersync.GoogleClient, contacts, contactWrites bool,
	snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (FetchResult, error) {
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
	for _, collection := range snapshot {
		remote, available := listed[collection.Href]
		if !collection.CalendarID.Valid || !available || collection.Pillar != string(providersync.PillarCalendar) {
			continue
		}
		item := s.fetchGoogleCollection(ctx, client, collection, remote, result.Label, known[collection.ID])
		if errors.Is(item.Err, providersync.ErrUnauthorized) {
			return result, item.Err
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

// fetchGoogleCollection reads one calendar's changes and rebuilds its
// iCalendar objects from the stored pieces merged with those changes. The
// result always lists every object, so the shared apply step removes what
// disappeared and the empty-collection guard sees the whole Calendar.
func (s *Service) fetchGoogleCollection(ctx context.Context, client *providersync.GoogleClient,
	collection sqlcgen.DavCollection, remote providersync.GoogleCalendar, account string, known map[string]string) FetchedCollection {
	item := FetchedCollection{Collection: collection, CTag: googleRemindersTag(remote.DefaultReminders), Full: true}
	rows, err := s.store.Queries().ListGoogleItems(ctx, collection.ID)
	if err != nil {
		item.Err = errors.New("Could not read the saved Google events.")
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
		item.Err = err
		return item
	}
	item.Token = changes.Token

	items := make(map[string]providersync.GoogleEvent)
	update := googleItemUpdate{replace: full}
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
		item.Err = errors.New("This Google Calendar has more events than Outpost follows (" + strconv.Itoa(providersync.MaxCollectionMembers) + ").")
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
	item.AfterApplyTx = func(ctx context.Context, q *sqlcgen.Queries) error {
		return applyGoogleItems(ctx, q, collection.ID, update)
	}

	groups := make(map[string][]providersync.GoogleEvent)
	for _, event := range items {
		groups[event.ICalUID] = append(groups[event.ICalUID], event)
	}
	uids := make([]string, 0, len(groups))
	for uid := range groups {
		uids = append(uids, uid)
	}
	slices.Sort(uids)
	item.Members = []providersync.Member{}
	for _, uid := range uids {
		for _, object := range providersync.GoogleObjects(groups[uid], remote.DefaultReminders, account) {
			item.Members = append(item.Members, providersync.Member{Href: object.Href, ETag: object.ETag})
			if etag, ok := known[object.Href]; !ok || etag != object.ETag {
				item.Objects = append(item.Objects, object)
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
