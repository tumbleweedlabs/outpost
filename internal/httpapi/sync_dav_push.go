package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	pushPut    = "put"
	pushDelete = "delete"
	// maxPushesPerRun bounds one sync job so polling still runs.
	maxPushesPerRun = 500
	pushBaseBackoff = 30 * time.Second
	pushMaxBackoff  = time.Hour
)

// Conflict policies of a connection.
const (
	policyReview     = "review"
	policyRemoteWins = "remote_wins"
	policyLocalWins  = "local_wins"
	// maxOverrides bounds how often local_wins resends one change before the
	// collision is kept for review.
	maxOverrides = 3
)

// Sync Conflict reasons.
const (
	conflictChanged  = "changed_remotely"
	conflictDeleted  = "deleted_remotely"
	conflictRejected = "rejected"
)

type davPushOff struct{}

// withoutDAVPush marks writes that mirror the provider or remove local copies
// after a disconnect. They must never be sent back to the provider.
func withoutDAVPush(ctx context.Context) context.Context {
	return context.WithValue(ctx, davPushOff{}, true)
}

// davTarget is the followed collection behind a synced Calendar.
func davTarget(ctx context.Context, q *sqlcgen.Queries, workspace, calendarID string) (sqlcgen.DavCollection, bool, error) {
	if off, _ := ctx.Value(davPushOff{}).(bool); off {
		return sqlcgen.DavCollection{}, false, nil
	}
	collection, err := q.GetDAVCollectionForCalendar(ctx, sqlcgen.GetDAVCollectionForCalendarParams{
		WorkspaceID: workspace, CalendarID: sql.NullString{String: calendarID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return collection, false, nil
	}
	return collection, err == nil, err
}

// davObjectFor finds where an event lives on the provider and which provider
// version Outpost last saw. A new event gets a fresh member URL.
func davObjectFor(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, event sqlcgen.CalendarEvent) (href, etag string, err error) {
	object, err := q.GetDAVObjectForEvent(ctx, sqlcgen.GetDAVObjectForEventParams{
		CollectionID: collection.ID, EventID: sql.NullString{String: event.ID, Valid: true},
	})
	if err == nil {
		return object.Href, object.Etag, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	push, err := q.GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{CollectionID: collection.ID, EventID: event.ID})
	if err == nil {
		return push.Href, push.BaseEtag, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	kind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: collection.WorkspaceID, ID: collection.ConnectionID})
	if err != nil {
		return "", "", err
	}
	if kind == googleKind {
		// A Google object is named by its iCalendar UID, which Google keeps
		// as the event's iCalUID.
		return event.Uid, "", nil
	}
	// A new event keeps the member name a native client chose, so a phone and
	// the provider agree on its URL.
	return strings.TrimSuffix(collection.Href, "/") + "/" + davMemberSegment(davEventName(event.ID, event.DavName)), "", nil
}

// noteDAVPut records, in the transaction of a local change, that the event
// must be uploaded to its provider.
func noteDAVPut(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	collection, ok, err := davTarget(ctx, q, event.WorkspaceID, event.CalendarID)
	if !ok || err != nil {
		return err
	}
	href, etag, err := davObjectFor(ctx, q, collection, event)
	if err != nil {
		return err
	}
	return savePush(ctx, deps, q, collection, sqlcgen.UpsertDAVPushParams{
		Href: href, EventID: event.ID, Op: pushPut, BaseEtag: etag, Ical: event.Ical, Summary: event.Summary,
	})
}

// noteDAVDelete records that an event leaving a synced Calendar must be
// removed from the provider. A new event that never reached the provider is
// simply forgotten.
func noteDAVDelete(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	collection, ok, err := davTarget(ctx, q, event.WorkspaceID, event.CalendarID)
	if !ok || err != nil {
		return err
	}
	href, etag, err := davObjectFor(ctx, q, collection, event)
	if err != nil {
		return err
	}
	if etag == "" {
		if _, err := q.GetDAVObjectForEvent(ctx, sqlcgen.GetDAVObjectForEventParams{
			CollectionID: collection.ID, EventID: sql.NullString{String: event.ID, Valid: true},
		}); errors.Is(err, sql.ErrNoRows) {
			// Never uploaded. A running upload that lands anyway is removed
			// again when its result is recorded.
			return q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: collection.ID, Href: href})
		} else if err != nil {
			return err
		}
	}
	return savePush(ctx, deps, q, collection, sqlcgen.UpsertDAVPushParams{
		Href: href, EventID: event.ID, Op: pushDelete, BaseEtag: etag, Ical: event.Ical, Summary: event.Summary,
	})
}

