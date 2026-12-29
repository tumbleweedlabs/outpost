package calendar

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-ical"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// TrashRetentionDays is the number of days a trashed Calendar or event is kept
// before the daily maintenance job permanently removes it.
const TrashRetentionDays = 30

// TrashRetentionWindow is the duration corresponding to TrashRetentionDays.
const TrashRetentionWindow = TrashRetentionDays * 24 * time.Hour

const calendarTrashPreviewEventLimit = 200

// TrashEventItem is one trashed Calendar event returned by ListTrash or
// previewed inside a trashed local Calendar bundle.
type TrashEventItem struct {
	ID              string
	CalendarID      string
	CalendarName    string
	CalendarColor   string
	CalendarTrashID string
	TrashKind       string
	TrashReason     string
	ParentEventID   string
	RecurrenceID    string
	Summary         string
	StartsAt        string
	EndsAt          string
	AllDay          bool
	Recurring       bool
	Location        string
	Description     string
	DeletedAt       string
	CancelledAt     string
}

// TrashListResult is a cursor-paginated page of individually trashed Calendar
// events.
type TrashListResult struct {
	pagination.Page[TrashEventItem]
	RetentionDays int
}

// TrashCalendarSummary is one trashed local Calendar bundle returned by
// ListTrashCalendars.
type TrashCalendarSummary struct {
	ID         string
	Name       string
	Slug       string
	Color      string
	Hidden     bool
	DAVExposed bool
	EventCount int64
	DeletedAt  string
}

// TrashCalendarDetail is the full read-only preview of one trashed local
// Calendar bundle, including its previewed events.
type TrashCalendarDetail struct {
	TrashCalendarSummary
	Events []TrashEventItem
}

// TrashCalendarListResult is a cursor-paginated page of trashed local Calendar
// bundles.
type TrashCalendarListResult struct {
	pagination.Page[TrashCalendarSummary]
	RetentionDays int
}

// RestoredCalendarBundle reports the restored Calendar row along with how many
// bundled events were restored with it.
type RestoredCalendarBundle struct {
	Calendar       sqlcgen.Calendar
	RestoredEvents int
}

// TrashRestoreResult wraps the restored Calendar EventDetail with structured
// restore metadata for clients (whether it entered Trash via decline, whether
// the restored event or occurrence is in the past according to the server
// Clock, whether an organizer cancellation superseded it, whether a newer
// trusted Mail update was merged, and the restored occurrence's recurrence_id
// when partial).
type TrashRestoreResult struct {
	EventDetail
	WasDeclined              bool
	IsPast                   bool
	OrganizerCancelled       bool
	ReconciledUpdate         bool
	ReconciliationIncomplete bool
	RecurrenceID             string
	OccurrenceDetails        *Details
}

type trashedEmailLinkSnapshot struct {
	MessageID       string `json:"message_id"`
	MailAccountID   string `json:"mail_account_id"`
	MessageIDHeader string `json:"message_id_header"`
	Subject         string `json:"subject"`
	Sender          string `json:"sender"`
	SentAt          string `json:"sent_at"`
	CreatedAt       string `json:"created_at"`
	UpdatedAt       string `json:"updated_at"`
}

type trashedInvitationSnapshot struct {
	MailAccountID   string `json:"mail_account_id"`
	AttendeeAddress string `json:"attendee_address"`
	MessageIDHeader string `json:"message_id_header"`
	ReferencesJSON  string `json:"references_json"`
}

func (s *Service) trashCutoff() string {
	return db.FormatTime(s.clock.Now().UTC().Add(-TrashRetentionWindow))
}

func boolToInt64(v bool) int64 {
	if v {
		return 1
	}
	return 0
}

func (s *Service) insertEventTrashRowTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	row sqlcgen.CalendarEvent,
	calendarID sql.NullString,
	originalCalendarID string,
	calendarName string,
	calendarColor string,
	calendarTrashID sql.NullString,
	deletedAt string,
) error {
	return s.insertEventTrashRowWithReasonTx(ctx, q, row, calendarID, originalCalendarID, calendarName, calendarColor, calendarTrashID, TrashReasonDelete, deletedAt)
}

func (s *Service) insertEventTrashRowWithReasonTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	row sqlcgen.CalendarEvent,
	calendarID sql.NullString,
	originalCalendarID string,
	calendarName string,
	calendarColor string,
	calendarTrashID sql.NullString,
	trashReason string,
	deletedAt string,
) error {
	if trashReason == "" {
		trashReason = TrashReasonDelete
	}
	var emailLinkJSON string
	if link, err := q.GetCalendarEventEmailLink(ctx, sqlcgen.GetCalendarEventEmailLinkParams{
		WorkspaceID: row.WorkspaceID,
		EventID:     row.ID,
	}); err == nil {
		raw, err := json.Marshal(trashedEmailLinkSnapshot{
			MessageID:       link.MessageID,
			MailAccountID:   link.MailAccountID,
			MessageIDHeader: link.MessageIDHeader,
			Subject:         link.Subject,
			Sender:          link.Sender,
			SentAt:          link.SentAt,
			CreatedAt:       link.CreatedAt,
			UpdatedAt:       link.UpdatedAt,
		})
		if err != nil {
			return err
		}
		emailLinkJSON = string(raw)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	var invitationJSON string
	if inv, err := q.GetCalendarEventInvitationRaw(ctx, sqlcgen.GetCalendarEventInvitationRawParams{
		WorkspaceID: row.WorkspaceID,
		EventID:     row.ID,
	}); err == nil {
		raw, err := json.Marshal(trashedInvitationSnapshot{
			MailAccountID:   inv.MailAccountID,
			AttendeeAddress: inv.AttendeeAddress,
			MessageIDHeader: inv.MessageIDHeader,
			ReferencesJSON:  inv.ReferencesJson,
		})
		if err != nil {
			return err
		}
		invitationJSON = string(raw)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	if calendarColor == "" {
		calendarColor = Palette[0]
	}

	_, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
		ID:                  row.ID,
		WorkspaceID:         row.WorkspaceID,
		CalendarID:          calendarID,
		OriginalCalendarID:  originalCalendarID,
		CalendarName:        calendarName,
		CalendarColor:       calendarColor,
		CalendarTrashID:     calendarTrashID,
		TrashKind:           TrashKindEvent,
		TrashReason:         trashReason,
		ParentEventID:       "",
		RecurrenceID:        "",
		RecurrenceMetaJson:  "",
		Uid:                 row.Uid,
		DavName:             row.DavName,
		Ical:                row.Ical,
		Summary:             row.Summary,
		StartsAt:            row.StartsAt,
		UnresolvedStartZone: row.UnresolvedStartZone,
		EndsAt:              row.EndsAt,
		UnresolvedEndZone:   row.UnresolvedEndZone,
		EditableStart:       boolToInt64(row.EditableStart),
		Recurring:           boolToInt64(row.Recurring),
		EmailLinkJson:       emailLinkJSON,
		InvitationJson:      invitationJSON,
		DeletedAt:           deletedAt,
		CancelledAt:         "",
	})
	return err
}

// insertPartialTrashTx writes a recurring partial delete ("occurrence" or
// "following") snapshot into calendar_event_trash with a freshly allocated
// evt_... Trash ID so multiple partial deletes from one series coexist cleanly.
func (s *Service) insertPartialTrashTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	parent sqlcgen.CalendarEvent,
	snap partialTrashSnapshot,
) (string, error) {
	return s.insertPartialTrashWithReasonTx(ctx, q, parent, snap, TrashReasonDelete)
}

func (s *Service) insertPartialTrashWithReasonTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	parent sqlcgen.CalendarEvent,
	snap partialTrashSnapshot,
	trashReason string,
) (string, error) {
	if trashReason == "" {
		trashReason = TrashReasonDelete
	}
	trashID, err := id.New(id.PrefixEvent)
	if err != nil {
		return "", err
	}
	calName := ""
	calColor := Palette[0]
	if cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{
		WorkspaceID: parent.WorkspaceID,
		ID:          parent.CalendarID,
	}); err == nil {
		calName = cal.Name
		if cal.Color != "" {
			calColor = cal.Color
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	metaRaw, err := json.Marshal(snap.Meta)
	if err != nil {
		return "", err
	}
	var emailLinkJSON string
	if link, err := q.GetCalendarEventEmailLink(ctx, sqlcgen.GetCalendarEventEmailLinkParams{
		WorkspaceID: parent.WorkspaceID,
		EventID:     parent.ID,
	}); err == nil {
		raw, err := json.Marshal(trashedEmailLinkSnapshot{
			MessageID:       link.MessageID,
			MailAccountID:   link.MailAccountID,
			MessageIDHeader: link.MessageIDHeader,
			Subject:         link.Subject,
			Sender:          link.Sender,
			SentAt:          link.SentAt,
			CreatedAt:       link.CreatedAt,
			UpdatedAt:       link.UpdatedAt,
		})
		if err != nil {
			return "", err
		}
		emailLinkJSON = string(raw)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	var invitationJSON string
	if snap.Kind == TrashKindOccurrence {
		if inv, err := q.GetCalendarEventInvitationRaw(ctx, sqlcgen.GetCalendarEventInvitationRawParams{
			WorkspaceID: parent.WorkspaceID,
			EventID:     parent.ID,
		}); err == nil {
			raw, err := json.Marshal(trashedInvitationSnapshot{
				MailAccountID:   inv.MailAccountID,
				AttendeeAddress: inv.AttendeeAddress,
				MessageIDHeader: inv.MessageIDHeader,
				ReferencesJSON:  inv.ReferencesJson,
			})
			if err != nil {
				return "", err
			}
			invitationJSON = string(raw)
		} else if !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
	}
	if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
		ID:                  trashID,
		WorkspaceID:         parent.WorkspaceID,
		CalendarID:          sql.NullString{String: parent.CalendarID, Valid: parent.CalendarID != ""},
		OriginalCalendarID:  parent.CalendarID,
		CalendarName:        calName,
		CalendarColor:       calColor,
		CalendarTrashID:     sql.NullString{},
		TrashKind:           snap.Kind,
		TrashReason:         trashReason,
		ParentEventID:       parent.ID,
		RecurrenceID:        snap.RecurrenceID,
		RecurrenceMetaJson:  string(metaRaw),
		Uid:                 snap.Payload.UID,
		DavName:             sql.NullString{},
		Ical:                snap.Payload.Raw,
		Summary:             snap.Payload.Summary,
		StartsAt:            snap.Payload.Start,
		UnresolvedStartZone: snap.Payload.StartZone,
		EndsAt:              snap.Payload.End,
		UnresolvedEndZone:   snap.Payload.EndZone,
		EditableStart:       boolToInt64(snap.Payload.EditableStart),
		Recurring:           boolToInt64(snap.Payload.Recurring),
		EmailLinkJson:       emailLinkJSON,
		InvitationJson:      invitationJSON,
		DeletedAt:           db.FormatTime(s.clock.Now()),
		CancelledAt:         "",
	}); err != nil {
		return "", err
	}
	if err := s.RecordChangeTx(ctx, q, parent.WorkspaceID, "calendar_trash", trashID, "", "", wsync.OpUpsert); err != nil {
		return "", err
	}
	return trashID, nil
}

// snapshotEventTrashTx copies a Calendar event (plus its optional private email
// link and local invitation record) into calendar_event_trash inside the delete
// transaction before the live row is removed.
func (s *Service) snapshotEventTrashTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) error {
	return s.snapshotEventTrashWithReasonTx(ctx, q, row, TrashReasonDelete)
}

func (s *Service) snapshotEventTrashWithReasonTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent, trashReason string) error {
	calName := ""
	calColor := Palette[0]
	if cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{
		WorkspaceID: row.WorkspaceID,
		ID:          row.CalendarID,
	}); err == nil {
		calName = cal.Name
		if cal.Color != "" {
			calColor = cal.Color
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return s.insertEventTrashRowWithReasonTx(
		ctx,
		q,
		row,
		sql.NullString{String: row.CalendarID, Valid: row.CalendarID != ""},
		row.CalendarID,
		calName,
		calColor,
		sql.NullString{},
		trashReason,
		db.FormatTime(s.clock.Now()),
	)
}

func projectTrashEventItem(
	id, calID, calName, calColor, calTrashID, trashKind, trashReason, parentEventID, recurrenceID, summary, startsAt, endsAt, ical, deletedAt, cancelledAt string,
	recurring int64,
) TrashEventItem {
	if trashKind == "" {
		trashKind = TrashKindEvent
	}
	if trashReason == "" {
		trashReason = TrashReasonDelete
	}
	item := TrashEventItem{
		ID:              id,
		CalendarID:      calID,
		CalendarName:    calName,
		CalendarColor:   calColor,
		CalendarTrashID: calTrashID,
		TrashKind:       trashKind,
		TrashReason:     trashReason,
		ParentEventID:   parentEventID,
		RecurrenceID:    recurrenceID,
		Summary:         summary,
		StartsAt:        startsAt,
		EndsAt:          endsAt,
		AllDay:          len(startsAt) == 10,
		Recurring:       recurring != 0,
		DeletedAt:       deletedAt,
		CancelledAt:     cancelledAt,
	}
	if payload, inspectErr := Inspect(ical); inspectErr == nil {
		item.Location = payload.Location
		item.Description = payload.Description
	}
	return item
}

// ListTrash returns a keyset-paginated page of non-expired individually trashed
// Calendar events ordered newest-deleted first. Events trashed as part of a
// local Calendar bundle are returned under ListTrashCalendars instead.
func (s *Service) ListTrash(ctx context.Context, workspaceID, cursorStr string, limit int) (TrashListResult, error) {
	result := TrashListResult{
		Page:          pagination.Page[TrashEventItem]{Items: []TrashEventItem{}},
		RetentionDays: TrashRetentionDays,
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	cursor, err := ReadCursor(cursorStr, id.PrefixEvent)
	if err != nil {
		return result, err
	}
	cutoff := s.trashCutoff()
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListCalendarEventTrash(ctx, sqlcgen.ListCalendarEventTrashParams{
			WorkspaceID:    workspaceID,
			Cutoff:         cutoff,
			AfterDeletedAt: cursor.Timestamp,
			AfterID:        cursor.ID,
			PageLimit:      int64(limit + 1),
		})
		if err != nil {
			return err
		}
		page, err := pagination.BuildPage(rows, limit, func(row sqlcgen.ListCalendarEventTrashRow) pagination.Cursor {
			return pagination.Cursor{ID: row.ID, Timestamp: row.DeletedAt}
		})
		if err != nil {
			return err
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor
		for _, row := range page.Items {
			result.Items = append(result.Items, projectTrashEventItem(
				row.ID,
				row.CalendarID.String,
				row.ResolvedCalendarName,
				row.ResolvedCalendarColor,
				row.CalendarTrashID.String,
				row.TrashKind,
				row.TrashReason,
				row.ParentEventID,
				row.RecurrenceID,
				row.Summary,
				row.StartsAt,
				row.EndsAt,
				row.Ical,
				row.DeletedAt,
				row.CancelledAt,
				row.Recurring,
			))
		}
		return nil
	})
	return result, MapError(err)
}

// RestoreTrashEvent moves a non-expired trashed Calendar event back into its
// original Calendar (or a fallback writable local Calendar when the original
// Calendar was deleted).
func (s *Service) RestoreTrashEvent(ctx context.Context, p *authctx.Principal, trashID string) (TrashRestoreResult, error) {
	return s.RestoreTrashEventToCalendar(ctx, p, trashID, "")
}

// RestoreTrashEventToCalendar moves a non-expired trashed Calendar event into
// destinationCalendarID when supplied, or back into its original Calendar (or a
// safe fallback writable local Calendar when the original Calendar was deleted),
// reconciling local emailed invites against newer trusted Mail updates,
// restoring private email link and local invitation metadata, and pushing it
// back to the upstream provider if the destination Calendar is synced.
func (s *Service) RestoreTrashEventToCalendar(ctx context.Context, p *authctx.Principal, trashID, destinationCalendarID string) (TrashRestoreResult, error) {
	var out TrashRestoreResult
	cutoff := s.trashCutoff()
	lookupRes, err := s.lookupMailCandidatesForTrashRestore(ctx, p, trashID, cutoff)
	if err != nil {
		if ctx.Err() != nil {
			return out, MapError(err)
		}
		s.logger.WarnContext(ctx, "calendar: mail lookup during Trash restore reconciliation failed", "trash_id", trashID, "error", err)
		lookupRes.Incomplete = true
	}
	err = s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		trashed, err := q.GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
			WorkspaceID: workspace,
			ID:          trashID,
			Cutoff:      cutoff,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed event not found.")
		}
		if err != nil {
			return err
		}

		wsLoc := workspaceCalendarTimezoneTx(ctx, q, workspace)
		wasDeclined := isTrashedRowDeclined(trashed)
		reconciled, err := s.reconcileTrashedInviteWithMailTx(ctx, q, workspace, trashed, wasDeclined, lookupRes.Candidates)
		if err != nil {
			return err
		}
		if reconciled.organizerCancelled {
			if err := s.persistTrashedCancellationTx(ctx, q, workspace, reconciled); err != nil {
				return err
			}
			var cerr error
			out, cerr = s.buildCancelledTrashRestoreResult(ctx, reconciled.trashed, wasDeclined, lookupRes.Incomplete, wsLoc)
			return cerr
		}

		restored, err := s.restoreTrashEventRowTx(ctx, q, workspace, reconciled.trashed, destinationCalendarID)
		if err != nil {
			return err
		}
		detailRecurrenceID := ""
		if reconciled.trashed.TrashKind == TrashKindOccurrence && reconciled.trashed.RecurrenceID != "" {
			if restored.Recurring || hasMatchingStandaloneRecurrenceID(restored.Ical, reconciled.trashed.RecurrenceID) {
				detailRecurrenceID = utcInstant(reconciled.trashed.RecurrenceID)
			}
		} else if standaloneRID, ok := standaloneEventRecurrenceID(restored.Ical); ok {
			detailRecurrenceID = standaloneRID
		}
		out.Row = restored
		out.WasDeclined = wasDeclined
		out.ReconciledUpdate = reconciled.reconciledUpdate
		out.ReconciliationIncomplete = lookupRes.Incomplete
		out.RecurrenceID = detailRecurrenceID
		out.IsPast, err = isRestoredEventPast(ctx, restored.Ical, detailRecurrenceID, false, s.clock.Now(), wsLoc)
		if err != nil {
			return err
		}
		if detailRecurrenceID != "" && restored.Recurring {
			if occ, ok, _ := findOccurrenceDetailsForRecurrenceID(ctx, restored.Ical, detailRecurrenceID); ok {
				out.OccurrenceDetails = &occ
			}
		}
		outboxState, err := s.outbox.EventOutboxStateTx(ctx, q, workspace, restored.CalendarID, restored.ID)
		if err != nil {
			return err
		}
		out.SyncState, out.SyncDetail = outboxState.SyncState, outboxState.SyncDetail
		out.Participation, err = EventParticipationForOccurrenceTx(ctx, q, restored, detailRecurrenceID)
		if err != nil {
			return err
		}
		if err := s.HydrateEventGuestsTx(ctx, q, restored, detailRecurrenceID, &out.EventDetail); err != nil {
			return err
		}
		out.CanCounter, out.CounterBlockedReason, err = eventCounterAvailabilityTx(ctx, q, restored, detailRecurrenceID)
		if err != nil {
			return err
		}
		out.LinkedEmail, err = resolveEventEmailLinkTx(ctx, q, workspace, restored.ID)
		return err
	})
	return out, MapError(err)
}

func workspaceCalendarTimezoneTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) *time.Location {
	row, err := q.GetPreferences(ctx, workspaceID)
	if err != nil {
		return time.UTC
	}
	var prefs struct {
		CalendarTimezone string `json:"calendar_timezone"`
	}
	if err := json.Unmarshal([]byte(row.Document), &prefs); err != nil {
		return time.UTC
	}
	tz := strings.TrimSpace(prefs.CalendarTimezone)
	if tz == "" || tz == "Local" {
		return time.UTC
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return time.UTC
	}
	return loc
}

func isTrashedRowDeclined(trashed sqlcgen.GetCalendarEventTrashRow) bool {
	if trashed.TrashReason == TrashReasonDecline {
		return true
	}
	if trashed.InvitationJson != "" {
		var snap trashedInvitationSnapshot
		if json.Unmarshal([]byte(trashed.InvitationJson), &snap) == nil && snap.AttendeeAddress != "" {
			if Participation(trashed.Ical, snap.AttendeeAddress) == ParticipationDeclined {
				return true
			}
		}
	}
	return false
}

func hasMatchingStandaloneRecurrenceID(raw, recurrenceID string) bool {
	want := utcInstant(strings.TrimSpace(recurrenceID))
	if want == "" {
		return false
	}
	got, ok := standaloneEventRecurrenceID(raw)
	return ok && got == want
}

func standaloneEventRecurrenceID(raw string) (string, bool) {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return "", false
	}
	events := cal.Events()
	if len(events) != 1 {
		return "", false
	}
	rid := events[0].Props.Get(ical.PropRecurrenceID)
	if rid == nil {
		return "", false
	}
	clocks := newOccurrenceClocks(cal, maxCalendarWall(cal).AddDate(0, 0, 2))
	key, ok := recurrencePropKey(rid, &clocks)
	return key, ok
}

func findOccurrenceDetailsForRecurrenceID(ctx context.Context, raw, recurrenceID string) (Details, bool, error) {
	sel, err := readSeriesSelection(ctx, raw, recurrenceID)
	if err != nil {
		return Details{}, false, err
	}
	source := sel.master
	if sel.effective != nil {
		source = *sel.effective
	}
	occ := projectOccurrence(source.event, sel.start, sel.end, sel.pivot.key())
	return occ.Details, true, nil
}

func (s *Service) buildCancelledTrashRestoreResult(
	ctx context.Context,
	trashed sqlcgen.GetCalendarEventTrashRow,
	wasDeclined, reconciliationIncomplete bool,
	wsLoc *time.Location,
) (TrashRestoreResult, error) {
	calID := trashed.CalendarID.String
	if calID == "" {
		calID = trashed.OriginalCalendarID
	}
	rid := ""
	if trashed.TrashKind == TrashKindOccurrence && trashed.RecurrenceID != "" {
		rid = utcInstant(trashed.RecurrenceID)
	} else if standaloneRID, ok := standaloneEventRecurrenceID(trashed.Ical); ok {
		rid = standaloneRID
	}
	isPast, err := isRestoredEventPast(ctx, trashed.Ical, "", true, s.clock.Now(), wsLoc)
	if err != nil {
		return TrashRestoreResult{}, err
	}
	participation := ""
	if trashed.InvitationJson != "" {
		var snap trashedInvitationSnapshot
		if json.Unmarshal([]byte(trashed.InvitationJson), &snap) == nil && snap.AttendeeAddress != "" {
			participation = Participation(trashed.Ical, snap.AttendeeAddress)
		}
	}
	if participation == "" && wasDeclined {
		participation = ParticipationDeclined
	}
	return TrashRestoreResult{
		EventDetail: EventDetail{
			Row: sqlcgen.CalendarEvent{
				ID:                  trashed.ID,
				WorkspaceID:         trashed.WorkspaceID,
				CalendarID:          calID,
				Uid:                 trashed.Uid,
				Ical:                trashed.Ical,
				Summary:             trashed.Summary,
				StartsAt:            trashed.StartsAt,
				UnresolvedStartZone: trashed.UnresolvedStartZone,
				EndsAt:              trashed.EndsAt,
				UnresolvedEndZone:   trashed.UnresolvedEndZone,
				EditableStart:       trashed.EditableStart != 0,
				Recurring:           trashed.Recurring != 0,
			},
			Participation: participation,
			HasGuests:     HasGuests(trashed.Ical),
		},
		WasDeclined:              wasDeclined,
		IsPast:                   isPast,
		OrganizerCancelled:       true,
		ReconciliationIncomplete: reconciliationIncomplete,
		RecurrenceID:             rid,
	}, nil
}

