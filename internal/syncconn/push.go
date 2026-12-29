package syncconn

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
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

func pushBackoff(attempts int64) time.Duration {
	d := pushBaseBackoff
	for i := int64(1); i < attempts && d < pushMaxBackoff; i++ {
		d *= 2
	}
	return min(d, pushMaxBackoff)
}

// pushDAV uploads the connection's due local changes one at a time. Each
// result is committed on its own, after the connection, credentials, account
// and job lease are checked again, so a disconnect or suspension during an
// upload never brings removed records back. It stops at the first result it
// may not record, and returns an error only when the whole connection must
// stop, such as rejected credentials.
func (s *Service) pushDAV(ctx context.Context, job jobs.Job, session *Session) error {
	for range maxPushesPerRun {
		push, err := s.store.Queries().NextDuePush(ctx, sqlcgen.NextDuePushParams{ConnectionID: session.Row.ID, NextAttemptAt: s.Now()})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		collection, err := s.store.Queries().GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: job.WorkspaceID, ID: push.CollectionID})
		if err != nil {
			return err
		}
		// Check before sending too, so a job that lost the connection does not
		// make one more provider write.
		var current bool
		if err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			current, err = s.davJobCurrent(ctx, q, job, session.Row.ID, session.Cipher)
			return err
		}); err != nil || !current {
			return err
		}
		var result PushResult
		if session.Row.Kind == KindGoogle {
			result = s.sendGoogleDispatch(ctx, session, collection, push)
		} else {
			result = sendPush(ctx, session, collection, push)
		}
		if errors.Is(result.Err, providersync.ErrUnauthorized) || errors.Is(result.Err, providersync.ErrOutOfScope) {
			return result.Err
		}
		recorded := false
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if ok, err := s.davJobCurrent(ctx, q, job, session.Row.ID, session.Cipher); !ok || err != nil {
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
			if err := s.recordPushTx(ctx, q, fresh, push, result); err != nil {
				return err
			}
			recorded = true
			return s.recordChangeTx(ctx, q, job.WorkspaceID, "sync_connection", session.Row.ID, "", "", wsync.OpUpsert)
		})
		if err != nil || !recorded {
			// Not recording means the job no longer owns the connection, or
			// the Calendar or Address Book went away: leave the change for
			// whoever does.
			return err
		}
	}
	return nil
}

// sameSentObject reports whether remoteData already matches the local object
// carried by push (including legacy CalDAV RSVP compatibility for pre-upgrade
// rows).
func sameSentObject(push sqlcgen.DavPush, remoteData string) bool {
	if push.ItemKind == ItemEvent {
		return SameRemote(push.ItemKind, remoteData, calendar.PrepareCalDAVPushICal(push.Ical, push.RecurrenceID, push.Comment, push.OccurrenceRsvpJson))
	}
	return SameRemote(push.ItemKind, remoteData, push.Ical)
}

// sendPush makes the provider requests for one change outside any transaction.
// When the provider refuses a conditional write, it reads the provider copy so
// the result can be settled without guessing.
func sendPush(ctx context.Context, session *Session, collection sqlcgen.DavCollection, push sqlcgen.DavPush) PushResult {
	var result PushResult
	result.Err = session.Do(ctx, func(client *providersync.DAVClient) error {
		result = PushResult{}
		var err error
		opts := providersync.DAVWriteOptions{SuppressScheduleReply: !push.Notify}
		if push.Op == PushPut {
			body := push.Ical
			if push.ItemKind == ItemEvent {
				body = calendar.PrepareCalDAVPushICal(push.Ical, push.RecurrenceID, push.Comment, push.OccurrenceRsvpJson)
			}
			result.ETag, err = client.PutWithOptions(ctx, push.Href, body, push.BaseEtag, opts)
		} else {
			err = client.DeleteWithOptions(ctx, push.Href, push.BaseEtag, opts)
		}
		var rejected providersync.RejectedError
		if errors.Is(err, providersync.ErrPrecondition) || errors.As(err, &rejected) || (err == nil && push.Op == PushPut && result.ETag == "") {
			objects, readErr := client.Multiget(ctx, providersync.Pillar(collection.Pillar), collection.Href, []string{push.Href})
			switch {
			case readErr != nil && err == nil:
				// The upload worked, but without its new version a later
				// conditional write would fail. Try again after a backoff: the
				// retry finds its own copy on the provider.
				return fmt.Errorf("The change was sent, but Outpost could not read it back: %w", readErr)
			case readErr != nil:
				return readErr
			case len(objects) > 0:
				result.Remote = &objects[0]
			}
		}
		return err
	})
	return result
}

