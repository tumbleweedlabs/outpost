package httpapi

import (
	"context"
	"encoding/xml"
	"net/http"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// readPropfind reads a PROPFIND body and reports whether Depth includes children.
func readPropfind(w http.ResponseWriter, r *http.Request) (dav.PropertyRequest, bool, error) {
	depth := r.Header.Get("Depth")
	switch depth {
	case "0", "1":
	case "", "infinity":
		return dav.PropertyRequest{}, false, davFailure{status: http.StatusForbidden, condition: dav.Property("propfind-finite-depth")}
	default:
		return dav.PropertyRequest{}, false, davFailure{status: http.StatusBadRequest}
	}
	raw, err := readDAVBody(w, r, maxDAVPropertyBytes)
	if err != nil {
		return dav.PropertyRequest{}, false, err
	}
	if len(raw) > 0 && r.Header.Get("Content-Type") != "" && !hasDAVMediaType(r, "application/xml", "text/xml") {
		return dav.PropertyRequest{}, false, davFailure{status: http.StatusUnsupportedMediaType}
	}
	req, err := dav.ReadPropertyRequest(raw)
	if err != nil {
		return req, false, davFailure{status: http.StatusBadRequest}
	}
	return req, depth == "1", nil
}

func (d calDAVRequest) propfind(w http.ResponseWriter, r *http.Request) error {
	req, children, err := readPropfind(w, r)
	if err != nil {
		return err
	}
	var responses []dav.Response
	if err := d.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var cal sqlcgen.Calendar
		if len(r.Header.Values("If")) != 0 && d.target.kind >= davCalendarResource {
			var err error
			cal, err = d.calendar(ctx, q)
			if err != nil {
				return err
			}
		}
		if err := d.checkReadDAVIf(r, q, cal); err != nil {
			return err
		}
		var err error
		responses, err = d.davProperties(ctx, q, req, children)
		return err
	}); err != nil {
		return err
	}
	return dav.WriteXML(w, http.StatusMultiStatus, dav.MultiStatus{Responses: responses})
}

func (d calDAVRequest) davProperties(ctx context.Context, q *sqlcgen.Queries, req dav.PropertyRequest, children bool) ([]dav.Response, error) {
	var responses []dav.Response
	collection := dav.Property("collection")
	rootProps := []dav.Element{
		dav.Property("current-user-principal", dav.TextProperty("href", davPrincipalPath(d.handle))),
		dav.Property("resourcetype", collection),
	}
	switch d.target.kind {
	case davRootResource:
		responses = append(responses, req.Response(davRoot, rootProps))
		if children {
			responses = append(responses, d.principalProperties(req))
		}
	case davPrincipalResource:
		responses = append(responses, d.principalProperties(req))
		if children {
			responses = append(responses, req.Response(davHomePath(d.handle), rootProps),
				req.Response(davAddressBookHomePath(d.handle), rootProps))
		}
	case davHomeResource:
		responses = append(responses, req.Response(d.target.href, rootProps))
		if children {
			rows, err := q.ListDAVCalendars(ctx, d.caller.workspaceID)
			if err != nil {
				return nil, err
			}
			for _, row := range rows {
				responses = append(responses, d.calendarProperties(req, row))
			}
		}
	case davCalendarResource:
		cal, err := d.calendar(ctx, q)
		if err != nil {
			return nil, err
		}
		responses = append(responses, d.calendarProperties(req, cal))
		if children {
			rows, err := q.ListDAVCalendarObjects(ctx, sqlcgen.ListDAVCalendarObjectsParams{
				WorkspaceID: d.caller.workspaceID, CalendarID: cal.ID,
			})
			if err != nil {
				return nil, err
			}
			for _, row := range rows {
				href := d.target.href + davEventSegment(row.ID, row.DavName)
				responses = append(responses, d.eventProperties(req, href, row.ID, row.Version, row.ByteLength))
			}
		}
	case davEventResource:
		cal, err := d.calendar(ctx, q)
		if err != nil {
			return nil, err
		}
		row, err := d.event(ctx, q, cal.ID)
		if err != nil {
			return nil, err
		}
		responses = append(responses, d.eventProperties(req, d.target.href, row.ID, row.Version, int64(len(row.Ical))))
	}
	return responses, nil
}

