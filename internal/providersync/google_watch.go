package providersync

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// GoogleWatchRequest asks Google to send change notifications for one
// calendar's events to address. Google echoes token in every notification,
// which is how Outpost tells its own channels from forged requests.
type GoogleWatchRequest struct {
	ID      string
	Address string
	Token   string
	TTL     time.Duration
}

// GoogleChannel is a notification channel Google opened.
type GoogleChannel struct {
	ID         string
	ResourceID string
	Expires    time.Time
}

const maxGoogleWatchBody = 64 << 10

// Watch opens a notification channel for the events of the calendar at href.
// A refusal never reports ErrUnauthorized: Google answers 401 when it will not
// call the address, which is not a problem with the account's sign-in.
func (c *GoogleClient) Watch(ctx context.Context, href string, request GoogleWatchRequest) (GoogleChannel, error) {
	target, err := url.Parse(strings.TrimSuffix(href, "/") + "/events/watch")
	if err != nil {
		return GoogleChannel{}, ErrOutOfScope
	}
	body := map[string]any{"id": request.ID, "type": "web_hook", "address": request.Address, "token": request.Token}
	if request.TTL > 0 {
		body["params"] = map[string]string{"ttl": strconv.FormatInt(int64(request.TTL/time.Second), 10)}
	}
	var out struct {
		ID         string `json:"id"`
		ResourceID string `json:"resourceId"`
		Expiration string `json:"expiration"`
	}
	status, message, err := c.post(ctx, target, body, &out)
	if err != nil {
		return GoogleChannel{}, err
	}
	if status/100 != 2 {
		detail := "Google Calendar did not accept the webhook address (HTTP " + strconv.Itoa(status) + ")."
		if message != "" {
			detail = "Google Calendar did not accept the webhook address: " + message
		}
		return GoogleChannel{}, errors.New(detail)
	}
	if out.ID != request.ID || out.ResourceID == "" {
		return GoogleChannel{}, errors.New("Google Calendar sent an unreadable webhook channel.")
	}
	channel := GoogleChannel{ID: out.ID, ResourceID: out.ResourceID}
	if ms, err := strconv.ParseInt(out.Expiration, 10, 64); err == nil && ms > 0 {
		channel.Expires = time.UnixMilli(ms).UTC()
	}
	return channel, nil
}

// Stop closes a notification channel. A channel Google no longer knows is
// already stopped.
func (c *GoogleClient) Stop(ctx context.Context, channelID, resourceID string) error {
	target, err := url.Parse(c.base.String() + "channels/stop")
	if err != nil {
		return ErrOutOfScope
	}
	status, _, err := c.post(ctx, target, map[string]string{"id": channelID, "resourceId": resourceID}, nil)
	switch {
	case err != nil:
		return err
	case status/100 == 2 || status == http.StatusNotFound:
		return nil
	case status == http.StatusUnauthorized:
		return ErrUnauthorized
	default:
		return errors.New("Google Calendar did not stop the webhook channel (HTTP " + strconv.Itoa(status) + ").")
	}
}

// post sends a JSON request inside the client's scope. It returns the status
// and Google's error message for answers that are not successful.
func (c *GoogleClient) post(ctx context.Context, target *url.URL, body, out any) (int, string, error) {
	if !c.scope.Allows(target) {
		return 0, "", ErrOutOfScope
	}
	data, err := json.Marshal(body)
	if err != nil {
		return 0, "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target.String(), bytes.NewReader(data))
	if err != nil {
		return 0, "", outbound.ErrURL
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	c.auth.Authorize(req)
	resp, err := c.http.Do(req)
	if err != nil {
		if errors.Is(err, outbound.ErrDestination) || errors.Is(err, outbound.ErrURL) {
			return 0, "", outbound.ErrDestination
		}
		return 0, "", errors.New("Could not reach Google Calendar within the request limits.")
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxGoogleWatchBody+1))
	if err != nil || len(raw) > maxGoogleWatchBody {
		return 0, "", errors.New("Could not read the Google Calendar response.")
	}
	if resp.StatusCode/100 != 2 {
		return resp.StatusCode, googleErrorMessage(raw), nil
	}
	if out != nil && json.Unmarshal(raw, out) != nil {
		return 0, "", errors.New("Google Calendar sent an unreadable response.")
	}
	return resp.StatusCode, "", nil
}

// googleErrorMessage reads Google's error message, cut to a short single
// line because it is shown to the User.
func googleErrorMessage(raw []byte) string {
	var body struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &body) != nil {
		return ""
	}
	message := strings.Join(strings.Fields(body.Error.Message), " ")
	if runes := []rune(message); len(runes) > 200 {
		message = string(runes[:200]) + "…"
	}
	return message
}
