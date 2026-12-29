package calendar

import (
	"context"
	"database/sql"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// explainPlanDB wraps *sql.DB as a sqlcgen.DBTX and captures the real SQLite
// EXPLAIN QUERY PLAN for every sqlc-generated query executed through it.
type explainPlanDB struct {
	db    *sql.DB
	plans []string
}

func (e *explainPlanDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return e.db.ExecContext(ctx, query, args...)
}

func (e *explainPlanDB) PrepareContext(ctx context.Context, query string) (*sql.Stmt, error) {
	return e.db.PrepareContext(ctx, query)
}

func (e *explainPlanDB) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	planRows, err := e.db.QueryContext(ctx, "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = planRows.Close() }()

	var details []string
	for planRows.Next() {
		var rowID, parent, notUsed int
		var detail string
		if err := planRows.Scan(&rowID, &parent, &notUsed, &detail); err != nil {
			return nil, err
		}
		details = append(details, detail)
	}
	if err := planRows.Err(); err != nil {
		return nil, err
	}
	_ = planRows.Close()
	e.plans = append(e.plans, strings.Join(details, "\n"))
	return e.db.QueryContext(ctx, query, args...) //nolint:sqlclosecheck // sqlcgen.DBTX wrapper returns rows to caller, which defers Close.
}

func (e *explainPlanDB) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	return e.db.QueryRowContext(ctx, query, args...)
}

func TestCalendarOccurrenceAndReminderQueryPlans(t *testing.T) {
	t.Parallel()

	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})
	wsID := id.MustNew(id.PrefixUser)
	cursorID := id.MustNew(id.PrefixEvent)

	cases := []struct {
		name      string
		run       func(context.Context, *sqlcgen.Queries) error
		wantIndex string
	}{
		{
			name: "occurrence_sources_initial",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := q.ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
					WorkspaceID:  wsID,
					AfterID:      "",
					ResumeSeries: false,
					LatestStart:  "2028-01-06",
					EarliestEnd:  "2026-12-30",
					PageSize:     256,
				})
				return err
			},
			wantIndex: "calendar_events_workspace_occurrence",
		},
		{
			name: "occurrence_sources_resumed",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := q.ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
					WorkspaceID:  wsID,
					AfterID:      cursorID,
					ResumeSeries: true,
					LatestStart:  "2028-01-06",
					EarliestEnd:  "2026-12-30",
					PageSize:     256,
				})
				return err
			},
			wantIndex: "calendar_events_workspace_occurrence",
		},
		{
			name: "reminder_sources_initial",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := q.ListCalendarReminderSources(ctx, sqlcgen.ListCalendarReminderSourcesParams{
					WorkspaceID:  wsID,
					AfterID:      "",
					ResumeSeries: false,
					LatestStart:  "2027-04-20",
					EarliestEnd:  "2027-02-01",
					PageSize:     256,
				})
				return err
			},
			wantIndex: "calendar_events_workspace_occurrence",
		},
		{
			name: "reminder_sources_resumed",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := q.ListCalendarReminderSources(ctx, sqlcgen.ListCalendarReminderSourcesParams{
					WorkspaceID:  wsID,
					AfterID:      cursorID,
					ResumeSeries: true,
					LatestStart:  "2027-04-20",
					EarliestEnd:  "2027-02-01",
					PageSize:     256,
				})
				return err
			},
			wantIndex: "calendar_events_workspace_occurrence",
		},
		{
			name: "workspace_calendar_occurrence_meta",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := q.ListWorkspaceCalendarOccurrenceMeta(ctx, wsID)
				return err
			},
			wantIndex: "SEARCH c USING INDEX",
		},
		{
			name: "workspace_calendar_event_invitations",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := q.ListWorkspaceCalendarEventInvitations(ctx, wsID)
				return err
			},
			wantIndex: "calendar_event_invitations_workspace",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := &explainPlanDB{db: store.Reader()}
			q := sqlcgen.New(recorder)
			if err := tc.run(t.Context(), q); err != nil {
				t.Fatalf("%s query failed: %v", tc.name, err)
			}
			if len(recorder.plans) != 1 {
				t.Fatalf("%s captured %d query plans, want 1", tc.name, len(recorder.plans))
			}
			plan := recorder.plans[0]
			if !strings.Contains(plan, tc.wantIndex) {
				t.Errorf("%s plan did not use %s:\n%s", tc.name, tc.wantIndex, plan)
			}
			if strings.Contains(plan, "SCAN ") {
				t.Errorf("%s plan performed a full-table scan:\n%s", tc.name, plan)
			}
			if strings.Contains(plan, "USE TEMP B-TREE") {
				t.Errorf("%s plan used a temp B-tree:\n%s", tc.name, plan)
			}
		})
	}
}