// restoreTrashEventRowTx moves a non-expired calendar_event_trash row back into
// live calendar_events (either re-attaching a partial occurrence/tail or
// inserting a whole event) inside the caller's write transaction.
func (s *Service) restoreTrashEventRowTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspace string,
	trashed sqlcgen.GetCalendarEventTrashRow,
	destinationCalendarID string,
) (sqlcgen.CalendarEvent, error) {
	cal, sameOriginalCal, err := s.resolveTrashRestoreCalendarTx(ctx, q, workspace, trashed, destinationCalendarID)
	if err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	if trashed.TrashKind == TrashKindOccurrence || trashed.TrashKind == TrashKindFollowing {
		return s.restorePartialTrashEventTx(ctx, q, workspace, trashed, cal, sameOriginalCal)
	}

	isSyncedDeclinedRestore := sameOriginalCal && cal.SyncConnectionID.Valid &&
		trashed.TrashKind == TrashKindEvent && trashed.TrashReason == TrashReasonDecline

	hasPendingDelete := false
	if sameOriginalCal && cal.SyncConnectionID.Valid && !isSyncedDeclinedRestore {
		outboxState, err := s.outbox.EventOutboxStateTx(ctx, q, workspace, cal.ID, trashed.ID)
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		hasPendingDelete = outboxState.HasPendingDelete
	}

	eventID := trashed.ID
	if !sameOriginalCal {
		// Allocate a fresh ID when restoring into a different Calendar so
		// a queued provider delete for the old synced event never leaks a
		// pending/failed sync badge onto the restored copy.
		newID, err := id.New(id.PrefixEvent)
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		eventID = newID
	} else if _, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: eventID}); err == nil {
		newID, err := id.New(id.PrefixEvent)
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		eventID = newID
	} else if !errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.CalendarEvent{}, err
	}

	davName := ""
	if sameOriginalCal && trashed.DavName.Valid {
		davName = trashed.DavName.String
	}

	// Synced Calendars whose delete has already pushed (or when restoring
	// into a different synced Calendar) get a fresh UID so Google Calendar
	// and CalDAV servers never reject the recreate as a cancelled/duplicate
	// UID (especially recurring series with edited or skipped occurrences).
	// Declined synced Received Invitations still exist on the provider with
	// PARTSTAT=DECLINED, so restoring them to their original synced Calendar
	// keeps their original UID and provider object without queuing any push.
	needFreshUID := cal.SyncConnectionID.Valid && !isSyncedDeclinedRestore && (!sameOriginalCal || !hasPendingDelete)
	if !needFreshUID {
		if _, err := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{
			WorkspaceID: workspace,
			CalendarID:  cal.ID,
			Uid:         trashed.Uid,
		}); err == nil {
			needFreshUID = true
		} else if !errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.CalendarEvent{}, err
		}
	}

	var payload Payload
	if needFreshUID {
		isSyncedDeclinedRestore = false
		if eventID == trashed.ID {
			newID, err := id.New(id.PrefixEvent)
			if err != nil {
				return sqlcgen.CalendarEvent{}, err
			}
			eventID = newID
		}
		newUID, err := id.New(id.PrefixEvent)
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		payload, err = Duplicate(trashed.Ical, newUID)
		if err != nil {
			return sqlcgen.CalendarEvent{}, FieldsError(err)
		}
		davName = ""
	} else {
		payload, err = Inspect(trashed.Ical)
		if err != nil {
			return sqlcgen.CalendarEvent{}, FieldsError(err)
		}
	}

	// Ensure the DAV member name is free in the destination Calendar.
	if davName != "" {
		inUse, err := q.CalendarEventDAVNameInUse(ctx, sqlcgen.CalendarEventDAVNameInUseParams{
			CalendarID: cal.ID,
			Name:       sql.NullString{String: davName, Valid: true},
		})
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		if inUse {
			davName = ""
		}
	}
	if davName == "" {
		inUse, err := q.CalendarEventDAVNameInUse(ctx, sqlcgen.CalendarEventDAVNameInUseParams{
			CalendarID: cal.ID,
			Name:       sql.NullString{String: eventID + ".ics", Valid: true},
		})
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		if inUse {
			newID, err := id.New(id.PrefixEvent)
			if err != nil {
				return sqlcgen.CalendarEvent{}, err
			}
			eventID = newID
		}
	}

	var restored sqlcgen.CalendarEvent
	if isSyncedDeclinedRestore {
		// Insert live first without queuing an upstream push, re-link
		// dav_objects from trash_event_id to the restored event_id while the
		// Trash row still exists (preventing ON DELETE SET NULL from clearing
		// trash_event_id first), then delete the Trash row.
		restored, err = s.insertEventTxInternal(ctx, q, OriginRestore(), s.newOrganizerSession(workspace, OriginRestore()), workspace, cal.ID, eventID, davName, payload, true, false)
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		if err := s.outbox.UpdateEventTrashLinkTx(ctx, q, EventTrashLink{
			WorkspaceID:  restored.WorkspaceID,
			CalendarID:   restored.CalendarID,
			Action:       EventTrashLinkRestore,
			EventID:      restored.ID,
			TrashEventID: trashed.ID,
			UID:          restored.Uid,
			DavName:      restored.DavName,
		}); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
			WorkspaceID: workspace,
			ID:          trashed.ID,
		}); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashed.ID, "", "", wsync.OpDelete); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
	} else {
		if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
			WorkspaceID: workspace,
			ID:          trashed.ID,
		}); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashed.ID, "", "", wsync.OpDelete); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}

		restored, err = s.InsertEventTx(ctx, q, OriginRestore(), workspace, cal.ID, eventID, davName, payload)
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
	}

	if err := s.restoreEventLinksTx(ctx, q, workspace, restored.ID, trashed.EmailLinkJson, trashed.InvitationJson, !needFreshUID); err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	return restored, nil
}

