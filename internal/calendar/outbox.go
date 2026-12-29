package calendar

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// eventDeclinePushOptions configures a synced Calendar Received Invitation
// decline push composed inside internal/calendar before recording in the
// provider outbox.
type eventDeclinePushOptions struct {
	Notify       bool
	Comment      string
	ToTrash      bool
	RecurrenceID string
}

// isSyncedCalendarTx reports whether calendarID belongs to an upstream sync
// connection. Local Calendar writes and imports use this gate to skip
// synced-decline recomposition, account-address lookups, and outbox-state
// reads.
func isSyncedCalendarTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string) (bool, error) {
	if calendarID == "" {
		return false, nil
	}
	cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{
		WorkspaceID: workspaceID,
		ID:          calendarID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return cal.SyncConnectionID.Valid, nil
}

// recomposeSyncedEventICalTx builds the outbound provider iCalendar payload by
// removing local hide EXDATEs and merging back every active declined
// RECURRENCE-ID override retained in Calendar Trash (including >30-day
// unpurged rows) or post-purge suppression.
func recomposeSyncedEventICalTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, uid, rawICal string) (string, error) {
	overrides, err := loadHiddenDeclinedOccurrenceOverridesTx(ctx, q, workspaceID, calendarID, uid)
	if err != nil {
		return "", err
	}
	if len(overrides) == 0 {
		return rawICal, nil
	}
	return recomposeDeclinedOccurrences(ctx, rawICal, overrides)
}

// syncedEventSyncStateTx returns the queued/failed provider sync state for an
// event only when its Calendar is synced, avoiding outbox-state reads on local
// Calendar write paths.
func (s *Service) syncedEventSyncStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, eventID string) (string, string, error) {
	synced, err := isSyncedCalendarTx(ctx, q, workspaceID, calendarID)
	if err != nil || !synced {
		return "", "", err
	}
	st, err := s.outbox.EventOutboxStateTx(ctx, q, workspaceID, calendarID, eventID)
	if err != nil {
		return "", "", err
	}
	return st.SyncState, st.SyncDetail, nil
}

