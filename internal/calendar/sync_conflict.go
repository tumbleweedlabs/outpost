package calendar

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// DeclineRebaseDecision classifies Phase 1 evaluation of a 412 collision or
// provider rejection for an in-flight decline push.
type DeclineRebaseDecision string

const (
	// DeclineRebaseDropPush indicates the queued decline push is no longer
	// needed (the remote event or every pending declined occurrence was deleted
	// or cancelled remotely, or the remote payload is not a readable VEVENT).
	DeclineRebaseDropPush DeclineRebaseDecision = "drop_push"
	// DeclineRebaseRebasePush indicates a rebased wire-ready decline payload
	// and updated RSVP metadata were computed; syncconn executes the
	// revision-guarded RebaseDeclineDAVPush CAS and then invokes
	// ApplyDeclineRebaseTx with rebaseApplied reporting whether CAS succeeded.
	DeclineRebaseRebasePush DeclineRebaseDecision = "rebase_push"
	// DeclineRebaseConflict indicates the decline cannot be rebased (hard
	// rejection, exhausted override cap, read-only collection, or account is no
	// longer an attendee); syncconn drops the push revision, calls
	// ApplyDeclineRebaseTx with rebaseApplied=false, and records a Sync
	// Conflict when review is enabled.
	DeclineRebaseConflict DeclineRebaseDecision = "conflict"
)

// DeclineRebaseInput supplies the remote object state, transport rebase
// eligibility, and queued decline metadata for Phase 1 read-only evaluation.
type DeclineRebaseInput struct {
	WorkspaceID string
	CalendarID  string
	DavHref     string

	// HasRemote is false when the remote member was deleted (remote == nil).
	HasRemote  bool
	RemoteICal string

	// CanRebase reports whether transport/policy allows rebasing this push
	// (not a hard rejection, overrides < maxOverrides, and collection writable).
	CanRebase bool

	// Queued decline metadata from dav_pushes.
	EventID        string
	SentICal       string
	SentSummary    string
	Notify         bool
	Comment        string
	RecurrenceID   string
	OccurrenceRSVP map[string]OccurrenceRSVPIntent
}

// DeclineRebasePlan carries the Phase 1 decision, wire-ready rebased push
// metadata (when Decision == DeclineRebaseRebasePush), conflict metadata, and
// internal state required for Phase 2 application without re-evaluating or
// mutating Calendar tables before syncconn's CAS step.
type DeclineRebasePlan struct {
	Decision        DeclineRebaseDecision
	RemoteDeleted   bool
	RemoteIgnored   bool
	RemoteRaw       string
	LiveEventID     string
	TrashEventID    string
	ConflictEventID string
	ConflictSummary string

	// Rebased / surviving decline metadata. RebasedICal and RebasedSummary are
	// populated when Decision == DeclineRebaseRebasePush; Notify, Comment,
	// RecurrenceID, and OccurrenceRSVP are populated for both RebasePush and
	// Conflict so Sync Conflict fallback preserves surviving occurrence intents.
	RebasedICal    string
	RebasedSummary string
	Notify         bool
	Comment        string
	RecurrenceID   string
	OccurrenceRSVP map[string]OccurrenceRSVPIntent

	workspaceID         string
	calendarID          string
	davHref             string
	accountAddress      string
	occRID              string
	hasLive             bool
	liveEvent           sqlcgen.CalendarEvent
	hasTrash            bool
	trashed             sqlcgen.CalendarEventTrash
	payload             Payload
	remoteCancelled     bool
	allPendingCancelled bool
	pendingSet          map[string]bool
	rebasedSeries       Payload
	rebasedWhole        Payload
}

