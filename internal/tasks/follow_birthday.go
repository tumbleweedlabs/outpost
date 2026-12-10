package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var _ contacts.ContactFollowHook = (*Service)(nil)

type resolvedBirthdayFollow struct {
	Contact        sqlcgen.GetFollowContactByIDRow
	ShowDaysBefore sql.NullInt64
	DueDate        sql.NullString
	StartDate      sql.NullString
	FollowTimezone string
}

// nextBirthdayOccurrence returns the earliest annual birthday date for (month,
// day) on or after minDate (when inclusive) or strictly after minDate (when
// !inclusive). February 29 clamps to February 28 in non-leap years while
// returning to February 29 in leap years.
func nextBirthdayOccurrence(month time.Month, day int, minDate string, inclusive bool) (string, error) {
	if month < time.January || month > time.December || day < 1 || day > 31 {
		return "", fmt.Errorf("%w: invalid birthday month/day", ErrValidation)
	}
	minCivil, err := parseCivilDate(minDate)
	if err != nil {
		return "", err
	}
	year := minCivil.Year()
	cand := clampedCivilDate(year, month, day)
	if inclusive {
		if !cand.Before(minCivil) {
			return formatCivilDate(cand), nil
		}
	} else {
		if cand.After(minCivil) {
			return formatCivilDate(cand), nil
		}
	}
	return formatCivilDate(clampedCivilDate(year+1, month, day)), nil
}

// matchesBirthdayMonthDay reports whether dateStr equals the clamped (month,
// day) occurrence in dateStr's own year.
func matchesBirthdayMonthDay(dateStr string, month time.Month, day int) bool {
	d, err := parseCivilDate(dateStr)
	if err != nil {
		return false
	}
	return clampedCivilDate(d.Year(), month, day).Equal(d)
}

