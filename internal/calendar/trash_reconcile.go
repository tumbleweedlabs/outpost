package calendar

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-ical"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// lookupMailCandidatesForTrashRestore inspects the non-expired Trash row in a
// fast read transaction (holding no SQLite write lock) and, when its source is
// a local emailed invitation, queries MailInvitationLookup for verified
// matching iMIP REQUEST and CANCEL messages.
func (s *Service) lookupMailCandidatesForTrashRestore(
	ctx context.Context,
	p *authctx.Principal,
	trashID, cutoff string,
) (MailInvitationLookupResult, error) {
	if s.mailLookup == nil || p == nil {
		return MailInvitationLookupResult{}, nil
	}
	var (
		eligible      bool
		mailAccountID string
		organizerAddr string
		eventUID      string
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		trashed, err := q.GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
			WorkspaceID: p.WorkspaceID,
			ID:          trashID,
			Cutoff:      cutoff,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if !isLocalEmailedTrashInvite(trashed) {
			return nil
		}
		var snap trashedInvitationSnapshot
		if err := json.Unmarshal([]byte(trashed.InvitationJson), &snap); err != nil {
			return nil
		}
		saved, err := SavedInvitation(trashed.Ical)
		if err != nil || saved.Organizer.Address == "" {
			return nil
		}
		eligible = true
		mailAccountID = snap.MailAccountID
		organizerAddr = saved.Organizer.Address
		eventUID = trashed.Uid
		return nil
	})
	if err != nil || !eligible {
		return MailInvitationLookupResult{}, err
	}
	return s.mailLookup.FindInvitationsForEvent(ctx, p.WorkspaceID, mailAccountID, organizerAddr, eventUID)
}

// isLocalEmailedTrashInvite reports whether the source Calendar Trash row is a
// local emailed invitation (regardless of whether the caller restores it to a
// local or synced destination Calendar).
func isLocalEmailedTrashInvite(trashed sqlcgen.GetCalendarEventTrashRow) bool {
	if trashed.InvitationJson == "" || trashed.Uid == "" {
		return false
	}
	if trashed.TrashKind != TrashKindEvent && trashed.TrashKind != TrashKindOccurrence {
		return false
	}
	if trashed.CalendarSyncConnectionID.Valid {
		return false
	}
	return true
}

type trashReconciliationOutcome struct {
	trashed            sqlcgen.GetCalendarEventTrashRow
	reconciledUpdate   bool
	organizerCancelled bool
	cancelInvitation   *Invitation
	cancelWholeSeries  bool
}

