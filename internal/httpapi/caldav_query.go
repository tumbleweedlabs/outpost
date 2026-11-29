package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

type calendarQuery struct {
	never       bool
	rangeFilter *calendar.DAVTimeRange
}

func readCalendarQuery(ctx context.Context, children []dav.Element) (calendarQuery, error) {
	var query calendarQuery
	var filter *dav.Element
	var zone *dav.Element
	for i := range children {
		el := &children[i]
		if el.XMLName == calDAVProperty("filter").XMLName && filter == nil {
			filter = el
		} else if el.XMLName == calDAVProperty("timezone").XMLName && zone == nil && len(el.Children) == 0 && strings.TrimSpace(el.Text) != "" {
			zone = el
		} else {
			return query, davFailure{status: http.StatusBadRequest}
		}
	}
	if filter == nil || len(filter.Children) != 1 {
		return query, davFailure{status: http.StatusBadRequest}
	}
	root := filter.Children[0]
	unsupported := calDAVError(http.StatusForbidden, "supported-filter")
	if root.XMLName != calDAVProperty("comp-filter").XMLName || componentName(root) != "VCALENDAR" {
		return query, unsupported
	}
	for _, component := range root.Children {
		name := componentName(component)
		if component.XMLName != calDAVProperty("comp-filter").XMLName || len(component.Children) > 1 {
			return query, unsupported
		}
		var condition dav.Element
		if len(component.Children) != 0 {
			condition = component.Children[0]
		}
		absent := condition.XMLName == calDAVProperty("is-not-defined").XMLName
		switch name {
		case "VTODO", "VJOURNAL", "VFREEBUSY":
			// These components are never present in an Outpost Calendar object.
			query.never = query.never || !absent
		case "VEVENT":
			switch {
			case absent:
				query.never = true
			case len(component.Children) == 0:
			case condition.XMLName == calDAVProperty("time-range").XMLName && query.rangeFilter == nil && len(condition.Children) == 0:
				timezone := ""
				if zone != nil {
					timezone = strings.TrimSpace(zone.Text)
				}
				when, err := calendar.NewDAVTimeRange(ctx, davAttribute(condition, "start"), davAttribute(condition, "end"), timezone)
				if errors.Is(err, calendar.ErrDAVQueryTimezone) {
					return query, calDAVError(http.StatusForbidden, "valid-calendar-data")
				}
				if err != nil {
					return query, calDAVError(http.StatusForbidden, "valid-filter")
				}
				query.rangeFilter = &when
			default:
				return query, unsupported
			}
		default:
			return query, unsupported
		}
	}
	return query, nil
}

func davAttribute(element dav.Element, local string) string {
	for _, attr := range element.Attrs {
		if attr.Name.Space == "" && attr.Name.Local == local {
			return attr.Value
		}
	}
	return ""
}

func componentName(element dav.Element) string {
	return strings.ToUpper(davAttribute(element, "name"))
}

func (d calDAVRequest) queryCalendar(requestCtx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar, doc dav.Element, depth string) (_ dav.MultiStatus, err error) {
	const queryTimeout = 5 * time.Second
	const maxMetadataMatches = 4096
	const maxCalendarScanBytes = 128 << 20

	ctx, cancel := context.WithTimeout(requestCtx, queryTimeout)
	defer cancel()
	defer func() {
		if ctx.Err() == context.DeadlineExceeded && requestCtx.Err() == nil {
			err = davReportLimit()
		}
	}()
	var out dav.MultiStatus
	switch depth {
	case "", "0", "1", "infinity":
	default:
		return out, davFailure{status: http.StatusBadRequest}
	}
	req, children, err := reportProperties(doc)
	if err != nil {
		return out, err
	}
	query, err := readCalendarQuery(ctx, children)
	if err != nil {
		return out, err
	}
	_, withData := req.Requested(calendarDataName)
	maxMatches := maxMetadataMatches
	if withData {
		maxMatches = maxDAVReportMembers
	}
	var returnBytes, scannedBytes int
	addIfMatch := func(href, id string, version, byteLength int64, raw string) error {
		if query.never {
			return nil
		}
		if query.rangeFilter != nil {
			scannedBytes += len(raw)
			if scannedBytes > maxCalendarScanBytes {
				return davReportLimit()
			}
			match, complete, err := query.rangeFilter.Matches(ctx, raw)
			if ctx.Err() != nil {
				return ctx.Err()
			}
			// Keep uncertain matches available to the client. Some stored
			// objects need client-specific time zones or recurrence rules.
			if err == nil && complete && !match {
				return nil
			}
		}
		if withData {
			returnBytes += len(raw)
		}
		if len(out.Responses) == maxMatches || returnBytes > maxDAVReportData {
			return davReportLimit()
		}
		out.Responses = append(out.Responses, d.reportEvent(req, href, id, version, byteLength, raw))
		return nil
	}
	if d.target.kind == davEventResource {
		event, err := d.event(ctx, q, cal.ID)
		if err != nil {
			return out, err
		}
		err = addIfMatch(d.target.href, event.ID, event.Version, int64(len(event.Ical)), event.Ical)
		return out, err
	}
	if query.never || depth == "" || depth == "0" {
		return out, nil
	}
	const batch = 16
	args := sqlcgen.ListDAVCalendarQuerySourcesParams{WorkspaceID: cal.WorkspaceID, CalendarID: cal.ID, PageSize: batch, IncludeData: withData || query.rangeFilter != nil}
	for {
		rows, err := q.ListDAVCalendarQuerySources(ctx, args)
		if err != nil {
			return out, err
		}
		for _, row := range rows {
			href := d.target.href + davEventSegment(row.ID, row.DavName)
			if err := addIfMatch(href, row.ID, row.Version, row.ByteLength, row.Ical); err != nil {
				return out, err
			}
			args.AfterID = row.ID
		}
		if len(rows) < batch {
			return out, nil
		}
	}
}
