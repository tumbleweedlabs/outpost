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
// through the OAuth application's API address, never Google's.
const googleAPIPath = "/calendar/v3/"

// googleProvider is an in-process double of the Google Calendar API v3 parts
// Outpost reads: the calendar list and events.list with paging, sync tokens
// that expire, tombstones for deleted events, and recurring series reported as
// a master plus exception events. It records every request so tests can prove
// Outpost only reads, and can hold an events request to test fencing. It also
// opens and stops push notification channels (events.watch, channels.stop),
// so tests can send the notifications Google would.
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
	// now dates channel expirations; tests point it at the Instance clock.
	now      func() time.Time
	channels []*googleFakeChannel
	// refuseWatch, when set, is the error events.watch answers with.
	refuseWatch string
	// lifetime caps how long a channel stays open, as Google may.
	lifetime time.Duration
	// onWatch, when set, runs once events.watch has opened a channel and
	// before it replies, as Google sends its first notification before the
	// reply arrives. It must not call back into the fake.
	onWatch func(googleFakeChannel)
}

// googleFakeChannel is a notification channel the fake opened.
type googleFakeChannel struct {
	ID, ResourceID, CalendarID, Address, Token string
	Expires                                    time.Time
	Stopped                                    bool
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
	return &googleProvider{version: 1, now: time.Now, lifetime: 7 * 24 * time.Hour}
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
	rest, ok := strings.CutPrefix(req.URL.EscapedPath(), googleAPIPath)
	if !ok {
		p.mu.Unlock()
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if req.Method == http.MethodPost {
		defer p.mu.Unlock()
		p.push(w, req, rest)
		return
	}
	if req.Method != http.MethodGet {
		p.mu.Unlock()
		googleError(w, http.StatusMethodNotAllowed, "Only reads are expected")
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

// googleResourceID is the stable id Google gives one calendar's events.
func googleResourceID(calendarID string) string { return "res-" + url.PathEscape(calendarID) }

// push answers events.watch and channels.stop, the only writes Outpost sends.
func (p *googleProvider) push(w http.ResponseWriter, req *http.Request, rest string) {
	var body struct {
		ID, Type, Address, Token, ResourceID string
		Params                               map[string]string
	}
	if json.NewDecoder(req.Body).Decode(&body) != nil || body.ID == "" {
		googleError(w, http.StatusBadRequest, "Invalid channel")
		return
	}
	if rest == "channels/stop" {
		for _, channel := range p.channels {
			if channel.ID == body.ID && channel.ResourceID == body.ResourceID && !channel.Stopped {
				channel.Stopped = true
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
		googleError(w, http.StatusNotFound, "Channel not found")
		return
	}
	escaped, ok := strings.CutPrefix(rest, "calendars/")
	escaped, ok2 := strings.CutSuffix(escaped, "/events/watch")
	id, err := url.PathUnescape(escaped)
	if !ok || !ok2 || err != nil || p.calendar(id) == nil {
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if p.refuseWatch != "" {
		googleError(w, http.StatusBadRequest, p.refuseWatch)
		return
	}
	if body.Type != "web_hook" || !strings.HasPrefix(body.Address, "https://") || body.Token == "" {
		googleError(w, http.StatusBadRequest, "WebHook callback must be HTTPS: "+body.Address)
		return
	}
	for _, channel := range p.channels {
		if channel.ID == body.ID {
			googleError(w, http.StatusBadRequest, "Channel id not unique")
			return
		}
	}
	ttl := p.lifetime
	if seconds, err := strconv.Atoi(body.Params["ttl"]); err == nil && time.Duration(seconds)*time.Second < ttl {
		ttl = time.Duration(seconds) * time.Second
	}
	channel := &googleFakeChannel{
		ID: body.ID, ResourceID: googleResourceID(id), CalendarID: id, Address: body.Address, Token: body.Token,
		Expires: p.now().Add(ttl),
	}
	p.channels = append(p.channels, channel)
	if p.onWatch != nil {
		p.onWatch(*channel)
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"kind": "api#channel", "id": channel.ID, "resourceId": channel.ResourceID,
		"resourceUri": "https://www.googleapis.com/calendar/v3/calendars/" + escaped + "/events", "token": channel.Token,
		"expiration": strconv.FormatInt(channel.Expires.UnixMilli(), 10),
	})
}

// openChannels returns copies of the channels not stopped or expired.
func (p *googleProvider) openChannels(calendarID string) []googleFakeChannel {
	p.mu.Lock()
	defer p.mu.Unlock()
	var open []googleFakeChannel
	for _, channel := range p.channels {
		if !channel.Stopped && channel.Expires.After(p.now()) && (calendarID == "" || channel.CalendarID == calendarID) {
			open = append(open, *channel)
		}
	}
	return open
}

func (p *googleProvider) allChannels() []googleFakeChannel {
	p.mu.Lock()
	defer p.mu.Unlock()
	all := make([]googleFakeChannel, 0, len(p.channels))
	for _, channel := range p.channels {
		all = append(all, *channel)
	}
	return all
}

func (p *googleProvider) setRefuseWatch(message string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.refuseWatch = message
}

func (p *googleProvider) setNow(now func() time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.now = now
}

func (p *googleProvider) setOnWatch(fn func(googleFakeChannel)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.onWatch = fn
}

func (p *googleProvider) setLifetime(d time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lifetime = d
}

// googleNotification is the request Google sends for a channel. Its headers
// are the whole message; the body is empty.
func googleNotification(channel googleFakeChannel, state string, number int) http.Header {
	header := http.Header{}
	header.Set("X-Goog-Channel-ID", channel.ID)
	header.Set("X-Goog-Channel-Token", channel.Token)
	header.Set("X-Goog-Resource-ID", channel.ResourceID)
	header.Set("X-Goog-Resource-URI", "https://www.googleapis.com/calendar/v3/calendars/"+url.PathEscape(channel.CalendarID)+"/events")
	header.Set("X-Goog-Resource-State", state)
	header.Set("X-Goog-Message-Number", strconv.Itoa(number))
	header.Set("X-Goog-Channel-Expiration", channel.Expires.UTC().Format(http.TimeFormat))
	return header
}
