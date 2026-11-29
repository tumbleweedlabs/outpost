package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const syncConflictsPath = "/api/v1/sync/conflicts"

// SyncConflictResource is a local change the provider did not take. The
// provider's copy is live; the local edit is kept until the User resolves it.
type SyncConflictResource struct {
	ID           string `json:"id"`
	ConnectionID string `json:"connection_id"`
	CollectionID string `json:"collection_id"`
	Kind         string `json:"kind" enum:"event,contact,group" doc:"What the change was made to: an event, a Contact or a Contact Group."`
	ItemID       string `json:"item_id" doc:"The local event, Contact or Contact Group that now shows the provider's copy. Empty when the provider deleted it."`
	EventID      string `json:"event_id" doc:"The local event the change was made to. It now shows the provider's copy, or is gone when the provider deleted it. Empty for Contacts and Contact Groups; use item_id."`
	Summary      string `json:"summary"`
	Reason       string `json:"reason" enum:"changed_remotely,deleted_remotely,rejected"`
	Detail       string `json:"detail,omitempty"`
	LocalOp      string `json:"local_op" enum:"put,delete" doc:"Whether the unsent local change saved or deleted the item."`
	CreatedAt    string `json:"created_at"`
	ETag         string `json:"etag" doc:"Changes when a later sync brings a newer provider copy. Send it as If-Match to overwriteRemoteSyncConflict."`
}

type SyncConflictDocument struct {
	SyncConflictResource
	CalendarID      string               `json:"calendar_id" doc:"The local Calendar that mirrors the provider Calendar. Empty for Contacts and Contact Groups."`
	AddressBookID   string               `json:"address_book_id" doc:"The local Address Book that mirrors the provider Address Book. Empty for events."`
	Writable        bool                 `json:"writable" doc:"Whether Outpost may change the provider Calendar or Address Book now. Overwriting the provider copy needs it."`
	LocalICalendar  string               `json:"local_icalendar" doc:"The local copy that was not sent: iCalendar for an event, a vCard for a Contact or Contact Group. For a local delete, the last local copy."`
	RemoteICalendar string               `json:"remote_icalendar" doc:"The provider's copy, now live in Outpost, in the same format as local_icalendar. Empty when the provider deleted it."`
	Changes         []SyncConflictChange `json:"changes" doc:"Only the fields that differ between the provider copy and the local edit: event fields for an event, Contact or Contact Group fields for a card."`
}

type syncConflictOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         SyncConflictDocument
}

type syncReadOnlyInput struct {
	CalendarPath
	Body struct {
		ReadOnly bool `json:"read_only" doc:"True stops Outpost from changing the provider. Changes already saved still upload."`
	}
}

func conflictJSON(row sqlcgen.SyncConflict) SyncConflictResource {
	out := SyncConflictResource{
		ID: row.ID, ConnectionID: row.ConnectionID, CollectionID: row.CollectionID, Kind: row.ItemKind, ItemID: row.EventID,
		Summary: row.Summary, Reason: row.Reason, Detail: row.Detail, LocalOp: row.LocalOp, CreatedAt: row.CreatedAt,
		ETag: calendarETag(row.ID, row.Version),
	}
	if row.ItemKind == itemEvent {
		out.EventID = row.EventID
	}
	return out
}