// resolveBirthdayFollowInputTx validates a TaskFollowInput targeting a Contact
// birthday within workspaceID (returning ErrNotFound for missing or
// foreign-Workspace Contacts and ErrValidation when the Contact has no
// parseable birthday) and computes the initial date-only due/start schedule.
func (s *Service) resolveBirthdayFollowInputTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	in TaskFollowInput,
	today string,
	loc *time.Location,
) (*resolvedBirthdayFollow, error) {
	if in.ContactID == nil || strings.TrimSpace(*in.ContactID) == "" {
		return nil, fmt.Errorf("%w: follow.contact_id is required when follow.kind is birthday", ErrValidation)
	}
	contactID := strings.TrimSpace(*in.ContactID)

	showDays, err := validateFollowShowDaysBefore(in.ShowDaysBefore)
	if err != nil {
		return nil, err
	}

	contact, err := q.GetFollowContactByID(ctx, sqlcgen.GetFollowContactByIDParams{
		WorkspaceID: workspaceID,
		ID:          contactID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("tasks: load followed contact: %w", err)
	}

	month, day := contacts.Birthday(contact.Card)
	if day == 0 {
		return nil, fmt.Errorf("%w: followed contact has no parseable birthday", ErrValidation)
	}

	dueStr, err := nextBirthdayOccurrence(month, day, today, true)
	if err != nil {
		return nil, err
	}
	dueDate := sql.NullString{String: dueStr, Valid: true}
	startDate := computeFollowStartDate(dueStr, showDays)

	return &resolvedBirthdayFollow{
		Contact:        contact,
		ShowDaysBefore: showDays,
		DueDate:        dueDate,
		StartDate:      startDate,
		FollowTimezone: locationIANAName(loc),
	}, nil
}

// applyBirthdayFollowCompletionTx records completion history and advances a
// birthday-following task to next year's birthday (date-only), computing
// return_date from follow_show_days_before or calendar_week_start.
func (s *Service) applyBirthdayFollowCompletionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	row sqlcgen.Task,
	today string,
	nowStr string,
) (dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate sql.NullString, err error) {
	dueDate = row.DueDate
	dueTime = row.DueTime
	schedDueDate = row.ScheduledDueDate
	schedDueTime = row.ScheduledDueTime
	startDate = row.StartDate
	returnDate = sql.NullString{}

	if row.FollowKind != FollowKindBirthday || !row.FollowContactID.Valid || strings.TrimSpace(row.FollowContactID.String) == "" {
		return dueDate, dueTime, schedDueDate, schedDueTime, startDate, row.ReturnDate, nil
	}

	contact, err := q.GetFollowContactByID(ctx, sqlcgen.GetFollowContactByIDParams{
		WorkspaceID: workspaceID,
		ID:          row.FollowContactID.String,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return dueDate, dueTime, schedDueDate, schedDueTime, startDate, sql.NullString{}, nil
	}
	if err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, fmt.Errorf("tasks: load followed contact on complete: %w", err)
	}

	month, day := contacts.Birthday(contact.Card)
	if day == 0 {
		return dueDate, dueTime, schedDueDate, schedDueTime, startDate, sql.NullString{}, nil
	}

	currentSched := row.ScheduledDueDate
	if !currentSched.Valid || strings.TrimSpace(currentSched.String) == "" {
		currentSched = row.DueDate
	}
	if !currentSched.Valid || strings.TrimSpace(currentSched.String) == "" {
		currentSched = sql.NullString{String: today, Valid: true}
	}
	minExclusive := currentSched.String
	if today > minExclusive {
		minExclusive = today
	}

	historyDue := row.DueDate.String
	if strings.TrimSpace(historyDue) == "" {
		historyDue = currentSched.String
	}
	if _, err := q.InsertTaskCompletionHistory(ctx, sqlcgen.InsertTaskCompletionHistoryParams{
		WorkspaceID:      workspaceID,
		TaskID:           row.ID,
		DueDate:          historyDue,
		ScheduledDueDate: row.ScheduledDueDate,
		DueTime:          row.DueTime,
		ScheduledDueTime: row.ScheduledDueTime,
		CompletedAt:      nowStr,
	}); err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, fmt.Errorf("tasks: record birthday-follow completion history: %w", err)
	}

	nextDueStr, err := nextBirthdayOccurrence(month, day, minExclusive, false)
	if err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, err
	}
	weekStart := s.resolveWeekStart(ctx, workspaceID)
	retStr, err := computeFollowReturnDate(nextDueStr, today, row.FollowShowDaysBefore, weekStart)
	if err != nil {
		return sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, sql.NullString{}, err
	}

	nextDue := sql.NullString{String: nextDueStr, Valid: true}
	return nextDue, sql.NullString{}, nextDue, sql.NullString{}, sql.NullString{}, sql.NullString{String: retStr, Valid: true}, nil
}

// CountBirthdayFollowingTasksTx implements contacts.ContactFollowHook and
// returns the number of active Tasks currently following contactID's birthday.
func (s *Service) CountBirthdayFollowingTasksTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, contactID string) (int64, error) {
	return q.CountActiveTasksFollowingContact(ctx, sqlcgen.CountActiveTasksFollowingContactParams{
		WorkspaceID: workspaceID,
		ContactID:   sql.NullString{String: contactID, Valid: true},
	})
}

// OnContactUpsertTx implements contacts.ContactFollowHook. It runs inside
// Contacts' canonical InsertContactTx / ReplaceContactTx write transaction for
// local HTTP edits, embedded CardDAV PUTs, vCard imports, merges, and
// Google/CardDAV provider contact sync.
func (s *Service) OnContactUpsertTx(ctx context.Context, q *sqlcgen.Queries, _ contacts.Origin, row sqlcgen.Contact) error {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	if err := s.onContactUpsertWaitingTx(ctx, q, row, nowStr); err != nil {
		return err
	}
	candidates, err := q.ListActiveTasksFollowingContact(ctx, sqlcgen.ListActiveTasksFollowingContactParams{
		WorkspaceID: row.WorkspaceID,
		ContactID:   sql.NullString{String: row.ID, Valid: true},
	})
	if err != nil {
		return fmt.Errorf("tasks: list tasks following contact on upsert: %w", err)
	}
	if len(candidates) == 0 {
		return nil
	}

	month, day := contacts.Birthday(row.Card)
	if day == 0 {
		// Birthday removed (or replaced with an unparseable value): detach
		// cleanly, keep the last synced due date, flag follow_event_deleted = true,
		// and emit workspace_changes + SSE.
		for _, t := range candidates {
			updated, dErr := q.DetachBirthdayFollowingTask(ctx, sqlcgen.DetachBirthdayFollowingTaskParams{
				FollowEventDeleted: 1,
				UpdatedAt:          nowStr,
				WorkspaceID:        row.WorkspaceID,
				ID:                 t.ID,
			})
			if dErr != nil {
				return fmt.Errorf("tasks: detach birthday-removed task: %w", dErr)
			}
			if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
				return err
			}
			if err := s.recordTaskChangeTx(ctx, q, row.WorkspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
				return err
			}
		}
		return nil
	}

	weekStart := s.resolveWeekStart(ctx, row.WorkspaceID)
	defaults := s.resolveReminderDefaults(ctx, row.WorkspaceID)

	for _, t := range candidates {
		updated, changed, sErr := s.syncSingleBirthdayFollowingTaskTx(ctx, q, row.WorkspaceID, t, month, day, weekStart, defaults, nowStr)
		if sErr != nil {
			return sErr
		}
		if !changed {
			continue
		}
		if err := s.recordTaskChangeTx(ctx, q, row.WorkspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
			return err
		}
	}
	return nil
}

