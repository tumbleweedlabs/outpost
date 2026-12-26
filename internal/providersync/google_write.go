package providersync

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// Writes ask Google to send its usual invitations, updates and
// cancellations to the attendees, as Google Calendar itself does.
const (
	googleSendUpdatesAll  = "all"
	googleSendUpdatesNone = "none"
)

// GoogleOccurrenceWriteOptions configures per-occurrence delivery flags for a
// Google Calendar recurring series write where each occurrence is patched via
// its own HTTP PATCH request.
type GoogleOccurrenceWriteOptions struct {
	// SuppressUpdates overrides GoogleWriteOptions.SuppressUpdates for this
	// occurrence when non-nil (true sends sendUpdates=none, false sends
	// sendUpdates=all).
	SuppressUpdates *bool
	// AttendeeComment sets the synced account's attendees[].comment field for
	// this occurrence.
	AttendeeComment string
}

// GoogleWriteOptions configures optional delivery flags for a Google Calendar
// write. Its zero value preserves Google's default update notifications
// (sendUpdates=all) and omits any attendee comment.
type GoogleWriteOptions struct {
	// SuppressUpdates sends sendUpdates=none instead of sendUpdates=all for
	// steps without a per-occurrence SuppressUpdates override.
	SuppressUpdates bool
	// AttendeeComment sets the synced account's attendees[].comment field when
	// answering an invitation.
	AttendeeComment string
	// RecurrenceID optionally scopes AttendeeComment to a single recurring
	// occurrence (normalized UTC RFC3339 or YYYY-MM-DD) so sibling overrides
	// and the series master never receive a single-occurrence decline note.
	RecurrenceID string
	// OccurrenceOptions optionally provides per-occurrence SuppressUpdates and
	// AttendeeComment keyed by normalized RECURRENCE-ID (UTC RFC3339 or
	// YYYY-MM-DD), allowing multiple co-queued occurrence declines or edits on
	// the same series to keep independent sendUpdates and comment values.
	OccurrenceOptions map[string]GoogleOccurrenceWriteOptions
}

// googleRejection is the body of a Google API error.
type googleRejection struct {
	Error struct {
		Message string `json:"message"`
		Status  string `json:"status"`
		Errors  []struct {
			Reason string `json:"reason"`
		} `json:"errors"`
		Details []struct {
			Reason string `json:"reason"`
		} `json:"details"`
	} `json:"error"`
}

// has reports whether the error names one of reasons, in the legacy errors
// list or the newer details.
func (r googleRejection) has(reasons ...string) bool {
	for _, e := range r.Error.Errors {
		if slices.Contains(reasons, e.Reason) {
			return true
		}
	}
	for _, d := range r.Error.Details {
		if slices.Contains(reasons, d.Reason) {
			return true
		}
	}
	return false
}

// write sends one Calendar API change. A JSON body is sent when body is not
// nil; out receives the decoded answer when it is not nil. Deleting something
// Google no longer has counts as done.
func (c *GoogleClient) write(ctx context.Context, method, target string, query url.Values, ifMatch string, body, out any) error {
	return c.send(ctx, googleCalendarService, method, target, query, ifMatch, body, out)
}

// send makes one change on service, which picks how a refusal reads.
func (c *GoogleClient) send(ctx context.Context, service, method, target string, query url.Values, ifMatch string, body, out any) error {
	u, err := url.Parse(target)
	if err != nil || !c.scope.Allows(u) {
		return ErrOutOfScope
	}
	if len(query) > 0 {
		u.RawQuery = query.Encode()
	}
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), reader)
	if err != nil {
		return outbound.ErrURL
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if ifMatch != "" {
		req.Header.Set("If-Match", ifMatch)
	}
	c.auth.Authorize(req)
	resp, err := c.http.Do(req)
	if err != nil {
		if errors.Is(err, outbound.ErrDestination) || errors.Is(err, outbound.ErrURL) {
			return outbound.ErrDestination
		}
		// The change may or may not have landed. The retry reads Google's
		// copy before writing again.
		return TemporaryError{}
	}
	defer func() { _ = resp.Body.Close() }()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxGoogleBody+1))
	if err != nil || len(data) > maxGoogleBody {
		return TemporaryError{Status: resp.StatusCode}
	}
	if resp.StatusCode/100 == 2 {
		if out == nil || len(bytes.TrimSpace(data)) == 0 {
			return nil
		}
		if err := json.Unmarshal(data, out); err != nil {
			return errors.New(service + " sent an unreadable response.")
		}
		return nil
	}
	var rejection googleRejection
	_ = json.Unmarshal(data, &rejection)
	if service == googleContactsService {
		return googlePeopleWriteStatus(resp.StatusCode, method == http.MethodDelete, rejection)
	}
	return googleWriteStatus(resp.StatusCode, method == http.MethodDelete, rejection)
}

// googleWriteStatus maps a refused Calendar API write to the sync errors.
func googleWriteStatus(status int, deleting bool, rejection googleRejection) error {
	limited := false
	for _, e := range rejection.Error.Errors {
		switch e.Reason {
		case "rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "backendError":
			limited = true
		}
	}
	switch {
	case status == http.StatusUnauthorized:
		return ErrUnauthorized
	case status == http.StatusPreconditionFailed, status == http.StatusConflict:
		// Changed since Outpost read it, or created already.
		return ErrPrecondition
	case (status == http.StatusNotFound || status == http.StatusGone) && deleting:
		return nil
	case status == http.StatusNotFound || status == http.StatusGone:
		return ErrPrecondition
	case status == http.StatusRequestTimeout || status == http.StatusTooManyRequests || status >= 500 || (status == http.StatusForbidden && limited):
		return TemporaryError{Status: status}
	}
	message := strings.TrimSpace(rejection.Error.Message)
	if message != "" {
		message = "Google Calendar refused the change: " + strings.TrimSuffix(message, ".") + "."
	}
	return RejectedError{Status: status, Message: message}
}