func savePush(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, push sqlcgen.UpsertDAVPushParams) error {
	push.CollectionID, push.WorkspaceID, push.ConnectionID, push.Now = collection.ID, collection.WorkspaceID, collection.ConnectionID, davNow(deps)
	if push.ItemKind == "" {
		push.ItemKind = itemEvent
	}
	if err := q.UpsertDAVPush(ctx, push); err != nil {
		return err
	}
	if deps.Jobs == nil {
		return nil
	}
	if _, err := enqueueDAV(ctx, q, deps.Jobs(), collection.WorkspaceID, collection.ConnectionID); err != nil {
		return err
	}
	return recordCalendarChange(ctx, deps, q, collection.WorkspaceID, "sync_connection", collection.ConnectionID, "", "", wsync.OpUpsert)
}

func pushBackoff(attempts int64) time.Duration {
	d := pushBaseBackoff
	for i := int64(1); i < attempts && d < pushMaxBackoff; i++ {
		d *= 2
	}
	return min(d, pushMaxBackoff)
}

// pushResult is the provider's answer to one upload or removal.
type pushResult struct {
	etag   string
	remote *providersync.Object // the provider copy, when Outpost had to read it
	err    error
	// Google only: the stored events behind the object after the change,
	// and whether any request of a multi-request change already landed.
	google   *googleItemUpdate
	progress bool
	// Google Contacts only: the stored contacts after the change, the member
	// URL Google gave a new Contact, and whether the local card should show
	// Google's copy, remote, once the change is recorded.
	googleContacts *googleContactUpdate
	href           string
	mirror         bool
}

// pushDAV uploads the connection's due local changes one at a time. Each
// result is committed on its own, after the connection, credentials, account
// and job lease are checked again, so a disconnect or suspension during an
// upload never brings removed records back. It stops at the first result it
// may not record, and returns an error only when the whole connection must
// stop, such as rejected credentials.
func pushDAV(ctx context.Context, deps Dependencies, job jobs.Job, session *davSession) error {
	store := deps.Store()
	for range maxPushesPerRun {
		push, err := store.Queries().NextDuePush(ctx, sqlcgen.NextDuePushParams{ConnectionID: session.row.ID, NextAttemptAt: davNow(deps)})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		collection, err := store.Queries().GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: job.WorkspaceID, ID: push.CollectionID})
		if err != nil {
			return err
		}
		// Check before sending too, so a job that lost the connection does
		// not make one more provider write.
		var current bool
		if err := store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			current, err = davJobCurrent(ctx, deps, q, job, session.row.ID, session.cipher)
			return err
		}); err != nil || !current {
			return err
		}
		var result pushResult
		switch {
		case session.row.Kind == googleKind && push.ItemKind == itemContact:
			result = sendGoogleContactPush(ctx, deps, session, collection, push)
		case session.row.Kind == googleKind && push.ItemKind == itemGroup:
			result = sendGoogleGroupPush(ctx, deps, session, collection, push)
		case session.row.Kind == googleKind:
			result = sendGooglePush(ctx, deps, session, collection, push)
		default:
			result = sendPush(ctx, session, collection, push)
		}
		if errors.Is(result.err, providersync.ErrUnauthorized) || errors.Is(result.err, providersync.ErrOutOfScope) {
			return result.err
		}
		recorded := false
		err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if ok, err := davJobCurrent(ctx, deps, q, job, session.row.ID, session.cipher); !ok || err != nil {
				return err
			}
			fresh, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: job.WorkspaceID, ID: collection.ID})
			if errors.Is(err, sql.ErrNoRows) {
				return nil
			}
			if err != nil {
				return err
			}
			if !davFollowed(fresh) || fresh.CalendarID != collection.CalendarID || fresh.AddressBookID != collection.AddressBookID {
				return nil // Unfollowed during the upload.
			}
			if err := recordPush(ctx, deps, q, fresh, push, result); err != nil {
				return err
			}
			recorded = true
			return recordCalendarChange(ctx, deps, q, job.WorkspaceID, "sync_connection", session.row.ID, "", "", wsync.OpUpsert)
		})
		if err != nil || !recorded {
			// Not recording means the job no longer owns the connection, or
			// the Calendar or Address Book went away: leave the change for whoever does.
			return err
		}
	}
	return nil
}