func normalizeOccurrenceRSVP(in map[string]OccurrenceRSVPIntent) map[string]OccurrenceRSVPIntent {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]OccurrenceRSVPIntent, len(in))
	for rawKey, intent := range in {
		rid := NormalizeRecurrenceID(rawKey)
		if rid == "" {
			continue
		}
		out[rid] = OccurrenceRSVPIntent{
			Notify:  intent.Notify,
			Comment: strings.TrimSpace(intent.Comment),
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func queuedDeclineOccurrenceRSVP(
	structured map[string]OccurrenceRSVPIntent,
	occRID string,
	notify bool,
	comment string,
	sentICal string,
	accountAddress string,
) (map[string]OccurrenceRSVPIntent, bool) {
	if normalized := normalizeOccurrenceRSVP(structured); len(normalized) > 0 {
		return normalized, true
	}
	out := map[string]OccurrenceRSVPIntent{}
	if occRID != "" {
		c := strings.TrimSpace(comment)
		if c == "" && sentICal != "" {
			c = rsvpCommentForOccurrence(sentICal, occRID)
		}
		out[occRID] = OccurrenceRSVPIntent{
			Notify:  notify,
			Comment: c,
		}
	}
	if accountAddress != "" && sentICal != "" {
		for _, rid := range declinedOverrideRecurrenceIDs(sentICal, accountAddress) {
			if _, seen := out[rid]; seen {
				continue
			}
			out[rid] = OccurrenceRSVPIntent{
				Notify:  notify,
				Comment: rsvpCommentForOccurrence(sentICal, rid),
			}
		}
	}
	return out, false
}

// PrepareDeclineRebaseTx performs Phase 1 of two-phase 412 / rejection decline
// rebase evaluation. It is strictly read-only with respect to calendar_events,
// calendar_event_trash, and calendar_decline_suppressions so a lost revision
// CAS or exhausted override cap can never leave local Calendar or Trash state
// half-mutated.
func (s *Service) PrepareDeclineRebaseTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	in DeclineRebaseInput,
) (DeclineRebasePlan, error) {
	plan := DeclineRebasePlan{
		workspaceID: in.WorkspaceID,
		calendarID:  in.CalendarID,
		davHref:     in.DavHref,
		occRID:      NormalizeRecurrenceID(in.RecurrenceID),
	}

	if in.EventID != "" && in.CalendarID != "" {
		liveEvent, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
			WorkspaceID: in.WorkspaceID,
			ID:          in.EventID,
		})
		switch {
		case err == nil && liveEvent.CalendarID == in.CalendarID:
			plan.hasLive = true
			plan.liveEvent = liveEvent
			plan.LiveEventID = liveEvent.ID
		case err != nil && !errors.Is(err, sql.ErrNoRows):
			return DeclineRebasePlan{}, err
		}
	}
	if plan.occRID == "" && !plan.hasLive && in.CalendarID != "" && in.EventID != "" {
		row, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
			WorkspaceID: in.WorkspaceID,
			ID:          in.EventID,
			CalendarID:  sql.NullString{String: in.CalendarID, Valid: true},
		})
		switch {
		case err == nil:
			plan.hasTrash = true
			plan.trashed = row
			plan.TrashEventID = row.ID
		case !errors.Is(err, sql.ErrNoRows):
			return DeclineRebasePlan{}, err
		}
	}

	if !in.HasRemote {
		plan.Decision = DeclineRebaseDropPush
		plan.RemoteDeleted = true
		return plan, nil
	}

	remoteRaw := NormalizeRemote(in.RemoteICal)
	plan.RemoteRaw = remoteRaw
	payload, isEvent, inspectErr := InspectRemote(remoteRaw)
	if !isEvent || inspectErr != nil {
		plan.Decision = DeclineRebaseDropPush
		plan.RemoteIgnored = true
		return plan, nil
	}
	plan.payload = payload

	conflictEventID := plan.LiveEventID
	if conflictEventID == "" {
		conflictEventID = plan.TrashEventID
	}
	if conflictEventID == "" {
		conflictEventID = in.EventID
	}
	plan.ConflictEventID = conflictEventID
	plan.ConflictSummary = in.SentSummary
	if payload.Summary != "" {
		plan.ConflictSummary = payload.Summary
	}

	if isEventCancelled(payload.Raw) {
		plan.Decision = DeclineRebaseDropPush
		plan.remoteCancelled = true
		return plan, nil
	}

	accountAddress, err := accountAddressTx(ctx, q, in.WorkspaceID, in.CalendarID)
	if err != nil {
		return DeclineRebasePlan{}, err
	}
	plan.accountAddress = accountAddress

	// Single-occurrence / multi-occurrence decline rebase evaluation.
	if plan.occRID != "" {
		sentOcc, hasStructuredOcc := queuedDeclineOccurrenceRSVP(
			in.OccurrenceRSVP, plan.occRID, in.Notify, in.Comment, in.SentICal, accountAddress,
		)
		pendingSet := map[string]bool{plan.occRID: true}
		pendingList := []string{plan.occRID}
		for _, rid := range sortedOccurrenceRSVPKeys(sentOcc) {
			if !pendingSet[rid] {
				pendingSet[rid] = true
				pendingList = append(pendingList, rid)
			}
		}
		if accountAddress != "" {
			for _, rid := range declinedOverrideRecurrenceIDs(in.SentICal, accountAddress) {
				if !pendingSet[rid] {
					pendingSet[rid] = true
					pendingList = append(pendingList, rid)
				}
			}
		}
		plan.pendingSet = pendingSet

		existingPending := make([]string, 0, len(pendingList))
		for _, rid := range pendingList {
			occ, oerr := inspectRemoteOccurrence(ctx, payload.Raw, rid, accountAddress)
			if oerr != nil {
				return DeclineRebasePlan{}, oerr
			}
			if occ.Exists && !occ.Cancelled {
				existingPending = append(existingPending, rid)
			}
		}
		if len(existingPending) == 0 {
			plan.Decision = DeclineRebaseDropPush
			plan.allPendingCancelled = true
			return plan, nil
		}

		survivingOcc := make(map[string]OccurrenceRSVPIntent, len(existingPending))
		rebasedNotify := false
		rebasedRID := ""
		for _, rid := range existingPending {
			intent, ok := sentOcc[rid]
			if !ok {
				// When OccurrenceRSVP was populated, any declined override in
				// SentICal outside sentOcc is an earlier already-synced decline;
				// never inherit Notify=true from a cancelled sibling.
				if hasStructuredOcc {
					continue
				}
				c := rsvpCommentForOccurrence(in.SentICal, rid)
				if rid == plan.occRID && strings.TrimSpace(in.Comment) != "" {
					c = strings.TrimSpace(in.Comment)
				}
				intent = OccurrenceRSVPIntent{Notify: in.Notify, Comment: c}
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
			survivingOcc[rebasedRID] = OccurrenceRSVPIntent{
				Notify:  false,
				Comment: rsvpCommentForOccurrence(in.SentICal, rebasedRID),
			}
		}
		plan.Notify = rebasedNotify
		plan.Comment = survivingOcc[rebasedRID].Comment
		plan.RecurrenceID = rebasedRID
		plan.OccurrenceRSVP = survivingOcc

		if in.CanRebase && accountAddress != "" {
			rebasedSeries := payload
			rebasedOK := true
			for _, rid := range existingPending {
				updated, rerr := RespondOccurrence(rebasedSeries.Raw, accountAddress, rid, ParticipationDeclined)
				if rerr != nil {
					rebasedOK = false
					break
				}
				rebasedSeries = updated
			}
			if rebasedOK {
				livePayload, overrides, perr := s.planReconciledDeclinedOccurrencesTx(
					ctx, q, in.WorkspaceID, in.CalendarID, accountAddress, rebasedSeries, pendingSet,
				)
				if perr != nil {
					return DeclineRebasePlan{}, perr
				}
				pushICal := rebasedSeries.Raw
				if plan.hasLive {
					if len(overrides) > 0 {
						recomposed, cerr := recomposeDeclinedOccurrences(ctx, livePayload.Raw, overrides)
						if cerr != nil {
							return DeclineRebasePlan{}, cerr
						}
						pushICal = recomposed
					} else {
						pushICal = livePayload.Raw
					}
				}
				for _, rid := range existingPending {
					if intent, ok := survivingOcc[rid]; ok {
						pushICal = withCommentForOccurrence(pushICal, rid, intent.Comment)
					} else if prevComment := rsvpCommentForOccurrence(in.SentICal, rid); prevComment != "" {
						pushICal = withCommentForOccurrence(pushICal, rid, prevComment)
					}
				}
				plan.Decision = DeclineRebaseRebasePush
				plan.RebasedICal = pushICal
				plan.RebasedSummary = livePayload.Summary
				plan.rebasedSeries = rebasedSeries
				return plan, nil
			}
		}

		plan.Decision = DeclineRebaseConflict
		return plan, nil
	}

	// Whole-event / whole-series decline rebase evaluation.
	plan.Notify = in.Notify
	plan.Comment = in.Comment
	plan.RecurrenceID = in.RecurrenceID
	if in.CanRebase && accountAddress != "" {
		if rebased, rerr := Respond(payload.Raw, accountAddress, ParticipationDeclined); rerr == nil {
			plan.Decision = DeclineRebaseRebasePush
			plan.RebasedICal = withCommentForOccurrence(rebased.Raw, "", strings.TrimSpace(in.Comment))
			plan.RebasedSummary = rebased.Summary
			plan.rebasedWhole = rebased
			return plan, nil
		}
	}
	plan.Decision = DeclineRebaseConflict
	return plan, nil
}

