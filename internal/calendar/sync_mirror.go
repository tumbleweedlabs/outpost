package calendar

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// RemoteEventMirrorKind classifies the outcome of mirroring one fetched
// provider object into local Calendar state.
type RemoteEventMirrorKind string

const (
	// RemoteEventMirrorIgnored means the object is not a VEVENT (for example a
	// VTODO or VJOURNAL) and should be remembered as ignored without counting
	// as a sync error.
	RemoteEventMirrorIgnored RemoteEventMirrorKind = "ignored"
	// RemoteEventMirrorInvalid means the VEVENT payload could not be parsed and
	// should be skipped as an unreadable event.
	RemoteEventMirrorInvalid RemoteEventMirrorKind = "invalid"
	// RemoteEventMirrorDuplicate means the target live event or Calendar Trash
	// row was already claimed by another member href in the same pull.
	RemoteEventMirrorDuplicate RemoteEventMirrorKind = "duplicate"
	// RemoteEventMirrorLive means the event is mirrored in calendar_events
	// (including when a previously declined Trash or suppressed event was
	// resurrected live by a remote Accept/Tentative response).
	RemoteEventMirrorLive RemoteEventMirrorKind = "live"
	// RemoteEventMirrorTrashed means the remote event reconciled against a
	// declined whole-event row in calendar_event_trash.
	RemoteEventMirrorTrashed RemoteEventMirrorKind = "trashed"
	// RemoteEventMirrorSuppressed means the remote event remained hidden by a
	// whole-event post-purge decline suppression marker.
	RemoteEventMirrorSuppressed RemoteEventMirrorKind = "suppressed"
)

// MirrorRemoteEventInput supplies the remote iCalendar payload and previous
// DAV-member link metadata for one inbound provider object.
type MirrorRemoteEventInput struct {
	WorkspaceID          string
	CalendarID           string
	AccountAddress       string
	DavHref              string
	RawICal              string
	PreviousEventID      string
	PreviousTrashEventID string

	// IsEventClaimed and IsTrashClaimed prevent duplicate dav_objects hrefs in
	// one pull from claiming the same live event or Calendar Trash row.
	IsEventClaimed func(eventID string) bool
	IsTrashClaimed func(trashID string) bool

	// PendingDeclineRIDs and PreserveTrashOnPending govern recurring-occurrence
	// reconciliation when an outbound decline is still in flight or rejected.
	PendingDeclineRIDs     map[string]bool
	PreserveTrashOnPending bool
}

// MirrorRemoteEventResult reports how MirrorRemoteEventTx stored or reconciled
// a fetched provider object.
type MirrorRemoteEventResult struct {
	Kind         RemoteEventMirrorKind
	Event        sqlcgen.CalendarEvent
	EventID      string
	TrashEventID string
	Payload      Payload
}

// ReconcileDeclinedOccurrencesOptions controls recurring-occurrence
// reconciliation when outbound occurrence declines are still pending or were
// rejected by the provider.
type ReconcileDeclinedOccurrencesOptions struct {
	// PendingDeclineRIDs lists occurrence keys whose local declines are still
	// unsent or just rejected so inherited master ACCEPTED/TENTATIVE status on
	// the remote series is never mistaken for "accepted on another device".
	PendingDeclineRIDs map[string]bool
	// PreserveTrashOnPending keeps the existing trashed declined copy untouched
	// for PendingDeclineRIDs (used on hard provider rejection so a rejected
	// decline never overwrites Trash with non-declined remote state).
	PreserveTrashOnPending bool
}

// DeleteRemoteEventInput identifies the local event and/or Trash row linked to
// a remotely removed provider member href.
type DeleteRemoteEventInput struct {
	WorkspaceID  string
	CalendarID   string
	DavHref      string
	EventID      string
	TrashEventID string
}

// UploadedEventTarget identifies whether a previously uploaded event ID
// currently lives in calendar_events, sits as a declined row in
// calendar_event_trash, or is absent from both.
type UploadedEventTarget struct {
	EventID      string
	TrashEventID string
}

