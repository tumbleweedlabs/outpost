package calendar

import (
	"context"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// ProvisionNewTx gives a new Workspace its starting Calendar, a writable
// local one named "Calendar", inside the transaction that creates the
// account, and returns its ID and ETag. It runs once per Workspace and never
// again, so a User who renames or deletes that Calendar keeps their choice,
// and a Workspace that existed before this was added gets none.
//
// The caller records the Calendar in the Workspace change log: this package
// sits below the change log and cannot write to it.
func ProvisionNewTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (calendarID, etag string, err error) {
	calendarID, err = id.New(id.PrefixCalendar)
	if err != nil {
		return "", "", err
	}
	version, err := q.ProvisionDefaultCalendar(ctx, sqlcgen.ProvisionDefaultCalendarParams{ID: calendarID, WorkspaceID: workspaceID})
	if err != nil {
		return "", "", err
	}
	return calendarID, CollectionETag(calendarID, version), nil
}

// CollectionETag is the ETag of a Calendar at one version: the value the API
// returns for it and the change log records.
func CollectionETag(calendarID string, version int64) string {
	return fmt.Sprintf("%q", fmt.Sprintf("%s-%d", calendarID, version))
}
