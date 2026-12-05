package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type syncConflictsResolved struct {
	Body struct {
		Resolved int64 `json:"resolved" doc:"How many conflicts were resolved."`
	}
}

// registerConflictResolutions adds the actions that settle Sync Conflicts
// beyond keeping one provider copy: overwriting the provider with the local
// edit, keeping the edit as a separate event or Contact, keeping every
// provider copy, and the per-connection policy for later collisions.
func registerConflictResolutions(api huma.API, deps Dependencies) {
	registerCardConflictResolutions(api, deps)
	overwrite := syncOperation("overwriteRemoteSyncConflict", http.MethodPost, syncConflictsPath+"/{id}/overwrite", "Send the local edit to the provider in place of its copy")
	overwrite.Description = "Makes the local edit live again and sends it to the provider against the provider copy the conflict shows. " +
		"If-Match must carry the conflict's ETag. The request is refused when Outpost may no longer change the provider Calendar or Address Book, " +
		"when a later sync brought a newer provider copy, or when another change to the item is still waiting to be sent. " +
		"If the provider changes the item again before the upload lands, a new Sync Conflict keeps the edit."
	overwrite.DefaultStatus = http.StatusNoContent
	huma.Register(api, overwrite, func(ctx context.Context, in *CalendarConditional) (*struct{}, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if err := calendarMatch(in.IfMatch, calendarETag(row.ID, row.Version)); err != nil {
				return nil, err
			}
			if err := overwriteRemote(ctx, deps, q, row); err != nil {
				return nil, err
			}
			if err := q.DeleteSyncConflict(ctx, sqlcgen.DeleteSyncConflictParams{WorkspaceID: workspace, ID: row.ID}); err != nil {
				return nil, err
			}
			return nil, recordCalendarChange(ctx, deps, q, workspace, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert)
		})
	})

	duplicate := syncOperation("duplicateSyncConflict", http.MethodPost, syncConflictsPath+"/{id}/duplicate", "Keep the local edit as a separate event")
	duplicate.Description = "Creates a new event with a new UID from the local edit and resolves the conflict. The provider copy stays as it is. " +
		"For a Contact conflict, use duplicateContactSyncConflict. " +
		"The new event goes to the conflict's own Calendar unless target_id names another writable Calendar; on a provider Calendar it is uploaded like any new event."
	duplicate.DefaultStatus = http.StatusCreated
	duplicate.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, duplicate, func(ctx context.Context, in *struct {
		CalendarPath
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
		Body           *struct {
			TargetID string `json:"target_id,omitempty" doc:"The writable Calendar to hold the copy. Defaults to the conflict's own Calendar."`
		}
	}) (*calendarEventOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		row, err := q.GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if row.ItemKind != itemEvent {
			return nil, NewProblem(409, "wrong_conflict_kind", "This conflict is about a "+itemNoun(row.ItemKind)+". Use duplicateContactSyncConflict to keep a Contact's edit as a separate Contact.")
		}
		if row.LocalOp != pushPut {
			return nil, NewProblem(409, "nothing_to_duplicate", "The local change deleted this event, so there is no edit to copy.")
		}
		target := ""
		if in.Body != nil {
			target = in.Body.TargetID
		}
		if target == "" {
			collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: p.WorkspaceID, ID: row.CollectionID})
			if err != nil {
				return nil, calendarError(ctx, deps, err)
			}
			target = collection.CalendarID.String
		}
		if err := requireEventCalendar(ctx, q, p.WorkspaceID, target); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		eventID, err := id.New(id.PrefixEvent)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		payload, err := calendar.Duplicate(row.LocalIcal, eventID)
		if err != nil {
			return nil, calendarFieldsError(err)
		}
		calSvc, err := requireCalendarService(deps)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		created, err := calSvc.InsertEventTx(ctx, q, calendar.OriginImport(), p.WorkspaceID, target, eventID, "", payload)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if err := q.DeleteSyncConflict(ctx, sqlcgen.DeleteSyncConflictParams{WorkspaceID: p.WorkspaceID, ID: row.ID}); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if err := recordCalendarChange(ctx, deps, q, p.WorkspaceID, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return eventJSON(created), nil
	})

	keepAll := syncOperation("keepRemoteSyncConflicts", http.MethodPost, syncConnectionsPath+"/{id}/conflicts/keep-remote", "Keep the provider's copy for every conflict the User saw")
	keepAll.Description = "Discards the saved local edit of every conflict of the account up to and including through_id. " +
		"Conflicts recorded after it, which the User has not seen yet, stay."
	huma.Register(api, keepAll, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			ThroughID string `json:"through_id" minLength:"1" maxLength:"64" doc:"The newest conflict the User saw, usually the last one listed."`
		}
	}) (*syncConflictsResolved, error) {
		if _, err := id.Parse(id.PrefixSyncConflict, in.Body.ThroughID); err != nil {
			return nil, NewProblem(422, "invalid_sync_conflict", "Supply a valid Sync Conflict ID in through_id.")
		}
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*syncConflictsResolved, error) {
			if _, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: in.ID}); err != nil {
				return nil, err
			}
			out := &syncConflictsResolved{}
			var err error
			// The provider copies are already live, so keeping them only
			// drops the saved local edits.
			out.Body.Resolved, err = q.DeleteSyncConflictsThrough(ctx, sqlcgen.DeleteSyncConflictsThroughParams{
				WorkspaceID: workspace, ConnectionID: in.ID, ThroughID: in.Body.ThroughID,
			})
			if err != nil {
				return nil, err
			}
			return out, recordCalendarChange(ctx, deps, q, workspace, "sync_connection", in.ID, "", "", wsync.OpUpsert)
		})
	})

	policy := syncOperation("setSyncConflictPolicy", http.MethodPost, syncConnectionsPath+"/{id}/conflict-policy", "Choose how a provider account settles version collisions")
	policy.Description = "Applies to collisions found from now on. Existing Sync Conflicts stay until the User resolves them."
	policy.DefaultStatus = http.StatusNoContent
	huma.Register(api, policy, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			ConflictPolicy string `json:"conflict_policy" enum:"review,remote_wins,local_wins"`
		}
	}) (*struct{}, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			if _, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: in.ID}); err != nil {
				return nil, err
			}
			if _, err := q.SetSyncConflictPolicy(ctx, sqlcgen.SetSyncConflictPolicyParams{
				ConflictPolicy: in.Body.ConflictPolicy, WorkspaceID: workspace, ID: in.ID,
			}); err != nil {
				return nil, err
			}
			return nil, recordCalendarChange(ctx, deps, q, workspace, "sync_connection", in.ID, "", "", wsync.OpUpsert)
		})
	})
}