// sendPush makes the provider requests for one change outside any
// transaction. When the provider refuses a conditional write, it reads the
// provider copy so the result can be settled without guessing.
func sendPush(ctx context.Context, session *davSession, collection sqlcgen.DavCollection, push sqlcgen.DavPush) pushResult {
	var result pushResult
	result.err = session.do(ctx, func(client *providersync.DAVClient) error {
		result = pushResult{}
		var err error
		if push.Op == pushPut {
			result.etag, err = client.Put(ctx, push.Href, push.Ical, push.BaseEtag)
		} else {
			err = client.Delete(ctx, push.Href, push.BaseEtag)
		}
		var rejected providersync.RejectedError
		if errors.Is(err, providersync.ErrPrecondition) || errors.As(err, &rejected) || (err == nil && push.Op == pushPut && result.etag == "") {
			objects, readErr := client.Multiget(ctx, providersync.Pillar(collection.Pillar), collection.Href, []string{push.Href})
			switch {
			case readErr != nil && err == nil:
				// The upload worked, but without its new version a later
				// conditional write would fail. Try again after a backoff:
				// the retry finds its own copy on the provider.
				return fmt.Errorf("The change was sent, but Outpost could not read it back: %w", readErr)
			case readErr != nil:
				return readErr
			case len(objects) > 0:
				result.remote = &objects[0]
			}
		}
		return err
	})
	return result
}

// recordPush settles one sent change. A temporary failure waits for another
// attempt after a backoff.
func recordPush(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, result pushResult) error {
	ctx = withoutDAVPush(ctx)
	if result.google != nil {
		if err := applyGoogleItems(ctx, q, collection.ID, *result.google); err != nil {
			return err
		}
	}
	if result.googleContacts != nil {
		if err := applyGoogleContacts(ctx, q, collection.ID, *result.googleContacts); err != nil {
			return err
		}
	}
	if result.href != "" && result.href != sent.Href {
		// A new, renamed or recreated Contact is named by the resource
		// Google gave it. A change already queued under that name stays and
		// moves onto this one's result; the moved change is dropped.
		moved, err := q.MoveDAVPush(ctx, sqlcgen.MoveDAVPushParams{NewHref: result.href, CollectionID: collection.ID, OldHref: sent.Href})
		if err != nil {
			return err
		}
		if err := q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
			return err
		}
		// A renamed or recreated contact leaves its old member behind.
		if err := q.DeleteDAVCard(ctx, sqlcgen.DeleteDAVCardParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
			return err
		}
		sent.Href = result.href
		// Only the moved change is based on the copy the sync attached. A
		// change that was already waiting there keeps the version it was
		// queued against, so a change made on Google since still conflicts.
		if errors.Is(result.err, errPushMoved) {
			if moved == 0 {
				return nil
			}
			return q.RebaseDAVPush(ctx, sqlcgen.RebaseDAVPushParams{BaseEtag: result.etag, CollectionID: collection.ID, Href: sent.Href})
		}
	}
	var rejected providersync.RejectedError
	switch {
	case result.err == nil:
		etag := result.etag
		if etag == "" && result.remote != nil {
			etag = result.remote.ETag
		}
		if err := recordUploaded(ctx, deps, q, collection, sent, etag); err != nil {
			return err
		}
		if result.mirror && result.remote != nil {
			return mirrorGoogleCard(ctx, deps, q, collection, sent, *result.remote)
		}
		return nil
	case errors.Is(result.err, providersync.ErrPrecondition):
		switch {
		case sent.Op == pushDelete && result.remote == nil:
			return recordUploaded(ctx, deps, q, collection, sent, "")
		case sent.Op == pushPut && result.remote != nil && sameRemote(sent.ItemKind, result.remote.Data, sent.Ical):
			// An earlier attempt already landed before Outpost could record it.
			return recordUploaded(ctx, deps, q, collection, sent, result.remote.ETag)
		case result.remote == nil:
			return keepRemote(ctx, deps, q, collection, sent, nil, conflictDeleted, deletedRemotely(sent.ItemKind))
		default:
			return keepRemote(ctx, deps, q, collection, sent, result.remote, conflictChanged, changedRemotely(sent.ItemKind))
		}
	case errors.As(result.err, &rejected):
		return keepRemote(ctx, deps, q, collection, sent, result.remote, conflictRejected, result.err.Error())
	default:
		attempts := sent.Attempts
		if result.progress {
			// Part of the change reached Google: the retry sends the rest
			// against the versions those requests produced.
			if err := recordPartialPush(ctx, q, collection, sent, result.etag); err != nil {
				return err
			}
			attempts = 0
		}
		next := deps.Clock.Now().UTC().Add(pushBackoff(attempts + 1)).Format(db.TimestampFormat)
		return q.FailDAVPush(ctx, sqlcgen.FailDAVPushParams{
			Error: result.err.Error(), NextAttemptAt: next, CollectionID: sent.CollectionID, Href: sent.Href, Revision: sent.Revision,
		})
	}
}