// recordPushTx settles one sent change. A temporary failure waits for another
// attempt after a backoff.
func (s *Service) recordPushTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, result PushResult) error {
	if result.AfterApplyTx != nil {
		if err := result.AfterApplyTx(ctx, q); err != nil {
			return err
		}
	}
	if result.Href != "" && result.Href != sent.Href {
		// A new, renamed or recreated Contact is named by the resource Google
		// gave it. A change already queued under that name stays and moves
		// onto this one's result; the moved change is dropped.
		moved, err := q.MoveDAVPush(ctx, sqlcgen.MoveDAVPushParams{NewHref: result.Href, CollectionID: collection.ID, OldHref: sent.Href})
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
		sent.Href = result.Href
		// Only the moved change is based on the copy the sync attached. A
		// change that was already waiting there keeps the version it was
		// queued against, so a change made on Google since still conflicts.
		if errors.Is(result.Err, ErrPushMoved) {
			if moved == 0 {
				return nil
			}
			return q.RebaseDAVPush(ctx, sqlcgen.RebaseDAVPushParams{BaseEtag: result.ETag, CollectionID: collection.ID, Href: sent.Href})
		}
	}
	var rejected providersync.RejectedError
	switch {
	case result.Err == nil:
		etag := result.ETag
		if etag == "" && result.Remote != nil {
			etag = result.Remote.ETag
		}
		if err := s.recordUploadedTx(ctx, q, collection, sent, etag); err != nil {
			return err
		}
		if result.MirrorCard && result.Remote != nil {
			return s.mirrorGoogleCardTx(ctx, q, collection, sent, *result.Remote)
		}
		return nil
	case errors.Is(result.Err, providersync.ErrPrecondition):
		switch {
		case sent.Op == PushDelete && result.Remote == nil:
			return s.recordUploadedTx(ctx, q, collection, sent, "")
		case sent.Op == PushPut && result.Remote != nil && sameSentObject(sent, result.Remote.Data):
			// An earlier attempt already landed before Outpost could record it.
			return s.recordUploadedTx(ctx, q, collection, sent, result.Remote.ETag)
		case result.Remote == nil:
			return s.keepRemoteTx(ctx, q, collection, sent, nil, ConflictDeleted, deletedRemotely(sent.ItemKind))
		default:
			return s.keepRemoteTx(ctx, q, collection, sent, result.Remote, ConflictChanged, changedRemotely(sent.ItemKind))
		}
	case errors.As(result.Err, &rejected):
		return s.keepRemoteTx(ctx, q, collection, sent, result.Remote, ConflictRejected, result.Err.Error())
	default:
		attempts := sent.Attempts
		if result.Progress {
			// Part of the change reached Google: the retry sends the rest
			// against the versions those requests produced.
			if err := s.recordPartialPushTx(ctx, q, collection, sent, result.ETag); err != nil {
				return err
			}
			attempts = 0
		}
		next := s.clock.Now().UTC().Add(pushBackoff(attempts + 1)).Format(db.TimestampFormat)
		return q.FailDAVPush(ctx, sqlcgen.FailDAVPushParams{
			Error: result.Err.Error(), NextAttemptAt: next, CollectionID: sent.CollectionID, Href: sent.Href, Revision: sent.Revision,
		})
	}
}

// mirrorGoogleCardTx shows Google's copy of a Contact or Contact Group once a
// change to it is recorded, when Google did not keep all of the card, such as
// properties it has no field for. A local change queued meanwhile goes out
// next and is left alone.
func (s *Service) mirrorGoogleCardTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush,
	remote providersync.Object) error {
	if sent.Op != PushPut || SameRemote(sent.ItemKind, remote.Data, sent.Ical) {
		return nil
	}
	if _, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: sent.Href}); err == nil {
		return nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	stored, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: sent.Href})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && davCardLocalID(stored) == "") {
		return nil // The Contact left the Address Book meanwhile.
	}
	if err != nil {
		return err
	}
	_, err = s.applyRemoteCardTx(ctx, q, collection, collection.AddressBookID.String,
		map[string]sqlcgen.DavCard{sent.Href: stored}, remote, map[string]bool{}, nil)
	return err
}

// recordPartialPushTx moves a change that partly reached Google onto the
// version those requests produced, so the stored pieces or card, the object
// version and the queued change agree for the retry.
func (s *Service) recordPartialPushTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, etag string) error {
	if isCard(sent.ItemKind) {
		// A Contact Group reached Google, but not all of its change did.
		if sent.Op == PushPut {
			if _, err := recordCardUploaded(ctx, q, collection, sent, etag); err != nil {
				return err
			}
		}
	} else if etag == "" {
		if err := q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
			return err
		}
	} else {
		if _, err := s.recordEventUploaded(ctx, q, collection, sent, etag); err != nil {
			return err
		}
	}
	return q.RebaseDAVPush(ctx, sqlcgen.RebaseDAVPushParams{BaseEtag: etag, CollectionID: collection.ID, Href: sent.Href})
}

// recordUploadedTx stores the provider version after a successful change. A
// local change made while the request was in flight stays queued against the
// new version.
func (s *Service) recordUploadedTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, etag string) error {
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
	case sent.Op == PushDelete:
		err = q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: sent.Href})
	default:
		itemID, err = s.recordEventUploaded(ctx, q, collection, sent, etag)
	}
	if err != nil {
		return err
	}
	remoteRaw := sent.Ical
	if sent.Op == PushDelete {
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
	case sent.Op == PushPut && itemID == "" && !sent.IsDecline:
		// The item was removed locally while it was being created on the
		// provider: remove the new provider copy too. Decline-to-Trash pushes
		// intentionally live in Calendar Trash and must never follow up with a
		// provider DELETE.
		return s.savePush(ctx, q, collection, davPushSpec{
			Href: sent.Href, ItemKind: sent.ItemKind, EventID: sent.EventID, Op: PushDelete, BaseEtag: etag, Ical: sent.Ical, Summary: sent.Summary,
		})
	}
	return nil
}

// recordEventUploaded stores the provider version of an uploaded event. It
// returns the event when it still lives in the Calendar, or preserves the
// trash_event_id link when a declined event sits in Calendar Trash.
func (s *Service) recordEventUploaded(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, etag string) (string, error) {
	eventID := sql.NullString{}
	trashEventID := sql.NullString{}
	if event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: collection.WorkspaceID, ID: sent.EventID}); err == nil && event.CalendarID == collection.CalendarID.String {
		eventID = sql.NullString{String: event.ID, Valid: true}
	} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	} else if collection.CalendarID.Valid {
		if trashed, terr := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
			WorkspaceID: collection.WorkspaceID,
			ID:          sent.EventID,
			CalendarID:  collection.CalendarID,
		}); terr == nil {
			trashEventID = sql.NullString{String: trashed.ID, Valid: true}
		} else if !errors.Is(terr, sql.ErrNoRows) {
			return "", terr
		}
	}
	return eventID.String, q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
		CollectionID: collection.ID, Href: sent.Href, Etag: etag, Kind: "event", EventID: eventID, TrashEventID: trashEventID,
	})
}

