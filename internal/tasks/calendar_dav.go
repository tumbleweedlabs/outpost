package tasks

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

const (
	taskDAVScanBatch     = 64
	taskDAVDTStamp       = "20000101T000000Z"
	taskDAVTimedDuration = 30 * time.Minute
)

// TaskDAVMember is one projected VEVENT served from the built-in read-only
// Tasks CalDAV collection (_tasks).
type TaskDAVMember struct {
	TaskID  string
	Name    string
	UID     string
	Summary string
	ICal    string
	ETag    string
}

// TaskDAVName returns the CalDAV member filename for a Task or Subtask.
func TaskDAVName(taskID string) string {
	return virtualdav.MemberName(taskID)
}

// TaskDAVUID returns the stable RFC 5545 UID for a Task or Subtask.
func TaskDAVUID(taskID string) string {
	return "outpost-task-" + taskID + "@outpost.local"
}

// resolveDAVTimezone normalizes a Workspace's calendar_timezone preference for
// CalDAV _tasks projection. When calendarTZ is empty ("Browser time zone"),
// normTZ is "" (floating local time) while today/loc fall back to UTC for the
// server-side midnight boundary.
func resolveDAVTimezone(calendarTZ string, now time.Time) (normTZ, today string, loc *time.Location) {
	tz := strings.TrimSpace(calendarTZ)
	if tz != "" && tz != "Local" {
		if loaded, err := time.LoadLocation(tz); err == nil {
			return tz, now.In(loaded).Format("2006-01-02"), loaded
		}
	}
	return "", now.UTC().Format("2006-01-02"), time.UTC
}

func isParentReturned(parentCompletedAt, parentReturnDate sql.NullString, today string) bool {
	return parentCompletedAt.Valid && parentReturnDate.Valid && parentReturnDate.String <= today
}

func (s *Service) calendarTimezoneForDAV(ctx context.Context, workspaceID string) (string, error) {
	if s.timezone == nil {
		return "", nil
	}
	tz, err := s.timezone(ctx, workspaceID)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(tz), nil
}

