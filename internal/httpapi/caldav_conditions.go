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

func (d calDAVRequest) checkDAVIf(r *http.Request, q *sqlcgen.Queries, cal sqlcgen.Calendar, current string) (bool, error) {
	values := r.Header.Values("If")
	switch len(values) {
	case 0:
		return false, nil
	case 1:
	default:
		return false, davFailure{status: http.StatusBadRequest}
	}
	passed, validated, err := dav.EvaluateIf(values[0], func(tag string) (dav.State, bool, error) {
		return d.davState(r.Context(), q, r.Host, tag, cal, current)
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

func (d calDAVRequest) davState(ctx context.Context, q *sqlcgen.Queries, host, tag string, cal sqlcgen.Calendar, current string) (dav.State, bool, error) {
	target := d.target
	if tag != "" {
		u, err := url.Parse(tag)
		if err != nil || u.User != nil || u.Opaque != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
			(u.IsAbs() && u.Scheme != "http" && u.Scheme != "https") ||
			(u.Host != "" && !strings.EqualFold(u.Host, host)) {
			return dav.State{}, false, nil
		}
		target, err = parseDAVPath(u.EscapedPath(), d.handle)
		if err != nil {
			return dav.State{}, false, nil
		}
	}
	if target == d.target {
		state := dav.State{ETag: current}
		if target.kind == davCalendarResource && cal.ID != "" {
			state.SyncToken = davSyncToken(cal.ID, cal.DavRevision)
		}
		return state, true, nil
	}
	if target.kind < davCalendarResource {
		return dav.State{}, false, nil
	}
	lookup := d
	lookup.target = target
	if target.slug != cal.Slug || cal.ID == "" {
		var err error
		cal, err = lookup.calendar(ctx, q)
		if errors.Is(err, sql.ErrNoRows) {
			return dav.State{}, false, nil
		}
		if err != nil {
			return dav.State{}, false, err
		}
	}
	if target.kind == davCalendarResource {
		return dav.State{ETag: davCollectionETag(cal), SyncToken: davSyncToken(cal.ID, cal.DavRevision)}, false, nil
	}
	event, err := lookup.event(ctx, q, cal.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return dav.State{}, false, nil
	}
	if err != nil {
		return dav.State{}, false, err
	}
	return dav.State{ETag: calendarETag(event.ID, event.Version)}, false, nil
}
