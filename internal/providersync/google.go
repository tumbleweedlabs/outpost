package providersync

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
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
	GoogleCalendarScope    = "https://www.googleapis.com/auth/calendar.readonly"
)

const (
	maxGoogleBody  = 16 << 20
	googlePageSize = "2500"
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
	Optional       bool   `json:"optional,omitempty"`
	Resource       bool   `json:"resource,omitempty"`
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
// modified or cancelled instance, all sharing the master's iCalUID.
type GoogleEvent struct {
	ID                string            `json:"id"`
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
}

func (e GoogleEvent) Cancelled() bool { return e.Status == "cancelled" }

// Instance reports whether the event is one occurrence of a recurring series.
func (e GoogleEvent) Instance() bool { return e.RecurringEventID != "" && e.OriginalStartTime != nil }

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
	http  *http.Client
	scope Scope
	auth  Authorizer
	base  *url.URL
}

func NewGoogleClient(policy outbound.Policy, base *url.URL, auth Authorizer) *GoogleClient {
	client := policy.Client()
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	root := *base
	if !strings.HasSuffix(root.Path, "/") {
		root.Path += "/"
		root.RawPath = ""
	}
	return &GoogleClient{http: client, scope: Scope{Origin: outbound.Origin(base)}, auth: auth, base: &root}
}

// GoogleScope is where a Google connection's token may be sent.
func GoogleScope(base *url.URL) Scope { return Scope{Origin: outbound.Origin(base)} }

// CalendarHref is the API address of one calendar. Outpost stores it as the
// collection href so selections are checked against the credential scope.
func (c *GoogleClient) CalendarHref(calendarID string) string {
	return c.base.String() + "calendars/" + url.PathEscape(calendarID)
}

func (c *GoogleClient) get(ctx context.Context, target string, query url.Values, out any) error {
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
		return errors.New("Could not reach Google Calendar within the request limits.")
	}
	defer func() { _ = resp.Body.Close() }()
	switch {
	case resp.StatusCode == http.StatusUnauthorized:
		return ErrUnauthorized
	case resp.StatusCode == http.StatusGone:
		return ErrInvalidSyncToken
	case resp.StatusCode == http.StatusForbidden:
		return errors.New("Google Calendar refused access. The account may have removed Outpost's permission or reached a usage limit.")
	case resp.StatusCode == http.StatusNotFound:
		return errors.New("Google Calendar no longer lists this Calendar.")
	case resp.StatusCode/100 == 3:
		return errors.New("Google Calendar answered with an unexpected redirect.")
	case resp.StatusCode/100 != 2:
		return errors.New("Google Calendar answered with HTTP " + strconv.Itoa(resp.StatusCode) + ".")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxGoogleBody+1))
	if err != nil {
		return errors.New("Could not read the Google Calendar response.")
	}
	if len(body) > maxGoogleBody {
		return errors.New("The Google Calendar response is too large.")
	}
	if err := json.Unmarshal(body, out); err != nil {
		return errors.New("Google Calendar sent an unreadable response.")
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
		if err := c.get(ctx, c.base.String()+"users/me/calendarList", query, &page); err != nil {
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

// Events lists a calendar. An empty token lists every live event; otherwise
// only changes since the token, ErrInvalidSyncToken once Google expired it,
// and ErrTooManyChanges when there are too many to read.
func (c *GoogleClient) Events(ctx context.Context, href, syncToken string) (GoogleChanges, error) {
	var result GoogleChanges
	page := ""
	for range maxSyncRounds {
		query := url.Values{"maxResults": {googlePageSize}, "singleEvents": {"false"}}
		if syncToken != "" {
			query.Set("syncToken", syncToken)
		} else {
			query.Set("showDeleted", "false")
		}
		if page != "" {
			query.Set("pageToken", page)
		}
		var body struct {
			Items         []GoogleEvent `json:"items"`
			NextPageToken string        `json:"nextPageToken"`
			NextSyncToken string        `json:"nextSyncToken"`
		}
		if err := c.get(ctx, href+"/events", query, &body); err != nil {
			return result, err
		}
		for _, item := range body.Items {
			if item.ID != "" {
				result.Events = append(result.Events, item)
			}
		}
		if len(result.Events) > MaxCollectionMembers {
			if syncToken != "" {
				return result, ErrTooManyChanges
			}
			return result, errors.New("This Google Calendar has more events than Outpost follows (" + strconv.Itoa(MaxCollectionMembers) + ").")
		}
		if page = body.NextPageToken; page == "" {
			if body.NextSyncToken == "" {
				return result, errors.New("Google Calendar did not return a sync token.")
			}
			result.Token = body.NextSyncToken
			return result, nil
		}
	}
	return result, errors.New("Google Calendar returned too many pages of events.")
}