func (d calDAVRequest) principalProperties(req dav.PropertyRequest) dav.Response {
	href := davPrincipalPath(d.handle)
	return req.Response(href, []dav.Element{
		dav.Property("resourcetype", dav.Property("collection"), dav.Property("principal")),
		dav.TextProperty("displayname", d.handle),
		dav.Property("principal-URL", dav.TextProperty("href", href)),
		dav.Property("current-user-principal", dav.TextProperty("href", href)),
		calDAVProperty("calendar-home-set", dav.TextProperty("href", davHomePath(d.handle))),
		cardDAVProperty("addressbook-home-set", dav.TextProperty("href", davAddressBookHomePath(d.handle))),
	})
}

func (d calDAVRequest) calendarProperties(req dav.PropertyRequest, cal sqlcgen.Calendar) dav.Response {
	component := calDAVProperty("comp")
	component.Attrs = []xml.Attr{{Name: xml.Name{Local: "name"}, Value: "VEVENT"}}
	data := calDAVProperty("calendar-data")
	data.Attrs = []xml.Attr{
		{Name: xml.Name{Local: "content-type"}, Value: "text/calendar"},
		{Name: xml.Name{Local: "version"}, Value: "2.0"},
	}
	privileges := dav.Property("current-user-privilege-set", dav.Property("privilege", dav.Property("read")))
	if d.caller.canWrite {
		names := []string{"bind", "unbind", "write-content", "write-properties"}
		// A subscription keeps its events read-only, but like the browser a
		// client can still rename, recolor, or reorder the collection.
		if cal.ReadOnly {
			names = names[3:]
		}
		for _, name := range names {
			privileges.Children = append(privileges.Children, dav.Property("privilege", dav.Property(name)))
		}
	}
	maxSize := calDAVProperty("max-resource-size")
	maxSize.Text = strconv.Itoa(maxDAVEventBytes)
	reports := dav.Property("supported-report-set")
	for _, report := range []dav.Element{dav.Property("sync-collection"), calDAVProperty("calendar-query"), calDAVProperty("calendar-multiget")} {
		reports.Children = append(reports.Children, dav.Property("supported-report", dav.Property("report", report)))
	}
	color := collectionProperty(appleCalendarNamespace, "calendar-color", strings.ToUpper(cal.Color)+cal.DavColorAlpha)
	if cal.DavSymbolicColor != "" {
		color.Attrs = []xml.Attr{{Name: xml.Name{Local: "symbolic-color"}, Value: cal.DavSymbolicColor}}
	}
	props := []dav.Element{
		dav.Property("resourcetype", dav.Property("collection"), calDAVProperty("calendar")),
		dav.TextProperty("displayname", cal.Name),
		dav.Property("current-user-principal", dav.TextProperty("href", davPrincipalPath(d.handle))),
		privileges,
		reports,
		dav.TextProperty("getetag", davCollectionETag(cal)),
		collectionProperty(calendarServerNamespace, "getctag", davSyncToken(cal.ID, cal.DavRevision)),
		color,
		collectionProperty(appleCalendarNamespace, "calendar-order", strconv.FormatInt(cal.DavOrder, 10)),
		calDAVProperty("supported-calendar-component-set", component),
		calDAVProperty("supported-calendar-data", data),
		maxSize,
	}
	token := dav.TextProperty("sync-token", davSyncToken(cal.ID, cal.DavRevision))
	if !req.AllProperties() || req.Includes(token.XMLName) {
		props = append(props, token)
	}
	return req.Response(davCalendarPath(d.handle, cal.Slug), props)
}

func (d calDAVRequest) eventProperties(req dav.PropertyRequest, href, id string, version, byteLength int64) dav.Response {
	return req.Response(href, d.eventDAVProperties(id, version, byteLength))
}

func (d calDAVRequest) eventDAVProperties(id string, version, byteLength int64) []dav.Element {
	return []dav.Element{
		dav.Property("resourcetype"),
		dav.Property("current-user-principal", dav.TextProperty("href", davPrincipalPath(d.handle))),
		dav.TextProperty("getetag", calendarETag(id, version)),
		dav.TextProperty("getcontenttype", "text/calendar; charset=utf-8"),
		dav.TextProperty("getcontentlength", strconv.FormatInt(byteLength, 10)),
	}
}

func davCollectionETag(cal sqlcgen.Calendar) string {
	return calendarETag(cal.ID+"-dav", cal.DavRevision)
}
