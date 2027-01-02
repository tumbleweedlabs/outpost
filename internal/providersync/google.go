package providersync

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// ProviderGoogle follows Google Calendars through the Calendar API v3.
const ProviderGoogle = "google"

// Google's public endpoints. An Admin may point an OAuth application at
// another API address, such as a test double, through its server URL.
const (
	GoogleAPI              = "https://www.googleapis.com/calendar/v3/"
	GoogleAuthorizationURL = "https://accounts.google.com/o/oauth2/v2/auth"
	GoogleTokenURL         = "https://oauth2.googleapis.com/token"
	// GoogleCalendarScope lets Outpost read and change the account's
	// Calendars and events. It is what new Google applications ask for.
	GoogleCalendarScope = "https://www.googleapis.com/auth/calendar"
	// GoogleReadOnlyScope only lets Outpost read. Accounts that signed in
	// with it stay read-only until the User signs in again.
	GoogleReadOnlyScope = "https://www.googleapis.com/auth/calendar.readonly"
	// GoogleEventsScope lets Outpost change events but not create Calendars.
	GoogleEventsScope = "https://www.googleapis.com/auth/calendar.events"
)

// GoogleGrantWrites reports whether a granted OAuth scope list lets Outpost
// change events.
func GoogleGrantWrites(scopes string) bool {
	for _, scope := range strings.Fields(scopes) {
		if scope == GoogleCalendarScope || scope == GoogleEventsScope {
			return true
		}
	}
	return false
}

// GoogleGrantCalendars reports whether a granted OAuth scope list lets
// Outpost create Calendars.
func GoogleGrantCalendars(scopes string) bool {
	return slices.Contains(strings.Fields(scopes), GoogleCalendarScope)
}

const (
	maxGoogleBody  = 16 << 20
	googlePageSize = "2500"
	// maxGoogleEventPages bounds events.list pagination against malformed
	// infinite nextPageToken responses without imposing an arbitrary event cap.
	// At googlePageSize=2500, this allows over a million events per Calendar.
	maxGoogleEventPages = 500
)

// GoogleCalendar is one entry of the account's calendar list.
type GoogleCalendar struct {
	ID               string           `json:"id"`
	Summary          string           `json:"summary"`
	SummaryOverride  string           `json:"summaryOverride"`
	BackgroundColor  string           `json:"backgroundColor"`
	AccessRole       string           `json:"accessRole"`
	Primary          bool             `json:"primary"`
	Deleted          bool             `json:"deleted"`
	DefaultReminders []GoogleReminder `json:"defaultReminders"`
}

// Name is what the User sees for the calendar in Google.
func (c GoogleCalendar) Name() string {
	if name := strings.TrimSpace(c.SummaryOverride); name != "" {
		return name
	}
	if name := strings.TrimSpace(c.Summary); name != "" {
		return name
	}
	return c.ID
}

// Writable reports whether Google lets this account change the calendar.
func (c GoogleCalendar) Writable() bool { return c.AccessRole == "owner" || c.AccessRole == "writer" }

type GoogleReminder struct {
	Method  string `json:"method"`
	Minutes int    `json:"minutes"`
}

type GoogleTime struct {
	Date     string `json:"date,omitempty"`
	DateTime string `json:"dateTime,omitempty"`
	TimeZone string `json:"timeZone,omitempty"`
}

type GooglePerson struct {
	Email       string `json:"email,omitempty"`
	DisplayName string `json:"displayName,omitempty"`
}

type GoogleAttendee struct {
	Email          string `json:"email,omitempty"`
	DisplayName    string `json:"displayName,omitempty"`
	ResponseStatus string `json:"responseStatus,omitempty"`
	Comment        string `json:"comment,omitempty"`
	Optional       bool   `json:"optional,omitempty"`
	Resource       bool   `json:"resource,omitempty"`
	Self           bool   `json:"self,omitempty"`
	Organizer      bool   `json:"organizer,omitempty"`
}

type GoogleReminders struct {
	UseDefault bool             `json:"useDefault"`
	Overrides  []GoogleReminder `json:"overrides,omitempty"`
}

type GoogleEntryPoint struct {
	EntryPointType string `json:"entryPointType,omitempty"`
	URI            string `json:"uri,omitempty"`
}

type GoogleConference struct {
	EntryPoints []GoogleEntryPoint `json:"entryPoints,omitempty"`
}

