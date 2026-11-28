package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	maxDAVReportMembers = 512
	maxDAVReportData    = 16 << 20
)

var calendarDataName = calDAVProperty("calendar-data").XMLName

func (d calDAVRequest) report(w http.ResponseWriter, r *http.Request) error {
	doc, err := readDAVDocument(w, r)
	if err != nil {
		return err
	}
	var handler func(context.Context, *sqlcgen.Queries, sqlcgen.Calendar) (dav.MultiStatus, error)
	switch doc.XMLName {
	case calDAVProperty("calendar-query").XMLName:
		handler = func(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar) (dav.MultiStatus, error) {
			return d.queryCalendar(ctx, q, cal, doc, r.Header.Get("Depth"))
		}
	case calDAVProperty("calendar-multiget").XMLName:
		if d.target.kind == davCalendarResource {
			handler = func(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar) (dav.MultiStatus, error) {
				return d.multigetCalendar(ctx, q, cal, doc, r.Host)
			}
		}
	case dav.Property("sync-collection").XMLName:
		if d.target.kind == davCalendarResource {
			handler = func(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar) (dav.MultiStatus, error) {
				return d.syncCalendar(ctx, q, cal, doc, r.Header.Get("Depth"))
			}
		}
	}
	if handler == nil {
		return davFailure{status: http.StatusForbidden, condition: dav.Property("supported-report")}
	}
	var response dav.MultiStatus
	if err := d.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		cal, err := d.calendar(ctx, q)
		if err != nil {
			return err
		}
		if err := d.checkReadDAVIf(r, q, cal); err != nil {
			return err
		}
		response, err = handler(ctx, q, cal)
		return err
	}); err != nil {
		return err
	}
	return dav.WriteXML(w, http.StatusMultiStatus, response)
}

func readDAVDocument(w http.ResponseWriter, r *http.Request) (dav.Element, error) {
	raw, err := readDAVBody(w, r, maxDAVPropertyBytes)
	if err != nil {
		return dav.Element{}, err
	}
	if r.Header.Get("Content-Type") != "" && !hasDAVMediaType(r, "application/xml", "text/xml") {
		return dav.Element{}, davFailure{status: http.StatusUnsupportedMediaType}
	}
	doc, err := dav.ReadElement(raw)
	if err != nil {
		return doc, davFailure{status: http.StatusBadRequest}
	}
	return doc, nil
}

// Report marshalling allows at most one property selection. The two CalDAV
// reports default to allprop. Calendar data is delivered only by explicit request.
func reportProperties(doc dav.Element) (req dav.PropertyRequest, children []dav.Element, err error) {
	seen := false
	for _, child := range doc.Children {
		selection, ok := dav.SelectProperties(child)
		if !ok {
			children = append(children, child)
			continue
		}
		if seen {
			return req, nil, davFailure{status: http.StatusBadRequest}
		}
		req, seen = selection, true
	}
	if !seen {
		req, _ = dav.SelectProperties(dav.Property("allprop"))
	}
	if data, ok := req.Requested(calendarDataName); ok {
		if len(data.Children) != 0 || strings.TrimSpace(data.Text) != "" {
			return req, nil, calDAVError(http.StatusForbidden, "supported-calendar-data")
		}
		for _, attribute := range data.Attrs {
			if (attribute.Name.Local == "content-type" && attribute.Value != "text/calendar") ||
				(attribute.Name.Local == "version" && attribute.Value != "2.0") {
				return req, nil, calDAVError(http.StatusForbidden, "supported-calendar-data")
			}
		}
	}
	return req, children, nil
}

func davReportLimit() davFailure {
	return davFailure{status: http.StatusInsufficientStorage, condition: dav.Property("number-of-matches-within-limits")}
}

func (d calDAVRequest) multigetCalendar(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar, doc dav.Element, host string) (dav.MultiStatus, error) {
	var out dav.MultiStatus
	req, hrefs, err := reportProperties(doc)
	if err != nil {
		return out, err
	}
	if len(hrefs) == 0 {
		return out, davFailure{status: http.StatusBadRequest}
	}
	if len(hrefs) > maxDAVReportMembers {
		return out, davReportLimit()
	}
	_, withData := req.Requested(calendarDataName)
	size := 0
	for _, href := range hrefs {
		if href.XMLName != dav.Property("href").XMLName || len(href.Children) != 0 {
			return out, davFailure{status: http.StatusBadRequest}
		}
		u, err := url.Parse(strings.TrimSpace(href.Text))
		if err != nil || u.Opaque != "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
			!strings.HasPrefix(u.EscapedPath(), "/") || (u.IsAbs() && u.Scheme != "https" && u.Scheme != "http") {
			return out, davFailure{status: http.StatusBadRequest}
		}
		path := u.EscapedPath()
		target, err := parseDAVPath(path, d.handle)
		if err != nil || target.kind != davEventResource || target.slug != cal.Slug ||
			(u.Host != "" && !strings.EqualFold(u.Host, host)) {
			out.Responses = append(out.Responses, dav.StatusResponse(path, http.StatusNotFound))
			continue
		}
		member := d
		member.target = target
		event, err := member.event(ctx, q, cal.ID)
		if errors.Is(err, sql.ErrNoRows) {
			out.Responses = append(out.Responses, dav.StatusResponse(path, http.StatusNotFound))
			continue
		}
		if err != nil {
			return out, err
		}
		if withData {
			size += len(event.Ical)
			if size > maxDAVReportData {
				return out, davReportLimit()
			}
		}
		out.Responses = append(out.Responses, d.reportEvent(req, path, event.ID, event.Version, int64(len(event.Ical)), event.Ical))
	}
	return out, nil
}

