package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type createAppPasswordInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional retry key, retained for 24 hours."`
	Body           struct {
		Label  string `json:"label" minLength:"1" maxLength:"128"`
		Access string `json:"access,omitempty" enum:"read_only,read_write" default:"read_write"`
	}
}

type resourceIDInput struct {
	ID string `path:"id"`
}

type renameAppPasswordInput struct {
	ID   string `path:"id"`
	Body struct {
		Label string `json:"label" minLength:"1" maxLength:"128"`
	}
}

type AppPasswordRepresentation struct {
	auth.AppPassword
	ETag string `json:"etag"`
}

type appPasswordOutput struct {
	ETag string `header:"ETag"`
	Body AppPasswordRepresentation
}

type createAppPasswordOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         struct {
		AppPasswordRepresentation
		Password string `json:"password"`
	}
}

type appPasswordsOutput struct {
	Body pagination.Page[AppPasswordRepresentation]
}

func appPasswordRepresentationFrom(row auth.AppPassword) AppPasswordRepresentation {
	return AppPasswordRepresentation{AppPassword: row, ETag: resourceETag(row)}
}

func registerAppPasswords(authedAPI huma.API, deps Dependencies) {
	const path = "/api/v1/me/app-passwords"
	const tag = "App Passwords"

	huma.Register(authedAPI, accountOperation("listMyAppPasswords", http.MethodGet, path, "List DAV App Passwords", tag), func(ctx context.Context, input *cursorPageInput) (*appPasswordsOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		rows, err := svc.ListAppPasswords(ctx, p.UserID, input.Cursor, input.Limit)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		page := pagination.Page[AppPasswordRepresentation]{
			Items:   make([]AppPasswordRepresentation, 0, len(rows.Items)),
			HasMore: rows.HasMore, NextCursor: rows.NextCursor,
		}
		for _, row := range rows.Items {
			page.Items = append(page.Items, appPasswordRepresentationFrom(row))
		}
		return &appPasswordsOutput{Body: page}, nil
	})

	create := accountOperation("createMyAppPassword", http.MethodPost, path, "Create a DAV App Password", tag)
	create.DefaultStatus = http.StatusCreated
	create.Errors = []int{http.StatusForbidden, http.StatusConflict, http.StatusUnprocessableEntity}
	create.Middlewares = huma.Middlewares{transactionalCreation(deps, false, true)}
	huma.Register(authedAPI, create, func(ctx context.Context, input *createAppPasswordInput) (*createAppPasswordOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		out, err := svc.CreateAppPasswordTx(ctx, q, p, input.Body.Label, input.Body.Access, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		resource := appPasswordRepresentationFrom(out.AppPassword)
		response := &createAppPasswordOutput{CacheControl: "no-store", ETag: resource.ETag}
		response.Body.AppPasswordRepresentation = resource
		response.Body.Password = out.Password
		return response, nil
	})

	huma.Register(authedAPI, accountOperation("renameMyAppPassword", http.MethodPatch, path+"/{id}", "Rename a DAV App Password", tag), func(ctx context.Context, input *renameAppPasswordInput) (*appPasswordOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		out, err := svc.RenameAppPassword(ctx, p, input.ID, input.Body.Label, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		resource := appPasswordRepresentationFrom(out)
		return &appPasswordOutput{ETag: resource.ETag, Body: resource}, nil
	})

	remove := accountOperation("revokeMyAppPassword", http.MethodDelete, path+"/{id}", "Revoke a DAV App Password", tag)
	remove.DefaultStatus = http.StatusNoContent
	huma.Register(authedAPI, remove, func(ctx context.Context, input *resourceIDInput) (*struct{}, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.RevokeAppPassword(ctx, p, input.ID, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}

type davSetupOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		ServerURL       string `json:"server_url" format:"uri" doc:"Stable DAV principal URL on the configured public origin. CalDAV and CardDAV clients discover Calendars and Address Books from it."`
		Username        string `json:"username" doc:"Stable username for CalDAV and CardDAV Basic authentication with an App Password."`
		CalendarHomeURL string `json:"calendar_home_url" format:"uri" doc:"Stable URL of the CalDAV collection that holds every Calendar exposed over DAV."`
		ContactsHomeURL string `json:"contacts_home_url" format:"uri" doc:"Stable URL of the CardDAV collection that holds every Address Book."`
	}
}

func registerDAVSetup(api huma.API, deps Dependencies) {
	op := accountOperation("getMyDAVSetup", http.MethodGet, "/api/v1/me/dav", "Get CalDAV and CardDAV setup details", "Account")
	op.Errors = []int{401, 403, 500, 503}
	huma.Register(api, op, func(ctx context.Context, _ *struct{}) (*davSetupOutput, error) {
		accounts, principal, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		handle, err := accounts.DAVHandle(ctx, principal.UserID, principal.WorkspaceID)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		out := &davSetupOutput{CacheControl: "private, no-store"}
		out.Body.ServerURL = deps.Config().PublicURL + dav.PrincipalPath(handle)
		out.Body.Username = handle
		out.Body.CalendarHomeURL = deps.Config().PublicURL + dav.CalendarHomePath(handle)
		out.Body.ContactsHomeURL = deps.Config().PublicURL + dav.ContactsHomePath(handle)
		return out, nil
	})
}