// MirrorRemoteEventTx mirrors one fetched provider object into local Calendar
// state inside the caller's write transaction using OriginProviderMirror(). It
// handles duplicate-href claim checks, UID matching, whole-event Trash updates,
// cancellations, and resurrections (restoring email/invitation links and
// clearing suppressions), post-purge whole-event suppression refreshes and
// resurrections, and recurring-occurrence decline reconciliation.
func (s *Service) MirrorRemoteEventTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	in MirrorRemoteEventInput,
) (MirrorRemoteEventResult, error) {
	raw := NormalizeRemote(in.RawICal)
	payload, isEvent, err := InspectRemote(raw)
	if !isEvent {
		return MirrorRemoteEventResult{Kind: RemoteEventMirrorIgnored}, nil
	}
	if err != nil {
		return MirrorRemoteEventResult{Kind: RemoteEventMirrorInvalid}, nil
	}

	accountAddress := in.AccountAddress
	if accountAddress == "" && in.CalendarID != "" {
		accountAddress, err = accountAddressTx(ctx, q, in.WorkspaceID, in.CalendarID)
		if err != nil {
			return MirrorRemoteEventResult{}, err
		}
	}

	var event sqlcgen.CalendarEvent
	if in.PreviousEventID != "" {
		event, err = q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
			WorkspaceID: in.WorkspaceID,
			ID:          in.PreviousEventID,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return MirrorRemoteEventResult{}, err
		}
		if event.ID != "" && event.CalendarID != in.CalendarID {
			event = sqlcgen.CalendarEvent{}
		}
	}
	if event.ID != "" && in.IsEventClaimed != nil && in.IsEventClaimed(event.ID) {
		return MirrorRemoteEventResult{Kind: RemoteEventMirrorDuplicate}, nil
	}
	if event.ID == "" || event.Uid != payload.UID {
		// Match by UID so a refreshed or renamed member keeps its identity.
		match, merr := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{
			WorkspaceID: in.WorkspaceID,
			CalendarID:  in.CalendarID,
			Uid:         payload.UID,
		})
		switch {
		case merr == nil:
			if in.IsEventClaimed != nil && in.IsEventClaimed(match.ID) {
				return MirrorRemoteEventResult{Kind: RemoteEventMirrorDuplicate}, nil
			}
			if event.ID != "" && event.ID != match.ID {
				if err := s.DeleteEventTx(ctx, q, OriginProviderMirror(), event); err != nil {
					return MirrorRemoteEventResult{}, err
				}
			}
			event = match
		case errors.Is(merr, sql.ErrNoRows):
			if event.ID != "" {
				if err := s.DeleteEventTx(ctx, q, OriginProviderMirror(), event); err != nil {
					return MirrorRemoteEventResult{}, err
				}
				event = sqlcgen.CalendarEvent{}
			}
		default:
			return MirrorRemoteEventResult{}, merr
		}
	}

	reconcileOpts := ReconcileDeclinedOccurrencesOptions{
		PendingDeclineRIDs:     in.PendingDeclineRIDs,
		PreserveTrashOnPending: in.PreserveTrashOnPending,
	}

	if event.ID == "" {
		// Check whether this remote event corresponds to a declined synced
		// Received Invitation sitting in Calendar Trash.
		trashed, isTrashed, err := s.findTrashedDeclineTx(ctx, q, in.WorkspaceID, in.CalendarID, payload.UID, true, in.PreviousTrashEventID)
		if err != nil {
			return MirrorRemoteEventResult{}, err
		}
		if isTrashed {
			if in.IsTrashClaimed != nil && in.IsTrashClaimed(trashed.ID) {
				return MirrorRemoteEventResult{Kind: RemoteEventMirrorDuplicate}, nil
			}
			if isEventCancelled(payload.Raw) {
				cancelledAt := trashed.CancelledAt
				if cancelledAt == "" {
					cancelledAt = db.FormatTime(s.clock.Now())
				}
				if err := s.updateTrashedDeclineTx(ctx, q, in.WorkspaceID, trashed.ID, payload, cancelledAt); err != nil {
					return MirrorRemoteEventResult{}, err
				}
				return MirrorRemoteEventResult{
					Kind:         RemoteEventMirrorTrashed,
					TrashEventID: trashed.ID,
					Payload:      payload,
				}, nil
			}
			remotePart := Participation(payload.Raw, accountAddress)
			if remotePart == ParticipationAccepted || remotePart == ParticipationTentative {
				// Answered accepted/tentative on another device: resurrect live
				// and clear Calendar Trash.
				eventID := trashed.ID
				if _, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
					WorkspaceID: in.WorkspaceID,
					ID:          eventID,
				}); err == nil {
					if eventID, err = id.New(id.PrefixEvent); err != nil {
						return MirrorRemoteEventResult{}, err
					}
				} else if !errors.Is(err, sql.ErrNoRows) {
					return MirrorRemoteEventResult{}, err
				}
				davName := trashed.DavName.String
				if davName != "" {
					inUse, err := q.CalendarEventDAVNameInUse(ctx, sqlcgen.CalendarEventDAVNameInUseParams{
						CalendarID: in.CalendarID,
						Name:       sql.NullString{String: davName, Valid: true},
					})
					if err != nil {
						return MirrorRemoteEventResult{}, err
					}
					if inUse {
						davName = ""
					}
				}
				event, err = s.InsertEventTx(ctx, q, OriginProviderMirror(), in.WorkspaceID, in.CalendarID, eventID, davName, payload)
				if err != nil {
					return MirrorRemoteEventResult{}, err
				}
				if err := s.restoreEventLinksTx(ctx, q, in.WorkspaceID, event.ID, trashed.EmailLinkJson, trashed.InvitationJson, true); err != nil {
					return MirrorRemoteEventResult{}, err
				}
				if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
					WorkspaceID: in.WorkspaceID,
					ID:          trashed.ID,
				}); err != nil {
					return MirrorRemoteEventResult{}, err
				}
				if err := q.DeleteCalendarDeclineSuppressionsByUID(ctx, sqlcgen.DeleteCalendarDeclineSuppressionsByUIDParams{
					WorkspaceID: in.WorkspaceID,
					CalendarID:  in.CalendarID,
					Uid:         payload.UID,
				}); err != nil {
					return MirrorRemoteEventResult{}, err
				}
				if err := s.RecordChangeTx(ctx, q, in.WorkspaceID, "calendar_trash", trashed.ID, "", "", wsync.OpDelete); err != nil {
					return MirrorRemoteEventResult{}, err
				}
				return MirrorRemoteEventResult{
					Kind:    RemoteEventMirrorLive,
					Event:   event,
					EventID: event.ID,
					Payload: payload,
				}, nil
			}
			// Still declined (or organizer updated/rescheduled and reset remote
			// PARTSTAT to NEEDS-ACTION): update the trashed copy in place while
			// preserving PARTSTAT=DECLINED so restore and later plain delete
			// continue recognizing the invite as declined.
			storedPayload := payload
			if accountAddress != "" && remotePart != "" && remotePart != ParticipationDeclined {
				if declinedPayload, derr := Respond(payload.Raw, accountAddress, ParticipationDeclined); derr == nil {
					storedPayload = declinedPayload
				}
			}
			if trashed.Ical != storedPayload.Raw || trashed.CancelledAt != "" {
				if err := s.updateTrashedDeclineTx(ctx, q, in.WorkspaceID, trashed.ID, storedPayload, ""); err != nil {
					return MirrorRemoteEventResult{}, err
				}
			}
			return MirrorRemoteEventResult{
				Kind:         RemoteEventMirrorTrashed,
				TrashEventID: trashed.ID,
				Payload:      payload,
			}, nil
		}

		// Check post-purge suppression marker for whole-event/whole-series
		// declined invitations (permanent delete, Empty Trash, or 30-day expiry).
		if sup, serr := q.GetCalendarDeclineSuppression(ctx, sqlcgen.GetCalendarDeclineSuppressionParams{
			WorkspaceID:  in.WorkspaceID,
			CalendarID:   in.CalendarID,
			Uid:          payload.UID,
			RecurrenceID: "",
		}); serr == nil {
			remotePart := Participation(payload.Raw, accountAddress)
			if !isEventCancelled(payload.Raw) &&
				(remotePart == ParticipationAccepted || remotePart == ParticipationTentative) {
				// Accepted or marked tentative on another device: clear
				// suppression and resurrect live below.
				if err := q.DeleteCalendarDeclineSuppressionsByUID(ctx, sqlcgen.DeleteCalendarDeclineSuppressionsByUIDParams{
					WorkspaceID: in.WorkspaceID,
					CalendarID:  in.CalendarID,
					Uid:         payload.UID,
				}); err != nil {
					return MirrorRemoteEventResult{}, err
				}
			} else {
				// Still declined, reset to needs_action on organizer reschedule,
				// or cancelled: keep suppressed off the live grid and out of Trash.
				if in.DavHref != "" && sup.DavHref != in.DavHref {
					if err := q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
						WorkspaceID:  in.WorkspaceID,
						CalendarID:   in.CalendarID,
						Uid:          payload.UID,
						RecurrenceID: "",
						OverrideIcal: "",
						DavHref:      in.DavHref,
						SuppressedAt: sup.SuppressedAt,
					}); err != nil {
						return MirrorRemoteEventResult{}, err
					}
				}
				return MirrorRemoteEventResult{
					Kind:    RemoteEventMirrorSuppressed,
					Payload: payload,
				}, nil
			}
		} else if !errors.Is(serr, sql.ErrNoRows) {
			return MirrorRemoteEventResult{}, serr
		}

		livePayload, err := s.ReconcileRemoteDeclinedOccurrencesTx(ctx, q, in.WorkspaceID, in.CalendarID, accountAddress, in.DavHref, payload, reconcileOpts)
		if err != nil {
			return MirrorRemoteEventResult{}, err
		}
		eventID, err := id.New(id.PrefixEvent)
		if err != nil {
			return MirrorRemoteEventResult{}, err
		}
		event, err = s.InsertEventTx(ctx, q, OriginProviderMirror(), in.WorkspaceID, in.CalendarID, eventID, "", livePayload)
		if err != nil {
			return MirrorRemoteEventResult{}, err
		}
		return MirrorRemoteEventResult{
			Kind:    RemoteEventMirrorLive,
			Event:   event,
			EventID: event.ID,
			Payload: payload,
		}, nil
	}

	livePayload, err := s.ReconcileRemoteDeclinedOccurrencesTx(ctx, q, in.WorkspaceID, in.CalendarID, accountAddress, in.DavHref, payload, reconcileOpts)
	if err != nil {
		return MirrorRemoteEventResult{}, err
	}
	if event.Ical != livePayload.Raw {
		event, err = s.ReplaceEventTx(ctx, q, OriginProviderMirror(), event, in.CalendarID, livePayload)
		if err != nil {
			return MirrorRemoteEventResult{}, err
		}
	}
	return MirrorRemoteEventResult{
		Kind:    RemoteEventMirrorLive,
		Event:   event,
		EventID: event.ID,
		Payload: payload,
	}, nil
}

