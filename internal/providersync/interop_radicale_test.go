//go:build interop

package providersync

import (
	"context"
	"errors"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil/davinterop"
)

const radicaleHost = "radicale.example.test"

func radicaleClient(t *testing.T, server *davinterop.Radicale, user, password string) (*DAVClient, *url.URL) {
	t.Helper()
	start, err := url.Parse(server.PublicURL(radicaleHost) + "/")
	if err != nil {
		t.Fatal(err)
	}
	policy := outbound.Policy{Network: server.Network(radicaleHost)}
	return NewDAVClient(policy, Scope{Origin: outbound.Origin(start)}, BasicAuth{Username: user, Password: password}), start
}

func interopEvent(uid, summary string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost interop//EN\r\nBEGIN:VEVENT\r\nUID:" + uid +
		"\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270401\r\nSUMMARY:" + summary +
		"\r\nX-PROVIDER-NOTE:keep me\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
}

func interopCard(uid, name string) string {
	return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + name + "\r\nN:" + name + ";;;;\r\nX-PROVIDER-NOTE:keep me\r\nEND:VCARD\r\n"
}

func memberNames(members []Member) []string {
	var names []string
	for _, member := range members {
		names = append(names, member.Href[strings.LastIndex(member.Href, "/")+1:])
	}
	slices.Sort(names)
	return names
}

