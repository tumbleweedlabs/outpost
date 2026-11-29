// Package providersync contains common transport and scheduling primitives for
// outbound Calendar and Contacts providers.
package providersync

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const maxFeedBytes = 4 << 20

type Validators struct {
	URLHash      string
	ETag         string
	LastModified string
}

type Feed struct {
	Events     []calendar.Payload
	Validators Validators
	Unchanged  bool
}

func FetchFeed(ctx context.Context, policy outbound.Policy, source *url.URL, previous Validators) (Feed, error) {
	client := policy.Client()
	client.Transport = conditionalFeed{next: client.Transport, previous: previous}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, source.String(), nil)
	if err != nil {
		return Feed{}, outbound.ErrURL
	}
	req.Header.Set("Accept", "text/calendar, application/octet-stream;q=0.8, */*;q=0.1")
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, outbound.ErrDestination) || errors.Is(err, outbound.ErrURL) {
			return Feed{}, outbound.ErrDestination
		}
		return Feed{}, errors.New("Could not reach the iCalendar provider within the request limits.")
	}
	defer resp.Body.Close()
	finalHash := feedURLHash(resp.Request.URL)
	switch resp.StatusCode {
	case http.StatusNotModified:
		if finalHash != previous.URLHash || (previous.ETag == "" && previous.LastModified == "") {
			return Feed{}, calendar.ErrInvalidFeed
		}
		return Feed{Validators: previous, Unchanged: true}, nil
	case http.StatusOK:
	default:
		return Feed{}, fmt.Errorf("The iCalendar provider returned HTTP %d.", resp.StatusCode)
	}
	const tooLarge = "The iCalendar feed exceeds the 4 MiB download limit."
	if resp.ContentLength > maxFeedBytes {
		return Feed{}, errors.New(tooLarge)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxFeedBytes+1))
	if err != nil {
		return Feed{}, errors.New("Could not read the iCalendar feed within the request limits.")
	}
	if len(body) > maxFeedBytes {
		return Feed{}, errors.New(tooLarge)
	}
	events, err := calendar.ParseSubscription(string(body))
	if err != nil {
		return Feed{}, err
	}
	validators := Validators{URLHash: finalHash, ETag: resp.Header.Get("ETag"), LastModified: resp.Header.Get("Last-Modified")}
	return Feed{Validators: validators, Events: events}, nil
}

func feedURLHash(u *url.URL) string {
	// Hash the same normalized form that conditionalFeed compares against.
	if vetted, err := outbound.RequestURL(u); err == nil {
		u = vetted
	}
	hash := sha256.Sum256([]byte(u.String()))
	return hex.EncodeToString(hash[:])
}

type conditionalFeed struct {
	next     http.RoundTripper
	previous Validators
}

func (t conditionalFeed) RoundTrip(req *http.Request) (*http.Response, error) {
	u, err := outbound.RequestURL(req.URL)
	if err != nil {
		return nil, err
	}
	req = req.Clone(req.Context())
	if feedURLHash(u) == t.previous.URLHash {
		if t.previous.ETag != "" {
			req.Header.Set("If-None-Match", t.previous.ETag)
		}
		if t.previous.LastModified != "" {
			req.Header.Set("If-Modified-Since", t.previous.LastModified)
		}
	}
	return t.next.RoundTrip(req)
}