// recordPartialPush moves a change that partly reached Google onto the
// version those requests produced, so the stored pieces or card, the object
// version and the queued change agree for the retry.
func recordPartialPush(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, etag string) error {
	if isCard(sent.ItemKind) {
		// A Contact Group reached Google, but not all of its change did.
		if sent.Op == pushPut {
			if _, err := recordCardUploaded(ctx, q, collection, sent, etag); err != nil {
				return err
			}
		}
	} else if etag == "" {
		if err := q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
			return err
		}
	} else {
		eventID := sql.NullString{}
		if event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: collection.WorkspaceID, ID: sent.EventID}); err == nil && event.CalendarID == collection.CalendarID.String {
			eventID = sql.NullString{String: event.ID, Valid: true}
		} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: collection.ID, Href: sent.Href, Etag: etag, Kind: "event", EventID: eventID,
		}); err != nil {
			return err
		}
	}
	return q.RebaseDAVPush(ctx, sqlcgen.RebaseDAVPushParams{BaseEtag: etag, CollectionID: collection.ID, Href: sent.Href})
}

// recordUploaded stores the provider version after a successful change. A
// local change made while the request was in flight stays queued against the
// new version.
func recordUploaded(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, etag string) error {
	fresh, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: sent.CollectionID, Href: sent.Href})
	pending := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	// itemID is the local item that mirrors the uploaded copy, if any.
	var itemID string
	switch {
	case isCard(sent.ItemKind):
		itemID, err = recordCardUploaded(ctx, q, collection, sent, etag)
	case sent.Op == pushDelete:
		err = q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: sent.Href})
	default:
		itemID, err = recordEventUploaded(ctx, q, collection, sent, etag)
	}
	if err != nil {
		return err
	}
	remoteRaw := sent.Ical
	if sent.Op == pushDelete {
		etag, remoteRaw = "", ""
	}
	if err := refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, etag, itemID); err != nil {
		return err
	}
	switch {
	case pending && fresh.Revision == sent.Revision:
		return q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: collection.ID, Href: sent.Href})
	case pending:
		return q.RebaseDAVPush(ctx, sqlcgen.RebaseDAVPushParams{BaseEtag: etag, CollectionID: collection.ID, Href: sent.Href})
	case sent.Op == pushPut && itemID == "":
		// The item was removed locally while it was being created on the
		// provider: remove the new provider copy too.
		return savePush(ctx, deps, q, collection, sqlcgen.UpsertDAVPushParams{
			Href: sent.Href, ItemKind: sent.ItemKind, EventID: sent.EventID, Op: pushDelete, BaseEtag: etag, Ical: sent.Ical, Summary: sent.Summary,
		})
	}
	return nil
}