// reconcileTrashedInviteWithMailTx applies any newer verified trusted Mail
// REQUEST or CANCEL candidates onto a local emailed invitation Trash row while
// preserving the Trash row's existing self-PARTSTAT (for example DECLINED,
// ACCEPTED, or TENTATIVE). It also honors an already-set cancelled_at,
// STATUS:CANCELLED iCalendar, or cancellation tombstone unless a strictly newer
// verified METHOD:REQUEST supersedes it.
func (s *Service) reconcileTrashedInviteWithMailTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	trashed sqlcgen.GetCalendarEventTrashRow,
	wasDeclined bool,
	candidates []MailInvitationCandidate,
) (trashReconciliationOutcome, error) {
	occRID := utcInstant(strings.TrimSpace(trashed.RecurrenceID))
	outcome := trashReconciliationOutcome{
		trashed:            trashed,
		organizerCancelled: trashed.CancelledAt != "" || isTrashedICalCancelled(trashed),
	}
	if !isLocalEmailedTrashInvite(trashed) {
		return outcome, nil
	}
	var snap trashedInvitationSnapshot
	if err := json.Unmarshal([]byte(trashed.InvitationJson), &snap); err != nil {
		return outcome, nil
	}
	saved, err := SavedInvitation(trashed.Ical)
	if err != nil || saved.Organizer.Address == "" {
		return outcome, nil
	}

	// Check existing whole-series cancellation tombstone when not already marked cancelled.
	if !outcome.organizerCancelled && trashed.TrashKind == TrashKindEvent {
		if tombCancelled, terr := cancelledInvitationTx(ctx, q, workspaceID, saved); terr != nil {
			return outcome, terr
		} else if tombCancelled {
			outcome.organizerCancelled = true
		}
	}

	// Capture existing self-PARTSTAT so merging a newer REQUEST preserves it
	// (e.g. DECLINED, ACCEPTED, or TENTATIVE) and never forces DECLINED onto a
	// never-declined Trash row.
	attendeeAddr := snap.AttendeeAddress
	preservedPartstat := existingTrashedSelfPartstat(trashed, attendeeAddr, wasDeclined)

	// Filter candidates to sender-verified, matching organizer + account/attendee scope.
	filtered := make([]MailInvitationCandidate, 0, len(candidates))
	for _, c := range candidates {
		if !c.SenderVerified {
			continue
		}
		inv := c.Invitation
		if inv.UID != trashed.Uid {
			continue
		}
		if inv.Method != MethodRequest && inv.Method != MethodCancel {
			continue
		}
		if !sameInvitationAddress(c.From, inv.Organizer.Address) {
			continue
		}
		if !sameInvitationAddress(inv.Organizer.Address, saved.Organizer.Address) {
			continue
		}
		if snap.MailAccountID != "" && c.AccountID != "" && c.AccountID != snap.MailAccountID {
			continue
		}
		if snap.AttendeeAddress != "" && c.AccountEmail != "" && !sameInvitationAddress(c.AccountEmail, snap.AttendeeAddress) {
			continue
		}
		filtered = append(filtered, c)
	}
	if len(filtered) == 0 {
		return outcome, nil
	}

	// Sort ascending by (Sequence, Stamp, isCancel) so older updates apply
	// before newer ones and a CANCEL at the same (Sequence, Stamp) wins over
	// a REQUEST at that exact same version.
	slices.SortStableFunc(filtered, func(a, b MailInvitationCandidate) int {
		if a.Invitation.Sequence != b.Invitation.Sequence {
			if a.Invitation.Sequence < b.Invitation.Sequence {
				return -1
			}
			return 1
		}
		if !a.Invitation.Stamp.Equal(b.Invitation.Stamp) {
			if a.Invitation.Stamp.Before(b.Invitation.Stamp) {
				return -1
			}
			return 1
		}
		aCancel := a.Invitation.Method == MethodCancel
		bCancel := b.Invitation.Method == MethodCancel
		if aCancel != bCancel {
			if !aCancel {
				return -1
			}
			return 1
		}
		return 0
	})

	for _, c := range filtered {
		inv := c.Invitation
		if outcome.trashed.TrashKind == TrashKindOccurrence && occRID != "" {
			// Single occurrence partial Trash reconciliation.
			comparableICal := trashedOccurrenceComparableICal(outcome.trashed)
			if inv.RecurrenceID != "" {
				if !invitationTargetsRecurrenceID(inv, occRID) {
					continue
				}
				cmp := CompareInvitation(comparableICal, inv)
				if cmp != InvitationNewer && !(inv.Method == MethodCancel && outcome.reconciledUpdate && !outcome.organizerCancelled && cmp == InvitationSame) {
					continue
				}
				if inv.Method == MethodCancel {
					outcome.organizerCancelled = true
					invCopy := inv
					outcome.cancelInvitation = &invCopy
					outcome.cancelWholeSeries = false
					outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
					outcome.trashed.RecurrenceMetaJson = markCancelledRecurrenceMeta(outcome.trashed.RecurrenceMetaJson, inv)
					continue
				}
				// Newer single-occurrence METHOD:REQUEST: verify attendee is still invited and preserve existing self-PARTSTAT.
				if attendeeAddr != "" {
					if _, invited := inv.AttendeeForOccurrence(attendeeAddr, occRID); !invited {
						continue
					}
				}
				updatedPayload, updatedMetaJSON, err := applyOccurrenceRequestToTrashedSnapshotWithStatus(
					trashRowFromGetRow(outcome.trashed),
					inv,
					attendeeAddr,
					preservedPartstat,
				)
				if err != nil {
					continue
				}
				outcome.trashed.Ical = updatedPayload.Raw
				outcome.trashed.Summary = updatedPayload.Summary
				outcome.trashed.StartsAt = updatedPayload.Start
				outcome.trashed.UnresolvedStartZone = updatedPayload.StartZone
				outcome.trashed.EndsAt = updatedPayload.End
				outcome.trashed.UnresolvedEndZone = updatedPayload.EndZone
				outcome.trashed.EditableStart = boolToInt64(updatedPayload.EditableStart)
				outcome.trashed.Recurring = boolToInt64(updatedPayload.Recurring)
				outcome.trashed.RecurrenceMetaJson = updatedMetaJSON
				outcome.trashed.CancelledAt = ""
				outcome.organizerCancelled = false
				outcome.cancelInvitation = nil
				outcome.reconciledUpdate = true
				continue
			}

			// Whole-series candidate against a single partial occurrence.
			cmp := compareAgainstStandaloneOrMaster(comparableICal, occRID, inv)
			if cmp != InvitationNewer && !(inv.Method == MethodCancel && outcome.reconciledUpdate && !outcome.organizerCancelled && cmp == InvitationSame) {
				continue
			}
			if inv.Method == MethodCancel {
				outcome.organizerCancelled = true
				invCopy := inv
				outcome.cancelInvitation = &invCopy
				outcome.cancelWholeSeries = true
				outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
				outcome.trashed.RecurrenceMetaJson = markCancelledRecurrenceMeta(outcome.trashed.RecurrenceMetaJson, inv)
				continue
			}
			if inv.Method == MethodRequest && inv.Stored != "" && inv.Event.Recurring {
				if isOccurrenceCancelledInICal(inv.Stored, occRID) {
					outcome.organizerCancelled = true
					invCopy := inv
					outcome.cancelInvitation = &invCopy
					outcome.cancelWholeSeries = false
					outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
					outcome.trashed.RecurrenceMetaJson = markCancelledRecurrenceMeta(outcome.trashed.RecurrenceMetaJson, inv)
					continue
				}
				if _, selErr := readSeriesSelection(ctx, inv.Stored, occRID); selErr == nil {
					if attendeeAddr != "" {
						if _, invited := inv.AttendeeForOccurrence(attendeeAddr, occRID); !invited {
							continue
						}
					}
					updatedSeriesICal := inv.Stored
					if attendeeAddr != "" && isAnsweredPartstat(preservedPartstat) {
						answeredSeries, derr := respondOccurrence(ctx, inv.Stored, attendeeAddr, occRID, preservedPartstat)
						if derr != nil {
							continue
						}
						updatedSeriesICal = answeredSeries.Raw
					}
					if occSnap, serr := prepareOccurrenceTrashSnapshot(ctx, updatedSeriesICal, occRID); serr == nil {
						var meta partialTrashMeta
						if outcome.trashed.RecurrenceMetaJson != "" {
							_ = json.Unmarshal([]byte(outcome.trashed.RecurrenceMetaJson), &meta)
						}
						meta.DetachedOverrideRaw = occSnap.Meta.DetachedOverrideRaw
						if occSnap.Meta.ExtraTimezonesRaw != "" {
							meta.ExtraTimezonesRaw = occSnap.Meta.ExtraTimezonesRaw
						}
						if occSnap.Meta.RecurrenceIDLine != "" {
							meta.RecurrenceIDLine = occSnap.Meta.RecurrenceIDLine
						}
						if metaBytes, merr := json.Marshal(meta); merr == nil {
							outcome.trashed.Ical = occSnap.Payload.Raw
							outcome.trashed.Summary = occSnap.Payload.Summary
							outcome.trashed.StartsAt = occSnap.Payload.Start
							outcome.trashed.UnresolvedStartZone = occSnap.Payload.StartZone
							outcome.trashed.EndsAt = occSnap.Payload.End
							outcome.trashed.UnresolvedEndZone = occSnap.Payload.EndZone
							outcome.trashed.EditableStart = boolToInt64(occSnap.Payload.EditableStart)
							outcome.trashed.Recurring = boolToInt64(occSnap.Payload.Recurring)
							outcome.trashed.RecurrenceMetaJson = string(metaBytes)
							outcome.trashed.CancelledAt = ""
							outcome.organizerCancelled = false
							outcome.cancelInvitation = nil
							outcome.reconciledUpdate = true
						}
					}
				} else if errors.Is(selErr, ErrOccurrenceNotFound) && wholeSeriesRequestExplicitlyRemovedOccurrence(ctx, inv.Stored, occRID) {
					// Only treat the occurrence as canceled when the newer series
					// explicitly EXDATEd it or shortened UNTIL/COUNT before it —
					// NOT when a rescheduled DTSTART merely shifted occurrence IDs.
					outcome.organizerCancelled = true
					invCopy := inv
					outcome.cancelInvitation = &invCopy
					outcome.cancelWholeSeries = false
					outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
					outcome.trashed.RecurrenceMetaJson = markCancelledRecurrenceMeta(outcome.trashed.RecurrenceMetaJson, inv)
				}
			}
			continue
		}

		// Whole-event, whole-series, or standalone single-occurrence (trash_kind='event') reconciliation.
		standaloneRID, isStandaloneOcc := standaloneEventRecurrenceID(outcome.trashed.Ical)
		if isStandaloneOcc {
			if inv.RecurrenceID != "" && !invitationTargetsRecurrenceID(inv, standaloneRID) {
				continue
			}
			cmp := compareAgainstStandaloneOrMaster(outcome.trashed.Ical, standaloneRID, inv)
			if cmp != InvitationNewer && !(inv.Method == MethodCancel && outcome.reconciledUpdate && !outcome.organizerCancelled && cmp == InvitationSame) {
				continue
			}
			if inv.Method == MethodCancel {
				outcome.organizerCancelled = true
				invCopy := inv
				outcome.cancelInvitation = &invCopy
				outcome.cancelWholeSeries = inv.RecurrenceID == ""
				outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
				continue
			}
			// Newer trusted METHOD:REQUEST against standalone single-occurrence invite.
			if inv.RecurrenceID != "" {
				if attendeeAddr != "" {
					if _, invited := inv.AttendeeForOccurrence(attendeeAddr, standaloneRID); !invited {
						continue
					}
				}
				if inv.Stored == "" {
					continue
				}
				applied, aerr := Inspect(inv.Stored)
				if aerr != nil {
					continue
				}
				if attendeeAddr != "" && isAnsweredPartstat(preservedPartstat) {
					answered, derr := Respond(applied.Raw, attendeeAddr, preservedPartstat)
					if derr != nil {
						continue
					}
					applied = answered
				}
				outcome.trashed.Ical = applied.Raw
				outcome.trashed.Summary = applied.Summary
				outcome.trashed.StartsAt = applied.Start
				outcome.trashed.UnresolvedStartZone = applied.StartZone
				outcome.trashed.EndsAt = applied.End
				outcome.trashed.UnresolvedEndZone = applied.EndZone
				outcome.trashed.EditableStart = boolToInt64(applied.EditableStart)
				outcome.trashed.Recurring = boolToInt64(applied.Recurring)
				outcome.trashed.CancelledAt = ""
				outcome.organizerCancelled = false
				outcome.cancelInvitation = nil
				outcome.reconciledUpdate = true
				if c.MessageIDHeader != "" {
					outcome.trashed.InvitationJson = mergeTrashedInvitationThread(outcome.trashed.InvitationJson, c.MessageIDHeader, c.References)
				}
				continue
			}
			// Whole-series newer METHOD:REQUEST against standalone single-occurrence invite.
			if attendeeAddr != "" {
				if _, invited := inv.AttendeeForOccurrence(attendeeAddr, standaloneRID); !invited {
					continue
				}
			}
			if inv.Stored != "" && isOccurrenceCancelledInICal(inv.Stored, standaloneRID) {
				outcome.organizerCancelled = true
				invCopy := inv
				outcome.cancelInvitation = &invCopy
				outcome.cancelWholeSeries = false
				outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
				continue
			}
			applied, deleted, aerr := ApplyInvitation(outcome.trashed.Ical, inv)
			if aerr != nil || deleted {
				continue
			}
			if attendeeAddr != "" && isAnsweredPartstat(preservedPartstat) {
				answered, derr := Respond(applied.Raw, attendeeAddr, preservedPartstat)
				if derr != nil {
					continue
				}
				applied = answered
			}
			outcome.trashed.Ical = applied.Raw
			outcome.trashed.Summary = applied.Summary
			outcome.trashed.StartsAt = applied.Start
			outcome.trashed.UnresolvedStartZone = applied.StartZone
			outcome.trashed.EndsAt = applied.End
			outcome.trashed.UnresolvedEndZone = applied.EndZone
			outcome.trashed.EditableStart = boolToInt64(applied.EditableStart)
			outcome.trashed.Recurring = boolToInt64(applied.Recurring)
			outcome.trashed.CancelledAt = ""
			outcome.organizerCancelled = false
			outcome.cancelInvitation = nil
			outcome.reconciledUpdate = true
			if c.MessageIDHeader != "" {
				outcome.trashed.InvitationJson = mergeTrashedInvitationThread(outcome.trashed.InvitationJson, c.MessageIDHeader, c.References)
			}
			continue
		}

		// Standard whole-event or whole-recurring-series Trash row.
		if inv.RecurrenceID != "" && outcome.trashed.Recurring == 0 {
			continue
		}
		cmp := CompareInvitation(outcome.trashed.Ical, inv)
		if cmp != InvitationNewer && !(inv.Method == MethodCancel && outcome.reconciledUpdate && !outcome.organizerCancelled && cmp == InvitationSame) {
			continue
		}
		if inv.Method == MethodCancel {
			if inv.RecurrenceID != "" && outcome.trashed.Recurring != 0 {
				// Single-occurrence cancellation on a whole recurring series cancels
				// only that occurrence via a STATUS:CANCELLED exception.
				applied, deleted, aerr := ApplyInvitation(outcome.trashed.Ical, inv)
				if aerr != nil || deleted {
					continue
				}
				outcome.trashed.Ical = applied.Raw
				outcome.trashed.Summary = applied.Summary
				outcome.trashed.StartsAt = applied.Start
				outcome.trashed.UnresolvedStartZone = applied.StartZone
				outcome.trashed.EndsAt = applied.End
				outcome.trashed.UnresolvedEndZone = applied.EndZone
				outcome.trashed.EditableStart = boolToInt64(applied.EditableStart)
				outcome.trashed.Recurring = boolToInt64(applied.Recurring)
				outcome.reconciledUpdate = true
				continue
			}
			outcome.organizerCancelled = true
			invCopy := inv
			outcome.cancelInvitation = &invCopy
			outcome.cancelWholeSeries = true
			outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
			continue
		}

		// Newer trusted METHOD:REQUEST.
		if attendeeAddr != "" {
			if _, invited := inv.AttendeeForOccurrence(attendeeAddr, inv.RecurrenceID); !invited {
				continue
			}
		}
		applied, deleted, aerr := ApplyInvitation(outcome.trashed.Ical, inv)
		if aerr != nil || deleted {
			continue
		}
		if attendeeAddr != "" && isAnsweredPartstat(preservedPartstat) {
			if answered, derr := Respond(applied.Raw, attendeeAddr, preservedPartstat); derr == nil {
				applied = answered
			} else {
				continue
			}
		}
		outcome.trashed.Ical = applied.Raw
		outcome.trashed.Summary = applied.Summary
		outcome.trashed.StartsAt = applied.Start
		outcome.trashed.UnresolvedStartZone = applied.StartZone
		outcome.trashed.EndsAt = applied.End
		outcome.trashed.UnresolvedEndZone = applied.EndZone
		outcome.trashed.EditableStart = boolToInt64(applied.EditableStart)
		outcome.trashed.Recurring = boolToInt64(applied.Recurring)
		outcome.trashed.CancelledAt = ""
		outcome.organizerCancelled = false
		outcome.cancelInvitation = nil
		outcome.reconciledUpdate = true
		// Never overwrite a whole series's reply thread when applying a single-occurrence REQUEST.
		if c.MessageIDHeader != "" && inv.RecurrenceID == "" {
			outcome.trashed.InvitationJson = mergeTrashedInvitationThread(outcome.trashed.InvitationJson, c.MessageIDHeader, c.References)
		}
	}

	return outcome, nil
}

