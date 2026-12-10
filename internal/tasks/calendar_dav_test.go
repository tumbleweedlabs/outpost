package tasks_test

import (
	"context"
	"database/sql"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

type taskDAVHarness struct {
	store     *db.Store
	clk       *clock.FakeClock
	svc       *tasks.Service
	principal *authctx.Principal
	inboxID   string
	doneID    string
	tzMu      sync.RWMutex
	tz        string
}

func (h *taskDAVHarness) setTimezone(tz string) {
	h.tzMu.Lock()
	defer h.tzMu.Unlock()
	h.tz = tz
}

func (h *taskDAVHarness) getTimezone() string {
	h.tzMu.RLock()
	defer h.tzMu.RUnlock()
	return h.tz
}

func newTaskDAVHarness(t *testing.T, now time.Time) *taskDAVHarness {
	t.Helper()
	ctx := t.Context()
	clk := clock.NewFake(now)
	store, err := db.Open(ctx, db.OpenOptions{DataDir: t.TempDir(), Clock: clk})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("db.Migrate: %v", err)
	}

	h := &taskDAVHarness{store: store, clk: clk}
	svc, err := tasks.NewService(tasks.Options{
		Store:             store,
		Clock:             clk,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
		Timezone: func(context.Context, string) (string, error) {
			return h.getTimezone(), nil
		},
	})
	if err != nil {
		t.Fatalf("tasks.NewService: %v", err)
	}
	h.svc = svc

	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(clk.Now().UTC())
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:          userID,
			Email:       "alice@example.test",
			Username:    "alice",
			DisplayName: "Alice",
			Status:      "active",
			StorageSlug: "alice",
			CreatedAt:   nowStr,
			UpdatedAt:   nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := tasks.ProvisionNewTx(ctx, q, clk, wsID)
		return err
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	cols, err := store.Queries().ListTaskColumns(ctx, wsID)
	if err != nil {
		t.Fatalf("ListTaskColumns: %v", err)
	}
	for _, c := range cols {
		switch c.Role {
		case tasks.ColumnRoleInbox:
			h.inboxID = c.ID
		case tasks.ColumnRoleDone:
			h.doneID = c.ID
		}
	}
	h.principal = &authctx.Principal{
		UserID:      userID,
		WorkspaceID: wsID,
		AuthKind:    authctx.AuthKindSession,
	}
	return h
}

