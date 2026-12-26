package app

import (
	"context"
	"sync/atomic"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

var (
	_ calendar.ProviderOutbox = (*syncConnOutboxAdapter)(nil)
	_ contacts.ProviderOutbox = (*syncConnOutboxAdapter)(nil)
)

// syncConnOutboxAdapter delegates Calendar's and Contacts' ProviderOutbox
// interfaces to syncconn.Service. It is bound once syncconn.Service is
// constructed right after Calendar and Contacts in Instance.Start (before jobs
// or HTTP traffic start) and retains the pointer while Close drains in-flight
// jobs, treating an unbound service as having no provider target.
type syncConnOutboxAdapter struct {
	svc atomic.Pointer[syncconn.Service]
}

func (a *syncConnOutboxAdapter) bind(svc *syncconn.Service) {
	a.svc.Store(svc)
}

func (a *syncConnOutboxAdapter) OnEventUpsertTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	if svc := a.svc.Load(); svc != nil {
		return svc.OnEventUpsertTx(ctx, q, event)
	}
	return nil
}

func (a *syncConnOutboxAdapter) OnEventDeclineTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent, opts calendar.EventDeclinePushOptions) error {
	if svc := a.svc.Load(); svc != nil {
		return svc.OnEventDeclineTx(ctx, q, event, opts)
	}
	return nil
}

func (a *syncConnOutboxAdapter) OnEventTrashDeclinedLocalTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	if svc := a.svc.Load(); svc != nil {
		return svc.OnEventTrashDeclinedLocalTx(ctx, q, event)
	}
	return nil
}

func (a *syncConnOutboxAdapter) OnEventRestoreDeclinedTx(ctx context.Context, q *sqlcgen.Queries, trashID string, restored sqlcgen.CalendarEvent) error {
	if svc := a.svc.Load(); svc != nil {
		return svc.OnEventRestoreDeclinedTx(ctx, q, trashID, restored)
	}
	return nil
}

func (a *syncConnOutboxAdapter) OnEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	if svc := a.svc.Load(); svc != nil {
		return svc.OnEventDeleteTx(ctx, q, event)
	}
	return nil
}

func (a *syncConnOutboxAdapter) EventSyncStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, eventID string) (string, string, error) {
	if svc := a.svc.Load(); svc != nil {
		return svc.EventSyncStateTx(ctx, q, workspaceID, eventID)
	}
	return "", "", nil
}

func (a *syncConnOutboxAdapter) HasPendingEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, eventID string) (bool, error) {
	if svc := a.svc.Load(); svc != nil {
		return svc.HasPendingEventDeleteTx(ctx, q, workspaceID, calendarID, eventID)
	}
	return false, nil
}

func (a *syncConnOutboxAdapter) OnContactUpsertTx(ctx context.Context, q *sqlcgen.Queries, contact sqlcgen.Contact) error {
	if svc := a.svc.Load(); svc != nil {
		return svc.OnContactUpsertTx(ctx, q, contact)
	}
	return nil
}

func (a *syncConnOutboxAdapter) OnContactDeleteTx(ctx context.Context, q *sqlcgen.Queries, contact sqlcgen.Contact) error {
	if svc := a.svc.Load(); svc != nil {
		return svc.OnContactDeleteTx(ctx, q, contact)
	}
	return nil
}

func (a *syncConnOutboxAdapter) HasPendingContactDeleteTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, contactID string) (bool, error) {
	if svc := a.svc.Load(); svc != nil {
		return svc.HasPendingContactDeleteTx(ctx, q, workspaceID, bookID, contactID)
	}
	return false, nil
}

func (a *syncConnOutboxAdapter) OnGroupUpsertTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup) error {
	if svc := a.svc.Load(); svc != nil {
		return svc.OnGroupUpsertTx(ctx, q, group)
	}
	return nil
}

func (a *syncConnOutboxAdapter) OnGroupDeleteTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup) error {
	if svc := a.svc.Load(); svc != nil {
		return svc.OnGroupDeleteTx(ctx, q, group)
	}
	return nil
}