// recordCardUploaded stores the provider version of an uploaded card. It
// returns the card when it still lives in the Address Book.
func recordCardUploaded(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush, etag string) (string, error) {
	if sent.Op == PushDelete {
		return "", q.DeleteDAVCard(ctx, sqlcgen.DeleteDAVCardParams{CollectionID: collection.ID, Href: sent.Href})
	}
	bookID, live := collection.AddressBookID.String, ""
	record := sqlcgen.UpsertDAVCardParams{CollectionID: collection.ID, Href: sent.Href, Etag: etag, Kind: sent.ItemKind}
	if sent.ItemKind == ItemGroup {
		row, err := q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: collection.WorkspaceID, ID: sent.EventID})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
		if err == nil && row.AddressBookID == bookID {
			live = row.ID
		}
		record.GroupID = sql.NullString{String: live, Valid: live != ""}
	} else {
		row, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: collection.WorkspaceID, ID: sent.EventID})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
		if err == nil && row.AddressBookID == bookID {
			live = row.ID
		}
		record.ContactID = sql.NullString{String: live, Valid: live != ""}
	}
	return live, q.UpsertDAVCard(ctx, record)
}

// keepRemoteTx settles a change the provider did not take: the provider copy
// becomes the live local copy and the local edit is saved as a Sync Conflict.
// A connection's conflict policy can settle a version collision without a
// conflict instead; a change the provider refused is always kept for review.
func (s *Service) keepRemoteTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush,
	remote *providersync.Object, reason, detail string) error {
	// Re-read the current queued push before settling so a newer local edit
	// saved while sent was in flight is never overwritten or deleted.
	fresh, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: sent.Href})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if fresh.Revision != sent.Revision {
		if fresh.IsDecline && !isCard(fresh.ItemKind) {
			// A newer decline superseded an in-flight ordinary edit/Accept (or
			// an older decline). Never delete the queued decline or re-insert
			// the event live; rebase/settle using the current decline row's
			// durable notify/comment metadata. A rejection of the superseded
			// edit does not reject the new decline.
			policy, err := q.GetSyncConflictPolicy(ctx, collection.ConnectionID)
			if err != nil {
				return err
			}
			review := policy != PolicyRemoteWins
			effectiveReason := reason
			if effectiveReason == ConflictRejected {
				effectiveReason = ConflictChanged
			}
			return s.keepRemoteDeclineTx(ctx, q, collection, fresh, remote, effectiveReason, detail, review)
		}
		// A newer non-decline edit (such as restore + Accept/Maybe) superseded
		// an in-flight decline or earlier edit: do not overwrite the live event
		// or delete/rebase the newer push; let it proceed on its own revision.
		return nil
	}

	review := true
	if reason != ConflictRejected {
		policy, err := q.GetSyncConflictPolicy(ctx, collection.ConnectionID)
		if err != nil {
			return err
		}
		review = policy != PolicyRemoteWins
		if !sent.IsDecline && policy == PolicyLocalWins {
			if resent, err := s.keepLocalTx(ctx, q, collection, sent, remote); resent || err != nil {
				return err
			}
		}
	}
	if isCard(sent.ItemKind) {
		return s.keepRemoteCardTx(ctx, q, collection, sent, remote, reason, detail, review)
	}
	if sent.IsDecline {
		return s.keepRemoteDeclineTx(ctx, q, collection, sent, remote, reason, detail, review)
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
	if sent.Op == PushPut && event.ID != "" && event.CalendarID == calendarID {
		local = event.Ical
	}
	remoteRaw, remoteETag := "", ""
	if remote != nil {
		remoteRaw, remoteETag = calendar.NormalizeRemote(remote.Data), remote.ETag
	}
	if _, err := q.DeleteDAVPushRevision(ctx, sqlcgen.DeleteDAVPushRevisionParams{
		CollectionID: collection.ID, Href: sent.Href, Revision: sent.Revision,
	}); err != nil {
		return err
	}
	payload, usable := calendar.Payload{}, false
	if remote != nil {
		var isEvent bool
		payload, isEvent, err = calendar.InspectRemote(remoteRaw)
		usable = isEvent && err == nil
	}
	livePayload := payload
	if usable {
		accountAddress, err := calendar.AccountAddressTx(ctx, q, collection.WorkspaceID, calendarID)
		if err != nil {
			return err
		}
		livePayload, err = s.reconcileSyncedDeclinedOccurrencesTx(ctx, q, collection.WorkspaceID, calendarID, accountAddress, sent.Href, payload)
		if err != nil {
			return err
		}
	}
	switch {
	case usable && event.ID != "" && event.CalendarID == calendarID:
		if event.Ical != livePayload.Raw {
			if event, err = s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), event, calendarID, livePayload); err != nil {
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
		if event, err = s.calendar.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), collection.WorkspaceID, calendarID, eventID, "", livePayload); err != nil {
			return err
		}
	case remote == nil && event.ID != "" && event.CalendarID == calendarID:
		if err := s.calendar.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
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
	if !review || (sent.Op == PushDelete && remote == nil) {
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
		Href: sent.Href, ItemKind: ItemEvent, EventID: event.ID, Summary: summary, Reason: reason, Detail: detail, LocalOp: sent.Op,
		LocalIcal: local, RemoteIcal: remoteRaw, RemoteEtag: remoteETag, Notify: true, OccurrenceRsvpJson: "{}", CreatedAt: s.Now(),
	})
}