// TestInteropRadicaleCalDAV runs the CalDAV client against a real Radicale
// server: discovery from the bare server URL, collection properties, a full
// listing, incremental sync, multiget and conditional writes.
func TestInteropRadicaleCalDAV(t *testing.T) {
	t.Parallel()
	server := davinterop.StartRadicale(t, map[string]string{"alice": "alice-secret", "bob": "bob-secret"})
	server.MkCalendar(t, "alice", "/alice/home/", "Home", "#AA3300FF", "VEVENT")
	server.MkCalendar(t, "alice", "/alice/tasks/", "Chores", "#00AA00", "VTODO")
	server.MkCalendar(t, "bob", "/bob/private/", "Bob only", "#0000FF", "VEVENT")
	gardenTag := server.Put(t, "alice", "/alice/home/garden.ics", interopEvent("garden@radicale", "Garden day"))
	server.Put(t, "alice", "/alice/home/dentist.ics", interopEvent("dentist@radicale", "Dentist visit"))
	client, start := radicaleClient(t, server, "alice", "alice-secret")
	ctx := t.Context()

	found, err := client.Discover(ctx, start)
	if err != nil {
		t.Fatal(err)
	}
	base := server.PublicURL(radicaleHost)
	if found.Principal != base+"/alice/" || found.Home != base+"/alice/" {
		t.Fatalf("discovery found principal %q, home %q", found.Principal, found.Home)
	}
	// The task list is left alone and Bob's calendar is not Alice's.
	if len(found.Calendars) != 1 {
		t.Fatalf("expected only the event calendar: %+v", found.Calendars)
	}
	home := found.Calendars[0]
	if home.Pillar != PillarCalendar || home.Href != base+"/alice/home/" || home.Name != "Home" || home.Color != "#aa3300" ||
		!home.Writable || !home.SupportsSync || home.CTag == "" || home.SyncToken == "" {
		t.Fatalf("unexpected calendar properties: %+v", home)
	}

	members, err := client.Members(ctx, home.Href)
	if err != nil {
		t.Fatal(err)
	}
	if got := memberNames(members); !slices.Equal(got, []string{"dentist.ics", "garden.ics"}) {
		t.Fatalf("members: %v", got)
	}
	initial, err := client.Sync(ctx, home.Href, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := memberNames(initial.Changed); !slices.Equal(got, []string{"dentist.ics", "garden.ics"}) || initial.Token == "" {
		t.Fatalf("initial sync: %+v", initial)
	}
	objects, err := client.Multiget(ctx, PillarCalendar, home.Href, []string{base + "/alice/home/garden.ics"})
	if err != nil {
		t.Fatal(err)
	}
	if len(objects) != 1 || objects[0].ETag != gardenTag || !strings.Contains(objects[0].Data, "SUMMARY:Garden day") ||
		!strings.Contains(objects[0].Data, "X-PROVIDER-NOTE:keep me") {
		t.Fatalf("multiget: %+v", objects)
	}

	// Conditional writes: create only when absent, update and delete only
	// against the current entity tag.
	picnic := base + "/alice/home/picnic.ics"
	picnicTag, err := client.Put(ctx, picnic, interopEvent("picnic@outpost", "Picnic"), "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Put(ctx, picnic, interopEvent("picnic@outpost", "Picnic again"), ""); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("a second create should fail its precondition: %v", err)
	}
	server.Put(t, "alice", "/alice/home/garden.ics", interopEvent("garden@radicale", "Garden moved by phone"))
	if _, err := client.Put(ctx, base+"/alice/home/garden.ics", interopEvent("garden@radicale", "Local garden"), gardenTag); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("a stale update should fail its precondition: %v", err)
	}
	if data, _ := server.MustGet(t, "alice", "/alice/home/garden.ics"); !strings.Contains(data, "Garden moved by phone") {
		t.Fatalf("a refused update changed the server copy:\n%s", data)
	}
	if _, err := client.Put(ctx, base+"/alice/home/gone.ics", interopEvent("gone@outpost", "Gone"), `"stale"`); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("updating a missing object should fail its precondition: %v", err)
	}
	if picnicTag == "" {
		// Radicale reports the new tag; when a server does not, Outpost reads it on the next sync.
		t.Fatal("Radicale did not report an entity tag for the new object")
	}
	picnicTag, err = client.Put(ctx, picnic, interopEvent("picnic@outpost", "Picnic lunch"), picnicTag)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Delete(ctx, base+"/alice/home/dentist.ics", `"stale"`); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("a stale delete should fail its precondition: %v", err)
	}
	_, dentistTag := server.MustGet(t, "alice", "/alice/home/dentist.ics")
	if err := client.Delete(ctx, base+"/alice/home/dentist.ics", dentistTag); err != nil {
		t.Fatal(err)
	}
	if err := client.Delete(ctx, base+"/alice/home/dentist.ics", dentistTag); err != nil {
		t.Fatalf("deleting an object that is already gone should count as done: %v", err)
	}

	// Incremental sync reports exactly the changes since the first token.
	changes, err := client.Sync(ctx, home.Href, initial.Token)
	if err != nil {
		t.Fatal(err)
	}
	if got := memberNames(changes.Changed); !slices.Equal(got, []string{"garden.ics", "picnic.ics"}) ||
		len(changes.Removed) != 1 || changes.Removed[0] != base+"/alice/home/dentist.ics" || changes.Token == initial.Token {
		t.Fatalf("incremental sync: %+v", changes)
	}
	for _, member := range changes.Changed {
		if strings.HasSuffix(member.Href, "/picnic.ics") && member.ETag != picnicTag {
			t.Fatalf("sync reports %s for picnic, the write returned %s", member.ETag, picnicTag)
		}
	}
	quiet, err := client.Sync(ctx, home.Href, changes.Token)
	if err != nil {
		t.Fatal(err)
	}
	if len(quiet.Changed) != 0 || len(quiet.Removed) != 0 {
		t.Fatalf("a sync with no changes reported some: %+v", quiet)
	}
	state, err := client.State(ctx, home.Href)
	if err != nil {
		t.Fatal(err)
	}
	if state.CTag == home.CTag || state.SyncToken != changes.Token {
		t.Fatalf("collection state did not follow the changes: before %+v, after %+v", home, state)
	}
	if _, err := client.Sync(ctx, home.Href, "http://radicale.org/ns/sync/not-a-token"); !errors.Is(err, ErrInvalidSyncToken) {
		t.Fatalf("an unknown sync token should ask for a full resync: %v", err)
	}

	// Credentials do not reach another user's collection.
	if _, err := client.Members(ctx, base+"/bob/private/"); err == nil {
		t.Fatal("Alice listed Bob's calendar")
	}
	wrong, _ := radicaleClient(t, server, "alice", "wrong")
	if _, err := wrong.Discover(ctx, start); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("a wrong password should be reported as such: %v", err)
	}
}