// ApplyDeclineRebaseTx performs Phase 2 of two-phase 412 / rejection decline
// rebase handling. When plan.Decision == DeclineRebaseRebasePush and
// rebaseApplied is true (syncconn's revision-guarded CAS succeeded), it applies
// the rebased live/Trash/suppression updates. Otherwise (hard rejection,
// exhausted overrides, or a lost CAS revision race), it applies conflict
// fallback reconciliation with PreserveTrashOnPending=true so declined Trash
// copies are never overwritten or resurrected live.
func (s *Service) ApplyDeclineRebaseTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	plan DeclineRebasePlan,
	rebaseApplied bool,
) error {
	switch plan.Decision {
	case DeclineRebaseDropPush:
		switch {
		case plan.RemoteDeleted:
			return s.DeleteRemoteEventTx(ctx, q, DeleteRemoteEventInput{
				WorkspaceID:  plan.workspaceID,
				CalendarID:   plan.calendarID,
				DavHref:      plan.davHref,
				EventID:      plan.LiveEventID,
				TrashEventID: plan.TrashEventID,
			})
		case plan.RemoteIgnored:
			return nil
		case plan.remoteCancelled:
			if plan.occRID != "" && plan.payload.UID != "" {
				if err := s.markTrashedDeclinedOccurrencesCancelledTx(ctx, q, plan.workspaceID, plan.calendarID, plan.payload.UID); err != nil {
					return err
				}
			}
			if plan.hasLive {
				if plan.liveEvent.Ical != plan.payload.Raw {
					if _, err := s.ReplaceEventTx(ctx, q, OriginProviderMirror(), plan.liveEvent, plan.calendarID, plan.payload); err != nil {
						return err
					}
				}
			} else if plan.hasTrash {
				cancelledAt := plan.trashed.CancelledAt
				if cancelledAt == "" {
					cancelledAt = db.FormatTime(s.clock.Now())
				}
				if err := s.updateTrashedDeclineTx(ctx, q, plan.workspaceID, plan.trashed.ID, plan.payload, cancelledAt); err != nil {
					return err
				}
			}
			return nil
		case plan.allPendingCancelled:
			livePayload, err := s.ReconcileRemoteDeclinedOccurrencesTx(
				ctx, q, plan.workspaceID, plan.calendarID, plan.accountAddress, plan.davHref, plan.payload,
				ReconcileDeclinedOccurrencesOptions{},
			)
			if err != nil {
				return err
			}
			if plan.hasLive && plan.liveEvent.Ical != livePayload.Raw {
				if _, err := s.ReplaceEventTx(ctx, q, OriginProviderMirror(), plan.liveEvent, plan.calendarID, livePayload); err != nil {
					return err
				}
			}
			return nil
		default:
			return nil
		}

	case DeclineRebaseRebasePush:
		if rebaseApplied {
			if plan.occRID != "" {
				livePayload, err := s.ReconcileRemoteDeclinedOccurrencesTx(
					ctx, q, plan.workspaceID, plan.calendarID, plan.accountAddress, plan.davHref, plan.rebasedSeries,
					ReconcileDeclinedOccurrencesOptions{PendingDeclineRIDs: plan.pendingSet},
				)
				if err != nil {
					return err
				}
				if plan.hasLive && plan.liveEvent.Ical != livePayload.Raw {
					if _, err := s.ReplaceEventTx(ctx, q, OriginProviderMirror(), plan.liveEvent, plan.calendarID, livePayload); err != nil {
						return err
					}
				}
				return nil
			}
			if plan.hasLive {
				if plan.liveEvent.Ical != plan.rebasedWhole.Raw {
					if _, err := s.ReplaceEventTx(ctx, q, OriginProviderMirror(), plan.liveEvent, plan.calendarID, plan.rebasedWhole); err != nil {
						return err
					}
				}
			} else if plan.hasTrash {
				if err := s.updateTrashedDeclineTx(ctx, q, plan.workspaceID, plan.trashed.ID, plan.rebasedWhole, ""); err != nil {
					return err
				}
			}
			return nil
		}
		// Lost CAS revision race or exhausted overrides: fall through to
		// conflict-fallback reconciliation below.
		fallthrough

	case DeclineRebaseConflict:
		if plan.occRID != "" {
			if plan.hasLive {
				livePayload, err := s.ReconcileRemoteDeclinedOccurrencesTx(
					ctx, q, plan.workspaceID, plan.calendarID, plan.accountAddress, plan.davHref, plan.payload,
					ReconcileDeclinedOccurrencesOptions{
						PendingDeclineRIDs:     plan.pendingSet,
						PreserveTrashOnPending: true,
					},
				)
				if err != nil {
					return err
				}
				if plan.liveEvent.Ical != livePayload.Raw {
					if _, err := s.ReplaceEventTx(ctx, q, OriginProviderMirror(), plan.liveEvent, plan.calendarID, livePayload); err != nil {
						return err
					}
				}
			}
			return nil
		}
		// Whole-event conflict fallback: never touch Trash and never resurrect
		// a trashed decline live.
		if plan.hasLive && plan.liveEvent.Ical != plan.payload.Raw {
			if _, err := s.ReplaceEventTx(ctx, q, OriginProviderMirror(), plan.liveEvent, plan.calendarID, plan.payload); err != nil {
				return err
			}
		}
		return nil
	}
	return nil
}

