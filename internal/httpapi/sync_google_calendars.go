package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type googleCalendarOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         SyncCollectionResource
}

// registerGoogleCalendarCreation lets the User add a calendar to a Google
// account. Google assigns the calendar's ID, so this asks Google directly
// instead of queueing; Outpost then follows the new calendar like any other.
func registerGoogleCalendarCreation(api huma.API, deps Dependencies) {
	op := syncOperation("createGoogleCalendar", http.MethodPost, syncConnectionsPath+"/{id}/calendars", "Create a Calendar in a Google account and follow it")
	op.DefaultStatus = http.StatusCreated
	op.Errors = append(op.Errors, http.StatusBadGateway)
	huma.Register(api, op, func(ctx context.Context, in *struct {
		CalendarPath
		Body struct {
			Name string `json:"name" minLength:"1" maxLength:"128" doc:"The new Calendar's name on Google."`
		}
	}) (*googleCalendarOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		col, err := svc.CreateGoogleCalendar(ctx, p, in.ID, in.Body.Name)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &googleCalendarOutput{CacheControl: privateCalendar, Body: syncCollectionFromDomain(col)}, nil
	})
}
