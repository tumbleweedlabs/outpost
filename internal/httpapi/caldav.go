package httpapi

import (
	"context"
	"database/sql"
	"encoding/xml"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const (
	davRoot             = "/dav/"
	calDAVNamespace     = "urn:ietf:params:xml:ns:caldav"
	maxDAVEventBytes    = 1 << 20
	maxDAVPropertyBytes = 64 << 10
)

const basicDAVChallenge = `Basic realm="Outpost DAV", charset="UTF-8"`
const bearerDAVChallenge = `Bearer realm="Outpost DAV"`

type davFailure struct {
	status    int
	condition dav.Element
}

func (e davFailure) Error() string { return http.StatusText(e.status) }

func calDAVError(status int, condition string, children ...dav.Element) davFailure {
	return davFailure{status: status, condition: calDAVProperty(condition, children...)}
}

func calDAVProperty(name string, children ...dav.Element) dav.Element {
	return dav.Element{XMLName: xml.Name{Space: calDAVNamespace, Local: name}, Children: children}
}

type davIdentity struct {
	userID      string
	workspaceID string
	canWrite    bool
	basic       auth.DAVCredential
	bearer      *authctx.Principal
}

func authenticateDAV(r *http.Request, accounts *auth.Service) (davIdentity, error) {
	if len(r.Header.Values("Authorization")) != 1 {
		return davIdentity{}, authctx.ErrUnauthenticated
	}
	if username, password, ok := r.BasicAuth(); ok {
		cred, err := accounts.VerifyDAVPassword(r.Context(), username, password)
		return davIdentity{userID: cred.UserID, workspaceID: cred.WorkspaceID, canWrite: cred.CanWrite, basic: cred}, err
	}
	p, err := accounts.Authenticate(r.Context(), r)
	if err != nil {
		return davIdentity{}, err
	}
	if p.AuthKind != authctx.AuthKindOAuthBearer {
		return davIdentity{}, authctx.ErrUnauthenticated
	}
	if !p.HasScope(auth.ScopeDAV) {
		return davIdentity{}, davFailure{status: http.StatusForbidden}
	}
	return davIdentity{userID: p.UserID, workspaceID: p.WorkspaceID, canWrite: true, bearer: p}, nil
}

type davResource struct {
	href string
	kind davResourceKind
	slug string
	name string
}

type davResourceKind int

const (
	davRootResource davResourceKind = iota
	davPrincipalResource
	davHomeResource
	davCalendarResource
	davEventResource
	// CardDAV resources follow every CalDAV kind. The CardDAV handler
	// receives them before CalDAV method dispatch.
	davAddressBookHomeResource
	davAddressBookResource
	davCardResource
)

func (k davResourceKind) cardDAV() bool { return k >= davAddressBookHomeResource }

func davPrincipalPath(handle string) string { return davRoot + url.PathEscape(handle) + "/" }
func davHomePath(handle string) string      { return davPrincipalPath(handle) + "calendars/" }
func davCalendarPath(handle, slug string) string {
	return davHomePath(handle) + url.PathEscape(slug) + "/"
}
func davAddressBookHomePath(handle string) string { return davPrincipalPath(handle) + "contacts/" }
func davAddressBookPath(handle, slug string) string {
	return davAddressBookHomePath(handle) + url.PathEscape(slug) + "/"
}

func parseDAVPath(escaped, handle string) (davResource, error) {
	missing := davFailure{status: http.StatusNotFound}
	if escaped == "/dav" || escaped == davRoot {
		return davResource{href: davRoot, kind: davRootResource}, nil
	}
	rest, ok := strings.CutPrefix(escaped, davRoot)
	if !ok {
		return davResource{}, missing
	}
	segments := strings.Split(strings.TrimSuffix(rest, "/"), "/")
	if len(segments) > 4 {
		return davResource{}, missing
	}
	for i, segment := range segments {
		value, err := url.PathUnescape(segment)
		if err != nil || value == "" || value == "." || value == ".." || strings.ContainsAny(value, "/\\") ||
			!utf8.ValidString(value) || strings.ContainsFunc(value, unicode.IsControl) {
			return davResource{}, missing
		}
		segments[i] = value
	}
	if segments[0] != handle || (len(segments) > 1 && segments[1] != "calendars" && segments[1] != "contacts") {
		return davResource{}, missing
	}
	if len(segments) > 1 && segments[1] == "contacts" {
		switch len(segments) {
		case 2:
			return davResource{href: davAddressBookHomePath(handle), kind: davAddressBookHomeResource}, nil
		case 3:
			return davResource{href: davAddressBookPath(handle, segments[2]), kind: davAddressBookResource, slug: segments[2]}, nil
		default:
			if strings.HasSuffix(rest, "/") {
				return davResource{}, missing
			}
			return davResource{href: davAddressBookPath(handle, segments[2]) + url.PathEscape(segments[3]), kind: davCardResource,
				slug: segments[2], name: segments[3]}, nil
		}
	}
	switch len(segments) {
	case 1:
		return davResource{href: davPrincipalPath(handle), kind: davPrincipalResource}, nil
	case 2:
		return davResource{href: davHomePath(handle), kind: davHomeResource}, nil
	case 3:
		return davResource{href: davCalendarPath(handle, segments[2]), kind: davCalendarResource, slug: segments[2]}, nil
	default:
		if strings.HasSuffix(rest, "/") {
			return davResource{}, missing
		}
		return davResource{href: davCalendarPath(handle, segments[2]) + url.PathEscape(segments[3]), kind: davEventResource,
			slug: segments[2], name: segments[3]}, nil
	}
}

// davCompliance advertises WebDAV, CalDAV, CardDAV and RFC 6578 support.
const davCompliance = "1, calendar-access, addressbook, sync-collection"

// Route DAV before chi method dispatch so custom methods stay on the DAV surface.
func davMiddleware(deps Dependencies) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/.well-known/caldav" || r.URL.Path == "/.well-known/carddav":
				w.Header().Set("Cache-Control", "no-store")
				http.Redirect(w, r, davRoot, http.StatusTemporaryRedirect)
			case r.URL.Path == "/dav" || strings.HasPrefix(r.URL.Path, davRoot):
				if r.Method == http.MethodOptions {
					w.Header().Set("DAV", davCompliance)
				}
				w.Header().Set("Cache-Control", "private, no-store")
				w.Header().Set("X-Content-Type-Options", "nosniff")
				serveDAV(w, r, deps)
			default:
				next.ServeHTTP(w, r)
			}
		})
	}
}