// recordEventUploaded stores the provider version of an uploaded event. It
// returns the event when it still lives in the Calendar.
func recordEventUploaded(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, etag string) (string, error) {
	eventID := sql.NullString{}
	if event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: collection.WorkspaceID, ID: sent.EventID}); err == nil && event.CalendarID == collection.CalendarID.String {
		eventID = sql.NullString{String: event.ID, Valid: true}
	} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	return eventID.String, q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
		CollectionID: collection.ID, Href: sent.Href, Etag: etag, Kind: "event", EventID: eventID,
	})
}

// keepRemote settles a change the provider did not take: the provider copy
// becomes the live local copy and the local edit is saved as a Sync Conflict.
// A connection's conflict policy can settle a version collision without a
// conflict instead; a change the provider refused is always kept for review.
func keepRemote(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush,
	remote *providersync.Object, reason, detail string) error {
	ctx = withoutDAVPush(ctx)
	review := true
	if reason != conflictRejected {
		policy, err := q.GetSyncConflictPolicy(ctx, collection.ConnectionID)
		if err != nil {
			return err
		}
		if policy == policyLocalWins {
			if resent, err := keepLocal(ctx, deps, q, collection, sent, remote); resent || err != nil {
				return err
			}
		}
		review = policy != policyRemoteWins
	}
	if isCard(sent.ItemKind) {
		return keepRemoteCard(ctx, deps, q, collection, sent, remote, reason, detail, review)
	}
	calendarID := collection.CalendarID.String
	event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: collection.WorkspaceID, ID: sent.EventID})
	switch {
	case errors.Is(err, sql.ErrNoRows):
		event = sqlcgen.CalendarEvent{}
	case err != nil:
		return err
	}
	local := sent.Ical
	if sent.Op == pushPut && event.ID != "" && event.CalendarID == calendarID {
		local = event.Ical
	}
	remoteRaw, remoteETag := "", ""
	if remote != nil {
		remoteRaw, remoteETag = calendar.NormalizeRemote(remote.Data), remote.ETag
	}
	if err := q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
		return err
	}
	payload, usable := calendar.Payload{}, false
	if remote != nil {
		var isEvent bool
		payload, isEvent, err = calendar.InspectRemote(remoteRaw)
		usable = isEvent && err == nil
	}
	switch {
	case usable && event.ID != "" && event.CalendarID == calendarID:
		if event.Ical != payload.Raw {
			if event, err = replaceCalendarEventTx(ctx, deps, q, event, calendarID, payload); err != nil {
				return err
			}
		}
	case usable:
		// The local copy was deleted or moved away; bring the provider copy back.
		eventID := sent.EventID
		if event.ID != "" {
			if eventID, err = id.New(id.PrefixEvent); err != nil {
				return err
			}
		}
		if event, err = createCalendarEventTx(ctx, deps, q, collection.WorkspaceID, calendarID, eventID, "", payload); err != nil {
			return err
		}
	case remote == nil && event.ID != "" && event.CalendarID == calendarID:
		if err := deleteCalendarEventTx(ctx, deps, q, event); err != nil {
			return err
		}
		event = sqlcgen.CalendarEvent{}
	}
	switch {
	case usable:
		if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: collection.ID, Href: sent.Href, Etag: remoteETag, Kind: "event", EventID: sql.NullString{String: event.ID, Valid: true},
		}); err != nil {
			return err
		}
	case remote != nil:
		// The provider copy is not an event Outpost can show; leave it alone.
		if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{CollectionID: collection.ID, Href: sent.Href, Etag: remoteETag, Kind: "ignored"}); err != nil {
			return err
		}
	default:
		if err := q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
			return err
		}
	}
	if err := refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, event.ID); err != nil {
		return err
	}
	if !review || (sent.Op == pushDelete && remote == nil) {
		return nil // Remote wins silently, or both sides agree the event is gone.
	}
	conflictID, err := id.New(id.PrefixSyncConflict)
	if err != nil {
		return err
	}
	summary := sent.Summary
	if usable && payload.Summary != "" {
		summary = payload.Summary
	}
	return q.CreateSyncConflict(ctx, sqlcgen.CreateSyncConflictParams{
		ID: conflictID, WorkspaceID: collection.WorkspaceID, ConnectionID: collection.ConnectionID, CollectionID: collection.ID,
		Href: sent.Href, ItemKind: itemEvent, EventID: event.ID, Summary: summary, Reason: reason, Detail: detail, LocalOp: sent.Op,
		LocalIcal: local, RemoteIcal: remoteRaw, RemoteEtag: remoteETag, CreatedAt: davNow(deps),
	})
}

