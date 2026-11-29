package httpapi

import (
	"context"
	"encoding/xml"
	"net/http"
	"net/url"
	"strconv"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const cardContentType = "text/vcard; charset=utf-8"

func (d cardDAVRequest) propfind(w http.ResponseWriter, r *http.Request) error {
	req, children, err := readPropfind(w, r)
	if err != nil {
		return err
	}
	var responses []dav.Response
	if err := d.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var book sqlcgen.AddressBook
		if len(r.Header.Values("If")) != 0 && d.target.kind != davAddressBookHomeResource {
			var err error
			book, err = d.addressBook(ctx, q)
			if err != nil {
				return err
			}
		}
		if err := d.checkReadCardDAVIf(r, q, book); err != nil {
			return err
		}
		var err error
		responses, err = d.cardDAVProperties(ctx, q, req, children)
		return err
	}); err != nil {
		return err
	}
	return dav.WriteXML(w, http.StatusMultiStatus, dav.MultiStatus{Responses: responses})
}

func (d cardDAVRequest) cardDAVProperties(ctx context.Context, q *sqlcgen.Queries, req dav.PropertyRequest, children bool) ([]dav.Response, error) {
	var responses []dav.Response
	switch d.target.kind {
	case davAddressBookHomeResource:
		responses = append(responses, req.Response(d.target.href, []dav.Element{
			dav.Property("current-user-principal", dav.TextProperty("href", davPrincipalPath(d.handle))),
			dav.Property("resourcetype", dav.Property("collection")),
		}))
		if children {
			rows, err := q.ListDAVAddressBooks(ctx, d.caller.workspaceID)
			if err != nil {
				return nil, err
			}
			for _, row := range rows {
				responses = append(responses, d.addressBookProperties(req, row))
			}
		}
	case davAddressBookResource:
		book, err := d.addressBook(ctx, q)
		if err != nil {
			return nil, err
		}
		responses = append(responses, d.addressBookProperties(req, book))
		if children {
			rows, err := q.ListDAVAddressObjects(ctx, sqlcgen.ListDAVAddressObjectsParams{
				WorkspaceID: d.caller.workspaceID, AddressBookID: book.ID,
			})
			if err != nil {
				return nil, err
			}
			for _, row := range rows {
				href := d.target.href + url.PathEscape(row.Name)
				responses = append(responses, req.Response(href, d.cardProperties(row.ID, row.Version, row.ByteLength)))
			}
		}
	case davCardResource:
		book, err := d.addressBook(ctx, q)
		if err != nil {
			return nil, err
		}
		object, err := d.object(ctx, q, book.ID)
		if err != nil {
			return nil, err
		}
		responses = append(responses, req.Response(d.target.href, d.cardProperties(object.id(), object.version(), int64(len(object.card())))))
	}
	return responses, nil
}

func (d cardDAVRequest) addressBookProperties(req dav.PropertyRequest, book sqlcgen.AddressBook) dav.Response {
	privileges := dav.Property("current-user-privilege-set", dav.Property("privilege", dav.Property("read")))
	if d.caller.canWrite && !book.ReadOnly {
		// Address Book properties are managed in the browser, so DAV clients
		// can write cards but not collection properties. A read-only mirror
		// offers neither.
		for _, name := range []string{"bind", "unbind", "write-content"} {
			privileges.Children = append(privileges.Children, dav.Property("privilege", dav.Property(name)))
		}
	}
	reports := dav.Property("supported-report-set")
	for _, report := range []dav.Element{dav.Property("sync-collection"), cardDAVProperty("addressbook-query"), cardDAVProperty("addressbook-multiget")} {
		reports.Children = append(reports.Children, dav.Property("supported-report", dav.Property("report", report)))
	}
	data := cardDAVProperty("supported-address-data")
	for _, version := range []string{"3.0", "4.0"} {
		kind := cardDAVProperty("address-data-type")
		kind.Attrs = []xml.Attr{
			{Name: xml.Name{Local: "content-type"}, Value: "text/vcard"},
			{Name: xml.Name{Local: "version"}, Value: version},
		}
		data.Children = append(data.Children, kind)
	}
	maxSize := cardDAVProperty("max-resource-size")
	maxSize.Text = strconv.Itoa(contacts.MaxCardBytes)
	token := cardDAVSyncToken(book.ID, book.DavRevision)
	props := []dav.Element{
		dav.Property("resourcetype", dav.Property("collection"), cardDAVProperty("addressbook")),
		dav.TextProperty("displayname", book.Name),
		dav.Property("current-user-principal", dav.TextProperty("href", davPrincipalPath(d.handle))),
		privileges,
		reports,
		dav.TextProperty("getetag", addressBookETag(book)),
		collectionProperty(calendarServerNamespace, "getctag", token),
		data,
		maxSize,
	}
	sync := dav.TextProperty("sync-token", token)
	if !req.AllProperties() || req.Includes(sync.XMLName) {
		props = append(props, sync)
	}
	return req.Response(davAddressBookPath(d.handle, book.Slug), props)
}

func (d cardDAVRequest) cardProperties(objectID string, version, byteLength int64) []dav.Element {
	return []dav.Element{
		dav.Property("resourcetype"),
		dav.Property("current-user-principal", dav.TextProperty("href", davPrincipalPath(d.handle))),
		dav.TextProperty("getetag", davAddressObjectETag(objectID, version)),
		dav.TextProperty("getcontenttype", cardContentType),
		dav.TextProperty("getcontentlength", strconv.FormatInt(byteLength, 10)),
	}
}
