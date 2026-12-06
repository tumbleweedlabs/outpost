package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

// SyncConflictChange is one field that differs between the provider's copy
// and the local edit of a Sync Conflict.
type SyncConflictChange struct {
	Field string `json:"field" enum:"summary,start,end,timezone,location,url,description,availability,recurrence,attendees,alarms,name,members,organization,emails,phones,addresses,urls,dates,title,nickname,note,other"`
	Label string `json:"label"`
	// Remote and Local are empty when that copy does not have the field.
	Remote string `json:"remote" doc:"The provider's value. Empty when the provider copy does not have it or was deleted."`
	Local  string `json:"local" doc:"The local value. Empty when the local edit does not have it."`
}

// registerCardConflictResolutions adds keeping a Contact's local edit as a
// separate Contact. Overwriting the provider and keeping its copy share the
// event endpoints.
func registerCardConflictResolutions(api huma.API, deps Dependencies) {
	duplicate := syncOperation("duplicateContactSyncConflict", http.MethodPost, syncConflictsPath+"/{id}/duplicate-contact", "Keep the local edit of a Contact as a separate Contact")
	duplicate.Description = "Creates a new Contact with a new UID from the local edit and resolves the conflict. The provider copy stays as it is. " +
		"The new Contact goes to the conflict's own Address Book unless target_id names another writable Address Book; on a provider Address Book it is uploaded like any new Contact. " +
		"Contact Group conflicts cannot be duplicated, since a second group with the same name would collide; keep the provider copy or overwrite it instead."
	duplicate.DefaultStatus = http.StatusCreated
	duplicate.Errors = append(duplicate.Errors, 403, 409, 422)
	duplicate.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, duplicate, func(ctx context.Context, in *struct {
		CalendarPath
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
		Body           *struct {
			TargetID string `json:"target_id,omitempty" doc:"The writable Address Book to hold the copy. Defaults to the conflict's own Address Book."`
		}
	}) (*contactOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		target := ""
		if in.Body != nil {
			target = in.Body.TargetID
		}
		created, err := svc.DuplicateContactConflictTx(ctx, q, p, in.ID, target)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return contactResponse(created), nil
	})
}
