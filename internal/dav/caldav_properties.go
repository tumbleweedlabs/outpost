package dav

import (
	"context"
	"encoding/xml"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

// readPropfind reads a PROPFIND body and reports whether Depth includes children.
func readPropfind(w http.ResponseWriter, r *http.Request) (PropertyRequest, bool, error) {
	depth := r.Header.Get("Depth")
	switch depth {
	case "0", "1":
	case "", "infinity":
		return PropertyRequest{}, false, davFailure{status: http.StatusForbidden, condition: Property("propfind-finite-depth")}
	default:
		return PropertyRequest{}, false, davFailure{status: http.StatusBadRequest}
	}
	raw, err := readDAVBody(w, r, maxDAVPropertyBytes)
	if err != nil {
		return PropertyRequest{}, false, err
	}
	if len(raw) > 0 && r.Header.Get("Content-Type") != "" && !hasDAVMediaType(r, "application/xml", "text/xml") {
		return PropertyRequest{}, false, davFailure{status: http.StatusUnsupportedMediaType}
	}
	req, err := ReadPropertyRequest(raw)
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
	if (d.target.kind == davHomeResource && children) ||
		(d.target.kind >= davCalendarResource && d.target.slug == virtualdav.SlugTasks) {
		if err := d.ensureTasksRollover(r.Context()); err != nil {
			return err
		}
	}
	var responses []Response
	if err := d.handler.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if len(r.Header.Values("If")) != 0 && d.isVirtualCalendar() {
			vcal, err := d.virtualCalendarTx(ctx, q, d.target.slug)
			if err != nil {
				return err
			}
			if err := d.checkReadVirtualDAVIf(r, q, vcal); err != nil {
				return err
			}
		} else {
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
		}
		var err error
		responses, err = d.davProperties(ctx, q, req, children)
		return err
	}); err != nil {
		return err
	}
	return WriteXML(w, http.StatusMultiStatus, MultiStatus{Responses: responses})
}