func serveDAV(w http.ResponseWriter, r *http.Request, deps Dependencies) {
	accounts, err := availableAuth(deps)
	if err != nil || deps.Store == nil {
		http.Error(w, http.StatusText(http.StatusServiceUnavailable), http.StatusServiceUnavailable)
		return
	}
	store := deps.Store()
	if store == nil {
		http.Error(w, http.StatusText(http.StatusServiceUnavailable), http.StatusServiceUnavailable)
		return
	}
	caller, err := authenticateDAV(r, accounts)
	if err != nil {
		var failure davFailure
		if errors.As(err, &failure) && failure.status == http.StatusForbidden {
			w.Header().Set("WWW-Authenticate", bearerDAVChallenge+`, error="insufficient_scope", scope="dav"`)
		}
		writeDAVError(w, r, deps, err)
		return
	}
	handle, err := accounts.DAVHandle(r.Context(), caller.userID, caller.workspaceID)
	if err != nil {
		writeDAVError(w, r, deps, err)
		return
	}
	target, err := parseDAVPath(r.URL.EscapedPath(), handle)
	if err != nil {
		writeDAVError(w, r, deps, err)
		return
	}
	request := calDAVRequest{deps: deps, accounts: accounts, store: store, caller: caller, handle: handle, target: target}
	serve := request.serve
	if target.kind.cardDAV() {
		serve = cardDAVRequest{request}.serve
	}
	if err := serve(w, r); err != nil {
		writeDAVError(w, r, deps, err)
	}
}