// syncSingleBirthdayFollowingTaskTx reconciles one birthday-following task's
// schedule to (month, day). It returns (updatedRow, true, nil) if the row was
// modified, or (t, false, nil) when no change was needed.
func (s *Service) syncSingleBirthdayFollowingTaskTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	t sqlcgen.Task,
	month time.Month,
	day int,
	weekStart string,
	defaults ReminderDefaults,
	nowStr string,
) (sqlcgen.Task, bool, error) {
	today, loc, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, t.FollowTimezone, "")
	restingInDone := t.CompletedAt.Valid && t.ReturnDate.Valid && !IsReturnedRecurring(t, today)
	openOrReturned := !t.CompletedAt.Valid || IsReturnedRecurring(t, today)
	if !restingInDone && !openOrReturned {
		return t, false, nil
	}

	// If the Contact's birthday month/day did not change (e.g. only name,
	// phone, email, or birth year changed), leave the task untouched so
	// snoozes and overdue tasks are preserved with no spurious version bump.
	if t.ScheduledDueDate.Valid && matchesBirthdayMonthDay(t.ScheduledDueDate.String, month, day) {
		return t, false, nil
	}

	var (
		nextDue       string
		newStartDate  = t.StartDate
		newReturnDate = t.ReturnDate
		err           error
	)
	if restingInDone {
		completedDay := today
		if ts, pErr := time.Parse(time.RFC3339Nano, t.CompletedAt.String); pErr == nil {
			completedDay = ts.In(loc).Format(time.DateOnly)
		}
		minExclusive := completedDay
		if hist, hErr := q.GetLatestTaskCompletionHistoryForTask(ctx, sqlcgen.GetLatestTaskCompletionHistoryForTaskParams{
			WorkspaceID: workspaceID,
			TaskID:      t.ID,
		}); hErr == nil {
			histSched := hist.ScheduledDueDate.String
			if strings.TrimSpace(histSched) == "" {
				histSched = hist.DueDate
			}
			if histSched > minExclusive {
				minExclusive = histSched
			}
		} else if !errors.Is(hErr, sql.ErrNoRows) {
			return sqlcgen.Task{}, false, hErr
		}
		nextDue, err = nextBirthdayOccurrence(month, day, minExclusive, false)
		if err != nil {
			return sqlcgen.Task{}, false, err
		}
		retStr, rErr := computeFollowReturnDate(nextDue, completedDay, t.FollowShowDaysBefore, weekStart)
		if rErr != nil {
			return sqlcgen.Task{}, false, rErr
		}
		newStartDate = sql.NullString{}
		newReturnDate = sql.NullString{String: retStr, Valid: true}
	} else {
		nextDue, err = nextBirthdayOccurrence(month, day, today, true)
		if err != nil {
			return sqlcgen.Task{}, false, err
		}
		if !t.CompletedAt.Valid {
			newStartDate = computeFollowStartDate(nextDue, t.FollowShowDaysBefore)
		}
	}

	newDueDate := sql.NullString{String: nextDue, Valid: true}
	newDueTime := sql.NullString{}
	newSchedDate := newDueDate
	newSchedTime := sql.NullString{}

	reminderKind, reminderOffset, reminderTime, rErr := resolveReminderOnScheduleChange(
		defaults,
		t.DueDate, t.DueTime,
		t.ReminderKind, t.ReminderOffsetMinutes, t.ReminderTime,
		newDueDate, newDueTime,
		nil,
	)
	if rErr != nil {
		return sqlcgen.Task{}, false, rErr
	}

	unchanged := t.DueDate == newDueDate &&
		t.DueTime == newDueTime &&
		t.ScheduledDueDate == newSchedDate &&
		t.ScheduledDueTime == newSchedTime &&
		t.StartDate == newStartDate &&
		t.ReturnDate == newReturnDate &&
		t.ReminderKind == reminderKind &&
		t.ReminderOffsetMinutes == reminderOffset &&
		t.ReminderTime == reminderTime
	if unchanged {
		return t, false, nil
	}

	updated, sErr := q.SyncBirthdayFollowingTaskSchedule(ctx, sqlcgen.SyncBirthdayFollowingTaskScheduleParams{
		DueDate:               newDueDate,
		DueTime:               newDueTime,
		ScheduledDueDate:      newSchedDate,
		ScheduledDueTime:      newSchedTime,
		StartDate:             newStartDate,
		ReturnDate:            newReturnDate,
		ReminderKind:          reminderKind,
		ReminderOffsetMinutes: reminderOffset,
		ReminderTime:          reminderTime,
		UpdatedAt:             nowStr,
		WorkspaceID:           workspaceID,
		ID:                    t.ID,
	})
	if sErr != nil {
		return sqlcgen.Task{}, false, fmt.Errorf("tasks: sync birthday-following task schedule: %w", sErr)
	}

	if newDueDate != t.DueDate || newDueTime != t.DueTime ||
		reminderKind != t.ReminderKind || reminderOffset != t.ReminderOffsetMinutes || reminderTime != t.ReminderTime {
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, t.ID); err != nil {
			return sqlcgen.Task{}, false, err
		}
	}
	if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
		return sqlcgen.Task{}, false, err
	}
	return updated, true, nil
}

