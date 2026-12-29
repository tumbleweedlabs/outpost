package syncconn

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

// googleSessionInfo is what a sync run learns once about a Google account
// before sending changes: each calendar's default reminders, which shape the
// iCalendar objects, and the account address.
type googleSessionInfo struct {
	defaults map[string][]providersync.GoogleReminder
	account  string
}

// googleSessionInfoFor lists the account's calendars once per sync run.
func googleSessionInfoFor(ctx context.Context, s *Session, client *providersync.GoogleClient) (*googleSessionInfo, error) {
	if s.googleInfo != nil {
		return s.googleInfo, nil
	}
	calendars, err := client.Calendars(ctx)
	if err != nil {
		return nil, err
	}
	// Without a primary calendar the account address stays empty, as in
	// fetchGoogleCollections, so both build the same iCalendar.
	info := &googleSessionInfo{defaults: make(map[string][]providersync.GoogleReminder, len(calendars))}
	for _, c := range calendars {
		info.defaults[client.CalendarHref(c.ID)] = c.DefaultReminders
		if c.Primary {
			info.account = c.ID
		}
	}
	s.googleInfo = info
	return info, nil
}

func (s *Service) sendGoogleDispatch(ctx context.Context, session *Session, collection sqlcgen.DavCollection, push sqlcgen.DavPush) PushResult {
	switch push.ItemKind {
	case ItemContact:
		return s.sendGoogleContactPush(ctx, session, collection, push)
	case ItemGroup:
		return s.sendGoogleGroupPush(ctx, session, collection, push)
	default:
		return s.sendGooglePush(ctx, session, collection, push)
	}
}

// storedGooglePieces reads the stored Google events behind one object href.
func storedGooglePieces(ctx context.Context, q *sqlcgen.Queries, collectionID, href string) ([]providersync.GoogleEvent, error) {
	var rows []sqlcgen.GoogleCalendarItem
	if googleID, ok := strings.CutPrefix(href, providersync.GoogleInstancePrefix); ok {
		row, err := q.GetGoogleItem(ctx, sqlcgen.GetGoogleItemParams{CollectionID: collectionID, GoogleID: googleID})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		if err == nil {
			rows = append(rows, row)
		}
	} else {
		var err error
		if rows, err = q.ListGoogleItemsForUID(ctx, sqlcgen.ListGoogleItemsForUIDParams{CollectionID: collectionID, IcalUid: href}); err != nil {
			return nil, err
		}
	}
	pieces := make([]providersync.GoogleEvent, 0, len(rows))
	for _, row := range rows {
		var event providersync.GoogleEvent
		if err := json.Unmarshal([]byte(row.Data), &event); err != nil {
			return nil, errors.New("Could not read the saved Google events.")
		}
		event.ID, event.ICalUID = row.GoogleID, row.IcalUid
		pieces = append(pieces, event)
	}
	return pieces, nil
}

// remoteGooglePieces reads Google's current events behind one object href,
// the way a sync would store them.
func remoteGooglePieces(ctx context.Context, client *providersync.GoogleClient, calendarHref, href string) ([]providersync.GoogleEvent, error) {
	var events []providersync.GoogleEvent
	if googleID, ok := strings.CutPrefix(href, providersync.GoogleInstancePrefix); ok {
		event, err := client.Event(ctx, calendarHref, googleID)
		if err != nil {
			return nil, err
		}
		if event != nil {
			if event.ID == "" {
				event.ID = googleID
			}
			events = append(events, *event)
		}
	} else {
		var err error
		if events, err = client.EventsByUID(ctx, calendarHref, href); err != nil {
			return nil, err
		}
	}
	items := make(map[string]providersync.GoogleEvent, len(events))
	mergeGoogleChanges(items, events)
	pieces := make([]providersync.GoogleEvent, 0, len(items))
	for _, item := range items {
		pieces = append(pieces, item)
	}
	return pieces, nil
}

// googlePieceUpdate is the change from the stored pieces of an object to
// the pieces Google now has.
func googlePieceUpdate(stored, now []providersync.GoogleEvent) *googleItemUpdate {
	update := &googleItemUpdate{upserts: now}
	kept := make(map[string]bool, len(now))
	for _, piece := range now {
		kept[piece.ID] = true
	}
	for _, piece := range stored {
		if !kept[piece.ID] {
			update.deletes = append(update.deletes, piece.ID)
		}
	}
	return update
}

