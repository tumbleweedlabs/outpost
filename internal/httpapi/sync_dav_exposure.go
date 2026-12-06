package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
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
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		err = svc.SetCollectionDAVExposure(ctx, p, in.ID, in.Body.DAVExposed)
		return nil, calendarError(ctx, deps, err)
	})

	book := contactsOperation("setAddressBookDAVExposure", http.MethodPost, booksPath+"/{id}/dav-exposure", "Show or hide an Address Book to native CardDAV clients")
	huma.Register(api, book, func(ctx context.Context, in *addressBookDAVExposureInput) (*bookOutput, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		view, err := svc.SetAddressBookDAVExposure(ctx, p, in.ID, in.Body.DAVExposed)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &bookOutput{Body: addressBookFromView(view)}, nil
	})
}