// GoogleEvent keeps the Calendar API fields Outpost maps to iCalendar. Google
// reports a recurring series as a master with RRULE lines plus one event per
// modified or cancelled instance, all sharing the master's iCalUID. Raw is the
// resource exactly as Google sent it, so storing an event keeps the fields
// Outpost does not map.
type GoogleEvent struct {
	ID                string            `json:"id"`
	ETag              string            `json:"etag,omitempty"`
	Status            string            `json:"status,omitempty"`
	ICalUID           string            `json:"iCalUID,omitempty"`
	RecurringEventID  string            `json:"recurringEventId,omitempty"`
	OriginalStartTime *GoogleTime       `json:"originalStartTime,omitempty"`
	Summary           string            `json:"summary,omitempty"`
	Description       string            `json:"description,omitempty"`
	Location          string            `json:"location,omitempty"`
	Start             *GoogleTime       `json:"start,omitempty"`
	End               *GoogleTime       `json:"end,omitempty"`
	Recurrence        []string          `json:"recurrence,omitempty"`
	Transparency      string            `json:"transparency,omitempty"`
	Visibility        string            `json:"visibility,omitempty"`
	Sequence          int               `json:"sequence,omitempty"`
	Created           string            `json:"created,omitempty"`
	Updated           string            `json:"updated,omitempty"`
	Organizer         *GooglePerson     `json:"organizer,omitempty"`
	Attendees         []GoogleAttendee  `json:"attendees,omitempty"`
	Reminders         *GoogleReminders  `json:"reminders,omitempty"`
	HangoutLink       string            `json:"hangoutLink,omitempty"`
	ConferenceData    *GoogleConference `json:"conferenceData,omitempty"`
	Raw               json.RawMessage   `json:"-"`
}

// UnmarshalJSON decodes an event resource and keeps its raw form.
func (e *GoogleEvent) UnmarshalJSON(data []byte) error {
	type plain GoogleEvent
	var event plain
	if err := json.Unmarshal(data, &event); err != nil {
		return err
	}
	*e = GoogleEvent(event)
	e.Raw = append(json.RawMessage(nil), data...)
	return nil
}

// Data is the event resource to store: the raw resource Google sent, with the
// identity fields Outpost fills in for tombstones and lone instances.
func (e GoogleEvent) Data() ([]byte, error) {
	known, err := json.Marshal(e)
	if err != nil || len(e.Raw) == 0 {
		return known, err
	}
	var raw, fields map[string]json.RawMessage
	if json.Unmarshal(e.Raw, &raw) != nil || raw == nil {
		return known, nil
	}
	if err := json.Unmarshal(known, &fields); err != nil {
		return nil, err
	}
	for _, key := range []string{"id", "status", "iCalUID", "recurringEventId", "originalStartTime"} {
		if value, ok := fields[key]; ok {
			raw[key] = value
		}
	}
	return json.Marshal(raw)
}

func (e GoogleEvent) Cancelled() bool { return e.Status == "cancelled" }

// Instance reports whether the event is one occurrence of a recurring series.
func (e GoogleEvent) Instance() bool { return e.RecurringEventID != "" && e.OriginalStartTime != nil }

// ErrGoogleNotFound reports a calendar or event Google no longer has.
var ErrGoogleNotFound = errors.New("Google Calendar no longer lists this Calendar.")

// GoogleChanges is one events.list result. A full listing has every live
// event; an incremental one has only changes, including cancellations.
type GoogleChanges struct {
	Events []GoogleEvent
	Token  string
}

// GoogleClient reads Calendars through the Calendar API with a bearer token.
// Requests never leave the API origin, and redirects are refused so the token
// is only sent where the Admin pointed the application.
type GoogleClient struct {
	http   *http.Client
	scope  Scope
	auth   Authorizer
	base   *url.URL
	people *url.URL
}

func NewGoogleClient(policy outbound.Policy, base *url.URL, auth Authorizer) *GoogleClient {
	client := policy.Client()
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	root := *base
	if !strings.HasSuffix(root.Path, "/") {
		root.Path += "/"
		root.RawPath = ""
	}
	return &GoogleClient{http: client, scope: GoogleScope(&root), auth: auth, base: &root, people: GooglePeopleBase(&root)}
}

// googlePeopleHost is the People API host a token for Google's own API may
// also reach.
var googlePeopleHost = regexp.MustCompile(`^people\.googleapis\.com$`)

