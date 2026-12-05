package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func (d calDAVRequest) event(ctx context.Context, q *sqlcgen.Queries, calendarID string) (sqlcgen.CalendarEvent, error) {
	return q.GetDAVCalendarEvent(ctx, sqlcgen.GetDAVCalendarEventParams{
		WorkspaceID: d.caller.workspaceID, CalendarID: calendarID, Name: d.target.name,
	})
}

func davEventSegment(id string, name sql.NullString) string {
	return url.PathEscape(davEventName(id, name))
}

func davMemberSegment(name string) string { return url.PathEscape(name) }

func davEventName(id string, name sql.NullString) string {
	return calendar.DAVEventName(id, name)
}

func (d calDAVRequest) readEvent(w http.ResponseWriter, r *http.Request) error {
	var event sqlcgen.CalendarEvent
	var tag string
	err := d.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		cal, err := d.calendar(ctx, q)
		if err != nil {
			return err
		}
		event, err = d.event(ctx, q, cal.ID)
		if err != nil {
			return err
		}
		tag = calendarETag(event.ID, event.Version)
		_, err = d.checkDAVIf(r, q, cal, tag)
		return err
	})
	if err != nil {
		return err
	}
	w.Header().Set("ETag", tag)
	status := davPreconditionStatus(r, tag, false, false)
	if status == http.StatusNotModified {
		w.WriteHeader(status)
		return nil
	}
	if status != 0 {
		return davFailure{status: status}
	}
	w.Header().Set("Content-Type", "text/calendar; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(event.Ical)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = io.WriteString(w, event.Ical)
	}
	return nil
}

func (d calDAVRequest) writeEvent(w http.ResponseWriter, r *http.Request) error {
	var payload calendar.Payload
	var payloadErr error
	if r.Method == http.MethodPut {
		payload, payloadErr = readDAVEvent(w, r)
	}
	var row sqlcgen.CalendarEvent
	var created bool
	err := d.store.WriteTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := d.authorizeWrite(ctx, q); err != nil {
			return err
		}
		cal, err := d.calendar(ctx, q)
		if err != nil {
			return err
		}
		if cal.ReadOnly {
			return davFailure{status: http.StatusForbidden}
		}
		current, err := d.event(ctx, q, cal.ID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		created = errors.Is(err, sql.ErrNoRows)
		if created && r.Method == http.MethodDelete {
			return sql.ErrNoRows
		}
		tag := ""
		if !created {
			tag = calendarETag(current.ID, current.Version)
		}
		ifMatch, err := d.checkDAVIf(r, q, cal, tag)
		if err != nil {
			return err
		}
		if status := davPreconditionStatus(r, tag, true, ifMatch); status != 0 {
			return davFailure{status: status}
		}
		calSvc, err := requireCalendarService(d.deps)
		if err != nil {
			return err
		}
		if r.Method == http.MethodDelete {
			return calSvc.DeleteEventTx(ctx, q, calendar.OriginDAV(), current)
		}
		if payloadErr != nil {
			return payloadErr
		}
		if created {
			row, err = d.createEvent(ctx, q, calSvc, cal.ID, payload)
		} else {
			if current.Uid != payload.UID {
				return calDAVError(http.StatusForbidden, "no-uid-conflict")
			}
			row, err = calSvc.ReplaceEventTx(ctx, q, calendar.OriginDAV(), current, cal.ID, payload)
		}
		return err
	})
	if err != nil {
		return err
	}
	if r.Method == http.MethodPut {
		w.Header().Set("ETag", calendarETag(row.ID, row.Version))
	}
	if created {
		w.Header().Set("Location", d.target.href)
		w.WriteHeader(http.StatusCreated)
	} else {
		w.WriteHeader(http.StatusNoContent)
	}
	return nil
}

func (d calDAVRequest) authorizeWrite(ctx context.Context, q *sqlcgen.Queries) error {
	if d.caller.bearer != nil {
		return d.accounts.AuthorizeMutation(ctx, q, d.caller.bearer, false, false)
	}
	canWrite, err := d.accounts.AuthorizeDAVPasswordWrite(ctx, q, d.caller.basic)
	if err != nil {
		return err
	}
	if !canWrite {
		return davFailure{status: http.StatusForbidden}
	}
	return nil
}