func (s *Service) persistTrashedCancellationTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	outcome trashReconciliationOutcome,
) error {
	if outcome.trashed.CancelledAt == "" {
		nowStr := db.FormatTime(s.clock.Now())
		if err := q.MarkCalendarEventTrashCancelled(ctx, sqlcgen.MarkCalendarEventTrashCancelledParams{
			WorkspaceID:        workspaceID,
			ID:                 outcome.trashed.ID,
			Ical:               outcome.trashed.Ical,
			RecurrenceMetaJson: outcome.trashed.RecurrenceMetaJson,
			CancelledAt:        nowStr,
		}); err != nil {
			return err
		}
		if err := s.RecordChangeTx(ctx, q, workspaceID, "calendar_trash", outcome.trashed.ID, "", "", wsync.OpUpsert); err != nil {
			return err
		}
	}
	if outcome.cancelWholeSeries && outcome.cancelInvitation != nil {
		// Never write a series-wide cancellation tombstone on a partial
		// occurrence restore while a live parent series still exists.
		if outcome.trashed.TrashKind == TrashKindOccurrence && outcome.trashed.Uid != "" {
			liveRows, err := q.ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{
				WorkspaceID: workspaceID,
				Uid:         outcome.trashed.Uid,
			})
			if err != nil {
				return err
			}
			if len(liveRows) > 0 {
				return nil
			}
		}
		if err := s.rememberCancellationTx(ctx, q, workspaceID, *outcome.cancelInvitation); err != nil {
			return err
		}
	}
	return nil
}

