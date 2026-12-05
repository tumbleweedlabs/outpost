package httpapi

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// calendarProviderOutbox bridges Calendar's ProviderOutbox interface to the
// DAV/Google push queue in httpapi until Sync Connections is extracted in its
// own module (#500).
type calendarProviderOutbox struct {
	deps Dependencies
}

// NewCalendarProviderOutbox constructs the ProviderOutbox implementation backed
// by httpapi's DAV/Google sync push queue.
func NewCalendarProviderOutbox(deps Dependencies) calendar.ProviderOutbox {
	return calendarProviderOutbox{deps: deps}
}

func (o calendarProviderOutbox) OnEventUpsertTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	return noteDAVPut(ctx, o.deps, q, event)
}

func (o calendarProviderOutbox) OnEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	return noteDAVDelete(ctx, o.deps, q, event)
}

func (o calendarProviderOutbox) EventSyncStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, eventID string) (string, string, error) {
	return eventSyncState(ctx, q, workspaceID, eventID)
}