// planReconciledDeclinedOccurrencesTx performs a strictly read-only simulation
// of ReconcileRemoteDeclinedOccurrencesTx + loadHiddenDeclinedOccurrenceOverridesTx
// so Phase 1 can compute the exact rebased wire-ready iCalendar payload and
// live summary without mutating any table before syncconn's CAS succeeds.
func (s *Service) planReconciledDeclinedOccurrencesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, calendarID, accountAddress string,
	payload Payload,
	pendingDeclineRIDs map[string]bool,
) (Payload, []declinedOccurrenceOverride, error) {
	if calendarID == "" || payload.UID == "" {
		return payload, nil, nil
	}
	trashedRows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
		WorkspaceID: workspaceID,
		CalendarID:  sql.NullString{String: calendarID, Valid: true},
		Uid:         payload.UID,
	})
	if err != nil {
		return payload, nil, err
	}
	supRows, err := q.ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
		WorkspaceID: workspaceID,
		CalendarID:  calendarID,
		Uid:         payload.UID,
	})
	if err != nil {
		return payload, nil, err
	}
	if len(trashedRows) == 0 && len(supRows) == 0 {
		return payload, nil, nil
	}

	var pendingNormalized map[string]bool
	if len(pendingDeclineRIDs) > 0 {
		pendingNormalized = make(map[string]bool, len(pendingDeclineRIDs))
		for rawRID, active := range pendingDeclineRIDs {
			if !active {
				continue
			}
			if norm := NormalizeRecurrenceID(rawRID); norm != "" {
				pendingNormalized[norm] = true
			}
		}
	}

	hideRIDs := make([]string, 0, len(trashedRows)+len(supRows))
	hideSeen := make(map[string]bool, len(trashedRows)+len(supRows))
	addHide := func(rid string) {
		if rid != "" && !hideSeen[rid] {
			hideSeen[rid] = true
			hideRIDs = append(hideRIDs, rid)
		}
	}
	overrides := make([]declinedOccurrenceOverride, 0, len(trashedRows)+len(supRows))
	overrideSeen := make(map[string]bool, len(trashedRows)+len(supRows))

	for _, t := range trashedRows {
		rid := NormalizeRecurrenceID(t.RecurrenceID)
		if rid == "" {
			continue
		}
		occ, oerr := inspectRemoteOccurrence(ctx, payload.Raw, rid, accountAddress)
		if oerr != nil {
			return payload, nil, oerr
		}
		isPending := pendingNormalized[rid]
		if !occ.Exists || occ.Cancelled {
			continue
		}
		if !isPending && (occ.Participation == ParticipationAccepted || occ.Participation == ParticipationTentative) {
			continue
		}
		addHide(rid)
		snap, serr := prepareDeclinedOccurrenceSnapshot(ctx, payload.Raw, rid, accountAddress)
		if serr != nil {
			return payload, nil, serr
		}
		if !overrideSeen[rid] && strings.TrimSpace(snap.OverrideICal) != "" {
			overrideSeen[rid] = true
			overrides = append(overrides, declinedOccurrenceOverride{
				RecurrenceID: rid,
				OverrideICal: snap.OverrideICal,
			})
		}
	}

	for _, sup := range supRows {
		rid := NormalizeRecurrenceID(sup.RecurrenceID)
		if rid == "" {
			continue
		}
		occ, oerr := inspectRemoteOccurrence(ctx, payload.Raw, rid, accountAddress)
		if oerr != nil {
			return payload, nil, oerr
		}
		isPending := pendingNormalized[rid]
		if !occ.Exists || occ.Cancelled {
			continue
		}
		if !isPending && (occ.Participation == ParticipationAccepted || occ.Participation == ParticipationTentative) {
			continue
		}
		addHide(rid)
		snap, serr := prepareDeclinedOccurrenceSnapshot(ctx, payload.Raw, rid, accountAddress)
		if serr != nil {
			return payload, nil, serr
		}
		overrideICal := sup.OverrideIcal
		if snap.OverrideICal != "" {
			overrideICal = snap.OverrideICal
		}
		if !overrideSeen[rid] && strings.TrimSpace(overrideICal) != "" {
			overrideSeen[rid] = true
			overrides = append(overrides, declinedOccurrenceOverride{
				RecurrenceID: rid,
				OverrideICal: overrideICal,
			})
		}
	}

	livePayload := payload
	for _, rid := range hideRIDs {
		hidden, herr := changeOccurrence(ctx, livePayload.Raw, rid, nil)
		if errors.Is(herr, ErrDeleteStandaloneEvent) {
			continue
		}
		if herr != nil {
			return payload, nil, herr
		}
		livePayload = hidden
	}
	return livePayload, overrides, nil
}