func (d calDAVRequest) davProperties(ctx context.Context, q *sqlcgen.Queries, req PropertyRequest, children bool) ([]Response, error) {
	var responses []Response
	collection := Property("collection")
	rootProps := []Element{
		Property("current-user-principal", TextProperty("href", PrincipalPath(d.handle))),
		Property("resourcetype", collection),
	}
	switch d.target.kind {
	case davRootResource:
		responses = append(responses, req.Response(RootPath, rootProps))
		if children {
			responses = append(responses, d.principalProperties(req))
		}
	case davPrincipalResource:
		responses = append(responses, d.principalProperties(req))
		if children {
			responses = append(responses, req.Response(CalendarHomePath(d.handle), rootProps),
				req.Response(ContactsHomePath(d.handle), rootProps))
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
			virtuals, err := d.exposedVirtualCalendarsTx(ctx, q)
			if err != nil {
				return nil, err
			}
			for _, vcal := range virtuals {
				responses = append(responses, d.virtualCalendarProperties(req, vcal))
			}
		}
	case davCalendarResource:
		if d.isVirtualCalendar() {
			vcal, err := d.virtualCalendarTx(ctx, q, d.target.slug)
			if err != nil {
				return nil, err
			}
			responses = append(responses, d.virtualCalendarProperties(req, vcal))
			if children {
				if err := d.walkVirtualEventsTx(ctx, q, vcal, func(ev virtualEvent) error {
					href := d.target.href + url.PathEscape(ev.name)
					responses = append(responses, d.virtualEventProperties(req, href, ev))
					return nil
				}); err != nil {
					return nil, err
				}
			}
			break
		}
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
		if d.isVirtualCalendar() {
			vcal, err := d.virtualCalendarTx(ctx, q, d.target.slug)
			if err != nil {
				return nil, err
			}
			ev, err := d.virtualEventTx(ctx, q, vcal, d.target.name)
			if err != nil {
				return nil, err
			}
			responses = append(responses, d.virtualEventProperties(req, d.target.href, ev))
			break
		}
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

func (d calDAVRequest) principalProperties(req PropertyRequest) Response {
	href := PrincipalPath(d.handle)
	return req.Response(href, []Element{
		Property("resourcetype", Property("collection"), Property("principal")),
		TextProperty("displayname", d.handle),
		Property("principal-URL", TextProperty("href", href)),
		Property("current-user-principal", TextProperty("href", href)),
		calDAVProperty("calendar-home-set", TextProperty("href", CalendarHomePath(d.handle))),
		cardDAVProperty("addressbook-home-set", TextProperty("href", ContactsHomePath(d.handle))),
	})
}

func (d calDAVRequest) calendarProperties(req PropertyRequest, cal sqlcgen.Calendar) Response {
	component := calDAVProperty("comp")
	component.Attrs = []xml.Attr{{Name: xml.Name{Local: "name"}, Value: "VEVENT"}}
	data := calDAVProperty("calendar-data")
	data.Attrs = []xml.Attr{
		{Name: xml.Name{Local: "content-type"}, Value: "text/calendar"},
		{Name: xml.Name{Local: "version"}, Value: "2.0"},
	}
	privileges := Property("current-user-privilege-set", Property("privilege", Property("read")))
	if d.caller.canWrite {
		names := []string{"bind", "unbind", "write-content", "write-properties"}
		// A subscription keeps its events read-only, but like the browser a
		// client can still rename, recolor, or reorder the collection.
		if cal.ReadOnly {
			names = names[3:]
		}
		for _, name := range names {
			privileges.Children = append(privileges.Children, Property("privilege", Property(name)))
		}
	}
	maxSize := calDAVProperty("max-resource-size")
	maxSize.Text = strconv.Itoa(maxDAVEventBytes)
	reports := Property("supported-report-set")
	for _, report := range []Element{Property("sync-collection"), calDAVProperty("calendar-query"), calDAVProperty("calendar-multiget")} {
		reports.Children = append(reports.Children, Property("supported-report", Property("report", report)))
	}
	color := collectionProperty(appleCalendarNamespace, "calendar-color", strings.ToUpper(cal.Color)+cal.DavColorAlpha)
	if cal.DavSymbolicColor != "" {
		color.Attrs = []xml.Attr{{Name: xml.Name{Local: "symbolic-color"}, Value: cal.DavSymbolicColor}}
	}
	props := []Element{
		Property("resourcetype", Property("collection"), calDAVProperty("calendar")),
		TextProperty("displayname", cal.Name),
		Property("current-user-principal", TextProperty("href", PrincipalPath(d.handle))),
		privileges,
		reports,
		TextProperty("getetag", davCollectionETag(cal)),
		collectionProperty(calendarServerNamespace, "getctag", davSyncToken(cal.ID, cal.DavRevision)),
		color,
		collectionProperty(appleCalendarNamespace, "calendar-order", strconv.FormatInt(cal.DavOrder, 10)),
		calDAVProperty("supported-calendar-component-set", component),
		calDAVProperty("supported-calendar-data", data),
		maxSize,
	}
	token := TextProperty("sync-token", davSyncToken(cal.ID, cal.DavRevision))
	if !req.AllProperties() || req.Includes(token.XMLName) {
		props = append(props, token)
	}
	return req.Response(davCalendarPath(d.handle, cal.Slug), props)
}

func (d calDAVRequest) virtualCalendarProperties(req PropertyRequest, vcal virtualCalendar) Response {
	component := calDAVProperty("comp")
	component.Attrs = []xml.Attr{{Name: xml.Name{Local: "name"}, Value: "VEVENT"}}
	data := calDAVProperty("calendar-data")
	data.Attrs = []xml.Attr{
		{Name: xml.Name{Local: "content-type"}, Value: "text/calendar"},
		{Name: xml.Name{Local: "version"}, Value: "2.0"},
	}
	// Built-in virtual calendars are strictly read-only: expose DAV:read only
	// (never write-properties, bind, unbind, or write-content).
	privileges := Property("current-user-privilege-set", Property("privilege", Property("read")))
	maxSize := calDAVProperty("max-resource-size")
	maxSize.Text = strconv.Itoa(maxDAVEventBytes)
	reports := Property("supported-report-set")
	for _, report := range []Element{Property("sync-collection"), calDAVProperty("calendar-query"), calDAVProperty("calendar-multiget")} {
		reports.Children = append(reports.Children, Property("supported-report", Property("report", report)))
	}
	syncTok := d.virtualSyncToken(vcal, vcal.state.Revision)
	props := []Element{
		Property("resourcetype", Property("collection"), calDAVProperty("calendar")),
		TextProperty("displayname", vcal.displayName),
		Property("current-user-principal", TextProperty("href", PrincipalPath(d.handle))),
		privileges,
		reports,
		TextProperty("getetag", d.virtualCollectionETag(vcal)),
		collectionProperty(calendarServerNamespace, "getctag", syncTok),
		collectionProperty(appleCalendarNamespace, "calendar-color", strings.ToUpper(vcal.color)+"FF"),
		collectionProperty(appleCalendarNamespace, "calendar-order", strconv.FormatInt(vcal.order, 10)),
		calDAVProperty("supported-calendar-component-set", component),
		calDAVProperty("supported-calendar-data", data),
		maxSize,
	}
	token := TextProperty("sync-token", syncTok)
	if !req.AllProperties() || req.Includes(token.XMLName) {
		props = append(props, token)
	}
	return req.Response(davCalendarPath(d.handle, vcal.slug), props)
}

func (d calDAVRequest) virtualEventProperties(req PropertyRequest, href string, ev virtualEvent) Response {
	return req.Response(href, d.eventDAVPropertiesWithETag(ev.etag, ev.byteLength))
}

func (d calDAVRequest) eventProperties(req PropertyRequest, href, eventID string, version, byteLength int64) Response {
	return req.Response(href, d.eventDAVProperties(eventID, version, byteLength))
}

func (d calDAVRequest) eventDAVProperties(eventID string, version, byteLength int64) []Element {
	return d.eventDAVPropertiesWithETag(calendar.CollectionETag(eventID, version), byteLength)
}

func (d calDAVRequest) eventDAVPropertiesWithETag(etag string, byteLength int64) []Element {
	return []Element{
		Property("resourcetype"),
		Property("current-user-principal", TextProperty("href", PrincipalPath(d.handle))),
		TextProperty("getetag", etag),
		TextProperty("getcontenttype", "text/calendar; charset=utf-8"),
		TextProperty("getcontentlength", strconv.FormatInt(byteLength, 10)),
	}
}

func davCollectionETag(cal sqlcgen.Calendar) string {
	return calendar.CollectionETag(cal.ID+"-dav", cal.DavRevision)
}