func isAnsweredPartstat(status string) bool {
	return status == ParticipationAccepted || status == ParticipationTentative || status == ParticipationDeclined
}

func existingTrashedSelfPartstat(trashed sqlcgen.GetCalendarEventTrashRow, attendeeAddr string, wasDeclined bool) string {
	if attendeeAddr != "" {
		if status := Participation(trashed.Ical, attendeeAddr); isAnsweredPartstat(status) {
			return status
		}
		if trashed.TrashKind == TrashKindOccurrence {
			if status := Participation(trashedOccurrenceComparableICal(trashed), attendeeAddr); isAnsweredPartstat(status) {
				return status
			}
		}
	}
	if wasDeclined {
		return ParticipationDeclined
	}
	return ""
}

func isTrashedICalCancelled(trashed sqlcgen.GetCalendarEventTrashRow) bool {
	checkRaw := func(raw string) bool {
		cal, err := decodeCalendar(raw)
		if err != nil {
			return false
		}
		events := cal.Events()
		if len(events) == 0 {
			return false
		}
		if hasMasterEvent(cal) {
			if master := savedComponent(cal, ""); master != nil {
				return cancelled(ical.Event{Component: master})
			}
			return false
		}
		return len(events) == 1 && cancelled(events[0])
	}
	if checkRaw(trashed.Ical) {
		return true
	}
	if trashed.TrashKind == TrashKindOccurrence && trashed.RecurrenceMetaJson != "" {
		var meta partialTrashMeta
		if json.Unmarshal([]byte(trashed.RecurrenceMetaJson), &meta) == nil && meta.DetachedOverrideRaw != "" {
			wrapped := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Calendar//EN\r\n" +
				meta.ExtraTimezonesRaw + meta.DetachedOverrideRaw + "END:VCALENDAR\r\n"
			if checkRaw(wrapped) {
				return true
			}
		}
	}
	return false
}

