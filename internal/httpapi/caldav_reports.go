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

// Report marshalling allows at most one property selection. The CalDAV and
// CardDAV reports default to allprop.
func reportSelection(doc dav.Element) (req dav.PropertyRequest, children []dav.Element, err error) {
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
	return req, children, nil
}

// Calendar data is delivered only by explicit request.
func reportProperties(doc dav.Element) (req dav.PropertyRequest, children []dav.Element, err error) {
	req, children, err = reportSelection(doc)
	if err != nil {
		return req, nil, err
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
		path, target, err := d.reportHref(href, host)
		if err != nil {
			return out, err
		}
		if target.kind != davEventResource || target.slug != cal.Slug {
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

// reportHref reads one multiget href. A foreign or unknown href returns the
// zero resource so the caller reports it as missing.
func (d calDAVRequest) reportHref(href dav.Element, host string) (string, davResource, error) {
	if href.XMLName != dav.Property("href").XMLName || len(href.Children) != 0 {
		return "", davResource{}, davFailure{status: http.StatusBadRequest}
	}
	u, err := url.Parse(strings.TrimSpace(href.Text))
	if err != nil || u.Opaque != "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		!strings.HasPrefix(u.EscapedPath(), "/") || (u.IsAbs() && u.Scheme != "https" && u.Scheme != "http") {
		return "", davResource{}, davFailure{status: http.StatusBadRequest}
	}
	path := u.EscapedPath()
	target, err := parseDAVPath(path, d.handle)
	if err != nil || (u.Host != "" && !strings.EqualFold(u.Host, host)) {
		return path, davResource{}, nil
	}
	return path, target, nil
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

const (
	calDAVSyncScheme  = "urn:outpost:caldav:sync:"
	cardDAVSyncScheme = "urn:outpost:carddav:sync:"
)

func davSyncToken(id string, revision int64) string {
	return calDAVSyncScheme + id + ":" + strconv.FormatInt(revision, 10)
}

func cardDAVSyncToken(id string, revision int64) string {
	return cardDAVSyncScheme + id + ":" + strconv.FormatInt(revision, 10)
}

// parseDAVSyncToken returns the revision after which to report changes. A
// token from another scheme, collection or a future revision, including one
// from a deleted and recreated collection, is invalid.
func parseDAVSyncToken(value, scheme, collectionID string, current int64) (int64, error) {
	if value == "" {
		return 0, nil
	}
	prefix, rev, ok := strings.Cut(value, collectionID+":")
	version, err := strconv.ParseInt(rev, 10, 64)
	if !ok || prefix != scheme || err != nil || version < 0 || version > current ||
		value != scheme+collectionID+":"+strconv.FormatInt(version, 10) {
		return 0, davFailure{status: http.StatusForbidden, condition: dav.Property("valid-sync-token")}
	}
	return version, nil
}

type syncCollectionRequest struct {
	props dav.PropertyRequest
	token string
	limit int64
}

// readSyncCollection validates an RFC 6578 report body. selection reads the
// property selection, including any protocol-specific data property.
func readSyncCollection(doc dav.Element, depth string, selection func(dav.Element) (dav.PropertyRequest, []dav.Element, error)) (syncCollectionRequest, error) {
	var out syncCollectionRequest
	if depth != "" && depth != "0" {
		return out, davFailure{status: http.StatusBadRequest}
	}
	req, children, err := selection(doc)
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
	return syncCollectionRequest{props: req, token: strings.TrimSpace(token.Text), limit: limit}, nil
}

func (d calDAVRequest) syncCalendar(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar, doc dav.Element, depth string) (dav.MultiStatus, error) {
	var out dav.MultiStatus
	sync, err := readSyncCollection(doc, depth, reportProperties)
	if err != nil {
		return out, err
	}
	req, limit, value := sync.props, sync.limit, sync.token
	after, err := parseDAVSyncToken(value, calDAVSyncScheme, cal.ID, cal.DavRevision)
	if err != nil {
		return out, err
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