func eventQuery(suppressUpdates bool) url.Values {
	if suppressUpdates {
		return url.Values{"sendUpdates": {googleSendUpdatesNone}}
	}
	return url.Values{"sendUpdates": {googleSendUpdatesAll}}
}

func (c *GoogleClient) eventHref(calendarHref, eventID string) string {
	return calendarHref + "/events/" + url.PathEscape(eventID)
}

// InsertEvent creates an event and returns Google's copy.
func (c *GoogleClient) InsertEvent(ctx context.Context, calendarHref string, body map[string]any) (GoogleEvent, error) {
	return c.insertEvent(ctx, calendarHref, body, false)
}

func (c *GoogleClient) insertEvent(ctx context.Context, calendarHref string, body map[string]any, suppressUpdates bool) (GoogleEvent, error) {
	var event GoogleEvent
	err := c.write(ctx, http.MethodPost, calendarHref+"/events", eventQuery(suppressUpdates), "", body, &event)
	return event, err
}

// PatchEvent changes the fields in body if the event still has etag, and
// returns Google's copy. Fields body leaves out keep their value on Google.
func (c *GoogleClient) PatchEvent(ctx context.Context, calendarHref, eventID, etag string, body map[string]any) (GoogleEvent, error) {
	return c.patchEvent(ctx, calendarHref, eventID, etag, body, false)
}

func (c *GoogleClient) patchEvent(ctx context.Context, calendarHref, eventID, etag string, body map[string]any, suppressUpdates bool) (GoogleEvent, error) {
	var event GoogleEvent
	err := c.write(ctx, http.MethodPatch, c.eventHref(calendarHref, eventID), eventQuery(suppressUpdates), etag, body, &event)
	return event, err
}

// DeleteEvent deletes an event, or cancels one instance of a series, if it
// still has etag.
func (c *GoogleClient) DeleteEvent(ctx context.Context, calendarHref, eventID, etag string) error {
	return c.deleteEvent(ctx, calendarHref, eventID, etag, false)
}

func (c *GoogleClient) deleteEvent(ctx context.Context, calendarHref, eventID, etag string, suppressUpdates bool) error {
	return c.write(ctx, http.MethodDelete, c.eventHref(calendarHref, eventID), eventQuery(suppressUpdates), etag, nil, nil)
}

// Event reads one event, including a cancelled one. It returns nil when
// Google no longer has it.
func (c *GoogleClient) Event(ctx context.Context, calendarHref, eventID string) (*GoogleEvent, error) {
	var event GoogleEvent
	err := c.get(ctx, googleCalendarService, c.eventHref(calendarHref, eventID), nil, &event)
	if errors.Is(err, ErrGoogleNotFound) || errors.Is(err, ErrInvalidSyncToken) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &event, nil
}

// EventsByUID reads the pieces of one iCalendar object: the event with that
// iCalUID and, for a series, its modified and cancelled instances.
func (c *GoogleClient) EventsByUID(ctx context.Context, calendarHref, uid string) ([]GoogleEvent, error) {
	var events []GoogleEvent
	page := ""
	for range maxSyncRounds {
		query := url.Values{"iCalUID": {uid}, "showDeleted": {"true"}, "singleEvents": {"false"}, "maxResults": {googlePageSize}}
		if page != "" {
			query.Set("pageToken", page)
		}
		var body struct {
			Items         []GoogleEvent `json:"items"`
			NextPageToken string        `json:"nextPageToken"`
		}
		if err := c.get(ctx, googleCalendarService, calendarHref+"/events", query, &body); err != nil {
			return nil, err
		}
		for _, item := range body.Items {
			if item.ID == "" {
				continue
			}
			if item.ICalUID == "" {
				item.ICalUID = uid
			}
			events = append(events, item)
		}
		if page = body.NextPageToken; page == "" {
			return events, nil
		}
	}
	return nil, errors.New("Google Calendar returned too many pages of events.")
}

// Instance finds the occurrence of a series that originally started at
// start, including a cancelled one. It returns nil when the series has no
// such occurrence.
func (c *GoogleClient) Instance(ctx context.Context, calendarHref, seriesID string, start GoogleTime) (*GoogleEvent, error) {
	original := start.DateTime
	if start.Date != "" {
		original = start.Date
	}
	query := url.Values{"originalStart": {original}, "showDeleted": {"true"}, "maxResults": {"1"}}
	var body struct {
		Items []GoogleEvent `json:"items"`
	}
	if err := c.get(ctx, googleCalendarService, c.eventHref(calendarHref, seriesID)+"/instances", query, &body); err != nil {
		if errors.Is(err, ErrGoogleNotFound) {
			return nil, ErrPrecondition // The series is gone.
		}
		return nil, err
	}
	if len(body.Items) == 0 || body.Items[0].ID == "" {
		return nil, nil
	}
	return &body.Items[0], nil
}

// InsertCalendar creates a secondary calendar owned by the account.
func (c *GoogleClient) InsertCalendar(ctx context.Context, summary, timeZone string) (GoogleCalendar, error) {
	body := map[string]any{"summary": summary}
	if timeZone != "" {
		body["timeZone"] = timeZone
	}
	var created GoogleCalendar
	err := c.write(ctx, http.MethodPost, c.base.String()+"calendars", nil, "", body, &created)
	if err == nil && created.ID == "" {
		return created, errors.New("Google Calendar did not report the new calendar.")
	}
	created.AccessRole = "owner"
	return created, err
}