func markCancelledRecurrenceMeta(metaJSON string, inv Invitation) string {
	if metaJSON == "" {
		return ""
	}
	var meta partialTrashMeta
	if err := json.Unmarshal([]byte(metaJSON), &meta); err != nil || meta.DetachedOverrideRaw == "" {
		return ""
	}
	wrapped := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Calendar//EN\r\n" +
		meta.ExtraTimezonesRaw + meta.DetachedOverrideRaw + "END:VCALENDAR\r\n"
	updated := markCancelledICal(wrapped, inv)
	comps := calendarComponents(updated, ical.CompEvent)
	if len(comps) == 0 {
		return ""
	}
	meta.DetachedOverrideRaw = comps[0].raw
	encoded, err := json.Marshal(meta)
	if err != nil {
		return ""
	}
	return string(encoded)
}

func compareAgainstStandaloneOrMaster(stored, fallbackRID string, inv Invitation) InvitationOrder {
	cal, err := decodeCalendar(stored)
	if err != nil {
		return InvitationNewer
	}
	comp := savedComponent(cal, inv.RecurrenceID)
	if comp == nil && fallbackRID != "" {
		comp = savedComponent(cal, fallbackRID)
	}
	if comp == nil {
		events := cal.Events()
		if len(events) > 0 {
			comp = events[0].Component
		}
	}
	if comp == nil {
		return InvitationNewer
	}
	sequence, stamp := componentVersion(comp)
	switch {
	case inv.Sequence > sequence:
		return InvitationNewer
	case inv.Sequence < sequence:
		return InvitationOlder
	case inv.Stamp.After(stamp):
		return InvitationNewer
	case inv.Stamp.Before(stamp):
		return InvitationOlder
	}
	return InvitationSame
}

