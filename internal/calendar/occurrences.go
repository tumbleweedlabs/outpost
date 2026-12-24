package calendar

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	occurrenceSourceMinBatch    = 32
	occurrenceSourceFetchBatch  = 256
	occurrenceSourceMaxBatch    = 512
	maxOccurrenceSourcesPerPage = 2048
)

// OccurrencePage is a cursor-paginated page of expanded Calendar occurrences.
type OccurrencePage struct {
	pagination.Page[EventSummary]
	Incomplete bool
}

// ListOccurrences expands Calendar occurrences overlapping [start, end) in
// timezone, populating occurrence-scoped participation for invited events.
func (s *Service) ListOccurrences(ctx context.Context, workspaceID, start, end, timezone, after string, limit int) (OccurrencePage, error) {
	window, err := NewOccurrenceWindow(start, end, timezone)
	if err != nil {
		return OccurrencePage{}, httpx.NewProblem(422, "invalid_calendar_range", err.Error())
	}
	cursor, err := ReadCursor(after, id.PrefixEvent)
	if err != nil {
		return OccurrencePage{}, err
	}
	page := OccurrencePage{Page: pagination.Page[EventSummary]{Items: make([]EventSummary, 0, limit)}}
	position := cursor
	// The indexed projection may be UTC, a floating wall time, or a legacy
	// end. The exact overlap test uses canonical data and the viewer zone
	// below.
	latestStart := window.End.AddDate(0, 0, 2).Format(time.DateOnly)
	earliestEnd := window.Start.AddDate(0, 0, -2).Format(time.DateOnly)

	var (
		accountByCalendar  map[string]string
		localWritable      map[string]bool
		calendarMetaLoaded bool
		attendeeMetaLoaded bool
		received           map[string]string
		workspaceSelf      map[string]bool
	)

	afterID := cursor.ID
	resumeSeries := cursor.ID != "" && cursor.Timestamp != "end"
	sourcesProcessed := 0
	batchSize := min(max(limit*2, occurrenceSourceMinBatch), occurrenceSourceMaxBatch)

	for {
		remainingSources := maxOccurrenceSourcesPerPage - sourcesProcessed
		if remainingSources <= 0 {
			probe, err := s.store.Queries().ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
				WorkspaceID:  workspaceID,
				AfterID:      afterID,
				ResumeSeries: resumeSeries,
				LatestStart:  latestStart,
				EarliestEnd:  earliestEnd,
				PageSize:     1,
			})
			if err != nil {
				return OccurrencePage{}, MapError(err)
			}
			if len(probe) > 0 {
				page.HasMore = true
			}
			break
		}
		pageSize := min(batchSize, remainingSources)
		var rows []sqlcgen.CalendarEvent
		// Hold a short ReadTx only for SQL reads; close it before running Go
		// iCalendar parsing and recurrence expansion so reader connections and
		// WAL snapshots are never held across CPU work.
		err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			rows, err = q.ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
				WorkspaceID:  workspaceID,
				AfterID:      afterID,
				ResumeSeries: resumeSeries,
				LatestStart:  latestStart,
				EarliestEnd:  earliestEnd,
				PageSize:     int64(pageSize),
			})
			if err != nil || len(rows) == 0 {
				return err
			}
			if !calendarMetaLoaded {
				calMeta, err := q.ListWorkspaceCalendarOccurrenceMeta(ctx, workspaceID)
				if err != nil {
					return err
				}
				accountByCalendar = make(map[string]string, len(calMeta))
				localWritable = make(map[string]bool, len(calMeta))
				for _, cal := range calMeta {
					if cal.AccountAddress != "" && accountByCalendar[cal.ID] == "" {
						accountByCalendar[cal.ID] = cal.AccountAddress
					}
					localWritable[cal.ID] = !cal.ReadOnly && !cal.SyncConnectionID.Valid
				}
				calendarMetaLoaded = true
			}
			if !attendeeMetaLoaded {
				for _, row := range rows {
					if !containsFoldASCII(row.Ical, "ATTENDEE") {
						continue
					}
					invRows, err := q.ListWorkspaceCalendarEventInvitations(ctx, workspaceID)
					if err != nil {
						return err
					}
					if len(invRows) > 0 {
						received = make(map[string]string, len(invRows))
						for _, inv := range invRows {
							received[inv.EventID] = inv.AttendeeAddress
						}
					}
					workspaceSelf, err = s.workspaceSelfAddressesTx(ctx, q, workspaceID)
					if err != nil {
						return err
					}
					attendeeMetaLoaded = true
					break
				}
			}
			return nil
		})
		if err != nil {
			return OccurrencePage{}, MapError(err)
		}
		if len(rows) == 0 {
			break
		}

		done := false
		for _, row := range rows {
			sourcesProcessed++
			afterID = row.ID
			resumeSeries = false

			expansion, expErr := ExpandOccurrences(ctx, row.Ical, window)
			if expErr != nil && ctx.Err() != nil {
				return OccurrencePage{}, MapError(ctx.Err())
			}
			rowIncomplete := expErr != nil || expansion.Incomplete

			var (
				participationFor func(string) string
				hasGuestsFor     func(string) bool
			)
			if len(page.Items) < limit && len(expansion.Occurrences) > 0 && containsFoldASCII(row.Ical, "ATTENDEE") {
				address := accountByCalendar[row.CalendarID]
				invitedAddr, isReceived := received[row.ID]
				if isReceived && address == "" {
					address = invitedAddr
				}
				participationFor = newParticipationLookup(row.Ical, address)
				eventSelf := workspaceSelf
				if isReceived {
					eventSelf = mergeSelfAddresses(workspaceSelf, invitedAddr)
				}
				hasGuestsFor = newOccurrenceHasGuestsLookup(row.Ical, eventSelf, SelfMatchOptions{
					ReceivedInvitation:     isReceived,
					AllowOrganizerFallback: localWritable[row.CalendarID] && !isReceived && len(eventSelf) == 0,
				})
			}

			emittedFromRow := false
			for _, occurrence := range expansion.Occurrences {
				if row.ID == cursor.ID && occurrence.RecurrenceID <= cursor.Timestamp {
					continue
				}
				if len(page.Items) == limit {
					page.HasMore = true
					done = true
					break
				}
				if !emittedFromRow {
					emittedFromRow = true
					page.Incomplete = page.Incomplete || rowIncomplete
				}
				item := OccurrenceSummary(row, occurrence)
				if participationFor != nil {
					item.Participation = participationFor(occurrence.RecurrenceID)
				}
				if hasGuestsFor != nil {
					item.HasGuests = hasGuestsFor(occurrence.RecurrenceID)
				}
				page.Items = append(page.Items, item)
				position = pagination.Cursor{ID: row.ID, Timestamp: occurrence.RecurrenceID}
			}
			if done {
				break
			}
			page.Incomplete = page.Incomplete || rowIncomplete
			position = pagination.Cursor{ID: row.ID, Timestamp: "end"}
		}
		if done || len(rows) < pageSize {
			break
		}
		// Step up subsequent batches when sparse recurring series require
		// scanning further into the Workspace.
		batchSize = max(batchSize, occurrenceSourceFetchBatch)
	}
	page, err = occurrencePageCursor(page, position)
	return page, MapError(err)
}

