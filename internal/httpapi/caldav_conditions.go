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

// evaluateDAVIf checks a WebDAV If header. self is the request resource's
// state. lookup resolves another tagged resource on this principal and
// returns sql.ErrNoRows when it does not exist. The result reports whether a
// passing list explicitly validated the request resource's strong ETag.
func (d calDAVRequest) evaluateDAVIf(r *http.Request, self dav.State, lookup func(davResource) (dav.State, error)) (bool, error) {
	values := r.Header.Values("If")
	switch len(values) {
	case 0:
		return false, nil
	case 1:
	default:
		return false, davFailure{status: http.StatusBadRequest}
	}
	passed, validated, err := dav.EvaluateIf(values[0], func(tag string) (dav.State, bool, error) {
		if tag == "" {
			return self, true, nil
		}
		u, err := url.Parse(tag)
		if err != nil || u.User != nil || u.Opaque != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
			(u.IsAbs() && u.Scheme != "http" && u.Scheme != "https") ||
			(u.Host != "" && !strings.EqualFold(u.Host, r.Host)) {
			return dav.State{}, false, nil
		}
		target, err := parseDAVPath(u.EscapedPath(), d.handle)
		if err != nil {
			return dav.State{}, false, nil
		}
		if target == d.target {
			return self, true, nil
		}
		state, err := lookup(target)
		if errors.Is(err, sql.ErrNoRows) {
			return dav.State{}, false, nil
		}
		return state, false, err
	})
	switch {
	case errors.Is(err, dav.ErrInvalidIf):
		return false, davFailure{status: http.StatusBadRequest}
	case err != nil:
		return false, err
	case !passed:
		return false, davFailure{status: http.StatusPreconditionFailed}
	default:
		return validated, nil
	}
}

func (d calDAVRequest) checkDAVIf(r *http.Request, q *sqlcgen.Queries, cal sqlcgen.Calendar, current string) (bool, error) {
	self := dav.State{ETag: current}
	if d.target.kind == davCalendarResource && cal.ID != "" {
		self.SyncToken = davSyncToken(cal.ID, cal.DavRevision)
	}
	return d.evaluateDAVIf(r, self, func(target davResource) (dav.State, error) {
		return d.calendarState(r.Context(), q, target, cal)
	})
}

// checkReadDAVIf uses the same read snapshot as the property or report result.
// cal must be the target Calendar when the request addresses one of its URLs.
func (d calDAVRequest) checkReadDAVIf(r *http.Request, q *sqlcgen.Queries, cal sqlcgen.Calendar) error {
	if len(r.Header.Values("If")) == 0 {
		return nil
	}
	tag := ""
	if cal.ID != "" {
		tag = davCollectionETag(cal)
	}
	if d.target.kind == davEventResource {
		event, err := d.event(r.Context(), q, cal.ID)
		if err != nil {
			return err
		}
		tag = calendarETag(event.ID, event.Version)
	}
	_, err := d.checkDAVIf(r, q, cal, tag)
	return err
}

// calendarState resolves a tagged Calendar or event. cal is reused when the
// tag names a member of the request's Calendar.
func (d calDAVRequest) calendarState(ctx context.Context, q *sqlcgen.Queries, target davResource, cal sqlcgen.Calendar) (dav.State, error) {
	if target.kind != davCalendarResource && target.kind != davEventResource {
		return dav.State{}, sql.ErrNoRows
	}
	lookup := d
	lookup.target = target
	if target.slug != cal.Slug || cal.ID == "" {
		var err error
		cal, err = lookup.calendar(ctx, q)
		if err != nil {
			return dav.State{}, err
		}
	}
	if target.kind == davCalendarResource {
		return dav.State{ETag: davCollectionETag(cal), SyncToken: davSyncToken(cal.ID, cal.DavRevision)}, nil
	}
	event, err := lookup.event(ctx, q, cal.ID)
	if err != nil {
		return dav.State{}, err
	}
	return dav.State{ETag: calendarETag(event.ID, event.Version)}, nil
}
