package app_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// googleAPIPath is where the fake serves the Calendar API. Outpost reaches it
// through the OAuth application's API address, never Google's. The People
// API sits beside it on the same origin.
const (
	googleAPIPath    = "/calendar/v3/"
	googlePeoplePath = "/people/v1/"
)

// googleProvider is an in-process double of the Google Calendar API v3 parts
// Outpost reads: the calendar list and events.list with paging, sync tokens
// that expire, tombstones for deleted events, and recurring series reported as
// a master plus exception events. It records every request so tests can prove
// Outpost only reads, and can hold an events request to test fencing.
type googleProvider struct {
	mu        sync.Mutex
	bearer    string
	version   int // bumped by every change
	expired   int // sync tokens older than this answer 410 Gone
	calendars []*googleFakeCalendar
	requests  []googleRequest
	oauth     http.HandlerFunc
	// hold, when set, blocks the next events request until it is closed and
	// signals arrived once the request is waiting.
	hold, arrived chan struct{}
	// contactsGranted is whether the signed-in account allowed the Contacts
	// scope. Without it the People API answers 403, as Google does.
	contactsGranted bool
	people          map[string]*googleFakeContact
	groups          []map[string]any
}

type googleFakeContact struct {
	body    map[string]any
	version int
	deleted bool
}

type googleRequest struct {
	Method, Path, Query, Authorization, Host string
}

type googleFakeCalendar struct {
	entry  map[string]any
	events map[string]*googleFakeEvent
}

type googleFakeEvent struct {
	body    map[string]any
	version int
	deleted bool
}

// googlePageSize is small so every listing exercises paging.
const googlePageSize = 2

func newGoogleProvider() *googleProvider {
	return &googleProvider{version: 1, people: make(map[string]*googleFakeContact)}
}

// grantContacts sets whether the account allowed Outpost to read contacts.
func (p *googleProvider) grantContacts(granted bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.contactsGranted = granted
}

// putPerson stores a person resource as the People API would return it.
func (p *googleProvider) putPerson(person map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	p.people[person["resourceName"].(string)] = &googleFakeContact{body: person, version: p.version}
}

// removePerson deletes a contact, leaving the tombstone incremental listings
// report.
func (p *googleProvider) removePerson(resourceName string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	if person := p.people[resourceName]; person != nil {
		person.deleted, person.version = true, p.version
	}
}

// setGroups replaces the account's contact groups.
func (p *googleProvider) setGroups(groups ...map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	p.groups = groups
}

func (p *googleProvider) calendar(id string) *googleFakeCalendar {
	for _, c := range p.calendars {
		if c.entry["id"] == id {
			return c
		}
	}
	return nil
}

// addCalendar adds or replaces a calendar list entry.
func (p *googleProvider) addCalendar(entry map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	if c := p.calendar(entry["id"].(string)); c != nil {
		c.entry = entry
		return
	}
	p.calendars = append(p.calendars, &googleFakeCalendar{entry: entry, events: make(map[string]*googleFakeEvent)})
}

func (p *googleProvider) updateCalendar(id string, fields map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	for key, value := range fields {
		p.calendar(id).entry[key] = value
	}
}

func (p *googleProvider) removeCalendar(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	p.calendars = slices.DeleteFunc(p.calendars, func(c *googleFakeCalendar) bool { return c.entry["id"] == id })
}

// put stores an event resource as Google would return it.
func (p *googleProvider) put(calendarID string, event map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	p.calendar(calendarID).events[event["id"].(string)] = &googleFakeEvent{body: event, version: p.version}
}

// remove deletes an event, leaving the tombstone incremental listings report.
// Deleting a series deletes its exceptions too, as in Google.
func (p *googleProvider) remove(calendarID, eventID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	for id, event := range p.calendar(calendarID).events {
		if id == eventID || event.body["recurringEventId"] == eventID {
			event.deleted, event.version = true, p.version
		}
	}
}

func (p *googleProvider) expireTokens() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	p.expired = p.version
}

func (p *googleProvider) setBearer(token string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.bearer = token
}

func (p *googleProvider) setOAuth(handler http.HandlerFunc) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.oauth = handler
}