// TestInteropRadicaleCardDAV runs the CardDAV client against Radicale.
func TestInteropRadicaleCardDAV(t *testing.T) {
	t.Parallel()
	server := davinterop.StartRadicale(t, map[string]string{"alice": "alice-secret"})
	server.MkAddressBook(t, "alice", "/alice/people/", "People")
	server.MkCalendar(t, "alice", "/alice/home/", "Home", "#AA3300", "VEVENT")
	server.Put(t, "alice", "/alice/people/ada.vcf", interopCard("ada@radicale", "Ada"))
	client, start := radicaleClient(t, server, "alice", "alice-secret")
	ctx := t.Context()
	base := server.PublicURL(radicaleHost)

	found, err := client.DiscoverAddressBooks(ctx, start)
	if err != nil {
		t.Fatal(err)
	}
	if found.Home != base+"/alice/" || len(found.Calendars) != 1 {
		t.Fatalf("address book discovery: %+v", found)
	}
	people := found.Calendars[0]
	if people.Pillar != PillarContacts || people.Href != base+"/alice/people/" || people.Name != "People" ||
		!people.Writable || !people.SupportsSync || people.SyncToken == "" {
		t.Fatalf("unexpected address book properties: %+v", people)
	}
	initial, err := client.Sync(ctx, people.Href, "")
	if err != nil {
		t.Fatal(err)
	}
	bobTag, err := client.Put(ctx, base+"/alice/people/bob.vcf", interopCard("bob@outpost", "Bob"), "")
	if err != nil {
		t.Fatal(err)
	}
	if data, etag := server.MustGet(t, "alice", "/alice/people/bob.vcf"); etag != bobTag || !strings.Contains(data, "FN:Bob") {
		t.Fatalf("the card did not arrive as written (%s, wrote %s):\n%s", etag, bobTag, data)
	}
	changes, err := client.Sync(ctx, people.Href, initial.Token)
	if err != nil {
		t.Fatal(err)
	}
	if got := memberNames(changes.Changed); !slices.Equal(got, []string{"bob.vcf"}) {
		t.Fatalf("incremental sync: %+v", changes)
	}
	objects, err := client.Multiget(ctx, PillarContacts, people.Href, []string{base + "/alice/people/ada.vcf", base + "/alice/people/bob.vcf"})
	if err != nil {
		t.Fatal(err)
	}
	if len(objects) != 2 || !strings.Contains(objects[0].Data+objects[1].Data, "X-PROVIDER-NOTE:keep me") {
		t.Fatalf("multiget: %+v", objects)
	}
	// Radicale sends the CRLF line endings vCard requires raw inside the XML,
	// which an XML parser turns into bare LF unless Multiget restores them.
	for _, object := range objects {
		if strings.Count(object.Data, "\n") != strings.Count(object.Data, "\r\n") {
			t.Fatalf("multiget lost the CRLF line endings of %s: %q", object.Href, object.Data)
		}
	}
	if _, err := client.Put(ctx, base+"/alice/people/bob.vcf", interopCard("bob@outpost", "Robert"), `"stale"`); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("a stale card update should fail its precondition: %v", err)
	}
	if err := client.Delete(ctx, base+"/alice/people/bob.vcf", bobTag); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := server.Get(t, "alice", "/alice/people/bob.vcf"); ok {
		t.Fatal("the card is still on the server")
	}
}