// wholeSeriesRequestExplicitlyRemovedOccurrence reports whether a newer
// whole-series METHOD:REQUEST explicitly removed occRID from the series — via
// an EXDATE matching occRID or by shortening RRULE UNTIL/COUNT before occRID
// while keeping the recurrence grid intact (not when DTSTART shifted the
// series's occurrence identities).
func wholeSeriesRequestExplicitlyRemovedOccurrence(ctx context.Context, seriesRaw, occRID string) bool {
	if seriesRaw == "" || occRID == "" {
		return false
	}
	cal, _, _, err := decode(seriesRaw)
	if err != nil {
		return false
	}
	masterComp := savedComponent(cal, "")
	if masterComp == nil {
		return false
	}
	masterEv := ical.Event{Component: masterComp}
	through, err := recurrenceKeyTime(occRID)
	if err != nil {
		return false
	}
	sel := &seriesSelection{raw: seriesRaw, cal: cal}
	sel.clocks = newOccurrenceClocks(cal, maxTime(maxCalendarWall(cal), through).AddDate(0, 0, 2))
	startProp := masterEv.Props.Get(ical.PropDateTimeStart)
	if startProp == nil {
		return false
	}
	sel.clock = sel.clocks.forProperty(startProp)

	// 1. Explicit EXDATE matching occRID.
	for _, prop := range masterEv.Props.Values(ical.PropExceptionDates) {
		for _, value := range strings.Split(prop.Value, ",") {
			trimmed := strings.TrimSpace(value)
			if trimmed == "" {
				continue
			}
			if at, perr := sel.parseDateListValue(prop, trimmed); perr == nil && at.key() == occRID {
				return true
			}
		}
	}

	// 2. Shortened UNTIL/COUNT: strip UNTIL and COUNT from RRULEs (keeping
	// DTSTART/FREQ/INTERVAL/BY* unchanged). If occRID matches the untruncated
	// rule (and was missing from the truncated rule), the series was truncated
	// before occRID rather than rescheduled to a different DTSTART grid.
	rrules := masterEv.Props.Values(ical.PropRecurrenceRule)
	if len(rrules) == 0 {
		return false
	}
	strippedLines := make([]string, 0, len(rrules))
	hadBound := false
	for _, prop := range rrules {
		parts := strings.Split(prop.Value, ";")
		kept := make([]string, 0, len(parts))
		for _, part := range parts {
			upper := strings.ToUpper(strings.TrimSpace(part))
			if strings.HasPrefix(upper, "UNTIL=") || strings.HasPrefix(upper, "COUNT=") {
				hadBound = true
				continue
			}
			if part != "" {
				kept = append(kept, part)
			}
		}
		if len(kept) > 0 {
			updated := prop
			updated.Value = strings.Join(kept, ";")
			strippedLines = append(strippedLines, propertyLine(updated))
		}
	}
	if !hadBound || len(strippedLines) == 0 {
		return false
	}
	unboundedRaw := applyContentEdits(masterEv, seriesRaw, map[string]contentEdit{
		ical.PropRecurrenceRule: {lines: strippedLines},
	})
	_, err = readSeriesSelection(ctx, unboundedRaw, occRID)
	return err == nil
}