func pendingDeclineOccurrenceRSVP(pending *PendingEventDecline, accountAddress string) map[string]OccurrenceRSVPIntent {
	if pending == nil {
		return nil
	}
	if len(pending.OccurrenceRSVP) > 0 {
		out := make(map[string]OccurrenceRSVPIntent, len(pending.OccurrenceRSVP))
		for k, v := range pending.OccurrenceRSVP {
			rid := NormalizeRecurrenceID(k)
			if rid == "" {
				continue
			}
			out[rid] = OccurrenceRSVPIntent{
				Notify:  v.Notify,
				Comment: strings.TrimSpace(v.Comment),
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	out := map[string]OccurrenceRSVPIntent{}
	if rid := NormalizeRecurrenceID(pending.RecurrenceID); rid != "" {
		comment := strings.TrimSpace(pending.Comment)
		if comment == "" && pending.Ical != "" {
			comment = rsvpCommentForOccurrence(pending.Ical, rid)
		}
		out[rid] = OccurrenceRSVPIntent{
			Notify:  pending.Notify,
			Comment: comment,
		}
	}
	if accountAddress != "" && pending.Ical != "" {
		for _, rid := range declinedOverrideRecurrenceIDs(pending.Ical, accountAddress) {
			if _, seen := out[rid]; seen {
				continue
			}
			out[rid] = OccurrenceRSVPIntent{
				Notify:  pending.Notify,
				Comment: rsvpCommentForOccurrence(pending.Ical, rid),
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func sortedOccurrenceRSVPKeys(m map[string]OccurrenceRSVPIntent) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// queueEventPutTx composes a wire-ready outbound PUT push for event inside the
// caller's write transaction. For local Calendars it skips synced-decline
// recomposition and outbox-state reads. For synced Calendars it recomposes
// hidden declined overrides and preserves any still-declined queued
// per-occurrence {notify, comment} intents across subsequent non-decline edits
// while dropping metadata once an occurrence is restored/accepted.
func (s *Service) queueEventPutTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	intent := EventPushIntent{
		WorkspaceID: event.WorkspaceID,
		CalendarID:  event.CalendarID,
		EventID:     event.ID,
		UID:         event.Uid,
		DavName:     event.DavName,
		Op:          EventPushPut,
		Summary:     event.Summary,
		Ical:        event.Ical,
		Notify:      true,
	}
	synced, err := isSyncedCalendarTx(ctx, q, event.WorkspaceID, event.CalendarID)
	if err != nil {
		return err
	}
	if !synced {
		return s.outbox.QueueEventPushTx(ctx, q, intent)
	}
	pushICal, err := recomposeSyncedEventICalTx(ctx, q, event.WorkspaceID, event.CalendarID, event.Uid, event.Ical)
	if err != nil {
		return err
	}
	intent.Ical = pushICal

	state, err := s.outbox.EventOutboxStateTx(ctx, q, event.WorkspaceID, event.CalendarID, event.ID)
	if err != nil {
		return err
	}
	if state.PendingDecline != nil {
		accountAddress, err := accountAddressTx(ctx, q, event.WorkspaceID, event.CalendarID)
		if err != nil {
			return err
		}
		stillDeclined := map[string]bool{}
		if accountAddress != "" {
			for _, rid := range declinedOverrideRecurrenceIDs(pushICal, accountAddress) {
				stillDeclined[rid] = true
			}
		}
		prevOcc := pendingDeclineOccurrenceRSVP(state.PendingDecline, accountAddress)
		prevRID := NormalizeRecurrenceID(state.PendingDecline.RecurrenceID)
		ordered := make([]string, 0, len(prevOcc))
		if prevRID != "" && stillDeclined[prevRID] {
			if _, ok := prevOcc[prevRID]; ok {
				ordered = append(ordered, prevRID)
			}
		}
		for _, rid := range sortedOccurrenceRSVPKeys(prevOcc) {
			if rid == prevRID || !stillDeclined[rid] {
				continue
			}
			ordered = append(ordered, rid)
		}
		if len(ordered) > 0 {
			occRSVP := make(map[string]OccurrenceRSVPIntent, len(ordered))
			anyNotify := false
			for _, rid := range ordered {
				occ := prevOcc[rid]
				occRSVP[rid] = occ
				if occ.Notify {
					anyNotify = true
				}
				pushICal = withCommentForOccurrence(pushICal, rid, occ.Comment)
			}
			primaryRID := ordered[0]
			intent.Ical = pushICal
			intent.Notify = anyNotify
			intent.Comment = occRSVP[primaryRID].Comment
			intent.IsDecline = true
			intent.RecurrenceID = primaryRID
			intent.OccurrenceRSVP = occRSVP
		}
	}
	return s.outbox.QueueEventPushTx(ctx, q, intent)
}

// queueEventDeclineTx composes a wire-ready outbound decline PUT push inside
// the caller's write transaction. OccurrenceRSVP is populated only for
// occurrence-scoped decline-to-Trash pushes (opts.ToTrash && rid != "");
// whole-event declines and non-Trash declines emit an empty OccurrenceRSVP map
// so Google preserves masterComment and non-Trash declines keep their scalar
// semantics.
func (s *Service) queueEventDeclineTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent, opts eventDeclinePushOptions) error {
	rid := NormalizeRecurrenceID(opts.RecurrenceID)
	trimmedComment := strings.TrimSpace(opts.Comment)
	intent := EventPushIntent{
		WorkspaceID:  event.WorkspaceID,
		CalendarID:   event.CalendarID,
		EventID:      event.ID,
		UID:          event.Uid,
		DavName:      event.DavName,
		Op:           EventPushPut,
		Summary:      event.Summary,
		Ical:         event.Ical,
		Notify:       opts.Notify,
		Comment:      trimmedComment,
		IsDecline:    opts.ToTrash,
		RecurrenceID: rid,
	}
	if opts.ToTrash && rid == "" {
		intent.LinkTrashEventID = event.ID
	}
	synced, err := isSyncedCalendarTx(ctx, q, event.WorkspaceID, event.CalendarID)
	if err != nil {
		return err
	}
	if !synced {
		return s.outbox.QueueEventPushTx(ctx, q, intent)
	}
	pushICal, err := recomposeSyncedEventICalTx(ctx, q, event.WorkspaceID, event.CalendarID, event.Uid, event.Ical)
	if err != nil {
		return err
	}
	pushICal = withCommentForOccurrence(pushICal, rid, trimmedComment)
	notify := opts.Notify
	var occRSVP map[string]OccurrenceRSVPIntent
	if opts.ToTrash && rid != "" {
		occRSVP = map[string]OccurrenceRSVPIntent{
			rid: {Notify: opts.Notify, Comment: trimmedComment},
		}
		state, err := s.outbox.EventOutboxStateTx(ctx, q, event.WorkspaceID, event.CalendarID, event.ID)
		if err != nil {
			return err
		}
		if state.PendingDecline != nil {
			accountAddress, err := accountAddressTx(ctx, q, event.WorkspaceID, event.CalendarID)
			if err != nil {
				return err
			}
			stillDeclined := map[string]bool{}
			if accountAddress != "" {
				for _, declinedRID := range declinedOverrideRecurrenceIDs(pushICal, accountAddress) {
					stillDeclined[declinedRID] = true
				}
			}
			prevOcc := pendingDeclineOccurrenceRSVP(state.PendingDecline, accountAddress)
			for _, prevRID := range sortedOccurrenceRSVPKeys(prevOcc) {
				if prevRID == rid {
					continue
				}
				if accountAddress != "" && !stillDeclined[prevRID] {
					continue
				}
				prevIntent := prevOcc[prevRID]
				occRSVP[prevRID] = prevIntent
				if prevIntent.Notify {
					notify = true
				}
				pushICal = withCommentForOccurrence(pushICal, prevRID, prevIntent.Comment)
			}
		}
	}
	intent.Ical = pushICal
	intent.Notify = notify
	intent.OccurrenceRSVP = occRSVP
	return s.outbox.QueueEventPushTx(ctx, q, intent)
}

// queueEventDeleteTx composes an outbound DELETE push for event, classifying
// plain deletes of non-declined synced Received Invitations as quiet
// (Notify: false) while ordinary Events and Sent Invitations keep Notify: true.
func (s *Service) queueEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	synced, err := isSyncedCalendarTx(ctx, q, event.WorkspaceID, event.CalendarID)
	if err != nil {
		return err
	}
	var address string
	if synced {
		address, err = accountAddressTx(ctx, q, event.WorkspaceID, event.CalendarID)
		if err != nil {
			return err
		}
	}
	return s.queueEventDeleteWithAddressTx(ctx, q, event, address)
}

func (s *Service) queueEventDeleteWithAddressTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent, address string) error {
	notify := true
	if address != "" && isSyncedReceivedInvitation(event.Ical, address) {
		notify = false
	}
	return s.outbox.QueueEventPushTx(ctx, q, EventPushIntent{
		WorkspaceID: event.WorkspaceID,
		CalendarID:  event.CalendarID,
		EventID:     event.ID,
		UID:         event.Uid,
		DavName:     event.DavName,
		Op:          EventPushDelete,
		Summary:     event.Summary,
		Ical:        event.Ical,
		Notify:      notify,
	})
}