// sendGooglePush sends one local change to Google Calendar. It patches only
// the fields the change touched, each request conditional on the Google
// version Outpost last stored, so Google keeps what Outpost does not map and
// a change made on Google in between is never overwritten. When Google
// refuses, it reads Google's copy so recordPushTx can settle the change the
// same way it settles a CalDAV one.
func (s *Service) sendGooglePush(ctx context.Context, session *Session, collection sqlcgen.DavCollection, push sqlcgen.DavPush) PushResult {
	stored, err := storedGooglePieces(ctx, s.store.Queries(), collection.ID, push.Href)
	if err != nil {
		return PushResult{Err: err}
	}
	pieces := stored
	progress, replanned := false, false
	var result PushResult
	result.Err = session.DoGoogle(ctx, func(client *providersync.GoogleClient) error {
		info, err := googleSessionInfoFor(ctx, session, client)
		if err != nil {
			return err
		}
		defaults, listed := info.defaults[collection.Href]
		if !listed {
			return errors.New("Google Calendar no longer lists this Calendar.")
		}
		object := func(pieces []providersync.GoogleEvent) *providersync.Object {
			return providersync.GoogleObjectFor(pieces, push.Href, defaults, info.account)
		}
		etagOf := func(o *providersync.Object) string {
			if o == nil {
				return ""
			}
			return o.ETag
		}
		finish := func(err error) error {
			result.ETag = etagOf(object(pieces))
			if progress || !sameGooglePieces(stored, pieces) {
				update := *googlePieceUpdate(stored, pieces)
				result.AfterApplyTx = func(ctx context.Context, q *sqlcgen.Queries) error {
					return applyGoogleItems(ctx, q, collection.ID, update)
				}
				result.Progress = progress
			}
			return err
		}
		local := push.Ical
		deleting := push.Op == PushDelete
		writeOpts := googleWriteOptionsForPush(push)
		var rejected providersync.RejectedError
		send := func() error {
			steps, err := providersync.PlanGoogleWriteWithOptions(pieces, push.Href, local, deleting, defaults, info.account, writeOpts)
			if err != nil && !errors.Is(err, providersync.ErrPrecondition) && !errors.As(err, &rejected) {
				err = providersync.RejectedError{Message: err.Error()}
			}
			if err != nil {
				return err
			}
			var stepped bool
			pieces, stepped, err = client.ApplyGoogleStepsWithOptions(ctx, collection.Href, pieces, steps, writeOpts)
			progress = progress || stepped
			return err
		}
		var sendErr error
		current := progress || etagOf(object(pieces)) == push.BaseEtag
		if !current {
			// The stored copy moved on since the local change was made.
			sendErr = providersync.ErrPrecondition
		} else if sendErr = send(); sendErr == nil {
			return finish(nil)
		}
		if !errors.Is(sendErr, providersync.ErrPrecondition) && !errors.As(sendErr, &rejected) {
			return finish(sendErr) // Retried after a backoff.
		}
		if errors.As(sendErr, &rejected) && rejected.Status == 0 {
			// Outpost cannot express the change on Google; nothing was sent
			// for it, and the stored copy is Google's.
			result.Remote = object(pieces)
			return finish(sendErr)
		}
		before := etagOf(object(pieces))
		remote, err := remoteGooglePieces(ctx, client, collection.Href, push.Href)
		if err != nil {
			return finish(err)
		}
		pieces = remote
		if steps, err := providersync.PlanGoogleWriteWithOptions(pieces, push.Href, local, deleting, defaults, info.account, writeOpts); err == nil && len(steps) == 0 {
			return finish(nil) // Google already has the change.
		}
		if errors.Is(sendErr, providersync.ErrPrecondition) && current && !replanned && etagOf(object(pieces)) == before && before != "" {
			// Google moved its version without changing anything Outpost
			// shows, such as a field Outpost does not map: send again
			// against the new version once.
			replanned = true
			err := send()
			if err == nil {
				return finish(nil)
			}
			if !errors.Is(err, providersync.ErrPrecondition) && !errors.As(err, &rejected) {
				return finish(err)
			}
			sendErr = err
		}
		result.Remote = object(pieces)
		return finish(sendErr)
	})
	return result
}

// sameGooglePieces reports whether two piece lists hold the same events.
func sameGooglePieces(a, b []providersync.GoogleEvent) bool {
	if len(a) != len(b) {
		return false
	}
	etags := make(map[string]string, len(a))
	for _, piece := range a {
		etags[piece.ID] = piece.ETag + "|" + piece.Status
	}
	for _, piece := range b {
		if etag, ok := etags[piece.ID]; !ok || etag != piece.ETag+"|"+piece.Status {
			return false
		}
	}
	return true
}

func googleWriteOptionsForPush(push sqlcgen.DavPush) providersync.GoogleWriteOptions {
	occMeta := calendar.DecodeOccurrenceRSVP(push.OccurrenceRsvpJson)
	pushRID := calendar.NormalizeRecurrenceID(push.RecurrenceID)
	if len(occMeta) == 0 {
		if push.IsDecline && pushRID != "" {
			suppress := !push.Notify
			return providersync.GoogleWriteOptions{
				// Non-declined steps co-queued on the same recurring series
				// keep Google's normal sendUpdates=all while the declined
				// occurrence uses its own SuppressUpdates and AttendeeComment.
				SuppressUpdates: false,
				OccurrenceOptions: map[string]providersync.GoogleOccurrenceWriteOptions{
					pushRID: {
						SuppressUpdates: &suppress,
						AttendeeComment: strings.TrimSpace(push.Comment),
					},
				},
			}
		}
		return providersync.GoogleWriteOptions{
			SuppressUpdates: !push.Notify,
			AttendeeComment: strings.TrimSpace(push.Comment),
			RecurrenceID:    push.RecurrenceID,
		}
	}
	occOpts := make(map[string]providersync.GoogleOccurrenceWriteOptions, len(occMeta))
	for rid, meta := range occMeta {
		suppress := !meta.Notify
		occOpts[rid] = providersync.GoogleOccurrenceWriteOptions{
			SuppressUpdates: &suppress,
			AttendeeComment: meta.Comment,
		}
	}
	return providersync.GoogleWriteOptions{
		// Non-declined steps co-queued on the same recurring series (for
		// example a series edit or accepting a sibling occurrence) keep
		// Google's normal sendUpdates=all while each declined occurrence uses
		// its own SuppressUpdates and AttendeeComment from OccurrenceOptions.
		SuppressUpdates:   false,
		OccurrenceOptions: occOpts,
	}
}