func invitationTargetsRecurrenceID(inv Invitation, recurrenceID string) bool {
	if recurrenceID == "" {
		return false
	}
	if inv.RecurrenceID == recurrenceID {
		return true
	}
	if inv.cal != nil {
		return hasExactRecurrenceID(inv.cal, recurrenceID)
	}
	return false
}

// trashedOccurrenceComparableICal returns whichever of trashed.Ical and
// meta.DetachedOverrideRaw carries the newer (SEQUENCE, DTSTAMP) version so a
// stale older override can never allow an older REQUEST to revive a newer
// canceled occurrence.
func trashedOccurrenceComparableICal(trashed sqlcgen.GetCalendarEventTrashRow) string {
	best := trashed.Ical
	if trashed.RecurrenceMetaJson == "" {
		return best
	}
	var meta partialTrashMeta
	if json.Unmarshal([]byte(trashed.RecurrenceMetaJson), &meta) != nil || meta.DetachedOverrideRaw == "" {
		return best
	}
	overrideRaw := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Calendar//EN\r\n" +
		meta.ExtraTimezonesRaw + meta.DetachedOverrideRaw + "END:VCALENDAR\r\n"
	bestSeq, bestStamp := icalFirstEventVersion(best)
	ovSeq, ovStamp := icalFirstEventVersion(overrideRaw)
	if ovSeq > bestSeq || (ovSeq == bestSeq && ovStamp.After(bestStamp)) {
		return overrideRaw
	}
	return best
}