// keepRemoteDeclineTx settles a 412 collision, rejection, or concurrent pull
// for an in-flight decline-to-Trash push without ever resurrecting the event
// or declined occurrence onto live calendar_events. On a version collision
// (organizer edited while decline was queued), it re-applies PARTSTAT=DECLINED
// onto the latest remote copy (whole series or targeted single occurrence),
// updates Calendar Trash / suppression in place, and rebases dav_pushes guarded
// by revision while durably preserving notify, comment, is_decline, and
// recurrence_id.
func (s *Service) keepRemoteDeclineTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush,
	remote *providersync.Object, reason, detail string, review bool) error {
	calendarID := collection.CalendarID.String
	liveEvent, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: collection.WorkspaceID, ID: sent.EventID})
	switch {
	case errors.Is(err, sql.ErrNoRows):
		liveEvent = sqlcgen.CalendarEvent{}
	case err != nil:
		return err
	}
	hasLive := liveEvent.ID != "" && liveEvent.CalendarID == calendarID
	occRID := calendar.NormalizeRecurrenceID(sent.RecurrenceID)

	var trashed sqlcgen.CalendarEventTrash
	hasTrash := false
	if occRID == "" && !hasLive && collection.CalendarID.Valid {
		row, terr := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
			WorkspaceID: collection.WorkspaceID,
			ID:          sent.EventID,
			CalendarID:  collection.CalendarID,
		})
		switch {
		case terr == nil:
			trashed, hasTrash = row, true
		case !errors.Is(terr, sql.ErrNoRows):
			return terr
		}
	}

	if remote == nil {
		// Organizer deleted/canceled the event remotely before our decline landed.
		if _, err := q.DeleteDAVPushRevision(ctx, sqlcgen.DeleteDAVPushRevisionParams{
			CollectionID: collection.ID, Href: sent.Href, Revision: sent.Revision,
		}); err != nil {
			return err
		}
		if err := q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
			return err
		}
		if err := q.DeleteCalendarDeclineSuppressionsByHref(ctx, sqlcgen.DeleteCalendarDeclineSuppressionsByHrefParams{
			WorkspaceID: collection.WorkspaceID,
			CalendarID:  calendarID,
			DavHref:     sent.Href,
		}); err != nil {
			return err
		}
		if hasLive {
			if liveEvent.Uid != "" {
				if err := s.markTrashedDeclineOccurrencesCancelledTx(ctx, q, collection.WorkspaceID, calendarID, liveEvent.Uid); err != nil {
					return err
				}
				if err := q.DeleteCalendarDeclineSuppressionsByUID(ctx, sqlcgen.DeleteCalendarDeclineSuppressionsByUIDParams{
					WorkspaceID: collection.WorkspaceID,
					CalendarID:  calendarID,
					Uid:         liveEvent.Uid,
				}); err != nil {
					return err
				}
			}
			if err := s.calendar.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), liveEvent); err != nil {
				return err
			}
		} else if hasTrash {
			if err := s.markTrashedDeclineCancelledTx(ctx, q, collection.WorkspaceID, calendarID, trashed.ID); err != nil {
				return err
			}
		}
		return refreshConflicts(ctx, q, collection.ID, sent.Href, "", "", "")
	}

	remoteRaw, remoteETag := calendar.NormalizeRemote(remote.Data), remote.ETag
	payload, isEvent, inspectErr := calendar.InspectRemote(remoteRaw)
	usable := isEvent && inspectErr == nil
	if !usable {
		if _, err := q.DeleteDAVPushRevision(ctx, sqlcgen.DeleteDAVPushRevisionParams{
			CollectionID: collection.ID, Href: sent.Href, Revision: sent.Revision,
		}); err != nil {
			return err
		}
		if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: collection.ID, Href: sent.Href, Etag: remoteETag, Kind: "ignored",
		}); err != nil {
			return err
		}
		return refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, "")
	}

	liveID := sql.NullString{}
	trashID := sql.NullString{}
	if hasLive {
		liveID = sql.NullString{String: liveEvent.ID, Valid: true}
	} else if hasTrash {
		trashID = sql.NullString{String: trashed.ID, Valid: true}
	}

	// If the organizer canceled the remote event in place, stop pushing and mark
	// any trashed copy/occurrences canceled without resurrecting them live.
	if calendar.IsEventCancelled(payload.Raw) {
		if _, err := q.DeleteDAVPushRevision(ctx, sqlcgen.DeleteDAVPushRevisionParams{
			CollectionID: collection.ID, Href: sent.Href, Revision: sent.Revision,
		}); err != nil {
			return err
		}
		if occRID != "" && payload.UID != "" {
			if err := s.markTrashedDeclineOccurrencesCancelledTx(ctx, q, collection.WorkspaceID, calendarID, payload.UID); err != nil {
				return err
			}
		}
		if hasLive {
			if liveEvent.Ical != payload.Raw {
				if _, err := s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), liveEvent, calendarID, payload); err != nil {
					return err
				}
			}
		} else if hasTrash {
			cancelledAt := trashed.CancelledAt
			if cancelledAt == "" {
				cancelledAt = s.Now()
			}
			if err := s.updateTrashedDeclineTx(ctx, q, collection.WorkspaceID, trashed.ID, payload, cancelledAt); err != nil {
				return err
			}
		}
		if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: collection.ID, Href: sent.Href, Etag: remoteETag, Kind: "event", EventID: liveID, TrashEventID: trashID,
		}); err != nil {
			return err
		}
		return refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, liveID.String)
	}

	accountAddress, err := calendar.AccountAddressTx(ctx, q, collection.WorkspaceID, calendarID)
	if err != nil {
		return err
	}

	// Single-occurrence decline-to-Trash 412 / rejection handling. Collect ALL
	// unsent declined occurrence keys carried in sent.Ical (plus occRID) so
	// multiple occurrence declines queued on the same series before the first
	// push finishes are all preserved on rebase and never treated as "accepted
	// elsewhere" due to inherited master ACCEPTED status.
	if occRID != "" {
		decodedOcc := calendar.DecodeOccurrenceRSVP(sent.OccurrenceRsvpJson)
		hasStructuredOcc := len(decodedOcc) > 0
		sentOcc := queuedOccurrenceRSVP(sent, accountAddress)
		pendingSet := map[string]bool{occRID: true}
		pendingList := []string{occRID}
		for _, rid := range sortedOccurrenceRSVPKeys(sentOcc) {
			if !pendingSet[rid] {
				pendingSet[rid] = true
				pendingList = append(pendingList, rid)
			}
		}
		if accountAddress != "" {
			for _, rid := range calendar.DeclinedOverrideRecurrenceIDs(sent.Ical, accountAddress) {
				if !pendingSet[rid] {
					pendingSet[rid] = true
					pendingList = append(pendingList, rid)
				}
			}
		}

		existingPending := make([]string, 0, len(pendingList))
		for _, rid := range pendingList {
			occ, oerr := calendar.InspectRemoteOccurrence(ctx, payload.Raw, rid, accountAddress)
			if oerr != nil {
				return oerr
			}
			if occ.Exists && !occ.Cancelled {
				existingPending = append(existingPending, rid)
			}
		}
		if len(existingPending) == 0 {
			// Organizer cancelled/deleted every pending declined occurrence remotely.
			if _, err := q.DeleteDAVPushRevision(ctx, sqlcgen.DeleteDAVPushRevisionParams{
				CollectionID: collection.ID, Href: sent.Href, Revision: sent.Revision,
			}); err != nil {
				return err
			}
			livePayload, rerr := s.reconcileSyncedDeclinedOccurrencesTx(ctx, q, collection.WorkspaceID, calendarID, accountAddress, sent.Href, payload)
			if rerr != nil {
				return rerr
			}
			if hasLive && liveEvent.Ical != livePayload.Raw {
				if liveEvent, err = s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), liveEvent, calendarID, livePayload); err != nil {
					return err
				}
			}
			if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
				CollectionID: collection.ID, Href: sent.Href, Etag: remoteETag, Kind: "event", EventID: liveID,
			}); err != nil {
				return err
			}
			return refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, liveID.String)
		}

		survivingOcc := make(map[string]calendar.OccurrenceRSVPIntent, len(existingPending))
		rebasedNotify := false
		rebasedRID := ""
		for _, rid := range existingPending {
			intent, ok := sentOcc[rid]
			if !ok {
				// When occurrence_rsvp_json was populated, any declined override
				// in sent.Ical outside sentOcc is an earlier already-synced
				// decline — never inherit sent.Notify from a cancelled sibling.
				if hasStructuredOcc {
					continue
				}
				comment := calendar.RSVPCommentForOccurrence(sent.Ical, rid)
				if rid == occRID && strings.TrimSpace(sent.Comment) != "" {
					comment = strings.TrimSpace(sent.Comment)
				}
				intent = calendar.OccurrenceRSVPIntent{Notify: sent.Notify, Comment: comment}
			}
			survivingOcc[rid] = intent
			if intent.Notify {
				rebasedNotify = true
			}
			if rebasedRID == "" {
				rebasedRID = rid
			}
		}
		if rebasedRID == "" {
			// Every occurrence in sentOcc was cancelled remotely, leaving only
			// earlier already-synced declined occurrence(s) in existingPending.
			rebasedRID = existingPending[0]
			survivingOcc[rebasedRID] = calendar.OccurrenceRSVPIntent{
				Notify:  false,
				Comment: calendar.RSVPCommentForOccurrence(sent.Ical, rebasedRID),
			}
		}
		rebasedComment := survivingOcc[rebasedRID].Comment
		survivingOccJSON := calendar.EncodeOccurrenceRSVP(survivingOcc)

		if reason != ConflictRejected && sent.Overrides < maxOverrides {
			connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
			if err != nil {
				return err
			}
			if !davReadOnly(collection, connectionReadOnly) && accountAddress != "" {
				rebasedSeries := payload
				rebasedOK := true
				for _, rid := range existingPending {
					updated, rerr := calendar.RespondOccurrence(rebasedSeries.Raw, accountAddress, rid, calendar.ParticipationDeclined)
					if rerr != nil {
						rebasedOK = false
						break
					}
					rebasedSeries = updated
				}
				if rebasedOK {
					livePayload, recErr := s.reconcileSyncedDeclinedOccurrencesWithOptionsTx(
						ctx, q, collection.WorkspaceID, calendarID, accountAddress, sent.Href, rebasedSeries,
						reconcileDeclineOptions{pendingDeclineRIDs: pendingSet},
					)
					if recErr != nil {
						return recErr
					}
					pushICal := rebasedSeries.Raw
					if hasLive {
						if liveEvent.Ical != livePayload.Raw {
							if liveEvent, err = s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), liveEvent, calendarID, livePayload); err != nil {
								return err
							}
						}
						recomposed, cerr := s.recomposeSyncedEventICalTx(ctx, q, liveEvent)
						if cerr != nil {
							return cerr
						}
						pushICal = recomposed
					}
					// Bake wire-ready RFC 5545 RSVP comments directly into
					// pushICal for every surviving pending occurrence (including
					// the primary occurrence).
					for _, rid := range existingPending {
						if intent, ok := survivingOcc[rid]; ok {
							pushICal = calendar.WithCommentForOccurrence(pushICal, rid, intent.Comment)
						} else if prevComment := calendar.RSVPCommentForOccurrence(sent.Ical, rid); prevComment != "" {
							pushICal = calendar.WithCommentForOccurrence(pushICal, rid, prevComment)
						}
					}
					if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
						CollectionID: collection.ID, Href: sent.Href, Etag: remoteETag, Kind: "event", EventID: liveID,
					}); err != nil {
						return err
					}
					nextAttempt := s.Now()
					if sent.NextAttemptAt > nextAttempt {
						nextAttempt = sent.NextAttemptAt
					}
					overrides, err := q.RebaseDeclineDAVPush(ctx, sqlcgen.RebaseDeclineDAVPushParams{
						BaseEtag:           remoteETag,
						Ical:               pushICal,
						Summary:            livePayload.Summary,
						Notify:             rebasedNotify,
						Comment:            rebasedComment,
						RecurrenceID:       rebasedRID,
						OccurrenceRsvpJson: survivingOccJSON,
						Now:                nextAttempt,
						CollectionID:       collection.ID,
						Href:               sent.Href,
						Revision:           sent.Revision,
					})
					if err != nil && !errors.Is(err, sql.ErrNoRows) {
						return err
					}
					if err == nil && overrides <= maxOverrides {
						return refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, liveID.String)
					}
				}
			}
		}

		// Fallback for hard rejection or exhausted overrides on a single-occurrence
		// decline: reconcile against all active Trash/suppression rows so other
		// declined dates stay hidden, an already-restored occRID is NOT hidden
		// again, and trashed declined copies keep their declined state intact.
		if _, err := q.DeleteDAVPushRevision(ctx, sqlcgen.DeleteDAVPushRevisionParams{
			CollectionID: collection.ID, Href: sent.Href, Revision: sent.Revision,
		}); err != nil {
			return err
		}
		if hasLive {
			livePayload, recErr := s.reconcileSyncedDeclinedOccurrencesWithOptionsTx(
				ctx, q, collection.WorkspaceID, calendarID, accountAddress, sent.Href, payload,
				reconcileDeclineOptions{
					pendingDeclineRIDs:     pendingSet,
					preserveTrashOnPending: true,
				},
			)
			if recErr != nil {
				return recErr
			}
			if liveEvent.Ical != livePayload.Raw {
				if _, err := s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), liveEvent, calendarID, livePayload); err != nil {
					return err
				}
			}
		}
		if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: collection.ID, Href: sent.Href, Etag: remoteETag, Kind: "event", EventID: liveID,
		}); err != nil {
			return err
		}
		conflictEventID := liveID.String
		if conflictEventID == "" {
			conflictEventID = sent.EventID
		}
		if err := refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, conflictEventID); err != nil {
			return err
		}
		if !review {
			return nil
		}
		conflictID, err := id.New(id.PrefixSyncConflict)
		if err != nil {
			return err
		}
		summary := sent.Summary
		if payload.Summary != "" {
			summary = payload.Summary
		}
		return q.CreateSyncConflict(ctx, sqlcgen.CreateSyncConflictParams{
			ID: conflictID, WorkspaceID: collection.WorkspaceID, ConnectionID: collection.ConnectionID, CollectionID: collection.ID,
			Href: sent.Href, ItemKind: ItemEvent, EventID: conflictEventID, Summary: summary, Reason: reason, Detail: detail, LocalOp: sent.Op,
			LocalIcal: sent.Ical, RemoteIcal: remoteRaw, RemoteEtag: remoteETag,
			Notify: rebasedNotify, Comment: rebasedComment, IsDecline: true, RecurrenceID: rebasedRID, OccurrenceRsvpJson: survivingOccJSON, CreatedAt: s.Now(),
		})
	}

	// Whole-event / whole-series 412 collision: rebase our decline onto the
	// organizer's updated remote event so the next retry carries the exact
	// durable notify flag and comment without losing organizer edits or
	// resurrecting the event live.
	if reason != ConflictRejected && sent.Overrides < maxOverrides {
		connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
		if err != nil {
			return err
		}
		if !davReadOnly(collection, connectionReadOnly) && accountAddress != "" {
			if rebased, rerr := calendar.Respond(payload.Raw, accountAddress, calendar.ParticipationDeclined); rerr == nil {
				if hasLive {
					if liveEvent.Ical != rebased.Raw {
						if liveEvent, err = s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), liveEvent, calendarID, rebased); err != nil {
							return err
						}
					}
				} else if hasTrash {
					if err := s.updateTrashedDeclineTx(ctx, q, collection.WorkspaceID, trashed.ID, rebased, ""); err != nil {
						return err
					}
				}
				if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
					CollectionID: collection.ID, Href: sent.Href, Etag: remoteETag, Kind: "event", EventID: liveID, TrashEventID: trashID,
				}); err != nil {
					return err
				}
				nextAttempt := s.Now()
				if sent.NextAttemptAt > nextAttempt {
					nextAttempt = sent.NextAttemptAt
				}
				pushICal := calendar.WithCommentForOccurrence(rebased.Raw, "", strings.TrimSpace(sent.Comment))
				overrides, err := q.RebaseDeclineDAVPush(ctx, sqlcgen.RebaseDeclineDAVPushParams{
					BaseEtag:           remoteETag,
					Ical:               pushICal,
					Summary:            rebased.Summary,
					Notify:             sent.Notify,
					Comment:            sent.Comment,
					RecurrenceID:       sent.RecurrenceID,
					OccurrenceRsvpJson: "{}",
					Now:                nextAttempt,
					CollectionID:       collection.ID,
					Href:               sent.Href,
					Revision:           sent.Revision,
				})
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				if err == nil && overrides <= maxOverrides {
					return refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, liveID.String)
				}
			}
		}
	}

	// Fallback when rejected by provider, overrides exhausted, or account is no
	// longer an attendee: clear the push guarded by revision, keep the Trash
	// copy's declined state intact (never overwriting it with the provider's
	// unanswered/accepted version and NEVER resurrecting it live), and record a
	// Sync Conflict carrying durable notify/comment/is_decline for "Keep mine".
	if _, err := q.DeleteDAVPushRevision(ctx, sqlcgen.DeleteDAVPushRevisionParams{
		CollectionID: collection.ID, Href: sent.Href, Revision: sent.Revision,
	}); err != nil {
		return err
	}
	if hasLive {
		if liveEvent.Ical != payload.Raw {
			if _, err := s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), liveEvent, calendarID, payload); err != nil {
				return err
			}
		}
	}
	if err := q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
		CollectionID: collection.ID, Href: sent.Href, Etag: remoteETag, Kind: "event", EventID: liveID, TrashEventID: trashID,
	}); err != nil {
		return err
	}
	conflictEventID := liveID.String
	if conflictEventID == "" && trashID.Valid {
		conflictEventID = trashID.String
	}
	if conflictEventID == "" {
		conflictEventID = sent.EventID
	}
	if err := refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, conflictEventID); err != nil {
		return err
	}
	if !review {
		return nil
	}
	conflictID, err := id.New(id.PrefixSyncConflict)
	if err != nil {
		return err
	}
	summary := sent.Summary
	if payload.Summary != "" {
		summary = payload.Summary
	}
	return q.CreateSyncConflict(ctx, sqlcgen.CreateSyncConflictParams{
		ID: conflictID, WorkspaceID: collection.WorkspaceID, ConnectionID: collection.ConnectionID, CollectionID: collection.ID,
		Href: sent.Href, ItemKind: ItemEvent, EventID: conflictEventID, Summary: summary, Reason: reason, Detail: detail, LocalOp: sent.Op,
		LocalIcal: sent.Ical, RemoteIcal: remoteRaw, RemoteEtag: remoteETag,
		Notify: sent.Notify, Comment: sent.Comment, IsDecline: true, RecurrenceID: sent.RecurrenceID, OccurrenceRsvpJson: "{}", CreatedAt: s.Now(),
	})
}