func (s *Service) restorePartialTrashEventTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspace string,
	trashed sqlcgen.GetCalendarEventTrashRow,
	cal sqlcgen.Calendar,
	sameOriginalCal bool,
) (sqlcgen.CalendarEvent, error) {
	syncKind := ""
	if sameOriginalCal {
		syncKind = trashed.CalendarSyncKind
	} else if cal.SyncConnectionID.Valid {
		kind, err := q.GetCalendarSyncKind(ctx, sqlcgen.GetCalendarSyncKindParams{
			WorkspaceID: workspace,
			ID:          cal.ID,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.CalendarEvent{}, err
		}
		syncKind = kind
	}

	var meta partialTrashMeta
	hasMeta := trashed.RecurrenceMetaJson != "" && json.Unmarshal([]byte(trashed.RecurrenceMetaJson), &meta) == nil

	// Restoring a synced declined occurrence back into its original synced
	// Calendar removes the local hide EXDATE, merges the declined RECURRENCE-ID
	// override back into the live series preserving its UID and provider
	// identity, clears the partial Trash row, and sends NOTHING upstream until
	// the user chooses Accept or Maybe.
	if sameOriginalCal && cal.SyncConnectionID.Valid &&
		trashed.TrashKind == TrashKindOccurrence && trashed.TrashReason == TrashReasonDecline {
		var parent sqlcgen.CalendarEvent
		hasParent := false
		if trashed.ParentEventID != "" {
			if row, perr := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
				WorkspaceID: workspace,
				ID:          trashed.ParentEventID,
			}); perr == nil && row.CalendarID == cal.ID && (trashed.Uid == "" || row.Uid == trashed.Uid) {
				parent, hasParent = row, true
			} else if perr != nil && !errors.Is(perr, sql.ErrNoRows) {
				return sqlcgen.CalendarEvent{}, perr
			}
		}
		if !hasParent && trashed.Uid != "" {
			if row, perr := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{
				WorkspaceID: workspace,
				CalendarID:  cal.ID,
				Uid:         trashed.Uid,
			}); perr == nil && row.Recurring {
				parent, hasParent = row, true
			} else if perr != nil && !errors.Is(perr, sql.ErrNoRows) {
				return sqlcgen.CalendarEvent{}, perr
			}
		}
		if hasParent {
			reattached, ok, rerr := reattachOccurrence(ctx, parent.Ical, trashed.RecurrenceID, meta)
			if rerr != nil {
				return sqlcgen.CalendarEvent{}, rerr
			}
			if !ok {
				reattached, ok, rerr = reattachOccurrenceOntoEditedParent(ctx, parent.Ical, trashed.RecurrenceID, trashed.Ical, meta)
				if rerr != nil {
					return sqlcgen.CalendarEvent{}, rerr
				}
			}
			if ok {
				if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
					WorkspaceID: workspace,
					ID:          trashed.ID,
				}); err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashed.ID, "", "", wsync.OpDelete); err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				if rid := NormalizeRecurrenceID(trashed.RecurrenceID); rid != "" && parent.Uid != "" {
					if err := q.DeleteCalendarDeclineSuppression(ctx, sqlcgen.DeleteCalendarDeclineSuppressionParams{
						WorkspaceID:  workspace,
						CalendarID:   cal.ID,
						Uid:          parent.Uid,
						RecurrenceID: rid,
					}); err != nil {
						return sqlcgen.CalendarEvent{}, err
					}
				}
				restoredParent, err := s.replaceEventTxInternal(ctx, q, OriginRestore(), s.newOrganizerSession(workspace, OriginRestore()), parent, parent.CalendarID, reattached, true, false)
				if err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				return restoredParent, nil
			}
		}
	}

	// Re-attach into the intact live parent series unless:
	// - restoring into a different Calendar (or original Calendar was deleted),
	// - parent was deleted, moved, edited, or truncated, or
	// - destination is Google Calendar where mutating master.recurrence risks
	//   dropping existing detached overrides (any following restore, or an
	//   RDATE-only occurrence restore).
	canTryReattach := sameOriginalCal &&
		hasMeta &&
		meta.CanReattach &&
		trashed.ParentEventID != "" &&
		!(syncKind == "google" && (trashed.TrashKind == TrashKindFollowing || meta.FromRDATE))

	if canTryReattach {
		parent, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
			WorkspaceID: workspace,
			ID:          trashed.ParentEventID,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.CalendarEvent{}, err
		}
		if err == nil && parent.CalendarID == cal.ID && (meta.ParentUID == "" || parent.Uid == meta.ParentUID) {
			var reattached Payload
			var ok bool
			var reattachErr error
			if trashed.TrashKind == TrashKindOccurrence {
				reattached, ok, reattachErr = reattachOccurrence(ctx, parent.Ical, trashed.RecurrenceID, meta)
			} else {
				reattached, ok, reattachErr = reattachFollowing(ctx, parent.Ical, trashed.RecurrenceID, meta)
			}
			if reattachErr != nil {
				return sqlcgen.CalendarEvent{}, reattachErr
			}
			if ok {
				if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
					WorkspaceID: workspace,
					ID:          trashed.ID,
				}); err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashed.ID, "", "", wsync.OpDelete); err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				restoredParent, err := s.ReplaceEventTx(ctx, q, OriginRestore(), parent, parent.CalendarID, reattached)
				if err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				if err := s.ensureInvitationLinkTx(ctx, q, workspace, restoredParent.ID, trashed.InvitationJson); err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				return restoredParent, nil
			}
		}
	}

	// For a local Received Invitation partial occurrence whose live parent
	// series still exists in cal.ID with the same UID (for example after an
	// organizer renamed or edited the series, changing masterShapeFingerprint),
	// re-attach the occurrence override onto that live parent instead of
	// creating a duplicate standalone copy with a fresh UID that would break
	// organizer RSVP replies.
	if trashed.TrashKind == TrashKindOccurrence && trashed.InvitationJson != "" && !cal.SyncConnectionID.Valid && trashed.Uid != "" {
		if liveParent, perr := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{
			WorkspaceID: workspace,
			CalendarID:  cal.ID,
			Uid:         trashed.Uid,
		}); perr == nil && liveParent.Recurring {
			if reattached, ok, rerr := reattachOccurrenceOntoEditedParent(ctx, liveParent.Ical, trashed.RecurrenceID, trashed.Ical, meta); rerr != nil {
				return sqlcgen.CalendarEvent{}, rerr
			} else if ok {
				if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
					WorkspaceID: workspace,
					ID:          trashed.ID,
				}); err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashed.ID, "", "", wsync.OpDelete); err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				restoredParent, err := s.ReplaceEventTx(ctx, q, OriginRestore(), liveParent, liveParent.CalendarID, reattached)
				if err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				if err := s.ensureInvitationLinkTx(ctx, q, workspace, restoredParent.ID, trashed.InvitationJson); err != nil {
					return sqlcgen.CalendarEvent{}, err
				}
				return restoredParent, nil
			}
		} else if perr != nil && !errors.Is(perr, sql.ErrNoRows) {
			return sqlcgen.CalendarEvent{}, perr
		}
	}

	// Fallback: restore as a standalone Event (for occurrence) or independent
	// tail series (for following). When restoring a partial occurrence of a
	// local Received Invitation and the original UID is free in the destination
	// local Calendar (for example when the parent series was deleted or moved),
	// preserve the original UID, RECURRENCE-ID override (if captured or
	// derived from recurrence_id), and invitation_json metadata so replying
	// later still emails the organizer for that single occurrence on the
	// original thread. Otherwise allocate a fresh UID so it never collides
	// with a live parent series.
	eventID, err := id.New(id.PrefixEvent)
	if err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	preserveInvitationUID := false
	if trashed.TrashKind == TrashKindOccurrence && trashed.InvitationJson != "" && !cal.SyncConnectionID.Valid && trashed.Uid != "" {
		if _, err := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{
			WorkspaceID: workspace,
			CalendarID:  cal.ID,
			Uid:         trashed.Uid,
		}); errors.Is(err, sql.ErrNoRows) {
			preserveInvitationUID = true
		} else if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
	}
	var payload Payload
	if preserveInvitationUID {
		if hasMeta && meta.DetachedOverrideRaw != "" {
			standaloneRaw := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Calendar//EN\r\n" +
				meta.ExtraTimezonesRaw + meta.DetachedOverrideRaw + "END:VCALENDAR\r\n"
			if built, inspectErr := Inspect(standaloneRaw); inspectErr == nil {
				payload = built
			}
		}
		if payload.Raw == "" && trashed.RecurrenceID != "" {
			if withRID, ierr := injectRecurrenceIDLine(trashed.Ical, trashed.RecurrenceID, meta.RecurrenceIDLine); ierr == nil {
				if built, inspectErr := Inspect(withRID); inspectErr == nil {
					payload = built
				}
			}
		}
		if payload.Raw == "" {
			payload, err = Inspect(trashed.Ical)
			if err != nil {
				return sqlcgen.CalendarEvent{}, FieldsError(err)
			}
		}
	} else {
		newUID, err := id.New(id.PrefixEvent)
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		payload, err = Duplicate(trashed.Ical, newUID)
		if err != nil {
			return sqlcgen.CalendarEvent{}, FieldsError(err)
		}
	}
	if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
		WorkspaceID: workspace,
		ID:          trashed.ID,
	}); err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashed.ID, "", "", wsync.OpDelete); err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	restored, err := s.InsertEventTx(ctx, q, OriginRestore(), workspace, cal.ID, eventID, "", payload)
	if err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	// Preserve the parent series' private Outpost email link onto the fallback
	// standalone Event or independent tail series, and restore the invitation
	// reply link when the original UID was preserved.
	if err := s.restoreEventLinksTx(ctx, q, workspace, restored.ID, trashed.EmailLinkJson, trashed.InvitationJson, preserveInvitationUID); err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	return restored, nil
}

// RestoreEventLinksTx restores private email link and optional local invitation
// reply metadata from a Calendar Trash row onto restoredEventID inside the
// caller's write transaction.
func (s *Service) RestoreEventLinksTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspace, restoredEventID, emailLinkJSON, invitationJSON string,
	restoreInvitation bool,
) error {
	return s.restoreEventLinksTx(ctx, q, workspace, restoredEventID, emailLinkJSON, invitationJSON, restoreInvitation)
}