func (d calDAVRequest) createEvent(ctx context.Context, q *sqlcgen.Queries, calSvc *calendar.Service, calendarID string, payload calendar.Payload) (sqlcgen.CalendarEvent, error) {
	other, err := q.GetDAVEventUIDConflict(ctx, sqlcgen.GetDAVEventUIDConflictParams{
		WorkspaceID: d.caller.workspaceID, CalendarID: calendarID, Uid: payload.UID,
	})
	if err == nil {
		href := davCalendarPath(d.handle, d.target.slug) + davEventSegment(other.ID, other.DavName)
		return sqlcgen.CalendarEvent{}, calDAVError(http.StatusForbidden, "no-uid-conflict", dav.TextProperty("href", href))
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.CalendarEvent{}, err
	}
	eventID, err := id.New(id.PrefixEvent)
	if err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	return calSvc.InsertEventTx(ctx, q, calendar.OriginDAV(), d.caller.workspaceID, calendarID, eventID, d.target.name, payload)
}

func readDAVEvent(w http.ResponseWriter, r *http.Request) (calendar.Payload, error) {
	if !hasDAVMediaType(r, "text/calendar") {
		return calendar.Payload{}, calDAVError(http.StatusForbidden, "supported-calendar-data")
	}
	raw, err := readDAVBody(w, r, maxDAVEventBytes)
	if err != nil {
		return calendar.Payload{}, err
	}
	payload, err := calendar.InspectDAV(string(raw))
	switch {
	case errors.Is(err, calendar.ErrDAVCalendarData):
		return calendar.Payload{}, calDAVError(http.StatusForbidden, "valid-calendar-data")
	case errors.Is(err, calendar.ErrDAVComponent):
		return calendar.Payload{}, calDAVError(http.StatusForbidden, "supported-calendar-component")
	case errors.Is(err, calendar.ErrDAVObject):
		return calendar.Payload{}, calDAVError(http.StatusForbidden, "valid-calendar-object-resource")
	default:
		return payload, err
	}
}

// Evaluate standard HTTP entity-tag conditions against the current representation.
// Call with the writer held for mutations so a concurrent writer cannot invalidate the result.
func davPreconditionStatus(r *http.Request, current string, requireValidator, davMatch bool) int {
	matches := r.Header.Values("If-Match")
	if len(matches) != 0 {
		match, valid := matchDAVTags(strings.Join(matches, ","), current, false)
		if !valid {
			return http.StatusBadRequest
		}
		if !match {
			return http.StatusPreconditionFailed
		}
	}
	if none := r.Header.Values("If-None-Match"); len(none) != 0 {
		match, valid := matchDAVTags(strings.Join(none, ","), current, true)
		if !valid {
			return http.StatusBadRequest
		}
		if match {
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				return http.StatusPreconditionFailed
			}
			return http.StatusNotModified
		}
	}
	if requireValidator && current != "" && len(matches) == 0 && !davMatch {
		return http.StatusPreconditionRequired
	}
	return 0
}

func matchDAVTags(value, current string, weakComparison bool) (match, valid bool) {
	rest := strings.Trim(value, " \t")
	if rest == "*" {
		return current != "", true
	}
	for {
		rest = strings.TrimLeft(rest, ", \t")
		if rest == "" {
			return match, valid
		}
		tag, weak := strings.CutPrefix(rest, "W/")
		if !strings.HasPrefix(tag, `"`) {
			return false, false
		}
		end := strings.IndexByte(tag[1:], '"') + 1
		if end == 0 {
			return false, false
		}
		for i := 1; i < end; i++ {
			if tag[i] <= ' ' || tag[i] == 0x7f {
				return false, false
			}
		}
		valid = true
		match = match || ((!weak || weakComparison) && tag[:end+1] == current)
		rest = strings.TrimLeft(tag[end+1:], " \t")
		if rest != "" && rest[0] != ',' {
			return false, false
		}
	}
}
