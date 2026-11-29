package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var addressDataName = cardDAVProperty("address-data").XMLName

func (d cardDAVRequest) report(w http.ResponseWriter, r *http.Request) error {
	doc, err := readDAVDocument(w, r)
	if err != nil {
		return err
	}
	var handler func(context.Context, *sqlcgen.Queries, sqlcgen.AddressBook) (dav.MultiStatus, error)
	switch doc.XMLName {
	case cardDAVProperty("addressbook-query").XMLName:
		handler = func(ctx context.Context, q *sqlcgen.Queries, book sqlcgen.AddressBook) (dav.MultiStatus, error) {
			return d.queryAddressBook(ctx, q, book, doc, r.Header.Get("Depth"))
		}
	case cardDAVProperty("addressbook-multiget").XMLName:
		if d.target.kind == davAddressBookResource {
			handler = func(ctx context.Context, q *sqlcgen.Queries, book sqlcgen.AddressBook) (dav.MultiStatus, error) {
				return d.multigetAddressBook(ctx, q, book, doc, r.Host)
			}
		}
	case dav.Property("sync-collection").XMLName:
		if d.target.kind == davAddressBookResource {
			handler = func(ctx context.Context, q *sqlcgen.Queries, book sqlcgen.AddressBook) (dav.MultiStatus, error) {
				return d.syncAddressBook(ctx, q, book, doc, r.Header.Get("Depth"))
			}
		}
	}
	if handler == nil {
		return davFailure{status: http.StatusForbidden, condition: dav.Property("supported-report")}
	}
	var response dav.MultiStatus
	if err := d.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		book, err := d.addressBook(ctx, q)
		if err != nil {
			return err
		}
		if err := d.checkReadCardDAVIf(r, q, book); err != nil {
			return err
		}
		response, err = handler(ctx, q, book)
		return err
	}); err != nil {
		return err
	}
	return dav.WriteXML(w, http.StatusMultiStatus, response)
}

// Address data is delivered only by explicit request, always as the stored
// card. A request for a subset of properties also receives the whole card.
func cardReportProperties(doc dav.Element) (req dav.PropertyRequest, children []dav.Element, err error) {
	req, children, err = reportSelection(doc)
	if err != nil {
		return req, nil, err
	}
	if data, ok := req.Requested(addressDataName); ok {
		if strings.TrimSpace(data.Text) != "" {
			return req, nil, cardDAVError(http.StatusForbidden, "supported-address-data")
		}
		for _, child := range data.Children {
			if child.XMLName != cardDAVProperty("prop").XMLName && child.XMLName != cardDAVProperty("allprop").XMLName {
				return req, nil, cardDAVError(http.StatusForbidden, "supported-address-data")
			}
		}
		for _, attribute := range data.Attrs {
			if (attribute.Name.Local == "content-type" && attribute.Value != "text/vcard") ||
				(attribute.Name.Local == "version" && attribute.Value != "3.0" && attribute.Value != "4.0") {
				return req, nil, cardDAVError(http.StatusForbidden, "supported-address-data")
			}
		}
	}
	return req, children, nil
}

func (d cardDAVRequest) reportCard(req dav.PropertyRequest, href string, object davAddressObject) dav.Response {
	card := object.card()
	props := d.cardProperties(object.id(), object.version(), int64(len(card)))
	if _, ok := req.Requested(addressDataName); ok {
		data := cardDAVProperty("address-data")
		data.Text = card
		props = append(props, data)
	}
	return req.Response(href, props)
}

func (d cardDAVRequest) multigetAddressBook(ctx context.Context, q *sqlcgen.Queries, book sqlcgen.AddressBook, doc dav.Element, host string) (dav.MultiStatus, error) {
	var out dav.MultiStatus
	req, hrefs, err := cardReportProperties(doc)
	if err != nil {
		return out, err
	}
	if len(hrefs) == 0 {
		return out, davFailure{status: http.StatusBadRequest}
	}
	if len(hrefs) > maxDAVReportMembers {
		return out, davReportLimit()
	}
	_, withData := req.Requested(addressDataName)
	size := 0
	for _, href := range hrefs {
		path, target, err := d.reportHref(href, host)
		if err != nil {
			return out, err
		}
		if target.kind != davCardResource || target.slug != book.Slug {
			out.Responses = append(out.Responses, dav.StatusResponse(path, http.StatusNotFound))
			continue
		}
		object, err := d.objectNamed(ctx, q, book.ID, target.name)
		if errors.Is(err, sql.ErrNoRows) {
			out.Responses = append(out.Responses, dav.StatusResponse(path, http.StatusNotFound))
			continue
		}
		if err != nil {
			return out, err
		}
		if withData {
			size += len(object.card())
			if size > maxDAVReportData {
				return out, davReportLimit()
			}
		}
		out.Responses = append(out.Responses, d.reportCard(req, path, object))
	}
	return out, nil
}

func (d cardDAVRequest) syncAddressBook(ctx context.Context, q *sqlcgen.Queries, book sqlcgen.AddressBook, doc dav.Element, depth string) (dav.MultiStatus, error) {
	var out dav.MultiStatus
	sync, err := readSyncCollection(doc, depth, cardReportProperties)
	if err != nil {
		return out, err
	}
	after, err := parseDAVSyncToken(sync.token, cardDAVSyncScheme, book.ID, book.DavRevision)
	if err != nil {
		return out, err
	}
	_, withData := sync.props.Requested(addressDataName)
	// List metadata first. Cards are loaded one at a time within the
	// response budget, so a page never holds more card data than it returns.
	rows, err := q.ListDAVAddressBookChanges(ctx, sqlcgen.ListDAVAddressBookChangesParams{
		WorkspaceID: book.WorkspaceID, AddressBookID: book.ID, AfterRevision: after,
		Initial: sync.token == "", PageSize: sync.limit + 1,
	})
	if err != nil {
		return out, err
	}
	var bytes int64
	next := book.DavRevision
	for i, row := range rows {
		if withData && row.ObjectID.Valid {
			bytes += row.ByteLength
		}
		if int64(i) == sync.limit || bytes > maxDAVReportData {
			if i == 0 {
				// One imported card can exceed the response budget.
				return out, davReportLimit()
			}
			next = rows[i-1].Revision
			out.Responses = append(out.Responses, dav.StatusResponse(d.target.href, http.StatusInsufficientStorage, dav.Property("number-of-matches-within-limits")))
			break
		}
		href := d.target.href + url.PathEscape(row.Name)
		if !row.ObjectID.Valid {
			out.Responses = append(out.Responses, dav.StatusResponse(href, http.StatusNotFound))
			continue
		}
		if !withData {
			out.Responses = append(out.Responses, sync.props.Response(href, d.cardProperties(row.ObjectID.String, row.Version, row.ByteLength)))
			continue
		}
		object, err := d.objectByID(ctx, q, book.ID, row.ObjectID.String)
		if err != nil {
			return out, err
		}
		out.Responses = append(out.Responses, d.reportCard(sync.props, href, object))
	}
	out.SyncToken = cardDAVSyncToken(book.ID, next)
	return out, nil
}