// keepLocal is the local_wins policy: it sends the unsent change again against
// the provider's new version, and the provider's If-Match check still guards
// that write. It reports false, so the collision is kept for review, when
// Outpost may no longer change the Calendar or Address Book, when the provider
// copy is not an item Outpost can show, or when the provider kept changing it.
func keepLocal(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush,
	remote *providersync.Object) (bool, error) {
	connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
	if err != nil || davReadOnly(collection, connectionReadOnly) {
		return false, err
	}
	card := isCard(sent.ItemKind)
	remoteRaw, etag := "", ""
	if remote != nil {
		remoteRaw, etag = calendar.NormalizeRemote(remote.Data), remote.ETag
		if card {
			remoteRaw = remote.Data
			if entry, err := contacts.InspectDAV(remoteRaw); err != nil || entry.Group != (sent.ItemKind == itemGroup) {
				return false, nil
			}
		} else if _, isEvent, err := calendar.InspectRemote(remoteRaw); !isEvent || err != nil {
			return false, nil
		}
	}
	overrides, err := q.OverrideDAVPush(ctx, sqlcgen.OverrideDAVPushParams{
		BaseEtag: etag, Now: davNow(deps), CollectionID: collection.ID, Href: sent.Href,
	})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && overrides > maxOverrides) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	itemID := ""
	switch {
	case card && remote == nil:
		err = q.DeleteDAVCard(ctx, sqlcgen.DeleteDAVCardParams{CollectionID: collection.ID, Href: sent.Href})
	case card:
		// The mirror takes the provider's version, so the resent change
		// matches it, and stays linked to the local card.
		mirror := sent
		mirror.Op = pushPut
		itemID, err = recordCardUploaded(ctx, q, collection, mirror, etag)
	case remote == nil:
		err = q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: sent.Href})
	default:
		mirror := sent
		mirror.Op = pushPut
		itemID, err = recordEventUploaded(ctx, q, collection, mirror, etag)
	}
	if err != nil {
		return false, err
	}
	return true, refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, etag, itemID)
}

// refreshConflicts shows the provider's current copy in the open conflicts
// of one member. remoteRaw is empty when the provider deleted it.
func refreshConflicts(ctx context.Context, q *sqlcgen.Queries, collectionID, href, remoteRaw, etag, eventID string) error {
	return q.RefreshSyncConflicts(ctx, sqlcgen.RefreshSyncConflictsParams{
		RemoteIcal: remoteRaw, RemoteEtag: etag, EventID: eventID, CollectionID: collectionID, Href: href,
	})
}

// davJobCurrent reports whether a sync job may still write for its
// connection: the connection exists, its account is active, its credentials
// are the ones the job used, and the job still holds its lease.
func davJobCurrent(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, job jobs.Job, connectionID, cipher string) (bool, error) {
	fresh, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: job.WorkspaceID, ID: connectionID})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if fresh.UserStatus != "active" || fresh.CredentialCipher != cipher || fresh.JobID.String != job.ID {
		return false, nil
	}
	running, err := q.GetJobByIDAndWorkspace(ctx, sqlcgen.GetJobByIDAndWorkspaceParams{
		ID: job.ID, WorkspaceID: sql.NullString{String: job.WorkspaceID, Valid: true},
	})
	if err != nil {
		return false, err
	}
	if running.Status != string(jobs.StatusRunning) || running.LeaseOwner.String != job.LeaseOwner || running.Attempts != job.Attempts || running.LeaseExpiresAt.String <= davNow(deps) {
		return false, jobs.ErrLeaseLost
	}
	return true, nil
}

// pendingPushes indexes a collection's unsent changes by member URL.
func pendingPushes(ctx context.Context, q *sqlcgen.Queries, collectionID string) (map[string]sqlcgen.DavPush, error) {
	rows, err := q.ListCollectionPushes(ctx, collectionID)
	if err != nil {
		return nil, err
	}
	pending := make(map[string]sqlcgen.DavPush, len(rows))
	for _, row := range rows {
		pending[row.Href] = row
	}
	return pending, nil
}