// reconcileBirthdayFollowOnReactivateTx re-checks a birthday-following task
// when it is unarchived or restored from Trash: if the followed Contact was
// deleted or its birthday was removed while the task was inactive, the task is
// detached and flagged follow_event_deleted = true; if the birthday moved, its
// schedule is synced to the current birthday.
func (s *Service) reconcileBirthdayFollowOnReactivateTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	row sqlcgen.Task,
	nowStr string,
) (sqlcgen.Task, error) {
	if row.FollowKind != FollowKindBirthday {
		return row, nil
	}
	if !row.FollowContactID.Valid || strings.TrimSpace(row.FollowContactID.String) == "" {
		detached, err := q.DetachBirthdayFollowingTask(ctx, sqlcgen.DetachBirthdayFollowingTaskParams{
			FollowEventDeleted: 1,
			UpdatedAt:          nowStr,
			WorkspaceID:        workspaceID,
			ID:                 row.ID,
		})
		if err != nil {
			return sqlcgen.Task{}, fmt.Errorf("tasks: detach orphaned birthday task on reactivate: %w", err)
		}
		if err := s.syncTaskDAVTx(ctx, q, detached, false); err != nil {
			return sqlcgen.Task{}, err
		}
		return detached, nil
	}
	contact, err := q.GetFollowContactByID(ctx, sqlcgen.GetFollowContactByIDParams{
		WorkspaceID: workspaceID,
		ID:          row.FollowContactID.String,
	})
	if errors.Is(err, sql.ErrNoRows) {
		detached, dErr := q.DetachBirthdayFollowingTask(ctx, sqlcgen.DetachBirthdayFollowingTaskParams{
			FollowEventDeleted: 1,
			UpdatedAt:          nowStr,
			WorkspaceID:        workspaceID,
			ID:                 row.ID,
		})
		if dErr != nil {
			return sqlcgen.Task{}, fmt.Errorf("tasks: detach deleted-contact birthday task on reactivate: %w", dErr)
		}
		if err := s.syncTaskDAVTx(ctx, q, detached, false); err != nil {
			return sqlcgen.Task{}, err
		}
		return detached, nil
	}
	if err != nil {
		return sqlcgen.Task{}, fmt.Errorf("tasks: load followed contact on reactivate: %w", err)
	}
	month, day := contacts.Birthday(contact.Card)
	if day == 0 {
		detached, dErr := q.DetachBirthdayFollowingTask(ctx, sqlcgen.DetachBirthdayFollowingTaskParams{
			FollowEventDeleted: 1,
			UpdatedAt:          nowStr,
			WorkspaceID:        workspaceID,
			ID:                 row.ID,
		})
		if dErr != nil {
			return sqlcgen.Task{}, fmt.Errorf("tasks: detach birthday-removed task on reactivate: %w", dErr)
		}
		if err := s.syncTaskDAVTx(ctx, q, detached, false); err != nil {
			return sqlcgen.Task{}, err
		}
		return detached, nil
	}
	weekStart := s.resolveWeekStart(ctx, workspaceID)
	defaults := s.resolveReminderDefaults(ctx, workspaceID)
	updated, _, sErr := s.syncSingleBirthdayFollowingTaskTx(ctx, q, workspaceID, row, month, day, weekStart, defaults, nowStr)
	if sErr != nil {
		return sqlcgen.Task{}, sErr
	}
	return updated, nil
}

