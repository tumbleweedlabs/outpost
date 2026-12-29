package contacts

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

func TestContactBirthdaysQueryPlans(t *testing.T) {
	t.Parallel()

	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})
	wsID := id.MustNew(id.PrefixUser)
	cursorID := id.MustNew(id.PrefixContact)

	cases := []struct {
		name   string
		params sqlcgen.ListContactBirthdaysInRangeParams
	}{
		{
			name: "one_month_non_leap_initial",
			params: sqlcgen.ListContactBirthdaysInRangeParams{
				WorkspaceID:    wsID,
				MinMmdd:        301,
				MaxMmdd:        331,
				IncludeLeapDay: int64(0),
				AfterMmdd:      0,
				AfterID:        "",
				PageLimit:      51,
			},
		},
		{
			name: "one_month_leap_resumed",
			params: sqlcgen.ListContactBirthdaysInRangeParams{
				WorkspaceID:    wsID,
				MinMmdd:        228,
				MaxMmdd:        331,
				IncludeLeapDay: int64(1),
				AfterMmdd:      229,
				AfterID:        cursorID,
				PageLimit:      51,
			},
		},
		{
			name: "full_year_segment",
			params: sqlcgen.ListContactBirthdaysInRangeParams{
				WorkspaceID:    wsID,
				MinMmdd:        101,
				MaxMmdd:        1231,
				IncludeLeapDay: int64(1),
				AfterMmdd:      0,
				AfterID:        "",
				PageLimit:      201,
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := &explainPlanDB{db: store.Reader()}
			q := sqlcgen.New(recorder)
			if _, err := q.ListContactBirthdaysInRange(t.Context(), tc.params); err != nil {
				t.Fatalf("%s query failed: %v", tc.name, err)
			}
			if len(recorder.plans) != 1 {
				t.Fatalf("%s captured %d query plans, want 1", tc.name, len(recorder.plans))
			}
			plan := recorder.plans[0]
			if !strings.Contains(plan, "contact_birthdays_workspace_mmdd_contact") {
				t.Errorf("%s plan did not use contact_birthdays_workspace_mmdd_contact:\n%s", tc.name, plan)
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