type trashedOccurrenceOpKind int

const (
	trashedOccurrenceOpCancel trashedOccurrenceOpKind = iota
	trashedOccurrenceOpDelete
	trashedOccurrenceOpUpdate
)

type trashedOccurrenceOp struct {
	kind     trashedOccurrenceOpKind
	trashID  string
	rawICal  string
	payload  Payload
	metaJSON string
}

type suppressionOccurrenceOpKind int

const (
	suppressionOccurrenceOpDelete suppressionOccurrenceOpKind = iota
	suppressionOccurrenceOpUpsert
)

type suppressionOccurrenceOp struct {
	kind         suppressionOccurrenceOpKind
	recurrenceID string
	overrideICal string
	davHref      string
	suppressedAt string
}

type declinedOccurrenceReconciliationPlan struct {
	livePayload      Payload
	overrides        []declinedOccurrenceOverride
	localHideEXDATEs map[string]bool
	trashOps         []trashedOccurrenceOp
	supOps           []suppressionOccurrenceOp
}

// planDeclinedOccurrenceReconciliationTx is the shared strictly read-only
// planner for recurring-occurrence decline reconciliation used by both Phase 1
// (planReconciledDeclinedOccurrencesTx) and Phase 2
// (ReconcileRemoteDeclinedOccurrencesTx). It classifies every trashed declined
// occurrence and post-purge suppression row once, records the resulting Trash
// and suppression write operations without executing them, collects active
// hidden overrides, and returns the live series payload with local hide EXDATEs
// applied.
func (s *Service) planDeclinedOccurrenceReconciliationTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, calendarID, accountAddress, davHref string,
	payload Payload,
	opts ReconcileDeclinedOccurrencesOptions,
) (declinedOccurrenceReconciliationPlan, error) {
	if calendarID == "" || payload.UID == "" {
		return declinedOccurrenceReconciliationPlan{livePayload: payload}, nil
	}
	if accountAddress == "" {
		var err error
		accountAddress, err = accountAddressTx(ctx, q, workspaceID, calendarID)
		if err != nil {
			return declinedOccurrenceReconciliationPlan{}, err
		}
	}
	trashedRows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
		WorkspaceID: workspaceID,
		CalendarID:  sql.NullString{String: calendarID, Valid: true},
		Uid:         payload.UID,
	})
	if err != nil {
		return declinedOccurrenceReconciliationPlan{}, err
	}
	supRows, err := q.ListCalendarDeclineOccurrenceSuppressions(ctx, sqlcgen.ListCalendarDeclineOccurrenceSuppressionsParams{
		WorkspaceID: workspaceID,
		CalendarID:  calendarID,
		Uid:         payload.UID,
	})
	if err != nil {
		return declinedOccurrenceReconciliationPlan{}, err
	}
	if len(trashedRows) == 0 && len(supRows) == 0 {
		return declinedOccurrenceReconciliationPlan{livePayload: payload}, nil
	}

	var pendingNormalized map[string]bool
	if len(opts.PendingDeclineRIDs) > 0 {
		pendingNormalized = make(map[string]bool, len(opts.PendingDeclineRIDs))
		for rawRID, active := range opts.PendingDeclineRIDs {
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
	localHideEXDATEs := map[string]bool{}
	trashOps := make([]trashedOccurrenceOp, 0, len(trashedRows))
	supOps := make([]suppressionOccurrenceOp, 0, len(supRows))

	for _, t := range trashedRows {
		rid := NormalizeRecurrenceID(t.RecurrenceID)
		if rid == "" {
			continue
		}
		occ, oerr := inspectRemoteOccurrence(ctx, payload.Raw, rid, accountAddress)
		if oerr != nil {
			return declinedOccurrenceReconciliationPlan{}, oerr
		}
		isPending := pendingNormalized[rid]
		switch {
		case !occ.Exists || occ.Cancelled:
			if t.CancelledAt == "" {
				trashOps = append(trashOps, trashedOccurrenceOp{
					kind:    trashedOccurrenceOpCancel,
					trashID: t.ID,
					rawICal: t.Ical,
				})
			}
		case !isPending && (occ.Participation == ParticipationAccepted || occ.Participation == ParticipationTentative):
			// Answered accepted or tentative on another device: resurrect live
			// by NOT hiding rid and deleting its partial Trash row.
			localHideEXDATEs[rid] = true
			trashOps = append(trashOps, trashedOccurrenceOp{
				kind:    trashedOccurrenceOpDelete,
				trashID: t.ID,
			})
		default:
			// Still declined (or organizer rescheduled resetting PARTSTAT to
			// needs_action, or pending local decline not yet landed remotely):
			// update Trash row in place preserving PARTSTAT=DECLINED and keep
			// hidden on the live series via local EXDATE.
			addHide(rid)
			localHideEXDATEs[rid] = true
			if isPending && opts.PreserveTrashOnPending {
				continue
			}
			snap, serr := prepareDeclinedOccurrenceSnapshot(ctx, payload.Raw, rid, accountAddress)
			if serr != nil {
				return declinedOccurrenceReconciliationPlan{}, serr
			}
			if t.Ical != snap.Payload.Raw || t.RecurrenceMetaJson != snap.MetaJSON || t.CancelledAt != "" {
				trashOps = append(trashOps, trashedOccurrenceOp{
					kind:     trashedOccurrenceOpUpdate,
					trashID:  t.ID,
					payload:  snap.Payload,
					metaJSON: snap.MetaJSON,
				})
			}
			if !overrideSeen[rid] && strings.TrimSpace(snap.OverrideICal) != "" {
				overrideSeen[rid] = true
				overrides = append(overrides, declinedOccurrenceOverride{
					RecurrenceID: rid,
					OverrideICal: snap.OverrideICal,
				})
			}
		}
	}

	for _, sup := range supRows {
		rid := NormalizeRecurrenceID(sup.RecurrenceID)
		if rid == "" {
			continue
		}
		occ, oerr := inspectRemoteOccurrence(ctx, payload.Raw, rid, accountAddress)
		if oerr != nil {
			return declinedOccurrenceReconciliationPlan{}, oerr
		}
		isPending := pendingNormalized[rid]
		switch {
		case !occ.Exists || occ.Cancelled:
			// Organizer deleted, excluded, or cancelled (STATUS:CANCELLED) this
			// occurrence remotely: delete the suppression marker so an old
			// decline never masks or reverses an organizer cancellation.
			supOps = append(supOps, suppressionOccurrenceOp{
				kind:         suppressionOccurrenceOpDelete,
				recurrenceID: sup.RecurrenceID,
			})
		case !isPending && (occ.Participation == ParticipationAccepted || occ.Participation == ParticipationTentative):
			// Accepted or marked tentative on another device: clear suppression
			// marker and allow occurrence to resurrect live.
			localHideEXDATEs[rid] = true
			supOps = append(supOps, suppressionOccurrenceOp{
				kind:         suppressionOccurrenceOpDelete,
				recurrenceID: sup.RecurrenceID,
			})
		default:
			// Still declined (or reset to needs_action by organizer reschedule):
			// keep hidden on live series and refresh stored override_ical so any
			// future outbound sync re-composes the latest organizer details.
			addHide(rid)
			localHideEXDATEs[rid] = true
			if isPending && opts.PreserveTrashOnPending {
				continue
			}
			snap, serr := prepareDeclinedOccurrenceSnapshot(ctx, payload.Raw, rid, accountAddress)
			if serr != nil {
				return declinedOccurrenceReconciliationPlan{}, serr
			}
			overrideICal := sup.OverrideIcal
			if snap.OverrideICal != "" {
				overrideICal = snap.OverrideICal
			}
			if overrideICal != sup.OverrideIcal || (davHref != "" && sup.DavHref != davHref) {
				supOps = append(supOps, suppressionOccurrenceOp{
					kind:         suppressionOccurrenceOpUpsert,
					recurrenceID: sup.RecurrenceID,
					overrideICal: overrideICal,
					davHref:      davHref,
					suppressedAt: sup.SuppressedAt,
				})
			}
			if !overrideSeen[rid] && strings.TrimSpace(overrideICal) != "" {
				overrideSeen[rid] = true
				overrides = append(overrides, declinedOccurrenceOverride{
					RecurrenceID: rid,
					OverrideICal: overrideICal,
				})
			}
		}
	}

	livePayload := payload
	for _, rid := range hideRIDs {
		hidden, herr := changeOccurrence(ctx, livePayload.Raw, rid, nil)
		if errors.Is(herr, ErrDeleteStandaloneEvent) {
			continue
		}
		if herr != nil {
			return declinedOccurrenceReconciliationPlan{}, herr
		}
		livePayload = hidden
	}
	return declinedOccurrenceReconciliationPlan{
		livePayload:      livePayload,
		overrides:        overrides,
		localHideEXDATEs: localHideEXDATEs,
		trashOps:         trashOps,
		supOps:           supOps,
	}, nil
}

// ReconcileRemoteDeclinedOccurrencesTx reconciles an incoming remote recurring
// series payload against any locally trashed declined occurrences and
// post-purge occurrence suppression markers for (workspaceID, calendarID, uid).
// It updates trashed/suppressed copies quietly when remote self-PARTSTAT stays
// declined (or resets to needs_action on organizer reschedule), resurrects
// occurrences live when remote self-PARTSTAT becomes accepted or tentative,
// marks trashed occurrences cancelled (and clears suppressions) when the
// organizer cancels/removes them, and returns the live series payload with
// local hide EXDATEs applied for all still-hidden declined occurrences.
func (s *Service) ReconcileRemoteDeclinedOccurrencesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, calendarID, accountAddress, davHref string,
	payload Payload,
	opts ReconcileDeclinedOccurrencesOptions,
) (Payload, error) {
	livePayload, _, err := s.ReconcileRemoteDeclinedOccurrencesForConflictTx(
		ctx, q, workspaceID, calendarID, accountAddress, davHref, payload, "", opts,
	)
	return livePayload, err
}