// ProjectTaskDAV projects one Task or Subtask row into an RFC 5545 VEVENT
// matching ADR-0030's web Tasks calendar visibility rules, returning
// (zero, false) when the task should not appear on the Tasks calendar.
func ProjectTaskDAV(row sqlcgen.Task, parentReturned bool, calendarTZ string, now time.Time) (TaskDAVMember, bool) {
	if row.ArchivedAt.Valid || row.DeletedAt.Valid {
		return TaskDAVMember{}, false
	}
	if !row.DueDate.Valid {
		return TaskDAVMember{}, false
	}
	dueDateStr := strings.TrimSpace(row.DueDate.String)
	dueDate, err := time.Parse("2006-01-02", dueDateStr)
	if err != nil {
		return TaskDAVMember{}, false
	}

	normTZ, today, loc := resolveDAVTimezone(calendarTZ, now)
	completedToday := false
	rowReturned := IsReturnedRecurring(row, today)
	if row.CompletedAt.Valid && !rowReturned && !parentReturned {
		if row.ReturnDate.Valid && strings.TrimSpace(row.ReturnDate.String) != "" && row.ReturnDate.String > today {
			return TaskDAVMember{}, false
		}
		completedTS, err := time.Parse(time.RFC3339Nano, row.CompletedAt.String)
		if err != nil || completedTS.In(loc).Format("2006-01-02") != today {
			return TaskDAVMember{}, false
		}
		completedToday = true
	}

	summary := row.Title
	if completedToday {
		summary = "✓ " + summary
	}
	description := FormatRef(row.TaskNumber)
	if notes := taskDescriptionPlainText(row.Description); notes != "" {
		description += "\n\n" + notes
	}

	var dtStart, dtEnd, vtz string
	dueTimeStr := ""
	if row.DueTime.Valid {
		dueTimeStr = strings.TrimSpace(row.DueTime.String)
	}
	if dueTimeStr != "" {
		if parsedTime, tErr := time.Parse("15:04", dueTimeStr); tErr == nil {
			switch normTZ {
			case "":
				start := time.Date(dueDate.Year(), dueDate.Month(), dueDate.Day(), parsedTime.Hour(), parsedTime.Minute(), 0, 0, time.UTC)
				end := start.Add(taskDAVTimedDuration)
				dtStart = "DTSTART:" + start.Format("20060102T150405")
				dtEnd = "DTEND:" + end.Format("20060102T150405")
			case "UTC":
				start := time.Date(dueDate.Year(), dueDate.Month(), dueDate.Day(), parsedTime.Hour(), parsedTime.Minute(), 0, 0, time.UTC)
				end := start.Add(taskDAVTimedDuration)
				dtStart = "DTSTART:" + start.Format("20060102T150405Z")
				dtEnd = "DTEND:" + end.Format("20060102T150405Z")
			default:
				start := time.Date(dueDate.Year(), dueDate.Month(), dueDate.Day(), parsedTime.Hour(), parsedTime.Minute(), 0, 0, loc)
				end := start.Add(taskDAVTimedDuration)
				vtz = calendar.TimezoneDefinition(normTZ, start, end, false)
				if vtz != "" {
					dtStart = "DTSTART;TZID=" + normTZ + ":" + start.In(loc).Format("20060102T150405")
					dtEnd = "DTEND;TZID=" + normTZ + ":" + end.In(loc).Format("20060102T150405")
				} else {
					dtStart = "DTSTART:" + start.In(loc).Format("20060102T150405")
					dtEnd = "DTEND:" + end.In(loc).Format("20060102T150405")
				}
			}
		}
	}
	if dtStart == "" {
		start := time.Date(dueDate.Year(), dueDate.Month(), dueDate.Day(), 0, 0, 0, 0, time.UTC)
		end := start.AddDate(0, 0, 1)
		dtStart = "DTSTART;VALUE=DATE:" + start.Format("20060102")
		dtEnd = "DTEND;VALUE=DATE:" + end.Format("20060102")
	}

	uid := TaskDAVUID(row.ID)
	var out strings.Builder
	virtualdav.WriteICalLine(&out, "BEGIN:VCALENDAR")
	virtualdav.WriteICalLine(&out, "VERSION:2.0")
	virtualdav.WriteICalLine(&out, "PRODID:-//Outpost//Tasks//EN")
	if vtz != "" {
		out.WriteString(vtz)
	}
	virtualdav.WriteICalLine(&out, "BEGIN:VEVENT")
	virtualdav.WriteICalLine(&out, "UID:"+uid)
	virtualdav.WriteICalLine(&out, "DTSTAMP:"+taskDAVDTStamp)
	virtualdav.WriteICalLine(&out, dtStart)
	virtualdav.WriteICalLine(&out, dtEnd)
	virtualdav.WriteICalLine(&out, "SUMMARY:"+virtualdav.EscapeICalText(summary))
	virtualdav.WriteICalLine(&out, "DESCRIPTION:"+virtualdav.EscapeICalText(description))
	virtualdav.WriteICalLine(&out, "TRANSP:TRANSPARENT")
	virtualdav.WriteICalLine(&out, "END:VEVENT")
	virtualdav.WriteICalLine(&out, "END:VCALENDAR")

	raw := out.String()
	return TaskDAVMember{
		TaskID:  row.ID,
		Name:    TaskDAVName(row.ID),
		UID:     uid,
		Summary: summary,
		ICal:    raw,
		ETag:    virtualdav.ContentETag(raw),
	}, true
}

func taskFromDAVColumns(
	idVal, workspaceID string,
	taskNumber int64,
	parentID sql.NullString,
	title, description string,
	dueDate, dueTime, returnDate, completedAt, archivedAt, deletedAt sql.NullString,
) sqlcgen.Task {
	return sqlcgen.Task{
		ID:          idVal,
		WorkspaceID: workspaceID,
		TaskNumber:  taskNumber,
		ParentID:    parentID,
		Title:       title,
		Description: description,
		DueDate:     dueDate,
		DueTime:     dueTime,
		ReturnDate:  returnDate,
		CompletedAt: completedAt,
		ArchivedAt:  archivedAt,
		DeletedAt:   deletedAt,
	}
}

func parentReturnedTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Task, today string) (bool, error) {
	if !row.ParentID.Valid || !row.CompletedAt.Valid || row.ArchivedAt.Valid || row.DeletedAt.Valid || !row.DueDate.Valid {
		return false, nil
	}
	parent, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
		WorkspaceID: row.WorkspaceID,
		ID:          row.ParentID.String,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return IsReturnedRecurring(parent, today), nil
}

// TaskDAVMemberTx loads and projects one Task or Subtask VEVENT inside the
// caller's read transaction, returning sql.ErrNoRows when the member name is
// invalid, the task does not exist in workspaceID, or it is not calendar-visible.
func TaskDAVMemberTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, memberName, calendarTZ string, now time.Time) (TaskDAVMember, error) {
	taskID, ok := strings.CutSuffix(memberName, ".ics")
	if !ok || !id.IsValid(id.PrefixTask, taskID) {
		return TaskDAVMember{}, sql.ErrNoRows
	}
	row, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
		WorkspaceID: workspaceID,
		ID:          taskID,
	})
	if err != nil {
		return TaskDAVMember{}, err
	}
	_, today, _ := resolveDAVTimezone(calendarTZ, now)
	parentRet, err := parentReturnedTx(ctx, q, row, today)
	if err != nil {
		return TaskDAVMember{}, err
	}
	member, ok := ProjectTaskDAV(row, parentRet, calendarTZ, now)
	if !ok {
		return TaskDAVMember{}, sql.ErrNoRows
	}
	return member, nil
}

// WalkTaskDAVMembersTx streams every active projected task VEVENT in
// workspaceID (ordered by Task ID) inside the caller's read transaction,
// driving from virtual_dav_changes so undated, archived, and old completed
// tasks are never scanned.
func WalkTaskDAVMembersTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarTZ string, now time.Time, fn func(TaskDAVMember) error) error {
	_, today, _ := resolveDAVTimezone(calendarTZ, now)
	afterID := ""
	for {
		rows, err := q.ListActiveVirtualDAVTasks(ctx, sqlcgen.ListActiveVirtualDAVTasksParams{
			WorkspaceID: workspaceID,
			Kind:        virtualdav.KindTasks,
			AfterID:     afterID,
			ScanLimit:   taskDAVScanBatch,
		})
		if err != nil {
			return err
		}
		for _, r := range rows {
			taskRow := taskFromDAVColumns(
				r.ID, r.WorkspaceID, r.TaskNumber, r.ParentID,
				r.Title, r.Description,
				r.DueDate, r.DueTime, r.ReturnDate, r.CompletedAt, r.ArchivedAt, r.DeletedAt,
			)
			parentRet := isParentReturned(r.ParentCompletedAt, r.ParentReturnDate, today)
			if member, ok := ProjectTaskDAV(taskRow, parentRet, calendarTZ, now); ok {
				if err := fn(member); err != nil {
					return err
				}
			}
			afterID = r.ID
		}
		if len(rows) < taskDAVScanBatch {
			return nil
		}
	}
}

// SyncTaskDAVTx reconciles one Task or Subtask's projected _tasks entry inside
// the caller's write transaction.
func SyncTaskDAVTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Task, deleted bool, calendarTZ string, now time.Time) error {
	nowStr := db.FormatTime(now.UTC())
	name := TaskDAVName(row.ID)
	if deleted {
		_, err := virtualdav.MarkDeletedTx(ctx, q, row.WorkspaceID, virtualdav.KindTasks, name, nowStr)
		return err
	}
	_, today, _ := resolveDAVTimezone(calendarTZ, now)
	parentRet, err := parentReturnedTx(ctx, q, row, today)
	if err != nil {
		return err
	}
	member, ok := ProjectTaskDAV(row, parentRet, calendarTZ, now)
	_, err = virtualdav.SyncMemberTx(ctx, q, row.WorkspaceID, virtualdav.KindTasks, name, member.ETag, ok, nowStr)
	return err
}