func writeDAVError(w http.ResponseWriter, r *http.Request, deps Dependencies, err error) {
	var failure davFailure
	var problem *Problem
	switch {
	case errors.As(err, &problem) && problem.Status >= 400 && problem.Status < 500:
		// Shared Workspace writers report client errors as API problems.
		// DAV clients only receive the status.
		failure.status = problem.Status
	case errors.As(err, &failure):
		if failure.condition.XMLName.Local != "" {
			_ = dav.WriteXML(w, failure.status, dav.Property("error", failure.condition))
			return
		}
	case errors.Is(err, authctx.ErrUnauthenticated):
		failure.status = http.StatusUnauthorized
		w.Header().Add("WWW-Authenticate", basicDAVChallenge)
		challenge := bearerDAVChallenge
		if fields := strings.Fields(r.Header.Get("Authorization")); len(fields) != 0 && strings.EqualFold(fields[0], "Bearer") {
			challenge += `, error="invalid_token"`
		}
		w.Header().Add("WWW-Authenticate", challenge)
	case errors.Is(err, sql.ErrNoRows):
		failure.status = http.StatusNotFound
	default:
		failure.status = http.StatusInternalServerError
		if deps.Logger != nil {
			logging.FromContext(r.Context(), deps.Logger).ErrorContext(r.Context(), "DAV request failed", "error", err)
		}
	}
	http.Error(w, http.StatusText(failure.status), failure.status)
}

type calDAVRequest struct {
	deps     Dependencies
	accounts *auth.Service
	store    *db.Store
	caller   davIdentity
	handle   string
	target   davResource
}

func (d calDAVRequest) serve(w http.ResponseWriter, r *http.Request) error {
	allow := "OPTIONS, PROPFIND"
	if d.target.kind == davCalendarResource {
		allow += ", REPORT"
		if d.caller.canWrite {
			allow += ", PROPPATCH"
		}
	}
	if d.target.kind == davEventResource {
		allow = "OPTIONS, PROPFIND, REPORT, GET, HEAD"
		if d.caller.canWrite {
			allow += ", PUT, DELETE"
		}
	}
	switch r.Method {
	case http.MethodOptions:
		if d.target.kind >= davCalendarResource {
			cal, err := d.calendar(r.Context(), d.store.Queries())
			if err != nil {
				return err
			}
			if cal.ReadOnly {
				allow = strings.TrimSuffix(allow, ", PUT, DELETE")
			}
		}
		w.Header().Set("Allow", allow)
		w.WriteHeader(http.StatusNoContent)
		return nil
	case "PROPFIND":
		return d.propfind(w, r)
	case "REPORT":
		if d.target.kind >= davCalendarResource {
			return d.report(w, r)
		}
	case "PROPPATCH":
		if d.target.kind == davCalendarResource {
			if !d.caller.canWrite {
				return davFailure{status: http.StatusForbidden}
			}
			return d.proppatch(w, r)
		}
	case http.MethodGet, http.MethodHead:
		if d.target.kind == davEventResource {
			return d.readEvent(w, r)
		}
	case http.MethodPut, http.MethodDelete:
		if d.target.kind == davEventResource {
			if !d.caller.canWrite {
				return davFailure{status: http.StatusForbidden}
			}
			return d.writeEvent(w, r)
		}
	}
	w.Header().Set("Allow", allow)
	return davFailure{status: http.StatusMethodNotAllowed}
}

func (d calDAVRequest) calendar(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.Calendar, error) {
	return q.GetDAVCalendar(ctx, sqlcgen.GetDAVCalendarParams{
		WorkspaceID: d.caller.workspaceID, Slug: d.target.slug,
	})
}

func readDAVBody(w http.ResponseWriter, r *http.Request, max int64) ([]byte, error) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, max))
	if err != nil {
		var oversized *http.MaxBytesError
		if errors.As(err, &oversized) {
			return nil, davFailure{status: http.StatusRequestEntityTooLarge}
		}
		return nil, davFailure{status: http.StatusBadRequest}
	}
	return raw, nil
}

func hasDAVMediaType(r *http.Request, types ...string) bool {
	kind, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err == nil {
		for _, want := range types {
			if kind == want {
				return true
			}
		}
	}
	return false
}