// ReconcileRemoteDeclinedOccurrencesForConflictTx performs the same recurring
// occurrence decline reconciliation as ReconcileRemoteDeclinedOccurrencesTx and
// additionally strips Outpost's local-only hide EXDATEs from localICal for all
// active declined and newly resurrected occurrences (preserving genuine
// organizer EXDATEs, user plain-delete EXDATEs, and organizer-cancelled
// occurrences) so a saved Sync Conflict never transmits a stale hide EXDATE on
// Keep mine if an occurrence is later resurrected or restored while open.
func (s *Service) ReconcileRemoteDeclinedOccurrencesForConflictTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, calendarID, accountAddress, davHref string,
	payload Payload,
	localICal string,
	opts ReconcileDeclinedOccurrencesOptions,
) (Payload, string, error) {
	plan, err := s.planDeclinedOccurrenceReconciliationTx(ctx, q, workspaceID, calendarID, accountAddress, davHref, payload, opts)
	if err != nil {
		return payload, localICal, err
	}
	for _, op := range plan.trashOps {
		switch op.kind {
		case trashedOccurrenceOpCancel:
			if err := q.MarkCalendarEventTrashCancelled(ctx, sqlcgen.MarkCalendarEventTrashCancelledParams{
				WorkspaceID:        workspaceID,
				ID:                 op.trashID,
				Ical:               markEventCancelled(op.rawICal),
				RecurrenceMetaJson: "",
				CancelledAt:        db.FormatTime(s.clock.Now()),
			}); err != nil {
				return payload, localICal, err
			}
			if err := s.RecordChangeTx(ctx, q, workspaceID, "calendar_trash", op.trashID, "", "", wsync.OpUpsert); err != nil {
				return payload, localICal, err
			}
		case trashedOccurrenceOpDelete:
			if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
				WorkspaceID: workspaceID,
				ID:          op.trashID,
			}); err != nil {
				return payload, localICal, err
			}
			if err := s.RecordChangeTx(ctx, q, workspaceID, "calendar_trash", op.trashID, "", "", wsync.OpDelete); err != nil {
				return payload, localICal, err
			}
		case trashedOccurrenceOpUpdate:
			if err := s.updateTrashedDeclineWithMetaTx(ctx, q, workspaceID, op.trashID, op.payload, op.metaJSON, ""); err != nil {
				return payload, localICal, err
			}
		}
	}
	for _, op := range plan.supOps {
		switch op.kind {
		case suppressionOccurrenceOpDelete:
			if err := q.DeleteCalendarDeclineSuppression(ctx, sqlcgen.DeleteCalendarDeclineSuppressionParams{
				WorkspaceID:  workspaceID,
				CalendarID:   calendarID,
				Uid:          payload.UID,
				RecurrenceID: op.recurrenceID,
			}); err != nil {
				return payload, localICal, err
			}
		case suppressionOccurrenceOpUpsert:
			if err := q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
				WorkspaceID:  workspaceID,
				CalendarID:   calendarID,
				Uid:          payload.UID,
				RecurrenceID: op.recurrenceID,
				OverrideIcal: op.overrideICal,
				DavHref:      op.davHref,
				SuppressedAt: op.suppressedAt,
			}); err != nil {
				return payload, localICal, err
			}
		}
	}
	cleanedLocalICal := localICal
	if localICal != "" && len(plan.localHideEXDATEs) > 0 {
		cleaned, serr := stripEXDATEs(ctx, localICal, plan.localHideEXDATEs)
		if serr != nil {
			return payload, localICal, serr
		}
		cleanedLocalICal = cleaned
	}
	return plan.livePayload, cleanedLocalICal, nil
}