// OnContactsMergedTx implements contacts.ContactFollowHook. Before MergeContacts
// deletes duplicate Contacts, any Task following a duplicate's birthday is
// rebound to survivor (and synced to survivor's birthday, with a survivor link
// added if missing) so merging duplicate Contacts never falsely flags tasks as
// deleted.
func (s *Service) OnContactsMergedTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	_ contacts.Origin,
	survivor sqlcgen.Contact,
	duplicates []sqlcgen.Contact,
) error {
	if len(duplicates) == 0 {
		return nil
	}
	dupIDs := make([]sql.NullString, 0, len(duplicates))
	for _, d := range duplicates {
		if d.ID != "" && d.ID != survivor.ID {
			dupIDs = append(dupIDs, sql.NullString{String: d.ID, Valid: true})
		}
	}
	if len(dupIDs) == 0 {
		return nil
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	if err := s.onContactsMergedWaitingTx(ctx, q, survivor, duplicates, nowStr); err != nil {
		return err
	}
	candidates, err := q.ListAllTasksFollowingContacts(ctx, sqlcgen.ListAllTasksFollowingContactsParams{
		WorkspaceID: survivor.WorkspaceID,
		ContactIds:  dupIDs,
	})
	if err != nil {
		return fmt.Errorf("tasks: list tasks following merged contacts: %w", err)
	}
	if len(candidates) == 0 {
		return nil
	}

	month, day := contacts.Birthday(survivor.Card)
	weekStart := s.resolveWeekStart(ctx, survivor.WorkspaceID)
	defaults := s.resolveReminderDefaults(ctx, survivor.WorkspaceID)

	for _, t := range candidates {
		rebound, err := q.RebindBirthdayFollowingTaskContact(ctx, sqlcgen.RebindBirthdayFollowingTaskContactParams{
			FollowContactID: sql.NullString{String: survivor.ID, Valid: true},
			UpdatedAt:       nowStr,
			WorkspaceID:     survivor.WorkspaceID,
			ID:              t.ID,
		})
		if err != nil {
			return fmt.Errorf("tasks: rebind merged contact birthday task: %w", err)
		}
		// Archived or trashed tasks are rebound quietly and reconciled if later reactivated.
		if rebound.ArchivedAt.Valid || rebound.DeletedAt.Valid {
			continue
		}

		// Ensure the active task links to the surviving Contact as well.
		existingLinks, lErr := q.ListTaskLinksByTask(ctx, sqlcgen.ListTaskLinksByTaskParams{
			WorkspaceID: survivor.WorkspaceID,
			TaskID:      rebound.ID,
		})
		if lErr != nil {
			return fmt.Errorf("tasks: list links on merge rebind: %w", lErr)
		}
		hasSurvivorLink := false
		for _, el := range existingLinks {
			if el.TargetKind == LinkKindContact && el.TargetID == survivor.ID {
				hasSurvivorLink = true
				break
			}
		}
		if !hasSurvivorLink {
			incoming := make([]TaskLinkInput, 0, len(existingLinks)+1)
			for _, el := range existingLinks {
				incoming = append(incoming, TaskLinkInput{Kind: el.TargetKind, TargetID: el.TargetID})
			}
			incoming = append(incoming, TaskLinkInput{Kind: LinkKindContact, TargetID: survivor.ID})
			prepared, pErr := prepareTaskLinksTx(ctx, q, survivor.WorkspaceID, rebound.ID, incoming, existingLinks)
			if pErr != nil {
				return pErr
			}
			if err := replaceTaskLinksTx(ctx, q, survivor.WorkspaceID, rebound.ID, prepared, nowStr); err != nil {
				return err
			}
		}

		finalRow := rebound
		if day == 0 {
			finalRow, err = q.DetachBirthdayFollowingTask(ctx, sqlcgen.DetachBirthdayFollowingTaskParams{
				FollowEventDeleted: 1,
				UpdatedAt:          nowStr,
				WorkspaceID:        survivor.WorkspaceID,
				ID:                 rebound.ID,
			})
			if err != nil {
				return fmt.Errorf("tasks: detach merged task without survivor birthday: %w", err)
			}
			if err := s.syncTaskDAVTx(ctx, q, finalRow, false); err != nil {
				return err
			}
		} else {
			finalRow, _, err = s.syncSingleBirthdayFollowingTaskTx(ctx, q, survivor.WorkspaceID, rebound, month, day, weekStart, defaults, nowStr)
			if err != nil {
				return err
			}
		}
		if err := s.recordTaskChangeTx(ctx, q, survivor.WorkspaceID, finalRow.ID, finalRow.ParentID.String, TaskETag(finalRow.ID, finalRow.Version), wsync.OpUpsert); err != nil {
			return err
		}
	}
	return nil
}

// OnContactDeleteTx implements contacts.ContactFollowHook. It runs inside
// Contacts' canonical delete boundary across local HTTP delete, bulk delete,
// merge retirement, embedded CardDAV DELETE, Google/CardDAV provider sync
// removal, and whole Address Book delete / disconnect cascades.
//
//   - User-origin deletes with action="delete" soft-delete following Tasks
//     (and their Subtasks) to Trash.
//   - User-origin deletes with action="keep" detach following Tasks cleanly
//     without flagging follow_event_deleted.
//   - Default User-origin deletes (no explicit action), bulk/merge deletes,
//     CardDAV deletes, provider sync deletes, and whole Address Book deletes
//     detach following Tasks, preserve their last due date, set
//     follow_event_deleted = true, and emit workspace_changes + SSE.
func (s *Service) OnContactDeleteTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	origin contacts.Origin,
	row sqlcgen.Contact,
	action contacts.ContactFollowAction,
) error {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	if err := s.onContactDeleteWaitingTx(ctx, q, row, nowStr); err != nil {
		return err
	}
	candidates, err := q.ListActiveTasksFollowingContact(ctx, sqlcgen.ListActiveTasksFollowingContactParams{
		WorkspaceID: row.WorkspaceID,
		ContactID:   sql.NullString{String: row.ID, Valid: true},
	})
	if err != nil {
		return fmt.Errorf("tasks: list tasks following contact on delete: %w", err)
	}
	if len(candidates) == 0 {
		return nil
	}

	if origin.Kind() == contacts.OriginKindUser && action == contacts.ContactFollowActionDelete {
		for _, t := range candidates {
			if _, err := q.UpdateTaskFollowFields(ctx, sqlcgen.UpdateTaskFollowFieldsParams{
				FollowKind:           "",
				FollowEventID:        sql.NullString{},
				FollowEventUid:       sql.NullString{},
				FollowContactID:      sql.NullString{},
				FollowShowDaysBefore: sql.NullInt64{},
				FollowEventDeleted:   0,
				FollowTimezone:       "",
				WorkspaceID:          row.WorkspaceID,
				ID:                   t.ID,
			}); err != nil {
				return fmt.Errorf("tasks: clear birthday follow fields before trash: %w", err)
			}
			deleted, err := q.SoftDeleteTaskTree(ctx, sqlcgen.SoftDeleteTaskTreeParams{
				DeletedAt:   sql.NullString{String: nowStr, Valid: true},
				UpdatedAt:   nowStr,
				WorkspaceID: row.WorkspaceID,
				ID:          t.ID,
				ParentID:    sql.NullString{String: t.ID, Valid: true},
			})
			if err != nil {
				return fmt.Errorf("tasks: soft delete birthday-following task: %w", err)
			}
			deletedIDs := make([]string, 0, len(deleted))
			for _, item := range deleted {
				deletedIDs = append(deletedIDs, item.ID)
				if err := s.clearTaskReminderPushesTx(ctx, q, row.WorkspaceID, item.ID); err != nil {
					return err
				}
				if err := s.recordTaskChangeTx(ctx, q, row.WorkspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version), wsync.OpDelete); err != nil {
					return err
				}
			}
			if err := s.markTaskIDsDeletedDAVTx(ctx, q, row.WorkspaceID, deletedIDs...); err != nil {
				return err
			}
			if _, err := s.notifyWaitingTasksForBlockersTx(ctx, q, row.WorkspaceID, nowStr, deletedIDs...); err != nil {
				return err
			}
		}
		return nil
	}

	flagDeleted := int64(1)
	if origin.Kind() == contacts.OriginKindUser && action == contacts.ContactFollowActionKeep {
		flagDeleted = 0
	}
	for _, t := range candidates {
		updated, err := q.DetachBirthdayFollowingTask(ctx, sqlcgen.DetachBirthdayFollowingTaskParams{
			FollowEventDeleted: flagDeleted,
			UpdatedAt:          nowStr,
			WorkspaceID:        row.WorkspaceID,
			ID:                 t.ID,
		})
		if err != nil {
			return fmt.Errorf("tasks: detach birthday-following task on contact delete: %w", err)
		}
		if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
			return err
		}
		if err := s.recordTaskChangeTx(ctx, q, row.WorkspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
			return err
		}
	}
	return nil
}