// holdEvents makes the next events request wait. It returns a channel closed
// once a request is waiting and a release function.
func (p *googleProvider) holdEvents() (<-chan struct{}, func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.hold, p.arrived = make(chan struct{}), make(chan struct{})
	hold := p.hold
	var once sync.Once
	return p.arrived, func() { once.Do(func() { close(hold) }) }
}

func (p *googleProvider) seen() []googleRequest {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.requests)
}

func (p *googleProvider) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	p.mu.Lock()
	oauth := p.oauth
	p.mu.Unlock()
	if strings.HasPrefix(req.URL.Path, "/oauth/") && oauth != nil {
		oauth(w, req)
		return
	}
	p.mu.Lock()
	p.requests = append(p.requests, googleRequest{
		Method: req.Method, Path: req.URL.EscapedPath(), Query: req.URL.RawQuery, Authorization: req.Header.Get("Authorization"), Host: req.Host,
	})
	if p.bearer == "" || req.Header.Get("Authorization") != "Bearer "+p.bearer {
		p.mu.Unlock()
		googleError(w, http.StatusUnauthorized, "Invalid Credentials")
		return
	}
	if req.Method != http.MethodGet {
		p.mu.Unlock()
		googleError(w, http.StatusMethodNotAllowed, "Only reads are expected")
		return
	}
	if rest, ok := strings.CutPrefix(req.URL.EscapedPath(), googlePeoplePath); ok {
		defer p.mu.Unlock()
		p.peopleAPI(w, req, rest)
		return
	}
	rest, ok := strings.CutPrefix(req.URL.EscapedPath(), googleAPIPath)
	if !ok {
		p.mu.Unlock()
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if rest == "users/me/calendarList" {
		defer p.mu.Unlock()
		p.calendarList(w, req)
		return
	}
	escaped, ok := strings.CutPrefix(rest, "calendars/")
	escaped, ok2 := strings.CutSuffix(escaped, "/events")
	id, err := url.PathUnescape(escaped)
	if !ok || !ok2 || err != nil || strings.Contains(escaped, "/") {
		p.mu.Unlock()
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if hold := p.hold; hold != nil {
		p.hold = nil
		close(p.arrived)
		p.mu.Unlock()
		select {
		case <-hold:
		case <-req.Context().Done():
			return
		}
		p.mu.Lock()
	}
	defer p.mu.Unlock()
	c := p.calendar(id)
	if c == nil {
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	p.events(w, req, c)
}

// googleProblem answers like a Google API error with a status and reason.
func googleProblem(w http.ResponseWriter, code int, status, reason, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{
		"code": code, "message": message, "status": status,
		"details": []map[string]any{{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": reason, "domain": "googleapis.com"}},
	}})
}

// peopleAPI serves people.connections.list and contactGroups.list.
func (p *googleProvider) peopleAPI(w http.ResponseWriter, req *http.Request, rest string) {
	if !p.contactsGranted {
		googleProblem(w, http.StatusForbidden, "PERMISSION_DENIED", "ACCESS_TOKEN_SCOPE_INSUFFICIENT", "Request had insufficient authentication scopes.")
		return
	}
	query := req.URL.Query()
	switch rest {
	case "contactGroups":
		items, next := page(p.groups, query.Get("pageToken"))
		body := map[string]any{"contactGroups": items, "totalItems": len(p.groups)}
		if next != "" {
			body["nextPageToken"] = next
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(body)
	case "people/me/connections":
		if query.Get("requestSyncToken") != "true" || !strings.Contains(query.Get("personFields"), "memberships") {
			googleProblem(w, http.StatusBadRequest, "INVALID_ARGUMENT", "BAD_REQUEST", "Outpost must ask for a sync token and memberships")
			return
		}
		since := -1
		if token := query.Get("syncToken"); token != "" {
			version, err := strconv.Atoi(strings.TrimPrefix(token, "p"))
			if err != nil || version < p.expired {
				googleProblem(w, http.StatusBadRequest, "FAILED_PRECONDITION", "EXPIRED_SYNC_TOKEN", "Sync token is expired. Clear local cache and retry call without the sync token.")
				return
			}
			since = version
		}
		names := make([]string, 0, len(p.people))
		for name := range p.people {
			names = append(names, name)
		}
		slices.Sort(names)
		var listed []map[string]any
		for _, name := range names {
			person := p.people[name]
			switch {
			case since >= 0 && person.version <= since:
			case person.deleted && since < 0:
			case person.deleted:
				listed = append(listed, map[string]any{"resourceName": name, "metadata": map[string]any{"deleted": true}})
			default:
				listed = append(listed, person.body)
			}
		}
		items, next := page(listed, query.Get("pageToken"))
		body := map[string]any{"connections": items, "totalItems": len(listed)}
		if next != "" {
			body["nextPageToken"] = next
		} else {
			body["nextSyncToken"] = fmt.Sprintf("p%d", p.version)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(body)
	default:
		googleError(w, http.StatusNotFound, "Not Found")
	}
}

func googleError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": status, "message": message}})
}

// page returns one page of items and the token of the next, if any.
func page[T any](items []T, token string) ([]T, string) {
	start, _ := strconv.Atoi(token)
	start = min(start, len(items))
	end := min(start+googlePageSize, len(items))
	next := ""
	if end < len(items) {
		next = strconv.Itoa(end)
	}
	return items[start:end], next
}

func (p *googleProvider) calendarList(w http.ResponseWriter, req *http.Request) {
	entries := make([]map[string]any, 0, len(p.calendars))
	for _, c := range p.calendars {
		entries = append(entries, c.entry)
	}
	items, next := page(entries, req.URL.Query().Get("pageToken"))
	body := map[string]any{"kind": "calendar#calendarList", "items": items}
	if next != "" {
		body["nextPageToken"] = next
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func (p *googleProvider) events(w http.ResponseWriter, req *http.Request, c *googleFakeCalendar) {
	query := req.URL.Query()
	if query.Get("singleEvents") != "false" {
		googleError(w, http.StatusBadRequest, "Outpost must read series, not expanded instances")
		return
	}
	since := -1
	if token := query.Get("syncToken"); token != "" {
		version, err := strconv.Atoi(strings.TrimPrefix(token, "v"))
		if err != nil || version < p.expired {
			googleError(w, http.StatusGone, "Sync token is no longer valid, a full sync is required.")
			return
		}
		since = version
	}
	ids := make([]string, 0, len(c.events))
	for id := range c.events {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	var listed []map[string]any
	for _, id := range ids {
		event := c.events[id]
		switch {
		case since >= 0 && event.version <= since:
			continue
		case event.deleted && since < 0:
			continue
		case event.deleted:
			// Google reports a deleted event by id and status alone.
			listed = append(listed, map[string]any{"kind": "calendar#event", "id": id, "status": "cancelled"})
		default:
			listed = append(listed, event.body)
		}
	}
	items, next := page(listed, query.Get("pageToken"))
	body := map[string]any{"kind": "calendar#events", "items": items}
	if next != "" {
		body["nextPageToken"] = next
	} else {
		body["nextSyncToken"] = fmt.Sprintf("v%d", p.version)
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

// googleEvent builds a one-hour event resource. start is an RFC 3339 time
// with its offset; the event keeps the America/New_York zone.
func googleEvent(id, summary, start string, fields ...map[string]any) map[string]any {
	at, err := time.Parse(time.RFC3339, start)
	if err != nil {
		panic(err)
	}
	event := map[string]any{
		"kind": "calendar#event", "id": id, "status": "confirmed", "iCalUID": id + "@google.com", "summary": summary,
		"created": "2027-01-02T10:00:00.000Z", "updated": "2027-01-03T10:00:00.000Z",
		"start":     map[string]any{"dateTime": start, "timeZone": "America/New_York"},
		"end":       map[string]any{"dateTime": at.Add(time.Hour).Format(time.RFC3339), "timeZone": "America/New_York"},
		"reminders": map[string]any{"useDefault": true},
	}
	for _, extra := range fields {
		for key, value := range extra {
			event[key] = value
		}
	}
	return event
}