// DeleteRemoteEventTx applies an inbound remote deletion for a synced Calendar
// member: deletes decline suppressions by davHref and UID, marks any un-claimed
// whole-event Trash row or trashed declined occurrences cancelled, and deletes
// the live event under OriginProviderMirror().
func (s *Service) DeleteRemoteEventTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	in DeleteRemoteEventInput,
) error {
	if in.CalendarID == "" {
		return nil
	}
	if in.DavHref != "" {
		if err := q.DeleteCalendarDeclineSuppressionsByHref(ctx, sqlcgen.DeleteCalendarDeclineSuppressionsByHrefParams{
			WorkspaceID: in.WorkspaceID,
			CalendarID:  in.CalendarID,
			DavHref:     in.DavHref,
		}); err != nil {
			return err
		}
	}
	if in.TrashEventID != "" {
		if err := s.markTrashedDeclineCancelledTx(ctx, q, in.WorkspaceID, in.CalendarID, in.TrashEventID); err != nil {
			return err
		}
	}
	if in.EventID == "" {
		return nil
	}
	event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
		WorkspaceID: in.WorkspaceID,
		ID:          in.EventID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if event.CalendarID != in.CalendarID {
		return nil
	}
	if event.Uid != "" {
		if err := s.markTrashedDeclinedOccurrencesCancelledTx(ctx, q, in.WorkspaceID, in.CalendarID, event.Uid); err != nil {
			return err
		}
		if err := q.DeleteCalendarDeclineSuppressionsByUID(ctx, sqlcgen.DeleteCalendarDeclineSuppressionsByUIDParams{
			WorkspaceID: in.WorkspaceID,
			CalendarID:  in.CalendarID,
			Uid:         event.Uid,
		}); err != nil {
			return err
		}
	}
	return s.DeleteEventTx(ctx, q, OriginProviderMirror(), event)
}