// overwriteRemote makes a conflict's local edit live again and queues it for
// the provider against the provider copy the conflict shows. It checks again,
// inside the write, that Outpost may still change the provider Calendar and
// that the provider copy is still the one the User compared against.
func overwriteRemote(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.SyncConflict) error {
	collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: row.WorkspaceID, ID: row.CollectionID})
	if err != nil {
		return err
	}
	if row.ItemKind != itemEvent {
		return overwriteRemoteCard(ctx, deps, q, row, collection)
	}
	connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
	if err != nil {
		return err
	}
	if !collection.CalendarID.Valid || davReadOnly(collection, connectionReadOnly) {
		return NewProblem(403, "read_only_calendar", "Outpost may not change this provider Calendar. Allow changes to it, or keep the edit as a separate event.")
	}
	calendarID := collection.CalendarID.String
	etag := ""
	if object, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{CollectionID: collection.ID, Href: row.Href}); err == nil {
		etag = object.Etag
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if etag != row.RemoteEtag {
		return NewProblem(412, "precondition_failed", "The provider copy changed. Review the conflict again.")
	}
	if _, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: row.Href}); err == nil {
		return NewProblem(409, "sync_change_pending", "Another change to this event is waiting to be sent to the provider. Try again once it is sent.")
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	event := sqlcgen.CalendarEvent{}
	if row.EventID != "" {
		event, err = q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: row.WorkspaceID, ID: row.EventID})
		switch {
		case errors.Is(err, sql.ErrNoRows) || (err == nil && event.CalendarID != calendarID):
			event = sqlcgen.CalendarEvent{}
		case err != nil:
			return err
		}
	}
	calSvc, err := requireCalendarService(deps)
	if err != nil {
		return err
	}
	// The local writes below must not queue uploads of their own: the one
	// upload is queued explicitly against the member and version the conflict
	// shows.
	push := sqlcgen.UpsertDAVPushParams{Href: row.Href, BaseEtag: etag, Op: row.LocalOp, Ical: row.LocalIcal, Summary: row.Summary, EventID: row.EventID}
	if row.LocalOp == pushDelete {
		if event.ID != "" {
			if err := calSvc.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
				return err
			}
			push.EventID, push.Ical, push.Summary = event.ID, event.Ical, event.Summary
		}
		if etag == "" {
			return nil // The provider copy is gone too.
		}
		return savePush(ctx, deps, q, collection, push)
	}
	payload, err := calendar.Inspect(row.LocalIcal)
	if err != nil {
		return calendarFieldsError(err)
	}
	if event.ID != "" {
		event, err = calSvc.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), event, calendarID, payload)
	} else {
		var eventID string
		if eventID, err = id.New(id.PrefixEvent); err != nil {
			return err
		}
		event, err = calSvc.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), row.WorkspaceID, calendarID, eventID, "", payload)
	}
	if err != nil {
		return err
	}
	push.EventID, push.Ical, push.Summary = event.ID, event.Ical, event.Summary
	return savePush(ctx, deps, q, collection, push)
}
