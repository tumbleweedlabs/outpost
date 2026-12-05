package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// DAV exposure decides whether native CalDAV and CardDAV clients see a
// Calendar or Address Book through Outpost. It does not change what syncs
// with a provider, and it grants no write access: native clients get the
// same read-only rules as the web app.

type davExposureBody struct {
	DAVExposed bool `json:"dav_exposed" doc:"True lets native CalDAV and CardDAV clients find and use the collection. False removes it from discovery and refuses direct requests."`
}

type syncDAVExposureInput struct {
	CalendarPath
	Body davExposureBody
}

type addressBookDAVExposureInput struct {
	ContactIDInput
	Body davExposureBody
}

func registerDAVExposure(api huma.API, deps Dependencies) {
	collection := syncOperation("setSyncCollectionDAVExposure", http.MethodPost, syncCollectionsPath+"/{id}/dav-exposure", "Show or hide a followed provider Calendar or Address Book to native DAV clients")
	collection.DefaultStatus = http.StatusNoContent
	huma.Register(api, collection, func(ctx context.Context, in *syncDAVExposureInput) (*struct{}, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			row, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if !davFollowed(row) {
				return nil, NewProblem(409, "collection_not_followed", "Follow this "+davCollectionNoun(row)+" before showing it to DAV clients.")
			}
			if row.AddressBookID.Valid {
				svc, err := requireContactsService(deps)
				if err != nil {
					return nil, err
				}
				_, err = svc.SetAddressBookDAVExposedTx(ctx, q, contacts.OriginUser(p.UserID), workspace, row.AddressBookID.String, in.Body.DAVExposed)
			} else {
				err = setCalendarDAVExposed(ctx, deps, q, workspace, row.CalendarID.String, in.Body.DAVExposed)
			}
			if err != nil {
				return nil, err
			}
			return nil, recordCalendarChange(ctx, deps, q, workspace, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert)
		})
	})

	book := contactsOperation("setAddressBookDAVExposure", http.MethodPost, booksPath+"/{id}/dav-exposure", "Show or hide an Address Book to native CardDAV clients")
	huma.Register(api, book, func(ctx context.Context, in *addressBookDAVExposureInput) (*bookOutput, error) {
		svc, p, err := contactsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		out, err := calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*bookOutput, error) {
			row, err := svc.SetAddressBookDAVExposedTx(ctx, q, contacts.OriginUser(p.UserID), workspace, in.ID, in.Body.DAVExposed)
			if err != nil {
				return nil, err
			}
			if row.SyncConnectionID.Valid {
				// Settings lists the switch with the provider account too.
				if err := recordCalendarChange(ctx, deps, q, workspace, "sync_connection", row.SyncConnectionID.String, "", "", wsync.OpUpsert); err != nil {
					return nil, err
				}
			}
			view, err := contacts.AddressBookViewTx(ctx, q, row)
			if err != nil {
				return nil, err
			}
			return &bookOutput{Body: addressBookFromView(view)}, nil
		})
		return out, err
	})
}

func setCalendarDAVExposed(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, calendarID string, exposed bool) error {
	cal, err := q.SetCalendarDAVExposed(ctx, sqlcgen.SetCalendarDAVExposedParams{WorkspaceID: workspace, ID: calendarID, DavExposed: exposed})
	if errors.Is(err, sql.ErrNoRows) {
		return nil // Unchanged.
	}
	if err != nil {
		return err
	}
	return recordCalendarChange(ctx, deps, q, cal.WorkspaceID, "calendar", cal.ID, "", calendarETag(cal.ID, cal.Version), wsync.OpUpsert)
}