func TestProjectTaskDAVFormatsAndVisibility(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	baseID := id.MustNew(id.PrefixTask)

	makeRow := func() sqlcgen.Task {
		return sqlcgen.Task{
			ID:          baseID,
			WorkspaceID: "ws_test",
			TaskNumber:  7,
			Title:       "Submit quarterly report",
			Description: "**Urgent**: check [[Q4 Plan|Q4 metrics]]\n- Item A\n- Item B",
			DueDate:     sql.NullString{String: "2026-12-09", Valid: true},
		}
	}

	// 1. Date-only task -> all-day VEVENT with next-day DTEND, TRANSP:TRANSPARENT, T-07 + plain-text notes.
	row := makeRow()
	m, ok := tasks.ProjectTaskDAV(row, false, "", now)
	if !ok {
		t.Fatal("expected date-only task to project")
	}
	if m.Name != baseID+".ics" || m.UID != "outpost-task-"+baseID+"@outpost.local" {
		t.Fatalf("unexpected name/uid: %+v", m)
	}
	for _, want := range []string{
		"BEGIN:VCALENDAR\r\n",
		"VERSION:2.0\r\n",
		"PRODID:-//Outpost//Tasks//EN\r\n",
		"BEGIN:VEVENT\r\n",
		"UID:outpost-task-" + baseID + "@outpost.local\r\n",
		"DTSTART;VALUE=DATE:20261209\r\n",
		"DTEND;VALUE=DATE:20261210\r\n",
		"SUMMARY:Submit quarterly report\r\n",
		"TRANSP:TRANSPARENT\r\n",
		"END:VEVENT\r\n",
		"END:VCALENDAR\r\n",
	} {
		if !strings.Contains(m.ICal, want) {
			t.Fatalf("date-only VEVENT missing %q:\n%s", want, m.ICal)
		}
	}
	unfolded := strings.ReplaceAll(m.ICal, "\r\n ", "")
	if !strings.Contains(unfolded, `DESCRIPTION:T-07\n\nUrgent: check Q4 metrics`) {
		t.Fatalf("expected T-07 + plain-text notes in DESCRIPTION:\n%s", unfolded)
	}
	if strings.Contains(unfolded, "**Urgent**") || strings.Contains(unfolded, "[[") {
		t.Fatalf("markdown syntax leaked into DESCRIPTION:\n%s", unfolded)
	}
	if strings.Contains(m.ICal, "BEGIN:VTIMEZONE") {
		t.Fatalf("date-only task must not include VTIMEZONE:\n%s", m.ICal)
	}

	// Unrelated fields (Priority/Position) must not change ETag.
	row2 := makeRow()
	row2.Priority = "high"
	row2.Position = "zzzz"
	m2, ok := tasks.ProjectTaskDAV(row2, false, "", now)
	if !ok || m2.ETag != m.ETag {
		t.Fatalf("unrelated fields changed ETag: %q vs %q", m.ETag, m2.ETag)
	}

	// 2. Timed task with empty calendar_timezone ("Browser time zone") -> RFC 5545 floating local time, +30m, midnight wrap.
	timed := makeRow()
	timed.DueTime = sql.NullString{String: "23:45", Valid: true}
	mf, ok := tasks.ProjectTaskDAV(timed, false, "", now)
	if !ok {
		t.Fatal("expected floating timed task to project")
	}
	for _, want := range []string{
		"DTSTART:20261209T234500\r\n",
		"DTEND:20261210T001500\r\n",
	} {
		if !strings.Contains(mf.ICal, want) {
			t.Fatalf("floating timed VEVENT missing %q:\n%s", want, mf.ICal)
		}
	}
	if strings.Contains(mf.ICal, "TZID") || strings.Contains(mf.ICal, "BEGIN:VTIMEZONE") {
		t.Fatalf("floating timed task must not emit TZID or VTIMEZONE:\n%s", mf.ICal)
	}

	// 3. Timed task with configured IANA timezone -> TZID + VTIMEZONE, +30m.
	mtz, ok := tasks.ProjectTaskDAV(timed, false, "America/New_York", now)
	if !ok {
		t.Fatal("expected TZID timed task to project")
	}
	for _, want := range []string{
		"BEGIN:VTIMEZONE\r\n",
		"TZID:America/New_York\r\n",
		"END:VTIMEZONE\r\n",
		"DTSTART;TZID=America/New_York:20261209T234500\r\n",
		"DTEND;TZID=America/New_York:20261210T001500\r\n",
	} {
		if !strings.Contains(mtz.ICal, want) {
			t.Fatalf("TZID timed VEVENT missing %q:\n%s", want, mtz.ICal)
		}
	}
	if mtz.ETag == mf.ETag {
		t.Fatalf("floating and TZID projections produced identical ETags: %q", mtz.ETag)
	}

	// 4. Timed task with explicit UTC timezone -> Z suffix, no VTIMEZONE.
	mutc, ok := tasks.ProjectTaskDAV(timed, false, "UTC", now)
	if !ok {
		t.Fatal("expected UTC timed task to project")
	}
	if !strings.Contains(mutc.ICal, "DTSTART:20261209T234500Z\r\n") ||
		!strings.Contains(mutc.ICal, "DTEND:20261210T001500Z\r\n") ||
		strings.Contains(mutc.ICal, "BEGIN:VTIMEZONE") {
		t.Fatalf("unexpected UTC timed VEVENT:\n%s", mutc.ICal)
	}

	// 5. Completed today -> "✓ " prefix; timezone boundary respected.
	// Completed at 2026-12-09T02:00:00Z:
	//   - In UTC (now 2026-12-09T10:00:00Z): completed today -> visible with "✓ ".
	//   - In America/Los_Angeles (UTC-8, now 2026-12-09T02:00:00-08:00 = 2026-12-09, completed at 2026-12-08 18:00-08:00): completed yesterday -> excluded!
	doneRow := makeRow()
	doneRow.CompletedAt = sql.NullString{String: "2026-12-09T02:00:00Z", Valid: true}
	mdUTC, ok := tasks.ProjectTaskDAV(doneRow, false, "", now)
	if !ok || !strings.Contains(mdUTC.ICal, "SUMMARY:✓ Submit quarterly report\r\n") {
		t.Fatalf("completed-today in UTC = (%v, %q)", ok, mdUTC.ICal)
	}
	if _, ok := tasks.ProjectTaskDAV(doneRow, false, "America/Los_Angeles", now); ok {
		t.Fatal("task completed yesterday in America/Los_Angeles must be excluded")
	}

	// 6. Finished repeating task waiting for return_date > today -> excluded; return_date <= today -> open (no "✓ ").
	recWait := makeRow()
	recWait.CompletedAt = sql.NullString{String: "2026-12-09T09:00:00Z", Valid: true}
	recWait.ReturnDate = sql.NullString{String: "2026-12-10", Valid: true}
	if _, ok := tasks.ProjectTaskDAV(recWait, false, "", now); ok {
		t.Fatal("finished repeating task with return_date > today must be excluded")
	}
	recArrived := recWait
	recArrived.ReturnDate = sql.NullString{String: "2026-12-09", Valid: true}
	mRet, ok := tasks.ProjectTaskDAV(recArrived, false, "", now)
	if !ok || strings.Contains(mRet.Summary, "✓ ") {
		t.Fatalf("returned repeating task = (%v, %q), want open without checkmark", ok, mRet.Summary)
	}

	// 7. Subtask of returned recurring parent is effectively open even when completed earlier.
	oldSub := makeRow()
	oldSub.CompletedAt = sql.NullString{String: "2026-12-01T09:00:00Z", Valid: true}
	if _, ok := tasks.ProjectTaskDAV(oldSub, false, "", now); ok {
		t.Fatal("old completed subtask without returned parent must be excluded")
	}
	mSubRet, ok := tasks.ProjectTaskDAV(oldSub, true, "", now)
	if !ok || strings.Contains(mSubRet.Summary, "✓ ") {
		t.Fatalf("subtask of returned parent = (%v, %q), want open", ok, mSubRet.Summary)
	}

	// 8. Archived, deleted, or undated tasks are always excluded.
	arch := makeRow()
	arch.ArchivedAt = sql.NullString{String: "2026-12-09T09:00:00Z", Valid: true}
	if _, ok := tasks.ProjectTaskDAV(arch, false, "", now); ok {
		t.Fatal("archived task must be excluded")
	}
	del := makeRow()
	del.DeletedAt = sql.NullString{String: "2026-12-09T09:00:00Z", Valid: true}
	if _, ok := tasks.ProjectTaskDAV(del, false, "", now); ok {
		t.Fatal("deleted task must be excluded")
	}
	undated := makeRow()
	undated.DueDate = sql.NullString{}
	if _, ok := tasks.ProjectTaskDAV(undated, false, "", now); ok {
		t.Fatal("undated task must be excluded")
	}
}

