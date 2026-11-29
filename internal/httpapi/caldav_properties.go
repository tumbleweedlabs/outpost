package httpapi

import (
	"context"
	"encoding/xml"
	"net/http"
	"strconv"

	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func (d calDAVRequest) propfind(w http.ResponseWriter, r *http.Request) error {
	depth := r.Header.Get("Depth")
	switch depth {
	case "0", "1":
	case "", "infinity":
		return davFailure{status: http.StatusForbidden, condition: dav.Property("propfind-finite-depth")}
	default:
		return davFailure{status: http.StatusBadRequest}
	}
	raw, err := readDAVBody(w, r, maxDAVPropertyBytes)
	if err != nil {
		return err
	}
	if len(raw) > 0 && r.Header.Get("Content-Type") != "" && !hasDAVMediaType(r, "application/xml", "text/xml") {
		return davFailure{status: http.StatusUnsupportedMediaType}
	}
	req, err := dav.ReadPropertyRequest(raw)
	if err != nil {
		return davFailure{status: http.StatusBadRequest}
	}
	var responses []dav.Response
	if err := d.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		responses, err = d.davProperties(ctx, q, req, depth == "1")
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
			responses = append(responses, req.Response(davHomePath(d.handle), rootProps))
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
	if d.caller.canWrite && !cal.ReadOnly {
		for _, name := range []string{"bind", "unbind", "write-content"} {
			privileges.Children = append(privileges.Children, dav.Property("privilege", dav.Property(name)))
		}
	}
	maxSize := calDAVProperty("max-resource-size")
	maxSize.Text = strconv.Itoa(maxDAVEventBytes)
	return req.Response(davCalendarPath(d.handle, cal.Slug), []dav.Element{
		dav.Property("resourcetype", dav.Property("collection"), calDAVProperty("calendar")),
		dav.TextProperty("displayname", cal.Name),
		dav.Property("current-user-principal", dav.TextProperty("href", davPrincipalPath(d.handle))),
		privileges,
		calDAVProperty("supported-calendar-component-set", component),
		calDAVProperty("supported-calendar-data", data),
		maxSize,
	})
}

func (d calDAVRequest) eventProperties(req dav.PropertyRequest, href, id string, version, byteLength int64) dav.Response {
	return req.Response(href, []dav.Element{
		dav.Property("resourcetype"),
		dav.Property("current-user-principal", dav.TextProperty("href", davPrincipalPath(d.handle))),
		dav.TextProperty("getetag", calendarETag(id, version)),
		dav.TextProperty("getcontenttype", "text/calendar; charset=utf-8"),
		dav.TextProperty("getcontentlength", strconv.FormatInt(byteLength, 10)),
	})
}