// The two Google services a connection reads, named in error messages.
const (
	googleCalendarService = "Google Calendar"
	googleContactsService = "Google Contacts"
)

// googleProblem is the error body Google APIs send with a failed request.
type googleProblem struct {
	Error struct {
		Status string `json:"status"`
		Errors []struct {
			Reason string `json:"reason"`
		} `json:"errors"`
		Details []struct {
			Reason string `json:"reason"`
		} `json:"details"`
	} `json:"error"`
}

func (p googleProblem) has(reasons ...string) bool {
	for _, item := range p.Error.Errors {
		if slices.Contains(reasons, item.Reason) {
			return true
		}
	}
	for _, item := range p.Error.Details {
		if slices.Contains(reasons, item.Reason) {
			return true
		}
	}
	return false
}

func readGoogleProblem(body io.Reader) googleProblem {
	var problem googleProblem
	data, err := io.ReadAll(io.LimitReader(body, 64<<10))
	if err == nil {
		_ = json.Unmarshal(data, &problem)
	}
	return problem
}

// CalendarHref is the API address of one calendar. Outpost stores it as the
// collection href so selections are checked against the credential scope.
func (c *GoogleClient) CalendarHref(calendarID string) string {
	return c.base.String() + "calendars/" + url.PathEscape(calendarID)
}

func (c *GoogleClient) get(ctx context.Context, service, target string, query url.Values, out any) error {
	u, err := url.Parse(target)
	if err != nil || !c.scope.Allows(u) {
		return ErrOutOfScope
	}
	if len(query) > 0 {
		u.RawQuery = query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return outbound.ErrURL
	}
	req.Header.Set("Accept", "application/json")
	c.auth.Authorize(req)
	resp, err := c.http.Do(req)
	if err != nil {
		if errors.Is(err, outbound.ErrDestination) || errors.Is(err, outbound.ErrURL) {
			return outbound.ErrDestination
		}
		return errors.New("Could not reach " + service + " within the request limits.")
	}
	defer func() { _ = resp.Body.Close() }()
	switch {
	case resp.StatusCode == http.StatusUnauthorized:
		return ErrUnauthorized
	case resp.StatusCode == http.StatusGone:
		return ErrInvalidSyncToken
	case resp.StatusCode == http.StatusBadRequest && query.Has("syncToken"):
		// The People API reports an expired sync token as a failed precondition.
		if problem := readGoogleProblem(resp.Body); problem.Error.Status == "FAILED_PRECONDITION" || problem.has("EXPIRED_SYNC_TOKEN") {
			return ErrInvalidSyncToken
		}
		return errors.New(service + " answered with HTTP 400.")
	case resp.StatusCode == http.StatusForbidden:
		problem := readGoogleProblem(resp.Body)
		switch {
		case service == googleContactsService && problem.has("ACCESS_TOKEN_SCOPE_INSUFFICIENT", "insufficientPermissions"):
			return ErrContactsScope
		case problem.has("SERVICE_DISABLED", "accessNotConfigured"):
			return errors.New(service + " is turned off for Outpost's Google app. Ask an Admin to turn on its API in the Google Cloud project.")
		}
		return errors.New(service + " refused access. The account may have removed Outpost's permission or reached a usage limit.")
	case resp.StatusCode == http.StatusNotFound && service == googleCalendarService:
		return ErrGoogleNotFound
	case resp.StatusCode == http.StatusNotFound:
		// Only Google's own NOT_FOUND error says the contact is gone. A bare
		// 404 from a proxy or a wrong address must not read as a deletion.
		if readGoogleProblem(resp.Body).Error.Status == "NOT_FOUND" {
			return ErrGoogleContactGone
		}
		return errors.New(service + " answered with HTTP 404.")
	case resp.StatusCode/100 == 3:
		return errors.New(service + " answered with an unexpected redirect.")
	case resp.StatusCode/100 != 2:
		return errors.New(service + " answered with HTTP " + strconv.Itoa(resp.StatusCode) + ".")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxGoogleBody+1))
	if err != nil {
		return errors.New("Could not read the " + service + " response.")
	}
	if len(body) > maxGoogleBody {
		return errors.New("The " + service + " response is too large.")
	}
	if err := json.Unmarshal(body, out); err != nil {
		return errors.New(service + " sent an unreadable response.")
	}
	return nil
}