func (s *Service) restoreEventLinksTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspace, restoredEventID, emailLinkJSON, invitationJSON string,
	restoreInvitation bool,
) error {
	if emailLinkJSON != "" {
		var snap trashedEmailLinkSnapshot
		if err := json.Unmarshal([]byte(emailLinkJSON), &snap); err == nil && snap.MessageID != "" {
			now := db.FormatTime(s.clock.Now())
			createdAt := snap.CreatedAt
			if createdAt == "" {
				createdAt = now
			}
			if err := q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
				EventID:         restoredEventID,
				WorkspaceID:     workspace,
				MessageID:       snap.MessageID,
				MailAccountID:   snap.MailAccountID,
				MessageIDHeader: snap.MessageIDHeader,
				Subject:         snap.Subject,
				Sender:          snap.Sender,
				SentAt:          snap.SentAt,
				CreatedAt:       createdAt,
				UpdatedAt:       now,
			}); err != nil {
				return err
			}
		}
	}

	// Only restore the organizer-invitation reply link when the event kept
	// its original UID; a freshly generated UID would send iMIP RSVP replies
	// that never match the organizer's meeting.
	if restoreInvitation && invitationJSON != "" {
		if err := s.upsertTrashedInvitationLinkTx(ctx, q, workspace, restoredEventID, invitationJSON); err != nil {
			return err
		}
	}
	return nil
}

// ensureInvitationLinkTx restores the preserved invitation reply link onto
// eventID only if eventID does not already have one (for example when a
// partial occurrence re-attaches onto a recreated live parent series).
func (s *Service) ensureInvitationLinkTx(ctx context.Context, q *sqlcgen.Queries, workspace, eventID, invitationJSON string) error {
	if invitationJSON == "" {
		return nil
	}
	_, err := q.GetCalendarEventInvitationRaw(ctx, sqlcgen.GetCalendarEventInvitationRawParams{
		WorkspaceID: workspace,
		EventID:     eventID,
	})
	if err == nil {
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return s.upsertTrashedInvitationLinkTx(ctx, q, workspace, eventID, invitationJSON)
}

func (s *Service) upsertTrashedInvitationLinkTx(ctx context.Context, q *sqlcgen.Queries, workspace, eventID, invitationJSON string) error {
	var snap trashedInvitationSnapshot
	if err := json.Unmarshal([]byte(invitationJSON), &snap); err != nil || snap.MailAccountID == "" {
		return nil
	}
	if _, accErr := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
		WorkspaceID: workspace,
		ID:          snap.MailAccountID,
	}); accErr == nil {
		return q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
			EventID:         eventID,
			WorkspaceID:     workspace,
			MailAccountID:   snap.MailAccountID,
			AttendeeAddress: snap.AttendeeAddress,
			MessageIDHeader: snap.MessageIDHeader,
			ReferencesJson:  snap.ReferencesJSON,
			Now:             db.FormatTime(s.clock.Now()),
		})
	} else if !errors.Is(accErr, sql.ErrNoRows) {
		return accErr
	}
	return nil
}

func (s *Service) resolveTrashRestoreCalendarTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspace string,
	trashed sqlcgen.GetCalendarEventTrashRow,
	destinationCalendarID string,
) (sqlcgen.Calendar, bool, error) {
	if destinationCalendarID != "" {
		if !id.IsValid(id.PrefixCalendar, destinationCalendarID) {
			return sqlcgen.Calendar{}, false, httpx.NewProblem(404, "not_found", "Calendar not found.")
		}
		if err := RequireWritableCalendarTx(ctx, q, workspace, destinationCalendarID); err != nil {
			return sqlcgen.Calendar{}, false, err
		}
		cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspace, ID: destinationCalendarID})
		if err != nil {
			return sqlcgen.Calendar{}, false, err
		}
		return cal, trashed.CalendarID.Valid && trashed.CalendarID.String == cal.ID, nil
	}

	if trashed.CalendarID.Valid && trashed.CalendarID.String != "" {
		cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspace, ID: trashed.CalendarID.String})
		if err == nil {
			if cal.ReadOnly {
				return sqlcgen.Calendar{}, false, httpx.NewProblem(403, "calendar_read_only", "This Calendar is read-only.")
			}
			return cal, true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.Calendar{}, false, err
		}
	}

	// Original Calendar was deleted: prefer the saved default local writable
	// Calendar when valid, then the workspace's default/first writable local
	// Calendar, or create one if none exist in the Workspace.
	if prefs, err := invitationCalendarPreferencesTx(ctx, q, workspace); err == nil && prefs.CalendarDefaultID != "" {
		if cal, ok, tryErr := tryInvitationCalendarTx(ctx, q, workspace, prefs.CalendarDefaultID); tryErr != nil {
			return sqlcgen.Calendar{}, false, tryErr
		} else if ok {
			return cal, false, nil
		}
	}
	fallback, err := q.FindFallbackWritableCalendar(ctx, workspace)
	if err == nil {
		return fallback, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.Calendar{}, false, err
	}
	name := strings.TrimSpace(trashed.ResolvedCalendarName)
	if name == "" {
		name = "Calendar"
	}
	created, err := s.CreateCalendarTx(ctx, q, workspace, name, trashed.ResolvedCalendarColor)
	if err != nil {
		return sqlcgen.Calendar{}, false, err
	}
	return created, false, nil
}

func (s *Service) recordDeclineSuppressionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, calendarID, uid, trashKind, recurrenceID, trashICal, recurrenceMetaJSON, davHref string,
) error {
	if calendarID == "" || uid == "" {
		return nil
	}
	var rid, overrideICal string
	switch trashKind {
	case TrashKindEvent:
		rid = ""
		overrideICal = ""
	case TrashKindOccurrence:
		rid = NormalizeRecurrenceID(recurrenceID)
		if rid == "" {
			return nil
		}
		overrideICal = DeclinedOccurrenceOverrideFromTrash(trashICal, rid, recurrenceMetaJSON)
	default:
		return nil
	}
	return q.UpsertCalendarDeclineSuppression(ctx, sqlcgen.UpsertCalendarDeclineSuppressionParams{
		WorkspaceID:  workspaceID,
		CalendarID:   calendarID,
		Uid:          uid,
		RecurrenceID: rid,
		OverrideIcal: overrideICal,
		DavHref:      davHref,
		SuppressedAt: db.FormatTime(s.clock.Now()),
	})
}

// PermanentDeleteTrashEvent removes one event from Calendar Trash permanently.
func (s *Service) PermanentDeleteTrashEvent(ctx context.Context, p *authctx.Principal, trashID string) error {
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetCalendarEventTrashForPurge(ctx, sqlcgen.GetCalendarEventTrashForPurgeParams{
			WorkspaceID: workspace,
			ID:          trashID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed event not found.")
		}
		if err != nil {
			return err
		}
		if row.TrashReason == TrashReasonDecline && row.CancelledAt == "" &&
			row.CalendarID.Valid && row.CalendarSyncConnectionID.Valid &&
			(row.TrashKind == TrashKindEvent || row.TrashKind == TrashKindOccurrence) {
			if err := s.recordDeclineSuppressionTx(ctx, q, workspace, row.CalendarID.String, row.Uid, row.TrashKind, row.RecurrenceID, row.Ical, row.RecurrenceMetaJson, row.DavHref); err != nil {
				return err
			}
		}
		deleted, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
			WorkspaceID: workspace,
			ID:          trashID,
		})
		if err != nil {
			return err
		}
		if deleted == 0 {
			return httpx.NewProblem(404, "not_found", "Trashed event not found.")
		}
		return s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashID, "", "", wsync.OpDelete)
	})
	return MapError(err)
}

// ListTrashCalendars returns a keyset-paginated page of non-expired trashed
// local Calendar bundles ordered newest-deleted first.
func (s *Service) ListTrashCalendars(ctx context.Context, workspaceID, cursorStr string, limit int) (TrashCalendarListResult, error) {
	result := TrashCalendarListResult{
		Page:          pagination.Page[TrashCalendarSummary]{Items: []TrashCalendarSummary{}},
		RetentionDays: TrashRetentionDays,
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	cursor, err := ReadCursor(cursorStr, id.PrefixCalendar)
	if err != nil {
		return result, err
	}
	cutoff := s.trashCutoff()
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListCalendarTrash(ctx, sqlcgen.ListCalendarTrashParams{
			Cutoff:         cutoff,
			WorkspaceID:    workspaceID,
			AfterDeletedAt: cursor.Timestamp,
			AfterID:        cursor.ID,
			PageLimit:      int64(limit + 1),
		})
		if err != nil {
			return err
		}
		page, err := pagination.BuildPage(rows, limit, func(row sqlcgen.ListCalendarTrashRow) pagination.Cursor {
			return pagination.Cursor{ID: row.ID, Timestamp: row.DeletedAt}
		})
		if err != nil {
			return err
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor
		for _, row := range page.Items {
			result.Items = append(result.Items, TrashCalendarSummary{
				ID:         row.ID,
				Name:       row.Name,
				Slug:       row.Slug,
				Color:      row.Color,
				Hidden:     row.Hidden,
				DAVExposed: row.DavExposed,
				EventCount: row.EventCount,
				DeletedAt:  row.DeletedAt,
			})
		}
		return nil
	})
	return result, MapError(err)
}