// GetOccurrence finds one specific occurrence of eventID on date matching
// recurrenceID.
func (s *Service) GetOccurrence(ctx context.Context, workspaceID, eventID, dateStr, recurrenceID string) (EventSummary, error) {
	var (
		row       sqlcgen.CalendarEvent
		address   string
		eventSelf map[string]bool
		selfOpts  SelfMatchOptions
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		row, err = q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
			WorkspaceID: workspaceID,
			ID:          eventID,
		})
		if err != nil {
			return err
		}
		address, err = AccountAddressTx(ctx, q, row.WorkspaceID, row.CalendarID)
		if err != nil {
			return err
		}
		if containsFoldASCII(row.Ical, "ATTENDEE") {
			eventSelf, selfOpts, err = s.eventSelfContextTx(ctx, q, row.WorkspaceID, row.CalendarID, row.ID)
			if err != nil {
				return err
			}
		}
		if address == "" {
			invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{
				WorkspaceID: row.WorkspaceID,
				EventID:     row.ID,
			})
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if err == nil {
				address = invited.AttendeeAddress
			}
		}
		return nil
	})
	if err != nil {
		return EventSummary{}, MapError(err)
	}
	date, err := time.Parse(time.DateOnly, dateStr)
	if err != nil || date.Year() < 1 {
		return EventSummary{}, httpx.NewProblem(422, "invalid_calendar_range", "Supply the date of the occurrence as YYYY-MM-DD.")
	}
	occurrence, found, err := FindOccurrence(ctx, row.Ical, date, recurrenceID)
	if err != nil {
		return EventSummary{}, MapError(err)
	}
	if !found {
		return EventSummary{}, httpx.NewProblem(404, "not_found", "Calendar occurrence not found.")
	}
	item := OccurrenceSummary(row, occurrence)
	if address != "" {
		item.Participation = ParticipationForOccurrence(row.Ical, address, occurrence.RecurrenceID)
	}
	if containsFoldASCII(row.Ical, "ATTENDEE") {
		item.HasGuests = HasGuestsForOccurrenceWithSelf(row.Ical, occurrence.RecurrenceID, eventSelf, selfOpts)
	}
	return item, nil
}

// OccurrenceSummary projects one expanded Occurrence and its source row into
// an EventSummary.
func OccurrenceSummary(row sqlcgen.CalendarEvent, occurrence Occurrence) EventSummary {
	item := EventSummary{
		ID:            row.ID,
		CalendarID:    row.CalendarID,
		Summary:       occurrence.Summary,
		Start:         occurrence.Start,
		StartZone:     occurrence.StartZone,
		End:           occurrence.End,
		EndZone:       occurrence.EndZone,
		Recurring:     row.Recurring,
		EditableStart: row.EditableStart,
		ETag:          CollectionETag(row.ID, row.Version),
		RecurrenceID:  occurrence.RecurrenceID,
	}
	if occurrence.RecurrenceID != "" {
		details := occurrence.Details
		item.OccurrenceDetails = &details
	}
	return item
}

func occurrencePageCursor(page OccurrencePage, position pagination.Cursor) (OccurrencePage, error) {
	if page.HasMore {
		encoded, err := pagination.EncodeCursor(position)
		if err != nil {
			return page, err
		}
		page.NextCursor = &encoded
	}
	return page, nil
}