func registerDAVConflicts(api huma.API, deps Dependencies) {
	connectionReadOnly := syncOperation("setSyncConnectionReadOnly", http.MethodPost, syncConnectionsPath+"/{id}/read-only", "Stop or allow changes to every Calendar and Address Book of a provider account")
	connectionReadOnly.DefaultStatus = http.StatusNoContent
	huma.Register(api, connectionReadOnly, func(ctx context.Context, in *syncReadOnlyInput) (*struct{}, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if row.GrantReadOnly && !in.Body.ReadOnly {
				return nil, NewProblem(409, "read_only_provider", "Outpost can only read this Google account. Reauthorize it to edit its events.")
			}
			if err := q.SetDAVConnectionReadOnly(ctx, sqlcgen.SetDAVConnectionReadOnlyParams{
				ReadOnly: in.Body.ReadOnly, ConnectionID: row.ID, WorkspaceID: workspace,
			}); err != nil {
				return nil, err
			}
			collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: workspace, ConnectionID: row.ID})
			if err != nil {
				return nil, err
			}
			for _, collection := range collections {
				if err := applyDAVAccess(ctx, deps, q, collection, in.Body.ReadOnly); err != nil {
					return nil, err
				}
			}
			return nil, recordCalendarChange(ctx, deps, q, workspace, "sync_connection", row.ID, "", "", wsync.OpUpsert)
		})
	})

	collectionReadOnly := syncOperation("setSyncCollectionReadOnly", http.MethodPost, syncCollectionsPath+"/{id}/read-only", "Stop or allow changes to one provider Calendar or Address Book")
	collectionReadOnly.DefaultStatus = http.StatusNoContent
	huma.Register(api, collectionReadOnly, func(ctx context.Context, in *syncReadOnlyInput) (*struct{}, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			collection, err := q.SetDAVCollectionReadOnly(ctx, sqlcgen.SetDAVCollectionReadOnlyParams{
				ReadOnly: in.Body.ReadOnly, WorkspaceID: workspace, ID: in.ID,
			})
			if err != nil {
				return nil, err
			}
			connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
			if err != nil {
				return nil, err
			}
			if err := applyDAVAccess(ctx, deps, q, collection, connectionReadOnly); err != nil {
				return nil, err
			}
			return nil, recordCalendarChange(ctx, deps, q, workspace, "sync_connection", collection.ConnectionID, "", "", wsync.OpUpsert)
		})
	})

	huma.Register(api, syncOperation("listSyncConflicts", http.MethodGet, syncConnectionsPath+"/{id}/conflicts", "List local changes a provider did not take"), func(ctx context.Context, in *struct {
		CalendarPath
		CalendarPageInput
	}) (*calendarPage[SyncConflictResource], error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		cursor, err := readCalendarCursor(in.After, id.PrefixSyncConflict)
		if err != nil {
			return nil, err
		}
		var rows []sqlcgen.SyncConflict
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: p.WorkspaceID, ID: in.ID}); err != nil {
				return err
			}
			rows, err = q.ListSyncConflicts(ctx, sqlcgen.ListSyncConflictsParams{
				WorkspaceID: p.WorkspaceID, ConnectionID: in.ID, AfterID: cursor.ID, PageSize: int64(in.Limit + 1),
			})
			return err
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]SyncConflictResource, 0, len(rows))
		for _, row := range rows {
			items = append(items, conflictJSON(row))
		}
		page, err := pagination.BuildPage(items, in.Limit, func(row SyncConflictResource) pagination.Cursor {
			return pagination.Cursor{ID: row.ID, Timestamp: row.ID}
		})
		return &calendarPage[SyncConflictResource]{CacheControl: privateCalendar, Body: page}, calendarError(ctx, deps, err)
	})

	huma.Register(api, syncOperation("getSyncConflict", http.MethodGet, syncConflictsPath+"/{id}", "Read both versions of a Sync Conflict"), func(ctx context.Context, in *CalendarPath) (*syncConflictOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		var out syncConflictOutput
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
			if err != nil {
				return err
			}
			collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: p.WorkspaceID, ID: row.CollectionID})
			if err != nil {
				return err
			}
			connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
			if err != nil {
				return err
			}
			resource := conflictJSON(row)
			out = syncConflictOutput{ETag: resource.ETag, CacheControl: privateCalendar, Body: SyncConflictDocument{
				SyncConflictResource: resource, CalendarID: collection.CalendarID.String, AddressBookID: collection.AddressBookID.String,
				Writable:       (collection.CalendarID.Valid || collection.AddressBookID.Valid) && !davReadOnly(collection, connectionReadOnly),
				LocalICalendar: row.LocalIcal, RemoteICalendar: row.RemoteIcal,
				Changes: conflictChanges(ctx, q, row, collection),
			}}
			return nil
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &out, nil
	})

	keep := syncOperation("keepRemoteSyncConflict", http.MethodPost, syncConflictsPath+"/{id}/keep-remote", "Keep the provider's copy and discard the local edit")
	keep.DefaultStatus = http.StatusNoContent
	huma.Register(api, keep, func(ctx context.Context, in *CalendarPath) (*struct{}, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			// The provider's copy is already live, so keeping it only drops the
			// saved local edit.
			if err := q.DeleteSyncConflict(ctx, sqlcgen.DeleteSyncConflictParams{WorkspaceID: workspace, ID: row.ID}); err != nil {
				return nil, err
			}
			return nil, recordCalendarChange(ctx, deps, q, workspace, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert)
		})
	})

	registerConflictResolutions(api, deps)
}

// conflictLocalCopy is what the local side of a conflict would make the
// item: nothing, for a local delete.
func conflictLocalCopy(row sqlcgen.SyncConflict) string {
	if row.LocalOp == pushDelete {
		return ""
	}
	return row.LocalIcal
}

// eventSyncState reports an unsent or failing upload of the event.
func eventSyncState(ctx context.Context, q *sqlcgen.Queries, workspace, eventID string) (state, detail string, err error) {
	push, err := q.GetDAVPushForEvent(ctx, sqlcgen.GetDAVPushForEventParams{WorkspaceID: workspace, EventID: eventID})
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	if push.Error != "" {
		return "failed", push.Error, nil
	}
	return "pending", "", nil
}