// GetTrashCalendar returns the read-only preview of one non-expired trashed
// local Calendar bundle, including its previewed events.
func (s *Service) GetTrashCalendar(ctx context.Context, workspaceID, trashCalendarID string) (TrashCalendarDetail, error) {
	var out TrashCalendarDetail
	if !id.IsValid(id.PrefixCalendar, trashCalendarID) {
		return out, httpx.NewProblem(404, "not_found", "Trashed Calendar not found.")
	}
	cutoff := s.trashCutoff()
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetCalendarTrash(ctx, sqlcgen.GetCalendarTrashParams{
			Cutoff:      cutoff,
			WorkspaceID: workspaceID,
			ID:          trashCalendarID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed Calendar not found.")
		}
		if err != nil {
			return err
		}
		previewRows, err := q.ListCalendarEventTrashPreviewByCalendarTrash(ctx, sqlcgen.ListCalendarEventTrashPreviewByCalendarTrashParams{
			WorkspaceID:     workspaceID,
			CalendarTrashID: sql.NullString{String: row.ID, Valid: true},
			Cutoff:          cutoff,
			PageLimit:       calendarTrashPreviewEventLimit,
		})
		if err != nil {
			return err
		}
		events := make([]TrashEventItem, 0, len(previewRows))
		for _, ev := range previewRows {
			events = append(events, projectTrashEventItem(
				ev.ID,
				ev.CalendarID.String,
				row.Name,
				row.Color,
				row.ID,
				ev.TrashKind,
				ev.TrashReason,
				ev.ParentEventID,
				ev.RecurrenceID,
				ev.Summary,
				ev.StartsAt,
				ev.EndsAt,
				ev.Ical,
				ev.DeletedAt,
				ev.CancelledAt,
				ev.Recurring,
			))
		}
		out = TrashCalendarDetail{
			TrashCalendarSummary: TrashCalendarSummary{
				ID:         row.ID,
				Name:       row.Name,
				Slug:       row.Slug,
				Color:      row.Color,
				Hidden:     row.Hidden,
				DAVExposed: row.DavExposed,
				EventCount: row.EventCount,
				DeletedAt:  row.DeletedAt,
			},
			Events: events,
		}
		return nil
	})
	return out, MapError(err)
}

func createRestoredCalendarRowTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, trashed sqlcgen.GetCalendarTrashRow) (sqlcgen.Calendar, error) {
	// Always allocate a fresh Calendar ID on restore so CalDAV sync tokens and
	// CTags from before deletion are invalidated (forcing offline CalDAV clients
	// to do a clean full resync rather than silently missing changes).
	calID, err := id.New(id.PrefixCalendar)
	if err != nil {
		return sqlcgen.Calendar{}, err
	}

	color := strings.ToLower(strings.TrimSpace(trashed.Color))
	if color == "" {
		next, err := NextColorTx(ctx, q, workspaceID)
		if err != nil {
			return sqlcgen.Calendar{}, err
		}
		color = next
	}
	alpha := trashed.DavColorAlpha
	if alpha == "" {
		alpha = "FF"
	}

	base := strings.TrimSpace(trashed.Slug)
	if base == "" {
		base = strings.Trim(calendarSlugSeparator.ReplaceAllString(strings.ToLower(trashed.Name), "-"), "-")
		if base == "" {
			base = "calendar"
		}
	}
	slug := base
	for suffix := 2; ; suffix++ {
		row, err := q.CreateRestoredCalendar(ctx, sqlcgen.CreateRestoredCalendarParams{
			ID:               calID,
			WorkspaceID:      workspaceID,
			Slug:             slug,
			Name:             trashed.Name,
			Color:            color,
			Hidden:           trashed.Hidden,
			DavExposed:       trashed.DavExposed,
			DavColorAlpha:    alpha,
			DavSymbolicColor: trashed.DavSymbolicColor,
			DavOrder:         trashed.DavOrder,
		})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
		slug = base + "-" + strconv.Itoa(suffix)
	}
}

// repointDefaultCalendarPreferencesTx updates user_preferences JSON when
// calendar_default_id or mail_invite_calendar_id explicitly referenced oldCalID
// so restoring/undoing a local Calendar keeps the User's default intact.
func (s *Service) repointDefaultCalendarPreferencesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, oldCalID, newCalID string) error {
	row, err := q.GetPreferences(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(row.Document), &doc); err != nil {
		return nil
	}
	changed := false
	if v, ok := doc["calendar_default_id"].(string); ok && v == oldCalID {
		doc["calendar_default_id"] = newCalID
		changed = true
	}
	if v, ok := doc["mail_invite_calendar_id"].(string); ok && v == oldCalID {
		doc["mail_invite_calendar_id"] = newCalID
		changed = true
	}
	if !changed {
		return nil
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	nextRev := row.Revision + 1
	if err := q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
		WorkspaceID: workspaceID,
		Document:    string(encoded),
		Revision:    nextRev,
		UpdatedAt:   s.clock.Now().UTC().Format(time.RFC3339),
	}); err != nil {
		return err
	}
	ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       "settings",
		ResourceType: "preferences",
		ResourceID:   workspaceID,
		Op:           wsync.OpUpsert,
		ETag:         strconv.Quote("preferences-" + strconv.FormatInt(nextRev, 10)),
	})
	if err != nil {
		return err
	}
	if s.onWorkspaceChange != nil {
		db.AfterCommit(ctx, func() { s.onWorkspaceChange(ch) })
	}
	return nil
}