// ResolveUploadedEventTargetTx resolves whether an uploaded eventID currently
// points to a live event in calendarID or a declined event in
// calendar_event_trash for calendarID.
func (s *Service) ResolveUploadedEventTargetTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, calendarID, eventID string,
) (UploadedEventTarget, error) {
	if eventID == "" || calendarID == "" {
		return UploadedEventTarget{}, nil
	}
	if event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
		WorkspaceID: workspaceID,
		ID:          eventID,
	}); err == nil && event.CalendarID == calendarID {
		return UploadedEventTarget{EventID: event.ID}, nil
	} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return UploadedEventTarget{}, err
	}
	trashed, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
		WorkspaceID: workspaceID,
		ID:          eventID,
		CalendarID:  sql.NullString{String: calendarID, Valid: true},
	})
	if err == nil {
		return UploadedEventTarget{TrashEventID: trashed.ID}, nil
	}
	if errors.Is(err, sql.ErrNoRows) {
		return UploadedEventTarget{}, nil
	}
	return UploadedEventTarget{}, err
}

// DisconnectSyncedCalendarTx cleans up a synced Calendar on connection
// disconnect or collection unfollow. It always clears post-purge
// calendar_decline_suppressions for calendarID first. When keep is true, it
// detaches the Calendar as a local Calendar and records upsert changes for its
// events and the Calendar itself. When keep is false, it deletes local events
// under OriginProviderMirror(), purges calendar_event_trash rows and records
// calendar_trash delete changes BEFORE deleting the Calendar row (because
// calendar_event_trash.calendar_id is ON DELETE SET NULL), and records a
// calendar delete change.
func (s *Service) DisconnectSyncedCalendarTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, calendarID string,
	keep bool,
) error {
	// Always clear post-purge synced-decline suppression markers for this
	// Calendar on disconnect or unfollow, even when keep=true detaches the
	// Calendar as a local copy instead of deleting it.
	if err := q.DeleteCalendarDeclineSuppressionsByCalendar(ctx, sqlcgen.DeleteCalendarDeclineSuppressionsByCalendarParams{
		WorkspaceID: workspaceID,
		CalendarID:  calendarID,
	}); err != nil {
		return err
	}
	rows, err := q.ListSubscriptionEvents(ctx, sqlcgen.ListSubscriptionEventsParams{
		WorkspaceID: workspaceID,
		CalendarID:  calendarID,
	})
	if err != nil {
		return err
	}
	if keep {
		cal, err := q.DetachSubscriptionCalendar(ctx, sqlcgen.DetachSubscriptionCalendarParams{
			WorkspaceID: workspaceID,
			ID:          calendarID,
		})
		if err != nil {
			return err
		}
		for _, event := range rows {
			if err := s.RecordEventUpsertTx(ctx, q, event); err != nil {
				return err
			}
		}
		return s.RecordChangeTx(ctx, q, workspaceID, "calendar", cal.ID, "", CollectionETag(cal.ID, cal.Version), wsync.OpUpsert)
	}
	// Removing local copies must never remove the provider's events.
	for _, event := range rows {
		if err := s.DeleteEventTx(ctx, q, OriginProviderMirror(), event); err != nil {
			return err
		}
	}
	// Explicitly purge this Calendar's calendar_event_trash rows so "Remove synced
	// data" leaves zero orphaned Trash or calendar_trash_fts rows now that
	// calendar_event_trash.calendar_id is ON DELETE SET NULL.
	calIDNull := sql.NullString{String: calendarID, Valid: true}
	purgedTrashIDs, err := q.ListCalendarEventTrashIDsByCalendar(ctx, sqlcgen.ListCalendarEventTrashIDsByCalendarParams{
		WorkspaceID: workspaceID,
		CalendarID:  calIDNull,
	})
	if err != nil {
		return err
	}
	if len(purgedTrashIDs) > 0 {
		if _, err := q.DeleteCalendarEventTrashByCalendar(ctx, sqlcgen.DeleteCalendarEventTrashByCalendarParams{
			WorkspaceID: workspaceID,
			CalendarID:  calIDNull,
		}); err != nil {
			return err
		}
		for _, trashID := range purgedTrashIDs {
			if err := s.RecordChangeTx(ctx, q, workspaceID, "calendar_trash", trashID, "", "", wsync.OpDelete); err != nil {
				return err
			}
		}
	}
	if err := q.DeleteSubscriptionCalendar(ctx, sqlcgen.DeleteSubscriptionCalendarParams{
		WorkspaceID: workspaceID,
		ID:          calendarID,
	}); err != nil {
		return err
	}
	return s.RecordChangeTx(ctx, q, workspaceID, "calendar", calendarID, "", "", wsync.OpDelete)
}