// keepRemoteCardTx settles a card change the provider did not take: the
// provider copy becomes the live local card and, when review is set, the local
// edit is saved as a Sync Conflict. A Contact that was deleted or moved away
// comes back in the synced Address Book.
func (s *Service) keepRemoteCardTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush,
	remote *providersync.Object, reason, detail string, review bool) error {
	workspace, bookID := collection.WorkspaceID, collection.AddressBookID.String
	item := davCard{kind: sent.ItemKind, id: sent.EventID, workspace: workspace}
	local, inBook := sent.Ical, false
	if card, err := loadCardIn(ctx, q, item, bookID); err != nil {
		return err
	} else if card != nil {
		inBook = true
		if sent.Op == PushPut {
			local = *card
		}
	}
	if _, err := q.DeleteDAVPushRevision(ctx, sqlcgen.DeleteDAVPushRevisionParams{
		CollectionID: collection.ID, Href: sent.Href, Revision: sent.Revision,
	}); err != nil {
		return err
	}
	stored := map[string]sqlcgen.DavCard{}
	previous, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: sent.Href})
	switch {
	case err == nil && davCardLocalID(previous) != "" && (davCardLocalID(previous) != sent.EventID || inBook):
		stored[sent.Href] = previous
	case err != nil && !errors.Is(err, sql.ErrNoRows):
		return err
	}
	remoteRaw, remoteETag, summary := "", "", sent.Summary
	if remote != nil {
		remoteRaw, remoteETag = remote.Data, remote.ETag
		// The provider copy replaces the local card, matched by member URL or
		// UID within this Address Book. A deleted card returns under its old
		// ID, as a deleted Event does; a Contact moved to another book stays
		// there, and the provider copy returns here under a new ID.
		var restored *davCard
		if !inBook && sent.EventID != "" {
			if _, err := loadCard(ctx, q, item); errors.Is(err, sql.ErrNoRows) {
				restored = &item
			} else if err != nil {
				return err
			}
		}
		usable, err := s.applyRemoteCardTx(ctx, q, collection, bookID, stored, *remote, map[string]bool{}, restored)
		if err != nil {
			return err
		}
		if name := cardSummary(remoteRaw); usable && name != "" {
			summary = name
		}
	} else {
		if inBook {
			if err := s.removeSyncedCardTx(ctx, q, workspace, sent.ItemKind, sent.EventID); err != nil {
				return err
			}
		}
		if err := q.DeleteDAVCard(ctx, sqlcgen.DeleteDAVCardParams{CollectionID: collection.ID, Href: sent.Href}); err != nil {
			return err
		}
	}
	itemID := ""
	if card, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: sent.Href}); err == nil {
		itemID = davCardLocalID(card)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err := refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, remoteETag, itemID); err != nil {
		return err
	}
	if !review || (sent.Op == PushDelete && remote == nil) {
		return nil // Remote wins silently, or both sides agree the card is gone.
	}
	conflictID, err := id.New(id.PrefixSyncConflict)
	if err != nil {
		return err
	}
	return q.CreateSyncConflict(ctx, sqlcgen.CreateSyncConflictParams{
		ID: conflictID, WorkspaceID: workspace, ConnectionID: collection.ConnectionID, CollectionID: collection.ID,
		Href: sent.Href, ItemKind: sent.ItemKind, EventID: itemID, Summary: summary, Reason: reason, Detail: detail, LocalOp: sent.Op,
		LocalIcal: contacts.WireCard(local), RemoteIcal: remoteRaw, RemoteEtag: remoteETag, Notify: true, OccurrenceRsvpJson: "{}", CreatedAt: s.Now(),
	})
}