// RestoreTrashCalendar atomically restores a non-expired trashed local Calendar
// bundle along with all of its linked events. Previously individually-trashed
// events from the original Calendar stay independent in Trash (relinked to the
// restored Calendar so a later individual restore targets it cleanly).
func (s *Service) RestoreTrashCalendar(ctx context.Context, p *authctx.Principal, origin Origin, trashCalendarID string) (RestoredCalendarBundle, error) {
	if err := origin.Validate(); err != nil {
		return RestoredCalendarBundle{}, err
	}
	if origin.Kind() == OriginKindMCP {
		return RestoredCalendarBundle{}, mcpCalendarForbidden("Calendar restore is not allowed.")
	}
	if !id.IsValid(id.PrefixCalendar, trashCalendarID) {
		return RestoredCalendarBundle{}, httpx.NewProblem(404, "not_found", "Trashed Calendar not found.")
	}
	var out RestoredCalendarBundle
	cutoff := s.trashCutoff()
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		trashedCal, err := q.GetCalendarTrash(ctx, sqlcgen.GetCalendarTrashParams{
			Cutoff:      cutoff,
			WorkspaceID: workspace,
			ID:          trashCalendarID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed Calendar not found.")
		}
		if err != nil {
			return err
		}

		restoredCal, err := createRestoredCalendarRowTx(ctx, q, workspace, trashedCal)
		if err != nil {
			return err
		}
		if err := s.RecordChangeTx(ctx, q, workspace, "calendar", restoredCal.ID, "", CollectionETag(restoredCal.ID, restoredCal.Version), wsync.OpUpsert); err != nil {
			return err
		}

		bundledEvents, err := q.ListCalendarEventTrashByCalendarTrash(ctx, sqlcgen.ListCalendarEventTrashByCalendarTrashParams{
			WorkspaceID:     workspace,
			CalendarTrashID: sql.NullString{String: trashedCal.ID, Valid: true},
			Cutoff:          cutoff,
		})
		if err != nil {
			return err
		}

		restoredTrashEventIDs := make([]string, 0, len(bundledEvents))
		for _, te := range bundledEvents {
			eventID := te.ID
			if _, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: eventID}); err == nil {
				eventID, err = id.New(id.PrefixEvent)
				if err != nil {
					return err
				}
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}

			davName := ""
			if te.DavName.Valid {
				davName = te.DavName.String
			}

			needFreshUID := false
			if _, err := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{
				WorkspaceID: workspace,
				CalendarID:  restoredCal.ID,
				Uid:         te.Uid,
			}); err == nil {
				needFreshUID = true
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}

			var payload Payload
			if needFreshUID {
				if eventID == te.ID {
					eventID, err = id.New(id.PrefixEvent)
					if err != nil {
						return err
					}
				}
				newUID, err := id.New(id.PrefixEvent)
				if err != nil {
					return err
				}
				payload, err = Duplicate(te.Ical, newUID)
				if err != nil {
					return FieldsError(err)
				}
				davName = ""
			} else {
				payload, err = Inspect(te.Ical)
				if err != nil {
					return FieldsError(err)
				}
			}

			if davName != "" {
				inUse, err := q.CalendarEventDAVNameInUse(ctx, sqlcgen.CalendarEventDAVNameInUseParams{
					CalendarID: restoredCal.ID,
					Name:       sql.NullString{String: davName, Valid: true},
				})
				if err != nil {
					return err
				}
				if inUse {
					davName = ""
				}
			}
			if davName == "" {
				inUse, err := q.CalendarEventDAVNameInUse(ctx, sqlcgen.CalendarEventDAVNameInUseParams{
					CalendarID: restoredCal.ID,
					Name:       sql.NullString{String: eventID + ".ics", Valid: true},
				})
				if err != nil {
					return err
				}
				if inUse {
					eventID, err = id.New(id.PrefixEvent)
					if err != nil {
						return err
					}
				}
			}

			restoredEv, err := s.InsertEventTx(ctx, q, OriginRestore(), workspace, restoredCal.ID, eventID, davName, payload)
			if err != nil {
				return err
			}
			if err := s.restoreEventLinksTx(ctx, q, workspace, restoredEv.ID, te.EmailLinkJson, te.InvitationJson, !needFreshUID); err != nil {
				return err
			}
			restoredTrashEventIDs = append(restoredTrashEventIDs, te.ID)
		}

		// Reconnect previously individually-trashed events from this Calendar
		// while keeping them independent in Trash.
		relinkedIDs, err := q.RelinkIndependentCalendarEventTrashOnCalendarRestore(ctx, sqlcgen.RelinkIndependentCalendarEventTrashOnCalendarRestoreParams{
			NewCalendarID: sql.NullString{String: restoredCal.ID, Valid: true},
			CalendarName:  restoredCal.Name,
			CalendarColor: restoredCal.Color,
			WorkspaceID:   workspace,
			OldCalendarID: trashedCal.ID,
		})
		if err != nil {
			return err
		}
		for _, relinkedID := range relinkedIDs {
			if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", relinkedID, "", "", wsync.OpUpsert); err != nil {
				return err
			}
		}

		// Keep default-calendar preferences pointing to the restored Calendar
		// when they still referenced the trashed Calendar's old ID.
		if err := s.repointDefaultCalendarPreferencesTx(ctx, q, workspace, trashedCal.ID, restoredCal.ID); err != nil {
			return err
		}

		// Delete the calendar_trash row (cascades to bundled calendar_event_trash
		// rows and cleans calendar_trash_fts via AFTER DELETE triggers).
		if _, err := q.DeleteCalendarTrash(ctx, sqlcgen.DeleteCalendarTrashParams{
			WorkspaceID: workspace,
			ID:          trashedCal.ID,
		}); err != nil {
			return err
		}
		for _, trashEventID := range restoredTrashEventIDs {
			if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashEventID, "", "", wsync.OpDelete); err != nil {
				return err
			}
		}
		if err := s.RecordChangeTx(ctx, q, workspace, "calendar_collection_trash", trashedCal.ID, "", "", wsync.OpDelete); err != nil {
			return err
		}

		out = RestoredCalendarBundle{
			Calendar:       restoredCal,
			RestoredEvents: len(restoredTrashEventIDs),
		}
		return nil
	})
	return out, MapError(err)
}

// PermanentDeleteTrashCalendar permanently deletes one trashed local Calendar
// bundle and all of its linked trashed events (cleaning calendar_trash_fts via
// triggers) while leaving independent trashed events intact.
func (s *Service) PermanentDeleteTrashCalendar(ctx context.Context, p *authctx.Principal, trashCalendarID string) error {
	if !id.IsValid(id.PrefixCalendar, trashCalendarID) {
		return httpx.NewProblem(404, "not_found", "Trashed Calendar not found.")
	}
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		eventIDs, err := q.ListCalendarEventTrashIDsByCalendarTrash(ctx, sqlcgen.ListCalendarEventTrashIDsByCalendarTrashParams{
			WorkspaceID:     workspace,
			CalendarTrashID: sql.NullString{String: trashCalendarID, Valid: true},
		})
		if err != nil {
			return err
		}
		deleted, err := q.DeleteCalendarTrash(ctx, sqlcgen.DeleteCalendarTrashParams{
			WorkspaceID: workspace,
			ID:          trashCalendarID,
		})
		if err != nil {
			return err
		}
		if deleted == 0 {
			return httpx.NewProblem(404, "not_found", "Trashed Calendar not found.")
		}
		for _, eventID := range eventIDs {
			if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", eventID, "", "", wsync.OpDelete); err != nil {
				return err
			}
		}
		return s.RecordChangeTx(ctx, q, workspace, "calendar_collection_trash", trashCalendarID, "", "", wsync.OpDelete)
	})
	return MapError(err)
}

// EmptyTrash permanently deletes every trashed Calendar event and trashed local
// Calendar bundle in the Workspace and returns the count of non-expired
// top-level Trash entries permanently deleted (independent events + Calendar bundles).
func (s *Service) EmptyTrash(ctx context.Context, p *authctx.Principal) (int64, error) {
	var count int64
	cutoff := s.trashCutoff()
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		independentEvents, err := q.CountIndependentCalendarEventTrashInWorkspace(ctx, sqlcgen.CountIndependentCalendarEventTrashInWorkspaceParams{
			WorkspaceID: workspace,
			Cutoff:      cutoff,
		})
		if err != nil {
			return err
		}
		nonExpiredCals, err := q.CountNonExpiredCalendarTrashInWorkspace(ctx, sqlcgen.CountNonExpiredCalendarTrashInWorkspaceParams{
			WorkspaceID: workspace,
			Cutoff:      cutoff,
		})
		if err != nil {
			return err
		}
		eventIDs, err := q.ListCalendarEventTrashIDsInWorkspace(ctx, workspace)
		if err != nil {
			return err
		}
		calIDs, err := q.ListCalendarTrashIDsInWorkspace(ctx, workspace)
		if err != nil {
			return err
		}
		syncedDeclined, err := q.ListSyncedDeclinedTrashForEmpty(ctx, workspace)
		if err != nil {
			return err
		}
		for _, item := range syncedDeclined {
			if !item.CalendarID.Valid {
				continue
			}
			if err := s.recordDeclineSuppressionTx(ctx, q, workspace, item.CalendarID.String, item.Uid, item.TrashKind, item.RecurrenceID, item.Ical, item.RecurrenceMetaJson, item.DavHref); err != nil {
				return err
			}
		}
		if _, err := q.EmptyCalendarTrash(ctx, workspace); err != nil {
			return err
		}
		if _, err := q.EmptyCalendarEventTrash(ctx, workspace); err != nil {
			return err
		}
		for _, eventID := range eventIDs {
			if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", eventID, "", "", wsync.OpDelete); err != nil {
				return err
			}
		}
		for _, calID := range calIDs {
			if err := s.RecordChangeTx(ctx, q, workspace, "calendar_collection_trash", calID, "", "", wsync.OpDelete); err != nil {
				return err
			}
		}
		count = independentEvents + nonExpiredCals
		return nil
	})
	return count, MapError(err)
}
