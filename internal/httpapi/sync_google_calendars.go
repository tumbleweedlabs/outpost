package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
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
		name := strings.TrimSpace(in.Body.Name)
		if name == "" {
			return nil, NewProblem(422, "invalid_calendar", "Enter a Calendar name.")
		}
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		store, _, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		var row sqlcgen.GetDAVConnectionRow
		var settings sqlcgen.SyncProviderSetting
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := accounts.AuthorizeMutation(ctx, q, p, false, false); err != nil {
				return err
			}
			kind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
			if err != nil {
				return err
			}
			if kind != syncconn.KindGoogle {
				return NewProblem(409, "unsupported_provider", "Only Google accounts can create Calendars from Outpost.")
			}
			if row, err = q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: p.WorkspaceID, ID: in.ID}); err != nil {
				return err
			}
			switch {
			case row.CredentialCipher == "" || row.State == syncconn.StateReauthorize:
				return NewProblem(409, "reauthorization_required", "Reauthorize the connection before creating a Calendar.")
			case row.GrantReadOnly:
				return NewProblem(409, "read_only_provider", "Outpost can only read this Google account. Reauthorize it to create Calendars.")
			case row.ReadOnly:
				return NewProblem(409, "read_only_provider", "Allow changes to this account before creating a Calendar.")
			}
			settings, err = q.GetSyncProviderSettings(ctx)
			return err
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		session, err := svc.OpenSession(ctx, settings, row)
		if err != nil {
			return nil, googleCalendarError(err)
		}
		if !providersync.GoogleGrantCalendars(session.Credential.Scope) {
			return nil, NewProblem(409, "read_only_provider", "This Google sign-in can change events but not create Calendars. Reauthorize it with full Calendar access.")
		}
		var created providersync.Collection
		err = session.DoGoogle(ctx, func(client *providersync.GoogleClient) error {
			c, err := client.InsertCalendar(ctx, name, "")
			if err != nil {
				return err
			}
			if c.Summary == "" {
				c.Summary = name
			}
			created = providersync.Collection{
				Pillar: providersync.PillarCalendar, Href: client.CalendarHref(c.ID), Name: c.Name(),
				Color: providersync.NormalizeColor(c.BackgroundColor), Writable: true,
			}
			return nil
		})
		if err != nil {
			return nil, googleCalendarError(err)
		}
		col, err := svc.FollowCreatedCalendar(ctx, p, row.ID, created)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &googleCalendarOutput{CacheControl: privateCalendar, Body: syncCollectionFromDomain(col)}, nil
	})
}

// googleCalendarError explains a failed request to Google to the User.
func googleCalendarError(err error) error {
	var rejected providersync.RejectedError
	switch {
	case errors.Is(err, providersync.ErrUnauthorized):
		return NewProblem(409, "reauthorization_required", "Google no longer accepts this sign-in. Reauthorize the connection.")
	case errors.As(err, &rejected):
		return NewProblem(409, "provider_rejected", rejected.Error())
	case errors.Is(err, sql.ErrNoRows):
		return NewProblem(404, "not_found", "Calendar item not found.")
	}
	return NewProblem(502, "provider_unavailable", "Google Calendar could not be reached. Try again later.")
}