func (d calDAVRequest) reportEvent(req dav.PropertyRequest, href, id string, version, size int64, raw string) dav.Response {
	props := d.eventDAVProperties(id, version, size)
	if _, ok := req.Requested(calendarDataName); ok {
		data := calDAVProperty("calendar-data")
		data.Text = raw
		props = append(props, data)
	}
	return req.Response(href, props)
}

func davSyncToken(id string, revision int64) string {
	return "urn:outpost:caldav:sync:" + id + ":" + strconv.FormatInt(revision, 10)
}

func (d calDAVRequest) syncCalendar(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar, doc dav.Element, depth string) (dav.MultiStatus, error) {
	var out dav.MultiStatus
	if depth != "" && depth != "0" {
		return out, davFailure{status: http.StatusBadRequest}
	}
	req, children, err := reportProperties(doc)
	if err != nil {
		return out, err
	}
	limit := int64(maxDAVReportMembers)
	var token, level *dav.Element
	limited := false
	for i := range children {
		el := &children[i]
		switch el.XMLName {
		case dav.Property("sync-token").XMLName:
			if token == nil && len(el.Children) == 0 {
				token = el
				continue
			}
		case dav.Property("sync-level").XMLName:
			if level == nil && len(el.Children) == 0 {
				level = el
				continue
			}
		case dav.Property("limit").XMLName:
			if !limited && len(el.Children) == 1 && el.Children[0].XMLName == dav.Property("nresults").XMLName &&
				len(el.Children[0].Children) == 0 {
				n, err := strconv.ParseInt(strings.TrimSpace(el.Children[0].Text), 10, 64)
				if err == nil && n > 0 {
					limited = true
					limit = min(n, limit)
					continue
				}
			}
		}
		return out, davFailure{status: http.StatusBadRequest}
	}
	if token == nil || level == nil || !req.HasExplicitProperties() {
		return out, davFailure{status: http.StatusBadRequest}
	}
	if v := strings.TrimSpace(level.Text); v != "1" && v != "infinite" {
		return out, davFailure{status: http.StatusForbidden, condition: dav.Property("sync-traversal-supported")}
	}
	value := strings.TrimSpace(token.Text)
	var after int64
	if value != "" {
		prefix, rev, ok := strings.Cut(value, cal.ID+":")
		version, err := strconv.ParseInt(rev, 10, 64)
		if !ok || prefix != "urn:outpost:caldav:sync:" || err != nil || version < 0 ||
			version > cal.DavRevision || value != davSyncToken(cal.ID, version) {
			return out, davFailure{status: http.StatusForbidden, condition: dav.Property("valid-sync-token")}
		}
		after = version
	}
	_, withData := req.Requested(calendarDataName)
	pageSize := limit + 1
	if withData {
		// Bound raw payloads held by the query as well as the response.
		pageSize = min(pageSize, maxDAVReportData/maxDAVEventBytes+1)
	}
	rows, err := q.ListDAVCalendarChanges(ctx, sqlcgen.ListDAVCalendarChangesParams{
		WorkspaceID: cal.WorkspaceID, CalendarID: cal.ID, AfterRevision: after,
		Initial: value == "", IncludeData: withData, PageSize: pageSize,
	})
	if err != nil {
		return out, err
	}
	bytes := 0
	next := cal.DavRevision
	for i, row := range rows {
		bytes += len(row.Ical)
		if int64(i) == limit || bytes > maxDAVReportData || (withData && int64(i) == pageSize-1) {
			if i == 0 {
				// One legacy or imported object can exceed the response budget.
				return out, davReportLimit()
			}
			next = rows[i-1].Revision
			out.Responses = append(out.Responses, dav.StatusResponse(d.target.href, http.StatusInsufficientStorage, dav.Property("number-of-matches-within-limits")))
			break
		}
		href := d.target.href + url.PathEscape(row.Name)
		if row.EventID.Valid {
			out.Responses = append(out.Responses, d.reportEvent(req, href, row.EventID.String, row.Version, row.ByteLength, row.Ical))
		} else {
			out.Responses = append(out.Responses, dav.StatusResponse(href, http.StatusNotFound))
		}
	}
	out.SyncToken = davSyncToken(cal.ID, next)
	return out, nil
}