// keepLocalTx is the local_wins policy: it sends the unsent change again
// against the provider's new version, and the provider's If-Match check still
// guards that write. It reports false, so the collision is kept for review,
// when Outpost may no longer change the Calendar or Address Book, when the
// provider copy is not an item Outpost can show, or when the provider kept
// changing it.
func (s *Service) keepLocalTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush,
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
			if entry, err := contacts.InspectDAV(remoteRaw); err != nil || entry.Group != (sent.ItemKind == ItemGroup) {
				return false, nil
			}
		} else if _, isEvent, err := calendar.InspectRemote(remoteRaw); !isEvent || err != nil {
			return false, nil
		}
	}
	overrides, err := q.OverrideDAVPush(ctx, sqlcgen.OverrideDAVPushParams{
		BaseEtag: etag, Now: s.Now(), CollectionID: collection.ID, Href: sent.Href,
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
		mirror.Op = PushPut
		itemID, err = recordCardUploaded(ctx, q, collection, mirror, etag)
	case remote == nil:
		err = q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: sent.Href})
	default:
		mirror := sent
		mirror.Op = PushPut
		itemID, err = s.recordEventUploaded(ctx, q, collection, mirror, etag)
	}
	if err != nil {
		return false, err
	}
	return true, refreshConflicts(ctx, q, collection.ID, sent.Href, remoteRaw, etag, itemID)
}

