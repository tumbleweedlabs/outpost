package syncconn_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

const (
	testGoogleHost = "google.example.test"
	testGoogleURL  = "https://" + testGoogleHost + "/calendar/v3/"
)

type fakeGoogleChannel struct {
	ID         string
	ResourceID string
	CalendarID string
	Address    string
	Token      string
	Expires    time.Time
	Stopped    bool
}

type fakeGoogleEvent struct {
	ID        string
	ICalUID   string
	ETag      string
	Summary   string
	Start     string
	End       string
	Status    string
	Deleted   bool
	Version   int
	Recurring string
}

type fakeGooglePerson struct {
	ResourceName string
	ETag         string
	GivenName    string
	FamilyName   string
	Email        string
	UID          string
	Groups       []string
	Deleted      bool
	Version      int
}

type fakeGoogleGroup struct {
	ResourceName string
	ETag         string
	Name         string
	UID          string
	Members      []string
	Deleted      bool
	Version      int
}

type fakeGoogleServer struct {
	mu              sync.Mutex
	now             func() time.Time
	version         int
	expiredBefore   int
	primaryID       string
	calendars       []map[string]any
	events          map[string]map[string]*fakeGoogleEvent // calendarID -> eventID -> event
	contactsGranted bool
	people          map[string]*fakeGooglePerson
	groups          map[string]*fakeGoogleGroup
	channels        []*fakeGoogleChannel
	stopCh          chan string
	createdEvents   int
	createdCals     int
	createdPeople   int
	createdGroups   int
	tokenScope      string
	oauthToken      string
}

func newFakeGoogleServer(now func() time.Time, primaryID string) *fakeGoogleServer {
	s := &fakeGoogleServer{
		now:             now,
		version:         1,
		primaryID:       primaryID,
		events:          map[string]map[string]*fakeGoogleEvent{},
		contactsGranted: true,
		people:          map[string]*fakeGooglePerson{},
		groups:          map[string]*fakeGoogleGroup{},
		stopCh:          make(chan string, 16),
		tokenScope:      "https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts",
		oauthToken:      "goog-access-1",
	}
	s.calendars = []map[string]any{
		{
			"id":              primaryID,
			"summary":         "Primary",
			"primary":         true,
			"accessRole":      "owner",
			"backgroundColor": "#4285f4",
			"timeZone":        "UTC",
		},
	}
	s.events[primaryID] = map[string]*fakeGoogleEvent{}
	return s
}

func (s *fakeGoogleServer) addEvent(calID, id, uid, summary, start, end string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.version++
	if s.events[calID] == nil {
		s.events[calID] = map[string]*fakeGoogleEvent{}
	}
	s.events[calID][id] = &fakeGoogleEvent{
		ID: id, ICalUID: uid, ETag: fmt.Sprintf(`"ev-%d"`, s.version),
		Summary: summary, Start: start, End: end, Status: "confirmed", Version: s.version,
	}
}

func (s *fakeGoogleServer) addPerson(resourceName, given, family, email, uid string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.version++
	s.people[resourceName] = &fakeGooglePerson{
		ResourceName: resourceName, ETag: fmt.Sprintf("p-%d", s.version),
		GivenName: given, FamilyName: family, Email: email, UID: uid, Version: s.version,
	}
}

func (s *fakeGoogleServer) addGroup(resourceName, name, uid string, members ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.version++
	s.groups[resourceName] = &fakeGoogleGroup{
		ResourceName: resourceName, ETag: fmt.Sprintf("g-%d", s.version),
		Name: name, UID: uid, Members: slices.Clone(members), Version: s.version,
	}
	for _, m := range members {
		if p := s.people[m]; p != nil && !slices.Contains(p.Groups, resourceName) {
			p.Groups = append(p.Groups, resourceName)
			p.Version = s.version
			p.ETag = fmt.Sprintf("p-%d", s.version)
		}
	}
}

func (s *fakeGoogleServer) personJSON(p *fakeGooglePerson) map[string]any {
	if p.Deleted {
		return map[string]any{
			"resourceName": p.ResourceName,
			"etag":         p.ETag,
			"metadata":     map[string]any{"deleted": true},
		}
	}
	out := map[string]any{
		"resourceName": p.ResourceName,
		"etag":         p.ETag,
		"names":        []map[string]any{{"givenName": p.GivenName, "familyName": p.FamilyName, "displayName": strings.TrimSpace(p.GivenName + " " + p.FamilyName)}},
	}
	if p.Email != "" {
		out["emailAddresses"] = []map[string]any{{"value": p.Email, "type": "work"}}
	}
	if p.UID != "" {
		out["clientData"] = []map[string]any{{"key": "outpost-uid", "value": p.UID}}
	}
	if len(p.Groups) > 0 {
		memberships := make([]map[string]any, 0, len(p.Groups))
		for _, g := range p.Groups {
			memberships = append(memberships, map[string]any{
				"contactGroupMembership": map[string]any{"contactGroupResourceName": g},
			})
		}
		out["memberships"] = memberships
	}
	return out
}

func (s *fakeGoogleServer) groupJSON(g *fakeGoogleGroup, includeMembers bool) map[string]any {
	out := map[string]any{
		"resourceName":  g.ResourceName,
		"etag":          g.ETag,
		"name":          g.Name,
		"formattedName": g.Name,
		"groupType":     "USER_CONTACT_GROUP",
		"memberCount":   len(g.Members),
	}
	if g.UID != "" {
		out["clientData"] = []map[string]any{{"key": "outpost-uid", "value": g.UID}}
	}
	if includeMembers {
		out["memberResourceNames"] = g.Members
	}
	return out
}

