package calendar

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// lookupMailCandidatesForTrashRestore inspects the non-expired Trash row in a
// fast read transaction (holding no SQLite write lock) and, when it is a local
// emailed invitation, queries MailInvitationLookup for matching iMIP REQUEST
// and CANCEL messages.
func (s *Service) lookupMailCandidatesForTrashRestore(
	ctx context.Context,
	p *authctx.Principal,
	trashID, destinationCalendarID, cutoff string,
) ([]MailInvitationCandidate, error) {
	if s.mailLookup == nil || p == nil {
		return nil, nil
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
		if !isLocalEmailedTrashInvite(ctx, q, p.WorkspaceID, trashed, destinationCalendarID) {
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
		return nil, err
	}
	return s.mailLookup.FindInvitationsForEvent(ctx, p.WorkspaceID, mailAccountID, organizerAddr, eventUID)
}

func isLocalEmailedTrashInvite(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	trashed sqlcgen.GetCalendarEventTrashRow,
	destinationCalendarID string,
) bool {
	if trashed.InvitationJson == "" || trashed.Uid == "" {
		return false
	}
	if trashed.TrashKind != TrashKindEvent && trashed.TrashKind != TrashKindOccurrence {
		return false
	}
	if trashed.CalendarSyncConnectionID.Valid {
		return false
	}
	if destinationCalendarID != "" {
		if cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{
			WorkspaceID: workspaceID,
			ID:          destinationCalendarID,
		}); err == nil && cal.SyncConnectionID.Valid {
			return false
		}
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

// reconcileTrashedInviteWithMailTx applies any newer trusted Mail REQUEST or
// CANCEL candidates onto a local emailed invitation Trash row while preserving
// PARTSTAT=DECLINED. It also honors an already-set cancelled_at or cancellation
// tombstone unless a strictly newer trusted METHOD:REQUEST supersedes it.
func (s *Service) reconcileTrashedInviteWithMailTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	trashed sqlcgen.GetCalendarEventTrashRow,
	destinationCalendarID string,
	wasDeclined bool,
	candidates []MailInvitationCandidate,
) (trashReconciliationOutcome, error) {
	outcome := trashReconciliationOutcome{
		trashed:            trashed,
		organizerCancelled: trashed.CancelledAt != "",
	}
	if !isLocalEmailedTrashInvite(ctx, q, workspaceID, trashed, destinationCalendarID) {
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

	// Filter candidates to trusted, matching organizer + account/attendee scope.
	filtered := make([]MailInvitationCandidate, 0, len(candidates))
	for _, c := range candidates {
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

	attendeeAddr := snap.AttendeeAddress
	occRID := utcInstant(strings.TrimSpace(trashed.RecurrenceID))

	for _, c := range filtered {
		inv := c.Invitation
		if outcome.trashed.TrashKind == TrashKindOccurrence && occRID != "" {
			// Single declined occurrence reconciliation.
			if inv.RecurrenceID != "" {
				if !invitationTargetsRecurrenceID(inv, occRID) {
					continue
				}
				comparableICal := trashedOccurrenceComparableICal(outcome.trashed)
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
					continue
				}
				// Newer single-occurrence METHOD:REQUEST: verify attendee is still invited and merge details while preserving PARTSTAT=DECLINED.
				if attendeeAddr != "" {
					if _, invited := inv.AttendeeForOccurrence(attendeeAddr, occRID); !invited {
						continue
					}
				}
				updatedPayload, updatedMetaJSON, err := applyOccurrenceRequestToTrashedSnapshot(
					trashRowFromGetRow(outcome.trashed),
					inv,
					attendeeAddr,
				)
				if err != nil {
					continue
				}
				if wasDeclined && attendeeAddr != "" {
					declined, derr := Respond(updatedPayload.Raw, attendeeAddr, ParticipationDeclined)
					if derr != nil {
						continue
					}
					updatedPayload = declined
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

			// Whole-series candidate against a single declined occurrence.
			comparableICal := trashedOccurrenceComparableICal(outcome.trashed)
			cmp := CompareInvitation(comparableICal, inv)
			if cmp != InvitationNewer && !(inv.Method == MethodCancel && outcome.reconciledUpdate && !outcome.organizerCancelled && cmp == InvitationSame) {
				continue
			}
			if inv.Method == MethodCancel {
				outcome.organizerCancelled = true
				invCopy := inv
				outcome.cancelInvitation = &invCopy
				outcome.cancelWholeSeries = true
				outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
				continue
			}
			if inv.Method == MethodRequest && inv.Stored != "" && inv.Event.Recurring {
				if isOccurrenceCancelledInICal(inv.Stored, occRID) {
					outcome.organizerCancelled = true
					invCopy := inv
					outcome.cancelInvitation = &invCopy
					outcome.cancelWholeSeries = false
					outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
					continue
				}
				if _, selErr := readSeriesSelection(ctx, inv.Stored, occRID); selErr == nil {
					if attendeeAddr != "" {
						if _, invited := inv.AttendeeForOccurrence(attendeeAddr, occRID); !invited {
							continue
						}
					}
					updatedSeriesICal := inv.Stored
					if wasDeclined && attendeeAddr != "" {
						declinedSeries, derr := respondOccurrence(ctx, inv.Stored, attendeeAddr, occRID, ParticipationDeclined)
						if derr != nil {
							continue
						}
						updatedSeriesICal = declinedSeries.Raw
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
				} else if errors.Is(selErr, ErrOccurrenceNotFound) {
					// The organizer's newer series schedule removed this occurrence
					// (for example via EXDATE or COUNT/UNTIL truncation).
					outcome.organizerCancelled = true
					invCopy := inv
					outcome.cancelInvitation = &invCopy
					outcome.cancelWholeSeries = false
					outcome.trashed.Ical = markCancelledICal(outcome.trashed.Ical, inv)
				}
			}
			continue
		}

		// Whole-event or whole-series Trash row reconciliation.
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
		if wasDeclined && attendeeAddr != "" {
			if declinedApplied, derr := Respond(applied.Raw, attendeeAddr, ParticipationDeclined); derr == nil {
				applied = declinedApplied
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
		if c.MessageIDHeader != "" {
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
			WorkspaceID: workspaceID,
			ID:          outcome.trashed.ID,
			Ical:        outcome.trashed.Ical,
			CancelledAt: nowStr,
		}); err != nil {
			return err
		}
		if err := s.RecordChangeTx(ctx, q, workspaceID, "calendar_trash", outcome.trashed.ID, "", "", wsync.OpUpsert); err != nil {
			return err
		}
	}
	if outcome.cancelWholeSeries && outcome.cancelInvitation != nil {
		if err := s.rememberCancellationTx(ctx, q, workspaceID, *outcome.cancelInvitation); err != nil {
			return err
		}
	}
	return nil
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

func trashedOccurrenceComparableICal(trashed sqlcgen.GetCalendarEventTrashRow) string {
	if trashed.RecurrenceMetaJson != "" {
		var meta partialTrashMeta
		if json.Unmarshal([]byte(trashed.RecurrenceMetaJson), &meta) == nil && meta.DetachedOverrideRaw != "" {
			return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Calendar//EN\r\n" +
				meta.ExtraTimezonesRaw + meta.DetachedOverrideRaw + "END:VCALENDAR\r\n"
		}
	}
	return trashed.Ical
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
