package dav

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// evaluateDAVIf checks a WebDAV If header. self is the request resource's
// state. lookup resolves another tagged resource on this principal and
// returns sql.ErrNoRows when it does not exist. The result reports whether a
// passing list explicitly validated the request resource's strong ETag.
func (d calDAVRequest) evaluateDAVIf(r *http.Request, self State, lookup func(davResource) (State, error)) (bool, error) {
	values := r.Header.Values("If")
	switch len(values) {
	case 0:
		return false, nil
	case 1:
	default:
		return false, davFailure{status: http.StatusBadRequest}
	}
	passed, validated, err := EvaluateIf(values[0], func(tag string) (State, bool, error) {
		if tag == "" {
			return self, true, nil
		}
		u, err := url.Parse(tag)
		if err != nil || u.User != nil || u.Opaque != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
			(u.IsAbs() && u.Scheme != "http" && u.Scheme != "https") ||
			(u.Host != "" && !strings.EqualFold(u.Host, r.Host)) {
			return State{}, false, nil
		}
		target, err := parseDAVPath(u.EscapedPath(), d.handle)
		if err != nil {
			return State{}, false, nil
		}
		if target == d.target {
			return self, true, nil
		}
		state, err := lookup(target)
		if errors.Is(err, sql.ErrNoRows) {
			return State{}, false, nil
		}
		return state, false, err
	})
	switch {
	case errors.Is(err, ErrInvalidIf):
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
	self := State{ETag: current}
	if d.target.kind == davCalendarResource && cal.ID != "" {
		self.SyncToken = davSyncToken(cal.ID, cal.DavRevision)
	}
	return d.evaluateDAVIf(r, self, func(target davResource) (State, error) {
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
		tag = calendar.CollectionETag(event.ID, event.Version)
	}
	_, err := d.checkDAVIf(r, q, cal, tag)
	return err
}

func (d calDAVRequest) checkVirtualDAVIf(r *http.Request, q *sqlcgen.Queries, vcal virtualCalendar, current string) (bool, error) {
	self := State{ETag: current}
	if d.target.kind == davCalendarResource && vcal.kind != "" {
		self.SyncToken = d.virtualSyncToken(vcal, vcal.state.Revision)
	}
	return d.evaluateDAVIf(r, self, func(target davResource) (State, error) {
		return d.calendarState(r.Context(), q, target, sqlcgen.Calendar{})
	})
}

func (d calDAVRequest) checkReadVirtualDAVIf(r *http.Request, q *sqlcgen.Queries, vcal virtualCalendar) error {
	if len(r.Header.Values("If")) == 0 {
		return nil
	}
	tag := d.virtualCollectionETag(vcal)
	if d.target.kind == davEventResource {
		ev, err := d.virtualEventTx(r.Context(), q, vcal, d.target.name)
		if err != nil {
			return err
		}
		tag = ev.etag
	}
	_, err := d.checkVirtualDAVIf(r, q, vcal, tag)
	return err
}

// calendarState resolves a tagged Calendar or event. cal is reused when the
// tag names a member of the request's Calendar.
func (d calDAVRequest) calendarState(ctx context.Context, q *sqlcgen.Queries, target davResource, cal sqlcgen.Calendar) (State, error) {
	if target.kind != davCalendarResource && target.kind != davEventResource {
		return State{}, sql.ErrNoRows
	}
	if isVirtualCalendarSlug(target.slug) {
		vcal, err := d.virtualCalendarTx(ctx, q, target.slug)
		if err != nil {
			return State{}, err
		}
		if target.kind == davCalendarResource {
			return State{ETag: d.virtualCollectionETag(vcal), SyncToken: d.virtualSyncToken(vcal, vcal.state.Revision)}, nil
		}
		ev, err := d.virtualEventTx(ctx, q, vcal, target.name)
		if err != nil {
			return State{}, err
		}
		return State{ETag: ev.etag}, nil
	}
	lookup := d
	lookup.target = target
	if target.slug != cal.Slug || cal.ID == "" {
		var err error
		cal, err = lookup.calendar(ctx, q)
		if err != nil {
			return State{}, err
		}
	}
	if target.kind == davCalendarResource {
		return State{ETag: davCollectionETag(cal), SyncToken: davSyncToken(cal.ID, cal.DavRevision)}, nil
	}
	event, err := lookup.event(ctx, q, cal.ID)
	if err != nil {
		return State{}, err
	}
	return State{ETag: calendar.CollectionETag(event.ID, event.Version)}, nil
}