// TestInteropRadicaleTaskLinkMove verifies Story 66 against a real Radicale
// CalDAV server: moving an event from one CalDAV calendar to another externally
// (DELETE on Home + PUT on Work keeping the same UID) produces a new evt_ ID on
// sync, yet event<->task links and reverse lookups survive via Workspace + UID
// and heal via ResolveTaskLinkTx.
func TestInteropRadicaleTaskLinkMove(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	server := davinterop.StartRadicale(t, map[string]string{"alice": "alice-secret"})
	server.MkCalendar(t, "alice", "/alice/home/", "Home", "#AA3300", "VEVENT")
	server.MkCalendar(t, "alice", "/alice/work/", "Work", "#0055AA", "VEVENT")
	const eventUID = "design-review-move@radicale"
	server.Put(t, "alice", "/alice/home/design-review.ics", interopEvent(eventUID, "Design Review"))

	client, start := radicaleClient(t, server, "alice", "alice-secret")
	found, err := client.Discover(ctx, start)
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	var homeHref, workHref string
	for _, cal := range found.Calendars {
		switch cal.Name {
		case "Home":
			homeHref = cal.Href
		case "Work":
			workHref = cal.Href
		}
	}
	if homeHref == "" || workHref == "" {
		t.Fatalf("expected both Home and Work calendars from Radicale: %+v", found.Calendars)
	}

	store, err := db.Open(ctx, db.OpenOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}

	clk := clock.RealClock{}
	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	homeCalID := id.MustNew(id.PrefixCalendar)
	workCalID := id.MustNew(id.PrefixCalendar)
	nowStr := db.FormatTime(clk.Now().UTC())
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", StorageSlug: "alice", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: homeCalID, WorkspaceID: workspaceID, Slug: "home", Name: "Home", Color: "#aa3300",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: workCalID, WorkspaceID: workspaceID, Slug: "work", Name: "Work", Color: "#0055aa",
		}); err != nil {
			return err
		}
		_, err := tasks.ProvisionNewTx(ctx, q, clk, workspaceID)
		return err
	}); err != nil {
		t.Fatalf("seed workspace & calendars: %v", err)
	}

	tasksSvc, err := tasks.NewService(tasks.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("tasks.NewService: %v", err)
	}

	upsertCalDAVObject := func(q *sqlcgen.Queries, calID, rawICal string) (sqlcgen.CalendarEvent, error) {
		p, err := calendar.Inspect(rawICal)
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		return q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID:                  id.MustNew(id.PrefixEvent),
			WorkspaceID:         workspaceID,
			CalendarID:          calID,
			Uid:                 p.UID,
			Ical:                rawICal,
			Summary:             p.Summary,
			StartsAt:            p.Start,
			UnresolvedStartZone: p.StartZone,
			EndsAt:              p.End,
			UnresolvedEndZone:   p.EndZone,
			EditableStart:       p.EditableStart,
			Recurring:           p.Recurring,
		})
	}

	// 1. Initial CalDAV sync from Radicale pulls the event into Home.
	homeSync, err := client.Sync(ctx, homeHref, "")
	if err != nil {
		t.Fatalf("initial Home sync: %v", err)
	}
	workSync, err := client.Sync(ctx, workHref, "")
	if err != nil {
		t.Fatalf("initial Work sync: %v", err)
	}
	if len(homeSync.Changed) != 1 || len(workSync.Changed) != 0 {
		t.Fatalf("initial sync unexpected: home=%+v work=%+v", homeSync, workSync)
	}
	homeObjs, err := client.Multiget(ctx, PillarCalendar, homeHref, []string{homeSync.Changed[0].Href})
	if err != nil || len(homeObjs) != 1 {
		t.Fatalf("Home multiget = (%+v, %v)", homeObjs, err)
	}

	var evtHome sqlcgen.CalendarEvent
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var uErr error
		evtHome, uErr = upsertCalDAVObject(q, homeCalID, homeObjs[0].Data)
		return uErr
	}); err != nil {
		t.Fatalf("insert Home event: %v", err)
	}

	// 2. Link a Task to the Home event.
	var taskRes tasks.TaskResource
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var cErr error
		taskRes, cErr = tasksSvc.CreateTaskTx(ctx, q, workspaceID, tasks.CreateTaskParams{
			Title: "Prepare design slides",
			Links: []tasks.TaskLinkInput{{Kind: tasks.LinkKindEvent, TargetID: evtHome.ID}},
		})
		return cErr
	}); err != nil {
		t.Fatalf("CreateTaskTx: %v", err)
	}

	// 3. External CalDAV client moves the event from /alice/home/ to /alice/work/ on Radicale.
	server.Put(t, "alice", "/alice/work/design-review.ics", interopEvent(eventUID, "Design Review (Work)"))
	server.Delete(t, "alice", "/alice/home/design-review.ics")

	// 4. Incremental CalDAV sync on both collections sees Home remove and Work add.
	homeDelta, err := client.Sync(ctx, homeHref, homeSync.Token)
	if err != nil {
		t.Fatalf("incremental Home sync: %v", err)
	}
	workDelta, err := client.Sync(ctx, workHref, workSync.Token)
	if err != nil {
		t.Fatalf("incremental Work sync: %v", err)
	}
	if len(homeDelta.Removed) != 1 || len(workDelta.Changed) != 1 {
		t.Fatalf("expected Home remove + Work add, got home=%+v work=%+v", homeDelta, workDelta)
	}
	workObjs, err := client.Multiget(ctx, PillarCalendar, workHref, []string{workDelta.Changed[0].Href})
	if err != nil || len(workObjs) != 1 {
		t.Fatalf("Work multiget = (%+v, %v)", workObjs, err)
	}

	// Apply delete-then-insert cross-calendar move in SQLite.
	var evtWork sqlcgen.CalendarEvent
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{
			WorkspaceID: workspaceID,
			ID:          evtHome.ID,
		}); err != nil {
			return err
		}
		var uErr error
		evtWork, uErr = upsertCalDAVObject(q, workCalID, workObjs[0].Data)
		return uErr
	}); err != nil {
		t.Fatalf("apply cross-calendar move: %v", err)
	}

	// 5. Task link survives via Workspace + UID, reverse lookup finds the task, and resolve-link heals target_id.
	gotTask, err := tasksSvc.GetTask(ctx, workspaceID, taskRes.ID)
	if err != nil {
		t.Fatalf("GetTask after Radicale move: %v", err)
	}
	if len(gotTask.Links) != 1 || gotTask.Links[0].Status != tasks.LinkStatusLive ||
		gotTask.Links[0].TargetID != evtWork.ID || gotTask.Links[0].Title != "Design Review (Work)" ||
		gotTask.Links[0].CalendarID == nil || *gotTask.Links[0].CalendarID != workCalID {
		t.Fatalf("task link after Radicale move = %+v, want live -> %s on Work (%s)", gotTask.Links, evtWork.ID, workCalID)
	}

	linked, err := tasksSvc.ListLinkedTasks(ctx, workspaceID, tasks.LinkKindEvent, evtWork.ID)
	if err != nil {
		t.Fatalf("ListLinkedTasks after Radicale move: %v", err)
	}
	if len(linked.Items) != 1 || linked.Items[0].ID != taskRes.ID {
		t.Fatalf("reverse lookup on moved Radicale event = %+v, want [%s]", linked.Items, taskRes.ID)
	}

	var healed tasks.ResolveTaskLinkResult
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var rErr error
		healed, rErr = tasksSvc.ResolveTaskLinkTx(ctx, q, workspaceID, taskRes.ID, tasks.ResolveTaskLinkParams{
			Kind:     tasks.LinkKindEvent,
			TargetID: evtHome.ID,
		})
		return rErr
	}); err != nil {
		t.Fatalf("ResolveTaskLinkTx: %v", err)
	}
	if !healed.Healed || healed.Link.Status != tasks.LinkStatusLive || healed.Link.TargetID != evtWork.ID {
		t.Fatalf("ResolveTaskLinkTx = %+v, want healed -> %s", healed, evtWork.ID)
	}

	// 6. External deletion on Radicale -> sync deletes evtWork -> link becomes "deleted" with preserved title.
	server.Delete(t, "alice", "/alice/work/design-review.ics")
	finalDelta, err := client.Sync(ctx, workHref, workDelta.Token)
	if err != nil || len(finalDelta.Removed) != 1 {
		t.Fatalf("final Work sync = (%+v, %v), want 1 removal", finalDelta, err)
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{
			WorkspaceID: workspaceID,
			ID:          evtWork.ID,
		})
	}); err != nil {
		t.Fatalf("delete evtWork: %v", err)
	}

	gotTask, err = tasksSvc.GetTask(ctx, workspaceID, taskRes.ID)
	if err != nil {
		t.Fatalf("GetTask after Radicale delete: %v", err)
	}
	if len(gotTask.Links) != 1 || gotTask.Links[0].Status != tasks.LinkStatusDeleted || gotTask.Links[0].Title != "Design Review (Work)" {
		t.Fatalf("task link after Radicale delete = %+v, want deleted 'Design Review (Work)'", gotTask.Links)
	}
}