// settleIncoming handles a provider change to a member with an unsent local
// change. It reports false when the member has no unsent change.
func settleIncoming(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, pending map[string]sqlcgen.DavPush,
	href string, remote *providersync.Object) (bool, error) {
	push, ok := pending[href]
	if !ok {
		return false, nil
	}
	delete(pending, href)
	switch {
	case remote == nil && push.Op == pushDelete:
		return true, recordUploaded(withoutDAVPush(ctx), deps, q, collection, push, "")
	case remote != nil && push.Op == pushPut && sameRemote(push.ItemKind, remote.Data, push.Ical):
		return true, recordUploaded(withoutDAVPush(ctx), deps, q, collection, push, remote.ETag)
	case remote == nil:
		return true, keepRemote(ctx, deps, q, collection, push, nil, conflictDeleted, deletedRemotely(push.ItemKind))
	default:
		return true, keepRemote(ctx, deps, q, collection, push, remote, conflictChanged, changedRemotely(push.ItemKind))
	}
}

// delayDuePushes backs off every change that is due when the job could not
// reach the provider at all, such as when the session failed to open.
func delayDuePushes(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, connectionID, now string, cause error) error {
	due, err := q.ListDueDAVPushes(ctx, sqlcgen.ListDueDAVPushesParams{ConnectionID: connectionID, NextAttemptAt: now})
	if err != nil {
		return err
	}
	for _, push := range due {
		next := deps.Clock.Now().UTC().Add(pushBackoff(push.Attempts + 1)).Format(db.TimestampFormat)
		if err := q.FailDAVPush(ctx, sqlcgen.FailDAVPushParams{
			Error: cause.Error(), NextAttemptAt: next, CollectionID: push.CollectionID, Href: push.Href, Revision: push.Revision,
		}); err != nil {
			return err
		}
	}
	return nil
}

func deletedRemotely(kind string) string {
	return "The " + itemNoun(kind) + " was deleted on the provider."
}

func changedRemotely(kind string) string {
	return "The " + itemNoun(kind) + " changed on the provider."
}

func pushSummary(failed int) string {
	return fmt.Sprintf("%d %s could not be sent to the provider yet. Outpost will try again.", failed, plural(failed, "change", "changes"))
}

// davReadOnly reports whether Outpost must not change a followed collection:
// the provider denies write access, or the User turned writing off for the
// account or the Calendar or Address Book.
func davReadOnly(collection sqlcgen.DavCollection, connectionReadOnly bool) bool {
	return connectionReadOnly || collection.ReadOnly || !collection.RemoteWritable
}

// davAccountReadOnly reports whether Outpost must not change any Calendar or
// Address Book of a provider account: the User turned writing off, or the provider only granted
// reading, as for a Google account signed in with the read-only scope.
func davAccountReadOnly(readOnly, grantReadOnly bool) bool {
	return readOnly || grantReadOnly
}

// applyDAVAccess keeps a mirror Calendar's or Address Book's read-only flag in
// step with the provider's permissions and the User's switches.
func applyDAVAccess(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, connectionReadOnly bool) error {
	if collection.AddressBookID.Valid {
		book, err := q.SetAddressBookReadOnly(ctx, sqlcgen.SetAddressBookReadOnlyParams{
			WorkspaceID: collection.WorkspaceID, ID: collection.AddressBookID.String, ReadOnly: davReadOnly(collection, connectionReadOnly),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil // Unchanged.
		}
		if err != nil {
			return err
		}
		return recordAddressBook(ctx, deps, q, book.WorkspaceID, book.ID, wsync.OpUpsert)
	}
	if !collection.CalendarID.Valid {
		return nil
	}
	cal, err := q.SetCalendarReadOnly(ctx, sqlcgen.SetCalendarReadOnlyParams{
		WorkspaceID: collection.WorkspaceID, ID: collection.CalendarID.String, ReadOnly: davReadOnly(collection, connectionReadOnly),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil // Unchanged.
	}
	if err != nil {
		return err
	}
	return recordCalendarChange(ctx, deps, q, cal.WorkspaceID, "calendar", cal.ID, "", calendarETag(cal.ID, cal.Version), wsync.OpUpsert)
}