// attachBirthdayFollowInfoTx resolves TargetTitle and marks Repeating +
// HasRecurrence in batch for all Tasks in targets that actively follow a
// Contact's birthday.
func (s *Service) attachBirthdayFollowInfoTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, targets ...*TaskResource) error {
	if len(targets) == 0 {
		return nil
	}
	var (
		all        []*TaskResource
		contactIDs []string
		seenID     = make(map[string]struct{})
	)
	collect := func(t *TaskResource) {
		if t == nil || t.Follow == nil || t.Follow.Kind != FollowKindBirthday {
			return
		}
		t.Follow.Repeating = true
		t.HasRecurrence = true
		all = append(all, t)
		if t.Follow.ContactID != nil && *t.Follow.ContactID != "" {
			if _, ok := seenID[*t.Follow.ContactID]; !ok {
				seenID[*t.Follow.ContactID] = struct{}{}
				contactIDs = append(contactIDs, *t.Follow.ContactID)
			}
		}
	}
	for _, t := range targets {
		collect(t)
		for i := range t.Subtasks {
			collect(&t.Subtasks[i])
		}
	}
	if len(all) == 0 || len(contactIDs) == 0 {
		return nil
	}

	rows, err := q.ListFollowContactsByIDs(ctx, sqlcgen.ListFollowContactsByIDsParams{
		WorkspaceID: workspaceID,
		ContactIds:  contactIDs,
	})
	if err != nil {
		return fmt.Errorf("tasks: load followed contacts by ID: %w", err)
	}
	byID := make(map[string]sqlcgen.ListFollowContactsByIDsRow, len(rows))
	for _, r := range rows {
		byID[r.ID] = r
	}
	for _, t := range all {
		if t.Follow.ContactID != nil {
			if c, ok := byID[*t.Follow.ContactID]; ok {
				title := contacts.BirthdaySummary(c.FirstName, c.LastName, c.Organization, c.Card)
				t.Follow.TargetTitle = &title
			}
		}
	}
	return nil
}
