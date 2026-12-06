package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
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

func syncConflictFromDomain(r syncconn.ConflictResource) SyncConflictResource {
	return SyncConflictResource{
		ID:           r.ID,
		ConnectionID: r.ConnectionID,
		CollectionID: r.CollectionID,
		Kind:         r.Kind,
		ItemID:       r.ItemID,
		EventID:      r.EventID,
		Summary:      r.Summary,
		Reason:       r.Reason,
		Detail:       r.Detail,
		LocalOp:      r.LocalOp,
		CreatedAt:    r.CreatedAt,
		ETag:         r.ETag,
	}
}

func registerDAVConflicts(api huma.API, deps Dependencies) {
	connectionReadOnly := syncOperation("setSyncConnectionReadOnly", http.MethodPost, syncConnectionsPath+"/{id}/read-only", "Stop or allow changes to every Calendar and Address Book of a provider account")
	connectionReadOnly.DefaultStatus = http.StatusNoContent
	huma.Register(api, connectionReadOnly, func(ctx context.Context, in *syncReadOnlyInput) (*struct{}, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		err = svc.SetConnectionReadOnly(ctx, p, in.ID, in.Body.ReadOnly)
		return nil, calendarError(ctx, deps, err)
	})

	collectionReadOnly := syncOperation("setSyncCollectionReadOnly", http.MethodPost, syncCollectionsPath+"/{id}/read-only", "Stop or allow changes to one provider Calendar or Address Book")
	collectionReadOnly.DefaultStatus = http.StatusNoContent
	huma.Register(api, collectionReadOnly, func(ctx context.Context, in *syncReadOnlyInput) (*struct{}, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		err = svc.SetCollectionReadOnly(ctx, p, in.ID, in.Body.ReadOnly)
		return nil, calendarError(ctx, deps, err)
	})

	huma.Register(api, syncOperation("listSyncConflicts", http.MethodGet, syncConnectionsPath+"/{id}/conflicts", "List local changes a provider did not take"), func(ctx context.Context, in *struct {
		CalendarPath
		CalendarPageInput
	}) (*calendarPage[SyncConflictResource], error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListConflicts(ctx, p.WorkspaceID, in.ID, in.After, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]SyncConflictResource, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, syncConflictFromDomain(item))
		}
		return &calendarPage[SyncConflictResource]{
			CacheControl: privateCalendar,
			Body: pagination.Page[SyncConflictResource]{
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})

	huma.Register(api, syncOperation("getSyncConflict", http.MethodGet, syncConflictsPath+"/{id}", "Read both versions of a Sync Conflict"), func(ctx context.Context, in *CalendarPath) (*syncConflictOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		doc, etag, err := svc.GetConflict(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		changes := make([]SyncConflictChange, 0, len(doc.Changes))
		for _, ch := range doc.Changes {
			changes = append(changes, SyncConflictChange(ch))
		}
		return &syncConflictOutput{
			ETag:         etag,
			CacheControl: privateCalendar,
			Body: SyncConflictDocument{
				SyncConflictResource: syncConflictFromDomain(doc.ConflictResource),
				CalendarID:           doc.CalendarID,
				AddressBookID:        doc.AddressBookID,
				Writable:             doc.Writable,
				LocalICalendar:       doc.LocalICalendar,
				RemoteICalendar:      doc.RemoteICalendar,
				Changes:              changes,
			},
		}, nil
	})

	keep := syncOperation("keepRemoteSyncConflict", http.MethodPost, syncConflictsPath+"/{id}/keep-remote", "Keep the provider's copy and discard the local edit")
	keep.DefaultStatus = http.StatusNoContent
	huma.Register(api, keep, func(ctx context.Context, in *CalendarPath) (*struct{}, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		err = svc.KeepRemoteConflict(ctx, p, in.ID)
		return nil, calendarError(ctx, deps, err)
	})

	registerConflictResolutions(api, deps)
}