func TestTasksWritePathsAndDailyRollover(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	day1 := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	h := newTaskDAVHarness(t, day1)
	ws := h.principal.WorkspaceID

	readState := func() virtualdav.State {
		t.Helper()
		st, err := virtualdav.ReadStateTx(ctx, h.store.Queries(), ws, virtualdav.KindTasks)
		if err != nil {
			t.Fatalf("ReadStateTx: %v", err)
		}
		return st
	}
	readChange := func(taskID string) (sqlcgen.VirtualDavChange, bool) {
		t.Helper()
		ch, err := h.store.Queries().GetVirtualDAVChange(ctx, sqlcgen.GetVirtualDAVChangeParams{
			WorkspaceID: ws, Kind: virtualdav.KindTasks, Name: tasks.TaskDAVName(taskID),
		})
		if err == sql.ErrNoRows {
			return sqlcgen.VirtualDavChange{}, false
		}
		if err != nil {
			t.Fatalf("GetVirtualDAVChange(%s): %v", taskID, err)
		}
		return ch, true
	}

	dueDay1 := "2026-12-09"
	dueDay2 := "2026-12-10"
	timeStr := "14:00"

	// 1. Create undated task -> no virtual_dav_changes row, rev stays 0.
	var undated tasks.TaskResource
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		undated, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{Title: "Undated"})
		return err
	}); err != nil {
		t.Fatalf("create undated: %v", err)
	}
	if _, ok := readChange(undated.ID); ok || readState().Revision != 0 {
		t.Fatalf("undated task should not touch virtualdav: state=%+v", readState())
	}

	// 2. Create dated task -> live entry, rev=1.
	var t1 tasks.TaskResource
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		t1, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:   "Ship feature",
			DueDate: &dueDay1,
			DueTime: &timeStr,
		})
		return err
	}); err != nil {
		t.Fatalf("create dated task: %v", err)
	}
	ch1, ok := readChange(t1.ID)
	if !ok || ch1.Deleted || ch1.Etag == "" || readState().Revision != 1 {
		t.Fatalf("create dated task failed to sync: ch=%+v ok=%v state=%+v", ch1, ok, readState())
	}

	// 3. Unrelated priority edit -> ETag unchanged, revision stays 1.
	high := "high"
	t1, err := h.svc.UpdateTask(ctx, h.principal, t1.ID, tasks.UpdateTaskParams{
		Priority: &high,
		IfMatch:  t1.ETag,
	})
	if err != nil {
		t.Fatalf("unrelated UpdateTask: %v", err)
	}
	if st := readState(); st.Revision != 1 {
		t.Fatalf("unrelated priority update bumped revision to %d", st.Revision)
	}

	// 4. Snooze -> ETag changes, revision bumps.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		t1, err = h.svc.SnoozeTaskTx(ctx, q, ws, t1.ID, tasks.SnoozeTaskParams{
			DueDate: dueDay2,
			IfMatch: t1.ETag,
		})
		return err
	}); err != nil {
		t.Fatalf("SnoozeTaskTx: %v", err)
	}
	chSnooze, _ := readChange(t1.ID)
	if chSnooze.Etag == ch1.Etag || readState().Revision != 2 {
		t.Fatalf("snooze did not update ETag/rev: ch=%+v state=%+v", chSnooze, readState())
	}

	// 5. Complete t1 today -> still live with updated ETag ("✓ " prefix).
	var completed tasks.CompleteTaskResource
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		completed, err = h.svc.CompleteTaskTx(ctx, q, ws, t1.ID, t1.ETag, "")
		return err
	}); err != nil {
		t.Fatalf("CompleteTaskTx: %v", err)
	}
	chDone, _ := readChange(t1.ID)
	if chDone.Deleted || chDone.Etag == chSnooze.Etag {
		t.Fatalf("completing today should stay live with new ETag: %+v", chDone)
	}

	// 6. Create daily recurring task + dated subtask, then complete parent -> parent waiting (tombstoned!), subtask completed today (live!).
	var recParent, recSub tasks.TaskResource
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		recParent, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:      "Daily standup",
			DueDate:    &dueDay1,
			Recurrence: &tasks.TaskRecurrenceInput{Frequency: tasks.RecurrenceDaily, Interval: 1},
		})
		if err != nil {
			return err
		}
		recSub, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:    "Post standup notes",
			ParentID: recParent.ID,
			DueDate:  &dueDay1,
		})
		return err
	}); err != nil {
		t.Fatalf("create recurring parent+subtask: %v", err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.CompleteTaskTx(ctx, q, ws, recParent.ID, recParent.ETag, "")
		return err
	}); err != nil {
		t.Fatalf("complete recurring parent: %v", err)
	}
	if chRec, ok := readChange(recParent.ID); !ok || !chRec.Deleted {
		t.Fatalf("waiting recurring parent must be tombstoned until return_date: ch=%+v ok=%v", chRec, ok)
	}
	if chSub, ok := readChange(recSub.ID); !ok || chSub.Deleted {
		t.Fatalf("cascaded subtask completed today should still be live today: ch=%+v ok=%v", chSub, ok)
	}

	// 7. Run initial rollover on day 1 -> sets last_date = 2026-12-09. Second call on day 1 is a pure no-op.
	if err := h.svc.EnsureTasksDAVRollover(ctx, ws, "", nil); err != nil {
		t.Fatalf("EnsureTasksDAVRollover day 1: %v", err)
	}
	stDay1 := readState()
	if stDay1.LastDate != "2026-12-09" {
		t.Fatalf("day 1 last_date = %q, want 2026-12-09", stDay1.LastDate)
	}
	h.clk.Advance(time.Hour)
	if err := h.svc.EnsureTasksDAVRollover(ctx, ws, "", nil); err != nil {
		t.Fatalf("repeat EnsureTasksDAVRollover day 1: %v", err)
	}
	if stRepeat := readState(); stRepeat != stDay1 {
		t.Fatalf("same-day repeat rollover wrote DB: %+v -> %+v", stDay1, stRepeat)
	}

	// 8. Advance past midnight to day 2 -> rollover tombstones yesterday's completed t1 AND brings back recParent (and reopens recSub without checkmark)!
	h.clk.Set(time.Date(2026, 12, 10, 1, 0, 0, 0, time.UTC))
	if err := h.svc.EnsureTasksDAVRollover(ctx, ws, "", nil); err != nil {
		t.Fatalf("EnsureTasksDAVRollover day 2: %v", err)
	}
	stDay2 := readState()
	if stDay2.LastDate != "2026-12-10" || stDay2.Revision <= stDay1.Revision {
		t.Fatalf("day 2 rollover state = %+v (prev %+v)", stDay2, stDay1)
	}
	if chT1, ok := readChange(t1.ID); !ok || !chT1.Deleted {
		t.Fatalf("yesterday's completed task t1 not tombstoned on rollover: ch=%+v ok=%v", chT1, ok)
	}
	if chRec, ok := readChange(recParent.ID); !ok || chRec.Deleted {
		t.Fatalf("returned recurring parent not re-added on rollover: ch=%+v ok=%v", chRec, ok)
	}
	memberSub, err := tasks.TaskDAVMemberTx(ctx, h.store.Queries(), ws, tasks.TaskDAVName(recSub.ID), "", h.clk.Now())
	if err != nil || strings.Contains(memberSub.Summary, "✓ ") {
		t.Fatalf("returned parent's subtask on day 2 = (%+v, %v), want open without checkmark", memberSub, err)
	}

	// Repeat call on day 2 is strictly a no-op (updated_at unchanged).
	h.clk.Advance(2 * time.Hour)
	if err := h.svc.EnsureTasksDAVRollover(ctx, ws, "", nil); err != nil {
		t.Fatalf("repeat EnsureTasksDAVRollover day 2: %v", err)
	}
	if stRepeat2 := readState(); stRepeat2 != stDay2 {
		t.Fatalf("day 2 repeat rollover wrote DB: %+v -> %+v", stDay2, stRepeat2)
	}

	// 9. Trash and restore -> tombstoned on trash, live again on restore.
	_ = completed
	if err := h.svc.DeleteTask(ctx, h.principal, recParent.ID, ""); err != nil {
		t.Fatalf("DeleteTask: %v", err)
	}
	if ch, ok := readChange(recParent.ID); !ok || !ch.Deleted {
		t.Fatalf("DeleteTask did not tombstone recParent: ch=%+v ok=%v", ch, ok)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.RestoreTaskTx(ctx, q, ws, recParent.ID, "")
		return err
	}); err != nil {
		t.Fatalf("RestoreTaskTx: %v", err)
	}
	if ch, ok := readChange(recParent.ID); !ok || ch.Deleted {
		t.Fatalf("RestoreTaskTx did not revive recParent: ch=%+v ok=%v", ch, ok)
	}

	// 10. Archive and unarchive -> tombstoned on archive, live again on unarchive.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.ArchiveTaskTx(ctx, q, ws, recParent.ID, "")
		return err
	}); err != nil {
		t.Fatalf("ArchiveTaskTx: %v", err)
	}
	if ch, ok := readChange(recParent.ID); !ok || !ch.Deleted {
		t.Fatalf("ArchiveTaskTx did not tombstone recParent: ch=%+v ok=%v", ch, ok)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.UnarchiveTaskTx(ctx, q, ws, recParent.ID, "")
		return err
	}); err != nil {
		t.Fatalf("UnarchiveTaskTx: %v", err)
	}
	if ch, ok := readChange(recParent.ID); !ok || ch.Deleted {
		t.Fatalf("UnarchiveTaskTx did not revive recParent: ch=%+v ok=%v", ch, ok)
	}
}

