package httpapi

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// nextCalendarColor returns the first palette colour no Calendar in the
// Workspace uses.
func nextCalendarColor(ctx context.Context, q *sqlcgen.Queries, workspace string) (string, error) {
	colors, err := q.ListCalendarColors(ctx, workspace)
	if err != nil {
		return "", err
	}
	return calendar.NextColor(colors), nil
}