// hideDeclinedOccurrencesOnLocalPayloadTx applies local hide EXDATEs to a
// local live series payload for every active trashed or suppressed declined
// occurrence without mutating Trash or suppression rows.
func (s *Service) hideDeclinedOccurrencesOnLocalPayloadTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, calendarID string,
	payload Payload,
) (Payload, error) {
	overrides, err := loadHiddenDeclinedOccurrenceOverridesTx(ctx, q, workspaceID, calendarID, payload.UID)
	if err != nil || len(overrides) == 0 {
		return payload, err
	}
	livePayload := payload
	for _, ov := range overrides {
		hidden, herr := changeOccurrence(ctx, livePayload.Raw, ov.RecurrenceID, nil)
		if errors.Is(herr, ErrOccurrenceNotFound) || errors.Is(herr, ErrDeleteStandaloneEvent) {
			continue
		}
		if herr != nil {
			return payload, herr
		}
		livePayload = hidden
	}
	return livePayload, nil
}

func (s *Service) updateTrashedDeclineTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, trashID string, payload Payload, cancelledAt string) error {
	return s.updateTrashedDeclineWithMetaTx(ctx, q, workspaceID, trashID, payload, "", cancelledAt)
}

func (s *Service) updateTrashedDeclineWithMetaTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, trashID string, payload Payload, metaJSON, cancelledAt string) error {
	if err := q.UpdateCalendarEventTrashPayload(ctx, sqlcgen.UpdateCalendarEventTrashPayloadParams{
		WorkspaceID:         workspaceID,
		ID:                  trashID,
		Ical:                payload.Raw,
		Summary:             payload.Summary,
		StartsAt:            payload.Start,
		UnresolvedStartZone: payload.StartZone,
		EndsAt:              payload.End,
		UnresolvedEndZone:   payload.EndZone,
		EditableStart:       boolToInt64(payload.EditableStart),
		Recurring:           boolToInt64(payload.Recurring),
		RecurrenceMetaJson:  metaJSON,
		CancelledAt:         cancelledAt,
	}); err != nil {
		return err
	}
	return s.RecordChangeTx(ctx, q, workspaceID, "calendar_trash", trashID, "", "", wsync.OpUpsert)
}