func icalFirstEventVersion(raw string) (int, time.Time) {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return 0, time.Time{}
	}
	events := cal.Events()
	if len(events) == 0 {
		return 0, time.Time{}
	}
	return componentVersion(events[0].Component)
}

func trashRowFromGetRow(row sqlcgen.GetCalendarEventTrashRow) sqlcgen.CalendarEventTrash {
	return sqlcgen.CalendarEventTrash{
		ID:                  row.ID,
		WorkspaceID:         row.WorkspaceID,
		CalendarID:          row.CalendarID,
		OriginalCalendarID:  row.OriginalCalendarID,
		CalendarName:        row.ResolvedCalendarName,
		CalendarColor:       row.ResolvedCalendarColor,
		CalendarTrashID:     row.CalendarTrashID,
		TrashKind:           row.TrashKind,
		TrashReason:         row.TrashReason,
		ParentEventID:       row.ParentEventID,
		RecurrenceID:        row.RecurrenceID,
		RecurrenceMetaJson:  row.RecurrenceMetaJson,
		Uid:                 row.Uid,
		DavName:             row.DavName,
		Ical:                row.Ical,
		Summary:             row.Summary,
		StartsAt:            row.StartsAt,
		UnresolvedStartZone: row.UnresolvedStartZone,
		EndsAt:              row.EndsAt,
		UnresolvedEndZone:   row.UnresolvedEndZone,
		EditableStart:       row.EditableStart,
		Recurring:           row.Recurring,
		EmailLinkJson:       row.EmailLinkJson,
		InvitationJson:      row.InvitationJson,
		DeletedAt:           row.DeletedAt,
		CancelledAt:         row.CancelledAt,
	}
}

func mergeTrashedInvitationThread(invitationJSON, messageIDHeader string, references []string) string {
	if invitationJSON == "" || messageIDHeader == "" {
		return invitationJSON
	}
	var snap trashedInvitationSnapshot
	if err := json.Unmarshal([]byte(invitationJSON), &snap); err != nil {
		return invitationJSON
	}
	var existingRefs []string
	if snap.ReferencesJSON != "" {
		_ = json.Unmarshal([]byte(snap.ReferencesJSON), &existingRefs)
	}
	seen := make(map[string]bool, len(existingRefs)+len(references)+2)
	merged := make([]string, 0, len(existingRefs)+len(references)+2)
	appendUnique := func(v string) {
		trimmed := strings.TrimSpace(v)
		if trimmed == "" || seen[trimmed] {
			return
		}
		seen[trimmed] = true
		merged = append(merged, trimmed)
	}
	for _, r := range existingRefs {
		appendUnique(r)
	}
	appendUnique(snap.MessageIDHeader)
	for _, r := range references {
		appendUnique(r)
	}
	if encodedRefs, err := json.Marshal(merged); err == nil {
		snap.ReferencesJSON = string(encodedRefs)
	}
	snap.MessageIDHeader = messageIDHeader
	if encoded, err := json.Marshal(snap); err == nil {
		return string(encoded)
	}
	return invitationJSON
}