// syncTaskDAVTx is the single shared virtual-DAV change-tracking helper invoked
// by every Tasks write primitive inside its WriteTx.
func (s *Service) syncTaskDAVTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Task, deleted bool) error {
	tz, err := s.calendarTimezoneForDAV(ctx, row.WorkspaceID)
	if err != nil {
		return err
	}
	return SyncTaskDAVTx(ctx, q, row, deleted, tz, s.clock.Now())
}

// SyncTaskIDsDAVTx reloads and reconciles each named Task or Subtask inside the
// caller's write transaction (used by bulk/subtask SQL mutations and maintenance
// hooks that return only IDs).
func (s *Service) SyncTaskIDsDAVTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, taskIDs ...string) error {
	return s.syncTaskIDsDAVTx(ctx, q, workspaceID, taskIDs...)
}

// syncTaskIDsDAVTx reloads and reconciles each named Task or Subtask inside the
// caller's write transaction (used by bulk/subtask SQL mutations that return
// only IDs).
func (s *Service) syncTaskIDsDAVTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, taskIDs ...string) error {
	if len(taskIDs) == 0 {
		return nil
	}
	tz, err := s.calendarTimezoneForDAV(ctx, workspaceID)
	if err != nil {
		return err
	}
	now := s.clock.Now()
	nowStr := db.FormatTime(now.UTC())
	for _, taskID := range taskIDs {
		row, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: workspaceID,
			ID:          taskID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			if _, mErr := virtualdav.MarkDeletedTx(ctx, q, workspaceID, virtualdav.KindTasks, TaskDAVName(taskID), nowStr); mErr != nil {
				return mErr
			}
			continue
		}
		if err != nil {
			return err
		}
		if err := SyncTaskDAVTx(ctx, q, row, false, tz, now); err != nil {
			return err
		}
	}
	return nil
}

// markTaskIDsDeletedDAVTx records tombstones for Tasks or Subtasks that are
// known to be removed from the Tasks calendar (archived, trashed, or purged).
func (s *Service) markTaskIDsDeletedDAVTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, taskIDs ...string) error {
	if len(taskIDs) == 0 {
		return nil
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	for _, taskID := range taskIDs {
		if _, err := virtualdav.MarkDeletedTx(ctx, q, workspaceID, virtualdav.KindTasks, TaskDAVName(taskID), nowStr); err != nil {
			return err
		}
	}
	return nil
}

func isVirtualDAVMissingTable(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "no such table: virtual_dav_collections") ||
		strings.Contains(msg, "no such table: virtual_dav_changes")
}

// EnsureTasksDAVRollover performs a pre-ReadTx check for workspaceID's _tasks
// virtual collection and runs a single small WriteTx at most once per day per
// Workspace when last_date != today (emitting tombstones for yesterday's
// completed tasks, adding newly returned recurring tasks, or reconciling after
// a calendar_timezone / epoch change). When last_date == today, it returns nil
// with zero database writes so all subsequent DAV polls stay strictly ReadTx.
//
// When readTZTx is non-nil, the WriteTx re-reads the Workspace's authoritative
// calendar_timezone inside the write transaction so a concurrent preference
// update can never race with rollover reconciliation.
func (s *Service) EnsureTasksDAVRollover(
	ctx context.Context,
	workspaceID, calendarTZ string,
	readTZTx func(ctx context.Context, q *sqlcgen.Queries) (string, error),
) error {
	now := s.clock.Now()
	_, today, _ := resolveDAVTimezone(calendarTZ, now)
	state, err := virtualdav.ReadStateTx(ctx, s.store.Queries(), workspaceID, virtualdav.KindTasks)
	if err != nil {
		return err
	}
	if state.LastDate == today {
		return nil
	}

	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		txTZ := calendarTZ
		if readTZTx != nil {
			var tzErr error
			txTZ, tzErr = readTZTx(ctx, q)
			if tzErr != nil {
				return tzErr
			}
		}
		_, txToday, _ := resolveDAVTimezone(txTZ, now)
		cur, err := virtualdav.ReadStateTx(ctx, q, workspaceID, virtualdav.KindTasks)
		if err != nil {
			return err
		}
		if cur.LastDate == txToday {
			return nil
		}
		nowStr := db.FormatTime(now.UTC())
		if cur.LastDate != "" && cur.LastDate < txToday {
			if err := rolloverTasksDAVDayTx(ctx, q, workspaceID, txTZ, txToday, now, nowStr); err != nil {
				return err
			}
		} else {
			if err := reconcileAllTasksDAVTx(ctx, q, workspaceID, txTZ, txToday, now, nowStr); err != nil {
				return err
			}
		}
		err = q.UpdateVirtualDAVLastDate(ctx, sqlcgen.UpdateVirtualDAVLastDateParams{
			WorkspaceID: workspaceID,
			Kind:        virtualdav.KindTasks,
			LastDate:    txToday,
			UpdatedAt:   nowStr,
		})
		if isVirtualDAVMissingTable(err) {
			return nil
		}
		return err
	})
}

func rolloverTasksDAVDayTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarTZ, today string, now time.Time, nowStr string) error {
	checkRows, err := q.ListVirtualDAVTasksNeedingRolloverCheck(ctx, sqlcgen.ListVirtualDAVTasksNeedingRolloverCheckParams{
		WorkspaceID: workspaceID,
		Kind:        virtualdav.KindTasks,
	})
	if isVirtualDAVMissingTable(err) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, r := range checkRows {
		if !r.TaskID.Valid {
			if _, err := virtualdav.MarkDeletedTx(ctx, q, workspaceID, virtualdav.KindTasks, r.Name, nowStr); err != nil {
				return err
			}
			continue
		}
		taskRow := taskFromDAVColumns(
			r.TaskID.String, workspaceID, r.TaskNumber.Int64, r.ParentID,
			r.Title.String, r.Description.String,
			r.DueDate, r.DueTime, r.ReturnDate, r.CompletedAt, r.ArchivedAt, r.DeletedAt,
		)
		parentRet := isParentReturned(r.ParentCompletedAt, r.ParentReturnDate, today)
		member, ok := ProjectTaskDAV(taskRow, parentRet, calendarTZ, now)
		if _, err := virtualdav.SyncMemberTx(ctx, q, workspaceID, virtualdav.KindTasks, r.Name, member.ETag, ok, nowStr); err != nil {
			return err
		}
	}

	returnedRows, err := q.ListReturnedVirtualDAVTaskCandidates(ctx, sqlcgen.ListReturnedVirtualDAVTaskCandidatesParams{
		WorkspaceID: workspaceID,
		Today:       sql.NullString{String: today, Valid: true},
	})
	if err != nil {
		return err
	}
	for _, r := range returnedRows {
		taskRow := taskFromDAVColumns(
			r.ID, r.WorkspaceID, r.TaskNumber, r.ParentID,
			r.Title, r.Description,
			r.DueDate, r.DueTime, r.ReturnDate, r.CompletedAt, r.ArchivedAt, r.DeletedAt,
		)
		parentRet := isParentReturned(r.ParentCompletedAt, r.ParentReturnDate, today)
		member, ok := ProjectTaskDAV(taskRow, parentRet, calendarTZ, now)
		if _, err := virtualdav.SyncMemberTx(ctx, q, workspaceID, virtualdav.KindTasks, TaskDAVName(r.ID), member.ETag, ok, nowStr); err != nil {
			return err
		}
	}
	return nil
}

func reconcileAllTasksDAVTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarTZ, today string, now time.Time, nowStr string) error {
	seen := make(map[string]struct{})
	afterID := ""
	for {
		rows, err := q.ListDatedActiveTasksForDAV(ctx, sqlcgen.ListDatedActiveTasksForDAVParams{
			WorkspaceID: workspaceID,
			AfterID:     afterID,
			ScanLimit:   taskDAVScanBatch,
		})
		if err != nil {
			return err
		}
		for _, r := range rows {
			name := TaskDAVName(r.ID)
			seen[name] = struct{}{}
			taskRow := taskFromDAVColumns(
				r.ID, r.WorkspaceID, r.TaskNumber, r.ParentID,
				r.Title, r.Description,
				r.DueDate, r.DueTime, r.ReturnDate, r.CompletedAt, r.ArchivedAt, r.DeletedAt,
			)
			parentRet := isParentReturned(r.ParentCompletedAt, r.ParentReturnDate, today)
			member, ok := ProjectTaskDAV(taskRow, parentRet, calendarTZ, now)
			if _, err := virtualdav.SyncMemberTx(ctx, q, workspaceID, virtualdav.KindTasks, name, member.ETag, ok, nowStr); err != nil {
				return err
			}
			afterID = r.ID
		}
		if len(rows) < taskDAVScanBatch {
			break
		}
	}

	activeNames, err := q.ListActiveVirtualDAVChangeNames(ctx, sqlcgen.ListActiveVirtualDAVChangeNamesParams{
		WorkspaceID: workspaceID,
		Kind:        virtualdav.KindTasks,
	})
	if isVirtualDAVMissingTable(err) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, name := range activeNames {
		if _, ok := seen[name]; ok {
			continue
		}
		if _, err := virtualdav.MarkDeletedTx(ctx, q, workspaceID, virtualdav.KindTasks, name, nowStr); err != nil {
			return err
		}
	}
	return nil
}

// BackfillTasksDAV populates virtual_dav_collections and virtual_dav_changes
// for any Workspace that holds Tasks from before the virtual_dav migration.
// It is idempotent and exits with zero writes when already backfilled (or when
// running against an older schema before the virtual_dav migration).
func (s *Service) BackfillTasksDAV(ctx context.Context) error {
	var tableCount int
	if err := s.store.Reader().QueryRowContext(ctx,
		`SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('tasks', 'virtual_dav_collections')`,
	).Scan(&tableCount); err != nil {
		return err
	}
	if tableCount < 2 {
		return nil
	}
	workspaces, err := s.store.Queries().ListWorkspacesNeedingVirtualDAVTasksBackfill(ctx, virtualdav.KindTasks)
	if err != nil || len(workspaces) == 0 {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		pending, err := q.ListWorkspacesNeedingVirtualDAVTasksBackfill(ctx, virtualdav.KindTasks)
		if err != nil {
			return err
		}
		now := s.clock.Now()
		nowStr := db.FormatTime(now.UTC())
		for _, wsID := range pending {
			tz, err := s.calendarTimezoneForDAV(ctx, wsID)
			if err != nil {
				return err
			}
			_, today, _ := resolveDAVTimezone(tz, now)
			if _, err := virtualdav.EnsureCollectionTx(ctx, q, wsID, virtualdav.KindTasks, nowStr); err != nil {
				return err
			}
			afterID := ""
			for {
				rows, err := q.ListDatedActiveTasksForDAV(ctx, sqlcgen.ListDatedActiveTasksForDAVParams{
					WorkspaceID: wsID,
					AfterID:     afterID,
					ScanLimit:   taskDAVScanBatch,
				})
				if err != nil {
					return err
				}
				for _, r := range rows {
					taskRow := taskFromDAVColumns(
						r.ID, r.WorkspaceID, r.TaskNumber, r.ParentID,
						r.Title, r.Description,
						r.DueDate, r.DueTime, r.ReturnDate, r.CompletedAt, r.ArchivedAt, r.DeletedAt,
					)
					parentRet := isParentReturned(r.ParentCompletedAt, r.ParentReturnDate, today)
					if member, ok := ProjectTaskDAV(taskRow, parentRet, tz, now); ok {
						if _, err := virtualdav.UpsertMemberTx(ctx, q, wsID, virtualdav.KindTasks, member.Name, member.ETag, nowStr); err != nil {
							return err
						}
					}
					afterID = r.ID
				}
				if len(rows) < taskDAVScanBatch {
					break
				}
			}
			if err := q.UpdateVirtualDAVLastDate(ctx, sqlcgen.UpdateVirtualDAVLastDateParams{
				WorkspaceID: wsID,
				Kind:        virtualdav.KindTasks,
				LastDate:    today,
				UpdatedAt:   nowStr,
			}); err != nil {
				return err
			}
		}
		return nil
	})
}
