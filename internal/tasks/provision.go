package tasks

import (
	"context"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const (
	ColumnRoleInbox = "inbox"
	ColumnRoleDone  = "done"
)

// ProvisionedColumn describes one default Task Column created for a new Workspace.
type ProvisionedColumn struct {
	ID   string
	Name string
	Role string
	ETag string
}

type defaultColumnSpec struct {
	name string
	role string
}

var defaultColumns = []defaultColumnSpec{
	{name: "Inbox", role: ColumnRoleInbox},
	{name: "To Do", role: ""},
	{name: "In Progress", role: ""},
	{name: "Done", role: ColumnRoleDone},
}

// ColumnETag returns the strong quoted ETag for a Task Column at version.
func ColumnETag(columnID string, version int64) string {
	return fmt.Sprintf("%q", fmt.Sprintf("%s-%d", columnID, version))
}

// TaskETag returns the strong quoted ETag for a Task at version.
func TaskETag(taskID string, version int64) string {
	return fmt.Sprintf("%q", fmt.Sprintf("%s-%d", taskID, version))
}

// ProvisionNewTx creates a new Workspace's monotonic T- counter and its four
// starting Board Columns (Inbox, To Do, In Progress, Done) inside the caller's
// transaction. The caller records each returned Column in workspace_changes.
func ProvisionNewTx(ctx context.Context, q *sqlcgen.Queries, clk clock.Clock, workspaceID string) ([]ProvisionedColumn, error) {
	if clk == nil {
		clk = clock.RealClock{}
	}
	if err := q.EnsureTaskCounter(ctx, workspaceID); err != nil {
		return nil, fmt.Errorf("tasks: ensure counter: %w", err)
	}
	nowStr := db.FormatTime(clk.Now().UTC())
	keys := InitialKeys(len(defaultColumns))
	created := make([]ProvisionedColumn, 0, len(defaultColumns))
	for i, spec := range defaultColumns {
		colID, err := id.New(id.PrefixTaskColumn)
		if err != nil {
			return nil, fmt.Errorf("tasks: new column id: %w", err)
		}
		row, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
			ID:          colID,
			WorkspaceID: workspaceID,
			Name:        spec.name,
			Role:        spec.role,
			Position:    keys[i],
			CreatedAt:   nowStr,
			UpdatedAt:   nowStr,
		})
		if err != nil {
			return nil, fmt.Errorf("tasks: insert default column %q: %w", spec.name, err)
		}
		created = append(created, ProvisionedColumn{
			ID:   row.ID,
			Name: row.Name,
			Role: row.Role,
			ETag: ColumnETag(row.ID, row.Version),
		})
	}
	return created, nil
}