func TestBackfillTasksDAVIdempotent(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	h := newTaskDAVHarness(t, now)
	ws := h.principal.WorkspaceID
	nowStr := db.FormatTime(now)

	// Seed a legacy dated task directly in SQLite (simulating an upgraded DB from before the virtual_dav migration).
	tid := id.MustNew(id.PrefixTask)
	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO tasks (id, workspace_id, task_number, column_id, position, title, description, due_date, created_at, updated_at)
		 VALUES (?, ?, 1, ?, 'a0', 'Legacy Task', 'Pre-migration notes', '2026-12-09', ?, ?)`,
		tid, ws, h.inboxID, nowStr, nowStr); err != nil {
		t.Fatal(err)
	}

	if err := h.svc.BackfillTasksDAV(ctx); err != nil {
		t.Fatalf("BackfillTasksDAV: %v", err)
	}
	st1, err := virtualdav.ReadStateTx(ctx, h.store.Queries(), ws, virtualdav.KindTasks)
	if err != nil {
		t.Fatal(err)
	}
	if st1.Revision != 1 || st1.LastDate != "2026-12-09" {
		t.Fatalf("backfill state = %+v, want rev=1 last_date=2026-12-09", st1)
	}
	row, err := h.store.Queries().GetVirtualDAVChange(ctx, sqlcgen.GetVirtualDAVChangeParams{
		WorkspaceID: ws, Kind: virtualdav.KindTasks, Name: tasks.TaskDAVName(tid),
	})
	if err != nil || row.Deleted || row.Etag == "" {
		t.Fatalf("backfilled change = (%+v, %v)", row, err)
	}

	// Second call is a pure no-op.
	if err := h.svc.BackfillTasksDAV(ctx); err != nil {
		t.Fatalf("second BackfillTasksDAV: %v", err)
	}
	st2, err := virtualdav.ReadStateTx(ctx, h.store.Queries(), ws, virtualdav.KindTasks)
	if err != nil {
		t.Fatal(err)
	}
	if st2 != st1 {
		t.Fatalf("second backfill changed state: %+v -> %+v", st1, st2)
	}
}

// TestEveryTaskWritePrimitiveSyncsTasksDAV dynamically parses all SQL queries
// under internal/db/queries/*.sql that write to the tasks table and fails if
// any non-test function under internal/ invokes one (other than the explicit
// non-calendar-affecting allowlist) without routing through the shared
// virtualdav Tasks sync helper.
func TestEveryTaskWritePrimitiveSyncsTasksDAV(t *testing.T) {
	t.Parallel()

	internalRoot := filepath.Clean("..")

	// Queries that write to `tasks` but only touch fields outside the _tasks
	// CalDAV VEVENT projection (version/updated_at, column_id, previous_column_id,
	// position, reminder fields, or follow metadata without schedule/return_date).
	nonCalendarTaskMutations := map[string]bool{
		"TouchTaskVersion":                         true,
		"TouchTaskRowVersion":                      true,
		"TouchTaskRow":                             true,
		"UpdateTaskReminder":                       true,
		"UpdateTaskFollowFields":                   true,
		"KeepTaskAfterEventDeleted":                true,
		"RebindBirthdayFollowingTaskContact":       true,
		"RebalanceTaskPosition":                    true,
		"UpdateSubtasksColumnByParent":             true,
		"TransferRemainingTasksInColumn":           true,
		"TransferOpenTrashedTopLevelTasksInColumn": true,
		"ClearPreviousColumnID":                    true,
	}

	// Discover every named sqlc query in internal/db/queries/*.sql that mutates `tasks`.
	nameRe := regexp.MustCompile(`^--\s*name:\s*([A-Za-z0-9_]+)\s*:`)
	writeTasksRe := regexp.MustCompile(`(?i)\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+tasks(\s|$)`)
	sqlFiles, err := filepath.Glob(filepath.Join(internalRoot, "db", "queries", "*.sql"))
	if err != nil {
		t.Fatalf("glob queries: %v", err)
	}
	rawMutations := make(map[string]bool)
	for _, sqlPath := range sqlFiles {
		raw, err := os.ReadFile(sqlPath)
		if err != nil {
			t.Fatalf("read %s: %v", sqlPath, err)
		}
		currentName := ""
		for _, line := range strings.Split(string(raw), "\n") {
			if m := nameRe.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
				currentName = m[1]
				continue
			}
			if currentName != "" && writeTasksRe.MatchString(line) {
				if !nonCalendarTaskMutations[currentName] {
					rawMutations[currentName] = true
				}
			}
		}
	}
	if len(rawMutations) < 25 {
		t.Fatalf("expected at least 25 calendar-affecting task SQL mutations discovered from .sql files, got %d (%v)", len(rawMutations), rawMutations)
	}

	taskSyncMethods := map[string]bool{
		"syncTaskDAVTx":           true,
		"SyncTaskDAVTx":           true,
		"syncTaskIDsDAVTx":        true,
		"SyncTaskIDsDAVTx":        true,
		"markTaskIDsDeletedDAVTx": true,
	}
	isTaskVirtualDAVCall := func(call *ast.CallExpr) bool {
		if ident, ok := call.Fun.(*ast.Ident); ok {
			return ident.Name == "syncTasksDAVTx" || taskSyncMethods[ident.Name]
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return false
		}
		if taskSyncMethods[sel.Sel.Name] {
			return true
		}
		if sel.Sel.Name == "MarkDeletedTx" {
			for _, arg := range call.Args {
				if argSel, ok := arg.(*ast.SelectorExpr); ok && argSel.Sel.Name == "KindTasks" {
					return true
				}
			}
		}
		return false
	}

	fset := token.NewFileSet()
	checked := 0
	err = filepath.WalkDir(internalRoot, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			rel, _ := filepath.Rel(internalRoot, path)
			if rel == filepath.Join("db", "sqlcgen") {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		rel, _ := filepath.Rel(internalRoot, path)
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			var mutations []string
			hasSync := false
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				if isTaskVirtualDAVCall(call) {
					hasSync = true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if rawMutations[sel.Sel.Name] {
					if ident, ok := sel.X.(*ast.Ident); ok && ident.Name == "q" {
						mutations = append(mutations, sel.Sel.Name)
					}
				}
				return true
			})
			if len(mutations) > 0 {
				checked++
				if !hasSync {
					t.Errorf("%s:%s calls %v without routing through Tasks virtualdav sync helper",
						rel, fn.Name.Name, mutations)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk internal/: %v", err)
	}
	if checked < 20 {
		t.Fatalf("expected at least 20 task write primitives checked across internal/, got %d", checked)
	}
}