// refreshConflicts shows the provider's current copy in the open conflicts of
// one member. remoteRaw is empty when the provider deleted it.
func refreshConflicts(ctx context.Context, q *sqlcgen.Queries, collectionID, href, remoteRaw, etag, eventID string) error {
	return q.RefreshSyncConflicts(ctx, sqlcgen.RefreshSyncConflictsParams{
		RemoteIcal: remoteRaw, RemoteEtag: etag, EventID: eventID, CollectionID: collectionID, Href: href,
	})
}

// davJobCurrent reports whether a sync job may still write for its connection:
// the connection exists, its account is active, its credentials are the ones
// the job used, and the job still holds its lease.
func (s *Service) davJobCurrent(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, connectionID, cipher string) (bool, error) {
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
	if running.Status != string(jobs.StatusRunning) || running.LeaseOwner.String != job.LeaseOwner || running.Attempts != job.Attempts || running.LeaseExpiresAt.String <= s.Now() {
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

// settleIncomingTx handles a provider change to a member with an unsent local
// change. It reports false when the member has no unsent change.
func (s *Service) settleIncomingTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, pending map[string]sqlcgen.DavPush,
	href string, remote *providersync.Object) (bool, error) {
	push, ok := pending[href]
	if !ok {
		return false, nil
	}
	delete(pending, href)
	switch {
	case remote == nil && push.Op == PushDelete:
		return true, s.recordUploadedTx(ctx, q, collection, push, "")
	case remote != nil && push.IsDecline && remote.ETag != "" && remote.ETag == push.BaseEtag:
		// A pull or full resync arrived while our decline push is still queued
		// against the exact same remote version: leave the queued decline push
		// untouched and never resurrect the event live.
		return true, nil
	case remote != nil && push.Op == PushPut && sameSentObject(push, remote.Data):
		return true, s.recordUploadedTx(ctx, q, collection, push, remote.ETag)
	case remote == nil:
		return true, s.keepRemoteTx(ctx, q, collection, push, nil, ConflictDeleted, deletedRemotely(push.ItemKind))
	default:
		return true, s.keepRemoteTx(ctx, q, collection, push, remote, ConflictChanged, changedRemotely(push.ItemKind))
	}
}

// delayDuePushesTx backs off every change that is due when the job could not
// reach the provider at all, such as when the session failed to open.
func (s *Service) delayDuePushesTx(ctx context.Context, q *sqlcgen.Queries, connectionID, now string, cause error) error {
	due, err := q.ListDueDAVPushes(ctx, sqlcgen.ListDueDAVPushesParams{ConnectionID: connectionID, NextAttemptAt: now})
	if err != nil {
		return err
	}
	for _, push := range due {
		next := s.clock.Now().UTC().Add(pushBackoff(push.Attempts + 1)).Format(db.TimestampFormat)
		if err := q.FailDAVPush(ctx, sqlcgen.FailDAVPushParams{
			Error: cause.Error(), NextAttemptAt: next, CollectionID: push.CollectionID, Href: push.Href, Revision: push.Revision,
		}); err != nil {
			return err
		}
	}
	return nil
}

// SameRemote reports whether a provider copy holds what Outpost sent.
func SameRemote(kind, remote, sent string) bool {
	if kind == ItemEvent {
		return calendar.SameRemote(remote, sent)
	}
	if kind == ItemGroup && strings.HasPrefix(providersync.GoogleCardResource(remote), "contactGroups/") {
		return sameGoogleGroup(remote, sent)
	}
	return contacts.SameRemote(remote, sent)
}

// sameGoogleGroup reports whether Google's group card holds the Contact Group
// sent: the same name and members, in any order.
func sameGoogleGroup(remote, sent string) bool {
	a, errA := contacts.ParseGroupCard(remote)
	b, errB := contacts.ParseGroupCard(sent)
	if errA != nil || errB != nil {
		return false
	}
	members := func(group contacts.GroupCard) []string {
		uids := slices.Clone(group.MemberUIDs)
		slices.Sort(uids)
		return uids
	}
	return a.Name == b.Name && slices.Equal(members(a), members(b)) &&
		providersync.GoogleCardResource(remote) == providersync.GoogleCardResource(sent)
}

// cardSummary names a card for a Sync Conflict.
func cardSummary(raw string) string {
	entry, err := contacts.InspectDAV(raw)
	if err != nil {
		return ""
	}
	if entry.Group {
		if group, err := contacts.ParseGroupCard(entry.Card); err == nil {
			return group.Name
		}
		return ""
	}
	return contacts.FormattedName(entry.Card)
}

// itemNoun names the kind of item in Sync Conflict details.
func itemNoun(kind string) string {
	switch kind {
	case ItemContact:
		return "Contact"
	case ItemGroup:
		return "Contact Group"
	}
	return "event"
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
// Address Book of a provider account: the User turned writing off, or the
// provider only granted reading, as for a Google account signed in with the
// read-only scope.
func davAccountReadOnly(readOnly, grantReadOnly bool) bool {
	return readOnly || grantReadOnly
}

// applyDAVAccessTx keeps a mirror Calendar's or Address Book's read-only flag
// in step with the provider's permissions and the User's switches.
func (s *Service) applyDAVAccessTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, connectionReadOnly bool) error {
	if collection.AddressBookID.Valid {
		return s.contacts.SetAddressBookReadOnlyTx(ctx, q, contacts.OriginProviderMirror(), collection.WorkspaceID, collection.AddressBookID.String, davReadOnly(collection, connectionReadOnly))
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
	return s.recordChangeTx(ctx, q, cal.WorkspaceID, "calendar", cal.ID, "", calendar.CollectionETag(cal.ID, cal.Version), wsync.OpUpsert)
}