func (s *Service) markTrashedDeclinedOccurrencesCancelledTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, uid string) error {
	rows, err := q.ListTrashedDeclinedOccurrencesByCalendarUID(ctx, sqlcgen.ListTrashedDeclinedOccurrencesByCalendarUIDParams{
		WorkspaceID: workspaceID,
		CalendarID:  sql.NullString{String: calendarID, Valid: true},
		Uid:         uid,
	})
	if err != nil {
		return err
	}
	for _, row := range rows {
		if row.CancelledAt != "" {
			continue
		}
		if err := q.MarkCalendarEventTrashCancelled(ctx, sqlcgen.MarkCalendarEventTrashCancelledParams{
			WorkspaceID:        workspaceID,
			ID:                 row.ID,
			Ical:               markEventCancelled(row.Ical),
			RecurrenceMetaJson: "",
			CancelledAt:        db.FormatTime(s.clock.Now()),
		}); err != nil {
			return err
		}
		if err := s.RecordChangeTx(ctx, q, workspaceID, "calendar_trash", row.ID, "", "", wsync.OpUpsert); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) markTrashedDeclineCancelledTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, trashID string) error {
	trashed, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
		WorkspaceID: workspaceID,
		ID:          trashID,
		CalendarID:  sql.NullString{String: calendarID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if trashed.CancelledAt != "" {
		return nil
	}
	if err := q.MarkCalendarEventTrashCancelled(ctx, sqlcgen.MarkCalendarEventTrashCancelledParams{
		WorkspaceID:        workspaceID,
		ID:                 trashed.ID,
		Ical:               markEventCancelled(trashed.Ical),
		RecurrenceMetaJson: "",
		CancelledAt:        db.FormatTime(s.clock.Now()),
	}); err != nil {
		return err
	}
	return s.RecordChangeTx(ctx, q, workspaceID, "calendar_trash", trashed.ID, "", "", wsync.OpUpsert)
}

func (s *Service) findTrashedDeclineTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, calendarID, uid string,
	requireUIDMatch bool,
	candidateIDs ...string,
) (sqlcgen.CalendarEventTrash, bool, error) {
	if calendarID == "" {
		return sqlcgen.CalendarEventTrash{}, false, nil
	}
	calNull := sql.NullString{String: calendarID, Valid: true}
	seen := make(map[string]bool, len(candidateIDs))
	for _, candidateID := range candidateIDs {
		if candidateID == "" || seen[candidateID] {
			continue
		}
		seen[candidateID] = true
		row, err := q.GetTrashedDeclinedEventByID(ctx, sqlcgen.GetTrashedDeclinedEventByIDParams{
			WorkspaceID: workspaceID,
			ID:          candidateID,
			CalendarID:  calNull,
		})
		if err == nil && (!requireUIDMatch || row.Uid == uid) {
			return row, true, nil
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.CalendarEventTrash{}, false, err
		}
	}
	if uid == "" {
		return sqlcgen.CalendarEventTrash{}, false, nil
	}
	row, err := q.FindTrashedDeclinedEventByCalendarUID(ctx, sqlcgen.FindTrashedDeclinedEventByCalendarUIDParams{
		WorkspaceID: workspaceID,
		CalendarID:  calNull,
		Uid:         uid,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.CalendarEventTrash{}, false, nil
	}
	if err != nil {
		return sqlcgen.CalendarEventTrash{}, false, err
	}
	return row, true, nil
}