// Calendars lists every calendar in the account's calendar list.
func (c *GoogleClient) Calendars(ctx context.Context) ([]GoogleCalendar, error) {
	var calendars []GoogleCalendar
	token := ""
	for range maxSyncRounds {
		query := url.Values{"maxResults": {"250"}}
		if token != "" {
			query.Set("pageToken", token)
		}
		var page struct {
			Items         []GoogleCalendar `json:"items"`
			NextPageToken string           `json:"nextPageToken"`
		}
		if err := c.get(ctx, googleCalendarService, c.base.String()+"users/me/calendarList", query, &page); err != nil {
			return nil, err
		}
		for _, item := range page.Items {
			if item.ID != "" && !item.Deleted {
				calendars = append(calendars, item)
			}
		}
		if token = page.NextPageToken; token == "" {
			return calendars, nil
		}
	}
	return nil, errors.New("Google Calendar returned too many pages of calendars.")
}

// ErrTooManyChanges reports more changes since a sync token than Outpost
// reads at once, such as after a bulk import. Listing the calendar again
// reads only what is live.
var ErrTooManyChanges = errors.New("Google Calendar reported too many changes to read at once.")

// GoogleEventPage is one page of a Google Calendar events.list response.
type GoogleEventPage struct {
	Events        []GoogleEvent
	NextPageToken string
	NextSyncToken string
}

// EventsPage fetches one page of a calendar's events.list response.
func (c *GoogleClient) EventsPage(ctx context.Context, href, syncToken, pageToken string) (GoogleEventPage, error) {
	query := url.Values{"maxResults": {googlePageSize}, "singleEvents": {"false"}}
	if syncToken != "" {
		query.Set("syncToken", syncToken)
	} else {
		query.Set("showDeleted", "false")
	}
	if pageToken != "" {
		query.Set("pageToken", pageToken)
	}
	var body struct {
		Items         []GoogleEvent `json:"items"`
		NextPageToken string        `json:"nextPageToken"`
		NextSyncToken string        `json:"nextSyncToken"`
	}
	if err := c.get(ctx, googleCalendarService, href+"/events", query, &body); err != nil {
		return GoogleEventPage{}, err
	}
	events := make([]GoogleEvent, 0, len(body.Items))
	for _, item := range body.Items {
		if item.ID != "" {
			events = append(events, item)
		}
	}
	return GoogleEventPage{
		Events:        events,
		NextPageToken: body.NextPageToken,
		NextSyncToken: body.NextSyncToken,
	}, nil
}

// StreamEvents reads a calendar's events.list response one page at a time,
// invoking onPage for each page in order. An empty syncToken lists every live
// event; otherwise it lists only changes since syncToken, returning
// ErrInvalidSyncToken once Google expired it. Returns the final nextSyncToken.
func (c *GoogleClient) StreamEvents(ctx context.Context, href, syncToken string, onPage func([]GoogleEvent) error) (string, error) {
	pageToken := ""
	seenTokens := make(map[string]bool)
	for range maxGoogleEventPages {
		page, err := c.EventsPage(ctx, href, syncToken, pageToken)
		if err != nil {
			return "", err
		}
		if page.NextPageToken == "" && page.NextSyncToken == "" {
			return "", errors.New("Google Calendar did not return a sync token.")
		}
		if page.NextPageToken != "" {
			if seenTokens[page.NextPageToken] {
				return "", errors.New("Google Calendar returned a repeating page token.")
			}
			seenTokens[page.NextPageToken] = true
		}
		if onPage != nil {
			if err := onPage(page.Events); err != nil {
				return "", err
			}
		}
		if page.NextPageToken == "" {
			return page.NextSyncToken, nil
		}
		pageToken = page.NextPageToken
	}
	return "", errors.New("Google Calendar returned too many pages of events.")
}

// Events lists a calendar into memory using StreamEvents. Production sync uses
// StreamEvents directly so large calendars are processed page by page.
func (c *GoogleClient) Events(ctx context.Context, href, syncToken string) (GoogleChanges, error) {
	var result GoogleChanges
	token, err := c.StreamEvents(ctx, href, syncToken, func(events []GoogleEvent) error {
		result.Events = append(result.Events, events...)
		return nil
	})
	if err != nil {
		return result, err
	}
	result.Token = token
	return result, nil
}