func (s *fakeGoogleServer) eventJSON(ev *fakeGoogleEvent) map[string]any {
	if ev.Deleted {
		return map[string]any{"id": ev.ID, "status": "cancelled"}
	}
	return map[string]any{
		"id":      ev.ID,
		"etag":    ev.ETag,
		"status":  ev.Status,
		"iCalUID": ev.ICalUID,
		"summary": ev.Summary,
		"start":   map[string]any{"dateTime": ev.Start},
		"end":     map[string]any{"dateTime": ev.End},
	}
}

func (s *fakeGoogleServer) oauthHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" && r.Method == http.MethodPost {
			s.mu.Lock()
			tok, scope := s.oauthToken, s.tokenScope
			s.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  tok,
				"refresh_token": "goog-refresh-1",
				"token_type":    "Bearer",
				"expires_in":    3600,
				"scope":         scope,
			})
			return
		}
		http.NotFound(w, r)
	})
}

func (s *fakeGoogleServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if r.Header.Get("Authorization") != "Bearer "+s.oauthToken {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	path := r.URL.Path
	switch {
	case path == "/calendar/v3/users/me/calendarList" && r.Method == http.MethodGet:
		_ = json.NewEncoder(w).Encode(map[string]any{"items": s.calendars})
		return

	case path == "/calendar/v3/calendars" && r.Method == http.MethodPost:
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		s.createdCals++
		calID := fmt.Sprintf("cal-created-%d@group.calendar.google.com", s.createdCals)
		summary, _ := body["summary"].(string)
		cal := map[string]any{
			"id": calID, "summary": summary, "accessRole": "owner", "backgroundColor": "#0b8043", "timeZone": "UTC",
		}
		s.calendars = append(s.calendars, cal)
		s.events[calID] = map[string]*fakeGoogleEvent{}
		_ = json.NewEncoder(w).Encode(cal)
		return

	case path == "/calendar/v3/channels/stop" && r.Method == http.MethodPost:
		var body struct {
			ID         string `json:"id"`
			ResourceID string `json:"resourceId"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		for _, ch := range s.channels {
			if ch.ID == body.ID && ch.ResourceID == body.ResourceID {
				ch.Stopped = true
				select {
				case s.stopCh <- ch.ID:
				default:
				}
			}
		}
		w.WriteHeader(http.StatusNoContent)
		return

	case strings.HasPrefix(path, "/calendar/v3/calendars/"):
		s.serveCalendarPath(w, r, strings.TrimPrefix(path, "/calendar/v3/calendars/"))
		return

	case strings.HasPrefix(path, "/people/v1/"):
		if !s.contactsGranted {
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code": 403, "message": "Request had insufficient authentication scopes.",
					"status": "PERMISSION_DENIED",
					"errors": []map[string]any{{"reason": "insufficientPermissions"}},
				},
			})
			return
		}
		s.servePeoplePath(w, r, strings.TrimPrefix(path, "/people/v1/"))
		return
	}
	http.NotFound(w, r)
}

func (s *fakeGoogleServer) serveCalendarPath(w http.ResponseWriter, r *http.Request, rest string) {
	parts := strings.SplitN(rest, "/", 2)
	calID, _ := url.PathUnescape(parts[0])
	sub := ""
	if len(parts) == 2 {
		sub = parts[1]
	}
	calEvents := s.events[calID]
	if calEvents == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}

	switch {
	case sub == "events" && r.Method == http.MethodGet:
		if uid := r.URL.Query().Get("iCalUID"); uid != "" {
			items := []map[string]any{}
			for _, ev := range calEvents {
				if ev.ICalUID == uid && !ev.Deleted {
					items = append(items, s.eventJSON(ev))
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items})
			return
		}
		since := 0
		if tok := r.URL.Query().Get("syncToken"); tok != "" {
			v, _ := strconv.Atoi(strings.TrimPrefix(tok, "tok-"))
			if v < s.expiredBefore {
				w.WriteHeader(http.StatusGone)
				return
			}
			since = v
		}
		items := []map[string]any{}
		for _, ev := range calEvents {
			if since == 0 && ev.Deleted {
				continue
			}
			if ev.Version > since {
				items = append(items, s.eventJSON(ev))
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"items":         items,
			"nextSyncToken": fmt.Sprintf("tok-%d", s.version),
		})
		return

	case sub == "events/watch" && r.Method == http.MethodPost:
		var req struct {
			ID      string `json:"id"`
			Address string `json:"address"`
			Token   string `json:"token"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		exp := s.now().UTC().Add(7 * 24 * time.Hour)
		ch := &fakeGoogleChannel{
			ID: req.ID, ResourceID: fmt.Sprintf("res-%d", len(s.channels)+1),
			CalendarID: calID, Address: req.Address, Token: req.Token, Expires: exp,
		}
		s.channels = append(s.channels, ch)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id": ch.ID, "resourceId": ch.ResourceID,
			"expiration": strconv.FormatInt(exp.UnixMilli(), 10),
		})
		return

	case sub == "events" && r.Method == http.MethodPost:
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		s.createdEvents++
		s.version++
		evID := fmt.Sprintf("gev%d", s.createdEvents)
		uid, _ := body["iCalUID"].(string)
		if uid == "" {
			uid = evID + "@google.com"
		}
		summary, _ := body["summary"].(string)
		startMap, _ := body["start"].(map[string]any)
		endMap, _ := body["end"].(map[string]any)
		startStr, _ := startMap["dateTime"].(string)
		endStr, _ := endMap["dateTime"].(string)
		ev := &fakeGoogleEvent{
			ID: evID, ICalUID: uid, ETag: fmt.Sprintf(`"ev-%d"`, s.version),
			Summary: summary, Start: startStr, End: endStr, Status: "confirmed", Version: s.version,
		}
		calEvents[evID] = ev
		_ = json.NewEncoder(w).Encode(s.eventJSON(ev))
		return

	case strings.HasPrefix(sub, "events/") && (r.Method == http.MethodPatch || r.Method == http.MethodPut):
		evID, _ := url.PathUnescape(strings.TrimPrefix(sub, "events/"))
		ev := calEvents[evID]
		if ev == nil || ev.Deleted {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if ifMatch := r.Header.Get("If-Match"); ifMatch != "" && ifMatch != ev.ETag {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if sum, ok := body["summary"].(string); ok {
			ev.Summary = sum
		}
		s.version++
		ev.Version = s.version
		ev.ETag = fmt.Sprintf(`"ev-%d"`, s.version)
		_ = json.NewEncoder(w).Encode(s.eventJSON(ev))
		return

	case strings.HasPrefix(sub, "events/") && r.Method == http.MethodDelete:
		evID, _ := url.PathUnescape(strings.TrimPrefix(sub, "events/"))
		ev := calEvents[evID]
		if ev == nil || ev.Deleted {
			w.WriteHeader(http.StatusGone)
			return
		}
		if ifMatch := r.Header.Get("If-Match"); ifMatch != "" && ifMatch != ev.ETag {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		s.version++
		ev.Deleted, ev.Version = true, s.version
		w.WriteHeader(http.StatusNoContent)
		return
	}
	http.NotFound(w, r)
}

func (s *fakeGoogleServer) servePeoplePath(w http.ResponseWriter, r *http.Request, rest string) {
	switch {
	case rest == "people/me/connections" && r.Method == http.MethodGet:
		since := 0
		if tok := r.URL.Query().Get("syncToken"); tok != "" {
			v, _ := strconv.Atoi(strings.TrimPrefix(tok, "ptok-"))
			since = v
		}
		conns := []map[string]any{}
		for _, p := range s.people {
			if since == 0 && p.Deleted {
				continue
			}
			if p.Version > since {
				conns = append(conns, s.personJSON(p))
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"connections":   conns,
			"nextSyncToken": fmt.Sprintf("ptok-%d", s.version),
		})
		return

	case rest == "people:createContact" && r.Method == http.MethodPost:
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		s.createdPeople++
		s.version++
		res := fmt.Sprintf("people/created%d", s.createdPeople)
		p := &fakeGooglePerson{ResourceName: res, ETag: fmt.Sprintf("p-%d", s.version), Version: s.version}
		applyPersonBody(p, body)
		s.people[res] = p
		_ = json.NewEncoder(w).Encode(s.personJSON(p))
		return

	case rest == "people:batchGet" && r.Method == http.MethodGet:
		responses := []map[string]any{}
		for _, res := range r.URL.Query()["resourceNames"] {
			if p := s.people[res]; p != nil && !p.Deleted {
				responses = append(responses, map[string]any{"httpStatusCode": 200, "person": s.personJSON(p)})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"responses": responses})
		return

	case strings.HasPrefix(rest, "people/") && strings.HasSuffix(rest, ":updateContact") && r.Method == http.MethodPatch:
		res := strings.TrimSuffix(rest, ":updateContact")
		p := s.people[res]
		if p == nil || p.Deleted {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if etag, _ := body["etag"].(string); etag != "" && etag != p.ETag {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		applyPersonBody(p, body)
		s.version++
		p.Version = s.version
		p.ETag = fmt.Sprintf("p-%d", s.version)
		_ = json.NewEncoder(w).Encode(s.personJSON(p))
		return

	case strings.HasPrefix(rest, "people/") && strings.HasSuffix(rest, ":deleteContact") && r.Method == http.MethodDelete:
		res := strings.TrimSuffix(rest, ":deleteContact")
		if p := s.people[res]; p != nil {
			s.version++
			p.Deleted, p.Version = true, s.version
		}
		w.WriteHeader(http.StatusNoContent)
		return

	case strings.HasPrefix(rest, "people/") && r.Method == http.MethodGet:
		p := s.people[rest]
		if p == nil || p.Deleted {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_ = json.NewEncoder(w).Encode(s.personJSON(p))
		return

	case rest == "contactGroups" && r.Method == http.MethodGet:
		groups := []map[string]any{}
		for _, g := range s.groups {
			if !g.Deleted {
				groups = append(groups, s.groupJSON(g, false))
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"contactGroups": groups})
		return

	case rest == "contactGroups" && r.Method == http.MethodPost:
		var req struct {
			ContactGroup struct {
				Name       string `json:"name"`
				ClientData []struct {
					Key   string `json:"key"`
					Value string `json:"value"`
				} `json:"clientData"`
			} `json:"contactGroup"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		s.createdGroups++
		s.version++
		res := fmt.Sprintf("contactGroups/created%d", s.createdGroups)
		uid := ""
		for _, cd := range req.ContactGroup.ClientData {
			if cd.Key == "outpost-uid" {
				uid = cd.Value
			}
		}
		g := &fakeGoogleGroup{ResourceName: res, ETag: fmt.Sprintf("g-%d", s.version), Name: req.ContactGroup.Name, UID: uid, Version: s.version}
		s.groups[res] = g
		_ = json.NewEncoder(w).Encode(s.groupJSON(g, true))
		return

	case strings.HasPrefix(rest, "contactGroups/") && strings.HasSuffix(rest, "/members:modify") && r.Method == http.MethodPost:
		res := strings.TrimSuffix(rest, "/members:modify")
		g := s.groups[res]
		if g == nil || g.Deleted {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var req struct {
			Add    []string `json:"resourceNamesToAdd"`
			Remove []string `json:"resourceNamesToRemove"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		s.version++
		for _, add := range req.Add {
			if !slices.Contains(g.Members, add) {
				g.Members = append(g.Members, add)
			}
			if p := s.people[add]; p != nil && !slices.Contains(p.Groups, res) {
				p.Groups = append(p.Groups, res)
				p.Version = s.version
				p.ETag = fmt.Sprintf("p-%d", s.version)
			}
		}
		for _, rem := range req.Remove {
			g.Members = slices.DeleteFunc(g.Members, func(x string) bool { return x == rem })
			if p := s.people[rem]; p != nil {
				p.Groups = slices.DeleteFunc(p.Groups, func(x string) bool { return x == res })
				p.Version = s.version
				p.ETag = fmt.Sprintf("p-%d", s.version)
			}
		}
		g.Version = s.version
		g.ETag = fmt.Sprintf("g-%d", s.version)
		_ = json.NewEncoder(w).Encode(map[string]any{})
		return

	case strings.HasPrefix(rest, "contactGroups/") && r.Method == http.MethodGet:
		g := s.groups[rest]
		if g == nil || g.Deleted {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_ = json.NewEncoder(w).Encode(s.groupJSON(g, true))
		return

	case strings.HasPrefix(rest, "contactGroups/") && r.Method == http.MethodPut:
		g := s.groups[rest]
		if g == nil || g.Deleted {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var req struct {
			ContactGroup struct {
				Name string `json:"name"`
				ETag string `json:"etag"`
			} `json:"contactGroup"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.ContactGroup.ETag != "" && req.ContactGroup.ETag != g.ETag {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		s.version++
		g.Name = req.ContactGroup.Name
		g.Version = s.version
		g.ETag = fmt.Sprintf("g-%d", s.version)
		_ = json.NewEncoder(w).Encode(s.groupJSON(g, false))
		return

	case strings.HasPrefix(rest, "contactGroups/") && r.Method == http.MethodDelete:
		if g := s.groups[rest]; g != nil {
			s.version++
			g.Deleted, g.Version = true, s.version
			for _, m := range g.Members {
				if p := s.people[m]; p != nil {
					p.Groups = slices.DeleteFunc(p.Groups, func(x string) bool { return x == rest })
					p.Version = s.version
					p.ETag = fmt.Sprintf("p-%d", s.version)
				}
			}
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	http.NotFound(w, r)
}

func applyPersonBody(p *fakeGooglePerson, body map[string]any) {
	if names, ok := body["names"].([]any); ok && len(names) > 0 {
		if n, ok := names[0].(map[string]any); ok {
			p.GivenName, _ = n["givenName"].(string)
			p.FamilyName, _ = n["familyName"].(string)
		}
	}
	if emails, ok := body["emailAddresses"].([]any); ok {
		if len(emails) == 0 {
			p.Email = ""
		} else if e, ok := emails[0].(map[string]any); ok {
			p.Email, _ = e["value"].(string)
		}
	}
	if cds, ok := body["clientData"].([]any); ok {
		for _, item := range cds {
			if m, ok := item.(map[string]any); ok && m["key"] == "outpost-uid" {
				p.UID, _ = m["value"].(string)
			}
		}
	}
}

func completeGoogleOAuth(t *testing.T, env *testEnv, scopes string) (provideroauth.Application, string) {
	t.Helper()
	secret := "goog-secret"
	app, err := env.oauth.CreateApplication(env.ctx, env.admin, provideroauth.ApplicationInput{
		Provider:         provideroauth.ProviderGoogle,
		Name:             "Google Test",
		AuthorizationURL: "https://" + testOAuthHost + "/authorize",
		TokenURL:         "https://" + testOAuthHost + "/token",
		ClientID:         "goog-cid",
		ClientSecret:     &secret,
		Scopes:           scopes,
		ServerURL:        testGoogleURL,
	})
	if err != nil {
		t.Fatalf("create google oauth app: %v", err)
	}
	authURL, err := env.svc.StartOAuth(env.ctx, env.principal, app.ID, "")
	if err != nil {
		t.Fatalf("start google oauth: %v", err)
	}
	parsed, err := url.Parse(authURL)
	if err != nil {
		t.Fatalf("parse auth url: %v", err)
	}
	redirect := env.oauth.CompleteCallback(env.ctx, env.principal, provideroauth.CallbackInput{
		State: parsed.Query().Get("state"),
		Code:  "code-1",
	})
	redirURL, err := url.Parse(redirect)
	if err != nil {
		t.Fatalf("parse redirect: %v", err)
	}
	grantID := redirURL.Query().Get("oauth_grant")
	if grantID == "" {
		t.Fatalf("expected oauth_grant in redirect %q", redirect)
	}
	return app, grantID
}

func connectGoogle(t *testing.T, env *testEnv, grantID string, calendars []syncconn.DiscoveredCalendar, books []syncconn.DiscoveredAddressBook) (string, string) {
	t.Helper()
	var jobID string
	err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		jobID, err = env.svc.ConnectGoogleTx(ctx, q, env.principal, grantID, calendars, books)
		return err
	})
	if err != nil {
		t.Fatalf("ConnectGoogleTx: %v", err)
	}
	if j := env.waitForJob(jobID); j.Status != jobs.StatusSucceeded {
		t.Fatalf("initial google sync failed: %s %v", j.Status, j.LastError)
	}
	page, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 10)
	if err != nil || len(page.Items) == 0 {
		t.Fatalf("list connections: %+v err=%v", page.Items, err)
	}
	return page.Items[0].ID, jobID
}

func TestGoogleCalendarDiscoverySyncPushAndCreateCalendar(t *testing.T) {
	t.Parallel()
	var google *fakeGoogleServer
	env := newTestEnv(t, map[string]http.Handler{
		testGoogleHost: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { google.ServeHTTP(w, r) }),
		testOAuthHost:  http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { google.oauthHandler().ServeHTTP(w, r) }),
	})
	google = newFakeGoogleServer(env.clk.Now, "alice@example.com")
	google.addEvent("alice@example.com", "ev1", "uid-1@google.com", "Google Standup", "2026-06-02T10:00:00Z", "2026-06-02T11:00:00Z")

	_, grantID := completeGoogleOAuth(t, env, "https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts")
	found, err := env.svc.DiscoverGoogle(env.ctx, env.principal, grantID)
	if err != nil {
		t.Fatalf("DiscoverGoogle: %v", err)
	}
	if len(found.Calendars) != 1 || found.ContactsAccess != syncconn.ContactsAvailable || len(found.AddressBooks) != 1 {
		t.Fatalf("unexpected discovery: %+v", found)
	}

	connID, _ := connectGoogle(t, env, grantID, found.Calendars, nil)

	// Verify pulled event exists in Calendar service.
	eventsPage, err := env.cal.ListEvents(env.ctx, env.workspaceID, "", 10)
	if err != nil || len(eventsPage.Items) != 1 || eventsPage.Items[0].Summary != "Google Standup" {
		t.Fatalf("unexpected pulled events: %+v err=%v", eventsPage.Items, err)
	}
	ev := eventsPage.Items[0]

	// Incremental sync + expired sync token (410 Gone) fallback to full sync.
	google.addEvent("alice@example.com", "ev2", "uid-2@google.com", "After 410", "2026-06-03T10:00:00Z", "2026-06-03T11:00:00Z")
	google.mu.Lock()
	google.expiredBefore = google.version + 1
	google.mu.Unlock()
	refreshJobID, err := env.svc.RefreshConnection(env.ctx, env.principal, connID)
	if err != nil {
		t.Fatalf("RefreshConnection: %v", err)
	}
	if j := env.waitForJob(refreshJobID); j.Status != jobs.StatusSucceeded {
		t.Fatalf("refresh after 410 failed: %s %v", j.Status, j.LastError)
	}
	eventsPage, err = env.cal.ListEvents(env.ctx, env.workspaceID, "", 10)
	if err != nil || len(eventsPage.Items) != 2 {
		t.Fatalf("expected 2 events after 410 full resync, got %+v err=%v", eventsPage.Items, err)
	}

	// Local edit pushes PATCH with If-Match to Google Calendar.
	renamed := "Edited Standup"
	updated, err := env.cal.EditEvent(env.ctx, env.principal, calendar.OriginUser(env.userID, calendar.InvitationOptions{}),
		ev.ID, ev.ETag, calendar.EventScope{}, calendar.Fields{Summary: &renamed}, nil)
	if err != nil {
		t.Fatalf("EditEvent: %v", err)
	}
	connRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected enqueued sync job after edit: %+v err=%v", connRow, err)
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("push edit job failed: %s %v", j.Status, j.LastError)
	}
	google.mu.Lock()
	gotSummary := google.events["alice@example.com"]["ev1"].Summary
	google.mu.Unlock()
	if gotSummary != "Edited Standup" {
		t.Fatalf("expected Google event summary %q, got %q", "Edited Standup", gotSummary)
	}

	// Concurrent remote edit triggers Sync Conflict (changed_remotely).
	google.addEvent("alice@example.com", "ev1", "uid-1@google.com", "Remote Conflict Winner", "2026-06-02T10:00:00Z", "2026-06-02T11:00:00Z")
	localLose := "Local Conflicting Title"
	_, err = env.cal.EditEvent(env.ctx, env.principal, calendar.OriginUser(env.userID, calendar.InvitationOptions{}),
		updated.ID, calendar.CollectionETag(updated.ID, updated.Version), calendar.EventScope{}, calendar.Fields{Summary: &localLose}, nil)
	if err != nil {
		t.Fatalf("local conflicting edit: %v", err)
	}
	connRow, err = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected sync job for conflict")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("conflict push job failed: %s %v", j.Status, j.LastError)
	}
	conflicts, err := env.svc.ListConflicts(env.ctx, env.workspaceID, connID, "", 10)
	if err != nil || len(conflicts.Items) != 1 || conflicts.Items[0].Reason != syncconn.ConflictChanged {
		t.Fatalf("expected 1 changed_remotely conflict, got %+v err=%v", conflicts.Items, err)
	}

	// CreateGoogleCalendar creates a remote calendar and follows it immediately.
	if _, err := env.svc.CreateGoogleCalendar(env.ctx, env.principal, connID, "   "); err == nil {
		t.Fatal("expected 422 for blank calendar name")
	} else {
		var prob *httpx.Problem
		if !errors.As(err, &prob) || prob.Code != "invalid_calendar" {
			t.Fatalf("expected invalid_calendar problem, got %v", err)
		}
	}
	createdCol, err := env.svc.CreateGoogleCalendar(env.ctx, env.principal, connID, "Projects")
	if err != nil {
		t.Fatalf("CreateGoogleCalendar: %v", err)
	}
	if !createdCol.Followed || createdCol.Name != "Projects" || createdCol.CalendarID == "" {
		t.Fatalf("unexpected created Google collection: %+v", createdCol)
	}
}

func TestGoogleContactsAndGroupsSyncAndPush(t *testing.T) {
	t.Parallel()
	var google *fakeGoogleServer
	env := newTestEnv(t, map[string]http.Handler{
		testGoogleHost: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { google.ServeHTTP(w, r) }),
		testOAuthHost:  http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { google.oauthHandler().ServeHTTP(w, r) }),
	})
	google = newFakeGoogleServer(env.clk.Now, "alice@example.com")
	google.addPerson("people/p1", "Grace", "Hopper", "grace@example.com", "uid-grace")
	google.addGroup("contactGroups/g1", "Pioneers", "uid-pioneers", "people/p1")

	_, grantID := completeGoogleOAuth(t, env, "https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts")
	found, err := env.svc.DiscoverGoogle(env.ctx, env.principal, grantID)
	if err != nil {
		t.Fatalf("DiscoverGoogle: %v", err)
	}
	connID, _ := connectGoogle(t, env, grantID, found.Calendars, found.AddressBooks)

	// Verify initial contact and group synced into Contacts service.
	conns, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 10)
	if err != nil || len(conns.Items) != 1 {
		t.Fatalf("list connections: %+v err=%v", conns.Items, err)
	}
	var bookID string
	for _, col := range conns.Items[0].Collections {
		if col.Pillar == "contacts" && col.Followed {
			bookID = col.AddressBookID
		}
	}
	if bookID == "" {
		t.Fatalf("expected followed Google Contacts address book in %+v", conns.Items[0].Collections)
	}
	contactsPage, err := env.contacts.ListContacts(env.ctx, env.workspaceID, contacts.ListContactsParams{AddressBookID: bookID, Limit: 10})
	if err != nil || len(contactsPage.Items) != 1 {
		t.Fatalf("expected 1 synced contact, got %+v err=%v", contactsPage.Items, err)
	}
	groupsPage, err := env.contacts.ListContactGroups(env.ctx, env.workspaceID, bookID, "", 10)
	if err != nil || len(groupsPage.Items) != 1 || groupsPage.Items[0].Name != "Pioneers" {
		t.Fatalf("expected 1 synced group, got %+v err=%v", groupsPage.Items, err)
	}

	// Create a new local Contact -> pushes createContact to Google.
	var createdContact sqlcgen.Contact
	first, last := "Ada", "Lovelace"
	err = env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		createdContact, err = env.contacts.CreateContactTx(ctx, q, contacts.OriginUser(env.userID), env.workspaceID, bookID, contacts.Edit{
			FirstName: &first, LastName: &last,
			Details: []contacts.Detail{{Line: -1, Kind: "EMAIL", Label: "work", Value: "ada@example.com"}},
		})
		return err
	})
	if err != nil {
		t.Fatalf("CreateContactTx: %v", err)
	}
	connRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected push job after contact create")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("contact create push failed: %s %v", j.Status, j.LastError)
	}
	google.mu.Lock()
	var adaResource string
	for res, p := range google.people {
		if p.GivenName == "Ada" && !p.Deleted {
			adaResource = res
		}
	}
	google.mu.Unlock()
	if adaResource == "" {
		t.Fatal("expected Ada to be created on fake Google People API")
	}

	// Edit contact and push update.
	freshAda, err := env.store.Queries().GetContact(env.ctx, sqlcgen.GetContactParams{WorkspaceID: env.workspaceID, ID: createdContact.ID})
	if err != nil {
		t.Fatalf("GetContact Ada: %v", err)
	}
	newFirst := "Augusta"
	editedContact, err := env.contacts.EditContact(env.ctx, env.principal, contacts.OriginUser(env.userID),
		freshAda.ID, contacts.ContactETag(freshAda.ID, freshAda.Version), contacts.Edit{FirstName: &newFirst})
	if err != nil {
		t.Fatalf("EditContact: %v", err)
	}
	connRow, _ = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("contact edit push failed: %s %v", j.Status, j.LastError)
	}
	google.mu.Lock()
	gotFirst := google.people[adaResource].GivenName
	google.mu.Unlock()
	if gotFirst != "Augusta" {
		t.Fatalf("expected updated given name Augusta on Google, got %q", gotFirst)
	}

	// Create local Contact Group and add member -> pushes create + members:modify.
	var createdGroup sqlcgen.ContactGroup
	err = env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		createdGroup, err = env.contacts.CreateContactGroupTx(ctx, q, contacts.OriginUser(env.userID), env.workspaceID, bookID, contacts.GroupCreate{Name: "Mathematicians"})
		return err
	})
	if err != nil {
		t.Fatalf("CreateContactGroupTx: %v", err)
	}
	connRow, _ = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("group create push failed: %s %v", j.Status, j.LastError)
	}
	// Reload group after mirror/sync so ETag is current, then rename + add Ada.
	freshGroup, err := env.store.Queries().GetContactGroup(env.ctx, sqlcgen.GetContactGroupParams{WorkspaceID: env.workspaceID, ID: createdGroup.ID})
	if err != nil {
		t.Fatalf("GetContactGroup: %v", err)
	}
	renamedGroup := "Computing Pioneers"
	editedGroup, err := env.contacts.EditContactGroup(env.ctx, env.principal, contacts.OriginUser(env.userID),
		freshGroup.ID, contacts.GroupETag(freshGroup.ID, freshGroup.Version), contacts.GroupEdit{
			Name:          &renamedGroup,
			AddContactIDs: []string{editedContact.ID},
		})
	if err != nil {
		t.Fatalf("EditContactGroup: %v", err)
	}
	connRow, _ = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("group edit push failed: %s %v", j.Status, j.LastError)
	}
	google.mu.Lock()
	var foundGroup *fakeGoogleGroup
	for _, g := range google.groups {
		if g.Name == "Computing Pioneers" && !g.Deleted {
			foundGroup = g
		}
	}
	google.mu.Unlock()
	if foundGroup == nil || !slices.Contains(foundGroup.Members, adaResource) {
		t.Fatalf("expected group %q with member %q on Google, got %+v", "Computing Pioneers", adaResource, foundGroup)
	}

	// Delete group and contact -> verify both deleted on Google.
	freshGroup, _ = env.store.Queries().GetContactGroup(env.ctx, sqlcgen.GetContactGroupParams{WorkspaceID: env.workspaceID, ID: editedGroup.ID})
	if err := env.contacts.DeleteContactGroup(env.ctx, env.principal, contacts.OriginUser(env.userID),
		freshGroup.ID, contacts.GroupETag(freshGroup.ID, freshGroup.Version)); err != nil {
		t.Fatalf("DeleteContactGroup: %v", err)
	}
	connRow, _ = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("group delete push failed: %s %v", j.Status, j.LastError)
	}
	freshContact, _ := env.store.Queries().GetContact(env.ctx, sqlcgen.GetContactParams{WorkspaceID: env.workspaceID, ID: editedContact.ID})
	if err := env.contacts.DeleteContact(env.ctx, env.principal, contacts.OriginUser(env.userID),
		freshContact.ID, contacts.ContactETag(freshContact.ID, freshContact.Version)); err != nil {
		t.Fatalf("DeleteContact: %v", err)
	}
	connRow, _ = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("contact delete push failed: %s %v", j.Status, j.LastError)
	}
	google.mu.Lock()
	groupDeleted := foundGroup.Deleted
	contactDeleted := google.people[adaResource].Deleted
	google.mu.Unlock()
	if !groupDeleted || !contactDeleted {
		t.Fatalf("expected groupDeleted=%v contactDeleted=%v both true", groupDeleted, contactDeleted)
	}

	// Revoking contacts scope reports ContactsSignInAgain without breaking Calendar sync.
	google.mu.Lock()
	google.contactsGranted = false
	google.mu.Unlock()
	refreshJobID, err := env.svc.RefreshConnection(env.ctx, env.principal, connID)
	if err != nil {
		t.Fatalf("RefreshConnection: %v", err)
	}
	if j := env.waitForJob(refreshJobID); j.Status != jobs.StatusSucceeded {
		t.Fatalf("refresh with missing contacts scope failed: %s %v", j.Status, j.LastError)
	}
	page, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 10)
	if err != nil || len(page.Items) != 1 || page.Items[0].ContactsAccess != syncconn.ContactsSignInAgain {
		t.Fatalf("expected ContactsAccess=%q, got %+v err=%v", syncconn.ContactsSignInAgain, page.Items, err)
	}
}

func TestGoogleWebhooksLifecycleAndNotifications(t *testing.T) {
	t.Parallel()
	var google *fakeGoogleServer
	env := newTestEnvWithPublicURL(t, "https://outpost.example.com", map[string]http.Handler{
		testGoogleHost: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { google.ServeHTTP(w, r) }),
		testOAuthHost:  http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { google.oauthHandler().ServeHTTP(w, r) }),
	})
	google = newFakeGoogleServer(env.clk.Now, "alice@example.com")

	// Enable Google webhooks in provider settings and verify computed webhook URL.
	settingsRes, err := env.svc.GetProviderSettings(env.ctx)
	if err != nil || !settingsRes.Settings.GoogleWebhooksAvailable ||
		settingsRes.Settings.GoogleWebhookURL != "https://outpost.example.com"+syncconn.GoogleWebhookPath {
		t.Fatalf("expected GoogleWebhooksAvailable=true with public webhook URL, got %+v err=%v", settingsRes, err)
	}
	on := true
	if _, err := env.svc.UpdateProviderSettings(env.ctx, env.admin, settingsRes.ETag, syncconn.ProviderSettingsInput{
		FeedPollMinutes: settingsRes.Settings.FeedPollMinutes,
		PrivateOrigins:  settingsRes.Settings.PrivateOrigins,
		GoogleWebhooks:  &on,
	}); err != nil {
		t.Fatalf("enable webhooks: %v", err)
	}

	_, grantID := completeGoogleOAuth(t, env, "https://www.googleapis.com/auth/calendar")
	found, err := env.svc.DiscoverGoogle(env.ctx, env.principal, grantID)
	if err != nil {
		t.Fatalf("DiscoverGoogle: %v", err)
	}
	connID, initialJobID := connectGoogle(t, env, grantID, found.Calendars, nil)

	// Verify channel opened and Settings card reports active.
	page, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 10)
	if err != nil || len(page.Items) != 1 || page.Items[0].Webhooks != "active" {
		t.Fatalf("expected active webhooks, got %+v err=%v", page.Items, err)
	}
	google.mu.Lock()
	if len(google.channels) != 1 {
		google.mu.Unlock()
		t.Fatalf("expected 1 watch channel, got %d", len(google.channels))
	}
	ch1 := *google.channels[0]
	google.mu.Unlock()

	// Unknown channel / wrong token / wrong resource ID rejected with ErrUnknownGoogleChannel.
	bad := http.Header{}
	bad.Set("X-Goog-Channel-ID", ch1.ID)
	bad.Set("X-Goog-Channel-Token", "wrong-token")
	bad.Set("X-Goog-Resource-ID", ch1.ResourceID)
	bad.Set("X-Goog-Resource-State", "exists")
	if err := env.svc.AcceptGoogleNotification(env.ctx, bad); !errors.Is(err, syncconn.ErrUnknownGoogleChannel) {
		t.Fatalf("expected ErrUnknownGoogleChannel for wrong token, got %v", err)
	}

	// "sync" confirmation returns nil without enqueueing a new job.
	syncHdr := http.Header{}
	syncHdr.Set("X-Goog-Channel-ID", ch1.ID)
	syncHdr.Set("X-Goog-Channel-Token", ch1.Token)
	syncHdr.Set("X-Goog-Resource-ID", ch1.ResourceID)
	syncHdr.Set("X-Goog-Resource-State", "sync")
	if err := env.svc.AcceptGoogleNotification(env.ctx, syncHdr); err != nil {
		t.Fatalf("sync notification failed: %v", err)
	}
	afterSyncRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if err != nil || afterSyncRow.JobID.String != initialJobID {
		t.Fatalf("sync confirmation should not enqueue a new job: got %q, want %q (err=%v)", afterSyncRow.JobID.String, initialJobID, err)
	}

	// Add a new event on Google, advance clock past GoogleWebhookSpacing, and send "exists".
	google.addEvent("alice@example.com", "ev-hook", "uid-hook@google.com", "Webhook Event", "2026-06-04T09:00:00Z", "2026-06-04T10:00:00Z")
	env.clk.Advance(syncconn.GoogleWebhookSpacing + time.Second)
	existsHdr := http.Header{}
	existsHdr.Set("X-Goog-Channel-ID", ch1.ID)
	existsHdr.Set("X-Goog-Channel-Token", ch1.Token)
	existsHdr.Set("X-Goog-Resource-ID", ch1.ResourceID)
	existsHdr.Set("X-Goog-Resource-State", "exists")
	if err := env.svc.AcceptGoogleNotification(env.ctx, existsHdr); err != nil {
		t.Fatalf("exists notification failed: %v", err)
	}
	connRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if err != nil || !connRow.JobID.Valid || connRow.JobID.String == initialJobID {
		t.Fatalf("expected new sync job enqueued by webhook notification (prev=%q, got=%q, err=%v)", initialJobID, connRow.JobID.String, err)
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("webhook-triggered sync failed: %s %v", j.Status, j.LastError)
	}
	eventsPage, err := env.cal.ListEvents(env.ctx, env.workspaceID, "", 10)
	if err != nil || len(eventsPage.Items) != 1 || eventsPage.Items[0].Summary != "Webhook Event" {
		t.Fatalf("expected Webhook Event synced, got %+v err=%v", eventsPage.Items, err)
	}

	// Advance clock to within renewal window (6.5 days) -> refresh opens ch2 and stops ch1.
	env.clk.Advance(6*24*time.Hour + 12*time.Hour)
	renewJobID, err := env.svc.RefreshConnection(env.ctx, env.principal, connID)
	if err != nil {
		t.Fatalf("RefreshConnection for renewal: %v", err)
	}
	if j := env.waitForJob(renewJobID); j.Status != jobs.StatusSucceeded {
		t.Fatalf("renewal sync failed: %s %v", j.Status, j.LastError)
	}
	google.mu.Lock()
	if len(google.channels) != 2 || !google.channels[0].Stopped || google.channels[1].Stopped {
		google.mu.Unlock()
		t.Fatalf("expected ch1 stopped and ch2 open, got %+v", google.channels)
	}
	ch2ID := google.channels[1].ID
	google.mu.Unlock()
	// Drain ch1 stop notification from stopCh.
	select {
	case <-google.stopCh:
	case <-env.ctx.Done():
		t.Fatal("timed out waiting for ch1 stop")
	}

	// Disconnecting stops the active channel after commit.
	counts, err := env.svc.PreviewDisconnect(env.ctx, env.workspaceID, connID)
	if err != nil {
		t.Fatalf("PreviewDisconnect: %v", err)
	}
	if err := env.svc.DisconnectConnection(env.ctx, env.principal, connID, counts.Events, counts.Contacts, false); err != nil {
		t.Fatalf("DisconnectConnection: %v", err)
	}
	select {
	case stoppedID := <-google.stopCh:
		if stoppedID != ch2ID {
			t.Fatalf("expected disconnect to stop %s, got %s", ch2ID, stoppedID)
		}
	case <-env.ctx.Done():
		t.Fatal("context canceled waiting for channel stop on disconnect")
	}
}

func TestGoogleReauthRejectsDifferentAccount(t *testing.T) {
	t.Parallel()
	var google *fakeGoogleServer
	env := newTestEnv(t, map[string]http.Handler{
		testGoogleHost: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { google.ServeHTTP(w, r) }),
		testOAuthHost:  http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { google.oauthHandler().ServeHTTP(w, r) }),
	})
	google = newFakeGoogleServer(env.clk.Now, "alice@example.com")

	app, grantID := completeGoogleOAuth(t, env, "https://www.googleapis.com/auth/calendar")
	found, err := env.svc.DiscoverGoogle(env.ctx, env.principal, grantID)
	if err != nil {
		t.Fatalf("DiscoverGoogle: %v", err)
	}
	connID, _ := connectGoogle(t, env, grantID, found.Calendars, nil)

	// Start reauth, then switch Google's primary account to bob@example.com.
	reauthURL, err := env.svc.StartOAuth(env.ctx, env.principal, app.ID, connID)
	if err != nil {
		t.Fatalf("StartOAuth reauth: %v", err)
	}
	parsed, _ := url.Parse(reauthURL)
	google.mu.Lock()
	google.calendars[0]["id"] = "bob@example.com"
	google.mu.Unlock()

	redirect := env.oauth.CompleteCallback(env.ctx, env.principal, provideroauth.CallbackInput{
		State: parsed.Query().Get("state"),
		Code:  "code-wrong-account",
	})
	if !strings.Contains(redirect, "oauth_error=account") {
		t.Fatalf("expected oauth_error=account redirect, got %q", redirect)
	}

	// Switch back to alice@example.com -> reauth succeeds.
	reauthURL2, err := env.svc.StartOAuth(env.ctx, env.principal, app.ID, connID)
	if err != nil {
		t.Fatalf("StartOAuth reauth 2: %v", err)
	}
	parsed2, _ := url.Parse(reauthURL2)
	google.mu.Lock()
	google.calendars[0]["id"] = "alice@example.com"
	google.mu.Unlock()

	redirect2 := env.oauth.CompleteCallback(env.ctx, env.principal, provideroauth.CallbackInput{
		State: parsed2.Query().Get("state"),
		Code:  "code-right-account",
	})
	if !strings.Contains(redirect2, "reauthorized="+connID) {
		t.Fatalf("expected reauthorized redirect, got %q", redirect2)
	}
}