// KeepMineConflictInput supplies a Sync Conflict row's saved local edit and
// decline metadata for Calendar-side "Keep mine" preparation.
type KeepMineConflictInput struct {
	WorkspaceID        string
	CalendarID         string
	EventID            string
	ObjectTrashEventID string
	Op                 EventPushOp
	LocalICal          string
	Summary            string
	Notify             bool
	Comment            string
	IsDecline          bool
	RecurrenceID       string
	OccurrenceRSVP     map[string]OccurrenceRSVPIntent
}

// KeepMineConflictResult carries the local target identity, optional Trash
// link update, and wire-ready outbound push payload computed by
// PrepareKeepMineConflictTx.
type KeepMineConflictResult struct {
	EventID          string
	LinkTrashEventID string
	Ical             string
	Summary          string
	Notify           bool
	Comment          string
	IsDecline        bool
	RecurrenceID     string
	OccurrenceRSVP   map[string]OccurrenceRSVPIntent
}

// PrepareKeepMineConflictTx applies the local Calendar/Trash side of Sync
// Conflict "Keep mine" using OriginProviderMirror() (so no outbox push is
// queued implicitly) and returns the wire-ready outbound push payload and
// metadata for syncconn to persist explicitly against the conflict's member
// href and RemoteEtag.
func (s *Service) PrepareKeepMineConflictTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	in KeepMineConflictInput,
) (KeepMineConflictResult, error) {
	event := sqlcgen.CalendarEvent{}
	if in.EventID != "" {
		row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
			WorkspaceID: in.WorkspaceID,
			ID:          in.EventID,
		})
		switch {
		case err == nil && row.CalendarID == in.CalendarID:
			event = row
		case err != nil && !errors.Is(err, sql.ErrNoRows):
			return KeepMineConflictResult{}, err
		}
	}

	if in.Op == EventPushDelete {
		res := KeepMineConflictResult{
			EventID:      in.EventID,
			Ical:         in.LocalICal,
			Summary:      in.Summary,
			Notify:       in.Notify,
			Comment:      in.Comment,
			IsDecline:    in.IsDecline,
			RecurrenceID: in.RecurrenceID,
		}
		if event.ID != "" {
			if err := s.DeleteEventTx(ctx, q, OriginProviderMirror(), event); err != nil {
				return KeepMineConflictResult{}, err
			}
			res.EventID = event.ID
			res.Ical = event.Ical
			res.Summary = event.Summary
		}
		return res, nil
	}

	payload, err := Inspect(stripWireRSVPProps(in.LocalICal))
	if err != nil {
		return KeepMineConflictResult{}, FieldsError(err)
	}

	if in.IsDecline {
		// "Keep mine" for an occurrence-scoped decline conflict keeps the live
		// series' local hide EXDATEs intact (never resurrecting declined
		// occurrences live), filters OccurrenceRSVP against still-declined
		// overrides, and re-composes wire-ready RSVP COMMENTs.
		if occRID := NormalizeRecurrenceID(in.RecurrenceID); occRID != "" {
			occRSVP := normalizeOccurrenceRSVP(in.OccurrenceRSVP)
			if len(occRSVP) == 0 {
				occRSVP = map[string]OccurrenceRSVPIntent{
					occRID: {Notify: in.Notify, Comment: strings.TrimSpace(in.Comment)},
				}
			}
			pushICal := payload.Raw
			targetEventID := in.EventID
			if event.ID != "" {
				targetEventID = event.ID
				recomposed, rerr := recomposeSyncedEventICalTx(ctx, q, in.WorkspaceID, in.CalendarID, event.Uid, event.Ical)
				if rerr != nil {
					return KeepMineConflictResult{}, rerr
				}
				pushICal = recomposed
			}
			accountAddress, aerr := accountAddressTx(ctx, q, in.WorkspaceID, in.CalendarID)
			if aerr != nil {
				return KeepMineConflictResult{}, aerr
			}
			stillDeclined := map[string]bool{}
			if accountAddress != "" {
				for _, declinedRID := range declinedOverrideRecurrenceIDs(pushICal, accountAddress) {
					stillDeclined[declinedRID] = true
				}
			}
			ordered := make([]string, 0, len(occRSVP))
			if _, ok := occRSVP[occRID]; ok && (accountAddress == "" || stillDeclined[occRID]) {
				ordered = append(ordered, occRID)
			}
			for _, rid := range sortedOccurrenceRSVPKeys(occRSVP) {
				if rid == occRID || (accountAddress != "" && !stillDeclined[rid]) {
					continue
				}
				ordered = append(ordered, rid)
			}
			if len(ordered) == 0 {
				// All originally declined occurrences from this conflict were
				// already restored/accepted; do not stamp stale RSVP comments
				// or carry stale decline metadata onto the live event push.
				return KeepMineConflictResult{
					EventID:   targetEventID,
					Ical:      pushICal,
					Summary:   payload.Summary,
					Notify:    true,
					IsDecline: false,
				}, nil
			}
			filtered := make(map[string]OccurrenceRSVPIntent, len(ordered))
			anyNotify := false
			for _, rid := range ordered {
				intent := occRSVP[rid]
				filtered[rid] = intent
				if intent.Notify {
					anyNotify = true
				}
				pushICal = withCommentForOccurrence(pushICal, rid, intent.Comment)
			}
			primaryRID := ordered[0]
			return KeepMineConflictResult{
				EventID:        targetEventID,
				Ical:           pushICal,
				Summary:        payload.Summary,
				Notify:         anyNotify,
				Comment:        filtered[primaryRID].Comment,
				IsDecline:      true,
				RecurrenceID:   primaryRID,
				OccurrenceRSVP: filtered,
			}, nil
		}

		// "Keep mine" for a whole-event decline conflict updates the linked
		// Trash copy in place (sanitized of wire-only RSVP lines) without
		// inserting a duplicate live event, and emits wire-ready decline Ical.
		trimmedComment := strings.TrimSpace(in.Comment)
		wireWholeDecline := func(raw string) string {
			return withCommentForOccurrence(raw, "", trimmedComment)
		}
		calNull := sql.NullString{String: in.CalendarID, Valid: in.CalendarID != ""}
		var trashed sqlcgen.CalendarEventTrash
		hasTrash := false
		if in.ObjectTrashEventID != "" && calNull.Valid {
			if tRow, terr := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: in.WorkspaceID,
				ID:          in.ObjectTrashEventID,
				CalendarID:  calNull,
			}); terr == nil {
				trashed, hasTrash = tRow, true
			} else if !errors.Is(terr, sql.ErrNoRows) {
				return KeepMineConflictResult{}, terr
			}
		}
		if !hasTrash && in.EventID != "" && calNull.Valid {
			if tRow, terr := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
				WorkspaceID: in.WorkspaceID,
				ID:          in.EventID,
				CalendarID:  calNull,
			}); terr == nil {
				trashed, hasTrash = tRow, true
			} else if !errors.Is(terr, sql.ErrNoRows) {
				return KeepMineConflictResult{}, terr
			}
		}
		if !hasTrash && calNull.Valid && payload.UID != "" {
			if tRow, terr := q.FindTrashedDeclinedEventByCalendarUID(ctx, sqlcgen.FindTrashedDeclinedEventByCalendarUIDParams{
				WorkspaceID: in.WorkspaceID,
				CalendarID:  calNull,
				Uid:         payload.UID,
			}); terr == nil {
				trashed, hasTrash = tRow, true
			} else if !errors.Is(terr, sql.ErrNoRows) {
				return KeepMineConflictResult{}, terr
			}
		}
		if hasTrash {
			if err := s.updateTrashedDeclineTx(ctx, q, in.WorkspaceID, trashed.ID, payload, ""); err != nil {
				return KeepMineConflictResult{}, err
			}
			return KeepMineConflictResult{
				EventID:          trashed.ID,
				LinkTrashEventID: trashed.ID,
				Ical:             wireWholeDecline(payload.Raw),
				Summary:          payload.Summary,
				Notify:           in.Notify,
				Comment:          trimmedComment,
				IsDecline:        true,
			}, nil
		}
		if event.ID != "" {
			event, err = s.ReplaceEventTx(ctx, q, OriginProviderMirror(), event, in.CalendarID, payload)
			if err != nil {
				return KeepMineConflictResult{}, err
			}
			return KeepMineConflictResult{
				EventID:   event.ID,
				Ical:      wireWholeDecline(event.Ical),
				Summary:   event.Summary,
				Notify:    in.Notify,
				Comment:   trimmedComment,
				IsDecline: true,
			}, nil
		}
		// Trash row was already permanently purged: re-queue the decline push
		// without inserting a duplicate live event.
		return KeepMineConflictResult{
			EventID:   in.EventID,
			Ical:      wireWholeDecline(payload.Raw),
			Summary:   payload.Summary,
			Notify:    in.Notify,
			Comment:   trimmedComment,
			IsDecline: true,
		}, nil
	}

	// Non-decline conflict: apply local hide EXDATEs for active declined
	// occurrences before writing live copy, then return recomposed wire Ical.
	livePayload, err := s.hideDeclinedOccurrencesOnLocalPayloadTx(ctx, q, in.WorkspaceID, in.CalendarID, payload)
	if err != nil {
		return KeepMineConflictResult{}, err
	}
	if event.ID != "" {
		event, err = s.ReplaceEventTx(ctx, q, OriginProviderMirror(), event, in.CalendarID, livePayload)
	} else {
		var eventID string
		if eventID, err = id.New(id.PrefixEvent); err != nil {
			return KeepMineConflictResult{}, err
		}
		event, err = s.InsertEventTx(ctx, q, OriginProviderMirror(), in.WorkspaceID, in.CalendarID, eventID, "", livePayload)
	}
	if err != nil {
		return KeepMineConflictResult{}, err
	}
	pushICal, err := recomposeSyncedEventICalTx(ctx, q, in.WorkspaceID, in.CalendarID, event.Uid, event.Ical)
	if err != nil {
		return KeepMineConflictResult{}, err
	}
	return KeepMineConflictResult{
		EventID:      event.ID,
		Ical:         pushICal,
		Summary:      event.Summary,
		Notify:       in.Notify,
		Comment:      in.Comment,
		IsDecline:    false,
		RecurrenceID: in.RecurrenceID,
	}, nil
}
