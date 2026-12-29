package loadgate

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"sync"
	"time"
)

// maxKeptErrorLines caps how many failed requests a report repeats.
const maxKeptErrorLines = 20

// Client talks to one Instance as the seeded User. Its cookie jar outlives
// server restarts, so a session made on an earlier start is reused later and
// the measured process never runs a password hash before its idle reading.
type Client struct {
	base string
	http *http.Client

	mu         sync.Mutex
	errors     int
	errorLines []string
}

// NewClient returns a Client for the Instance at base (its public URL).
func NewClient(base string) (*Client, error) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		return nil, err
	}
	return &Client{base: strings.TrimRight(base, "/"), http: &http.Client{Jar: jar}}, nil
}

// Errors returns how many requests failed and the first few of them.
func (c *Client) Errors() (int, []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.errors, append([]string(nil), c.errorLines...)
}

func (c *Client) noteError(format string, args ...any) error {
	err := fmt.Errorf(format, args...)
	c.mu.Lock()
	c.errors++
	if len(c.errorLines) < maxKeptErrorLines {
		c.errorLines = append(c.errorLines, err.Error())
	}
	c.mu.Unlock()
	return err
}

func (c *Client) newRequest(ctx context.Context, method, path string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return nil, err
	}
	// Cookie-authenticated writes must come from the Instance's own origin.
	req.Header.Set("Origin", c.base)
	return req, nil
}

// Response captures the status code and headers from a completed HTTP request
// whose body has already been read and closed by Client.Send.
type Response struct {
	StatusCode int
	Header     http.Header
}

// Send performs one request and reads the whole body. A transport failure or
// an unexpected status is counted as a gate error.
func (c *Client) Send(req *http.Request, wantStatus ...int) (Response, []byte, error) {
	resp, err := c.http.Do(req)
	if err != nil {
		if req.Context().Err() != nil {
			return Response{}, nil, req.Context().Err()
		}
		return Response{}, nil, c.noteError("%s %s: %v", req.Method, req.URL.Path, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		if req.Context().Err() != nil {
			return Response{}, nil, req.Context().Err()
		}
		return Response{}, nil, c.noteError("%s %s: read body: %v", req.Method, req.URL.Path, err)
	}
	res := Response{StatusCode: resp.StatusCode, Header: resp.Header}
	if len(wantStatus) == 0 {
		wantStatus = []int{http.StatusOK}
	}
	for _, status := range wantStatus {
		if resp.StatusCode == status {
			return res, body, nil
		}
	}
	return res, body, c.noteError("%s %s: HTTP %d: %s", req.Method, req.URL.Path, resp.StatusCode, snippet(body))
}

// GetJSON fetches path and decodes a 200 response into out (may be nil).
func (c *Client) GetJSON(ctx context.Context, path string, out any) error {
	req, err := c.newRequest(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	_, body, err := c.Send(req)
	if err != nil || out == nil {
		return err
	}
	if err := json.Unmarshal(body, out); err != nil {
		return c.noteError("GET %s: decode: %v", path, err)
	}
	return nil
}

// PostJSON sends in as JSON and decodes the response into out (may be nil).
func (c *Client) PostJSON(ctx context.Context, path string, in, out any, wantStatus ...int) error {
	raw, err := json.Marshal(in)
	if err != nil {
		return err
	}
	req, err := c.newRequest(ctx, http.MethodPost, path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	_, body, err := c.Send(req, wantStatus...)
	if err != nil || out == nil || len(body) == 0 {
		return err
	}
	if err := json.Unmarshal(body, out); err != nil {
		return c.noteError("POST %s: decode: %v", path, err)
	}
	return nil
}

// Timed performs a GET, reads the whole body and returns how long it took.
func (c *Client) Timed(ctx context.Context, path string) (time.Duration, error) {
	return c.TimedRequest(ctx, http.MethodGet, path, nil)
}

// TimedRequest performs one HTTP request with an optional JSON body, reads the
// whole response body, and returns how long it took.
func (c *Client) TimedRequest(ctx context.Context, method, path string, body []byte) (time.Duration, error) {
	var r io.Reader
	if len(body) > 0 {
		r = bytes.NewReader(body)
	}
	req, err := c.newRequest(ctx, method, path, r)
	if err != nil {
		return 0, err
	}
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	start := time.Now()
	_, _, err = c.Send(req)
	return time.Since(start), err
}

// Login starts a session for the seeded User.
func (c *Client) Login(ctx context.Context, identifier, password string) error {
	return c.PostJSON(ctx, "/api/v1/auth/login", map[string]string{
		"identifier": identifier,
		"password":   password,
	}, nil)
}

// Ready reports whether GET /readyz answers 200.
func (c *Client) Ready(ctx context.Context) error {
	req, err := c.newRequest(ctx, http.MethodGet, "/readyz", nil)
	if err != nil {
		return err
	}
	_, _, err = c.Send(req)
	return err
}

// Subscribe opens an SSE stream at path and calls fn for every event until
// ctx ends. It returns once the stream has been accepted; the returned
// channel receives the stream's end (nil after ctx ends).
func (c *Client) Subscribe(ctx context.Context, path string, fn func(Event)) (<-chan error, error) {
	req, err := c.newRequest(ctx, http.MethodGet, path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "text/event-stream")
	//nolint:bodyclose // ownership transfers to the streaming goroutine below, which defers resp.Body.Close().
	resp, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, c.noteError("GET %s: %v", path, err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return nil, c.noteError("GET %s: HTTP %d: %s", path, resp.StatusCode, snippet(body))
	}
	done := make(chan error, 1)
	go func() {
		defer resp.Body.Close()
		err := ReadEvents(resp.Body, fn)
		switch {
		case ctx.Err() != nil:
			done <- nil
		case err != nil:
			done <- c.noteError("SSE %s ended: %v", path, err)
		default:
			done <- c.noteError("SSE %s closed by the server", path)
		}
	}()
	return done, nil
}

type jobsPage struct {
	Queues []struct {
		Failed int64 `json:"failed"`
	} `json:"queues"`
	Items      []Job   `json:"items"`
	NextCursor *string `json:"next_cursor"`
	HasMore    bool    `json:"has_more"`
}

// FailedJobs returns the Instance-wide count of failed jobs.
func (c *Client) FailedJobs(ctx context.Context) (int64, error) {
	var page jobsPage
	if err := c.GetJSON(ctx, "/api/v1/admin/jobs/queues", &page); err != nil {
		return 0, err
	}
	var failed int64
	for _, q := range page.Queues {
		failed += q.Failed
	}
	return failed, nil
}

// IdleState reads queued and running jobs from the Admin Jobs API and the
// local Drive watcher state. Queued jobs are read first: a job claimed
// between the two reads then still shows up as running in the second.
func (c *Client) IdleState(ctx context.Context) (IdleState, error) {
	var state IdleState
	for _, status := range []string{"queued", "running"} {
		cursor := ""
		for {
			q := url.Values{"status": {status}, "limit": {"200"}}
			if cursor != "" {
				q.Set("cursor", cursor)
			}
			var page jobsPage
			if err := c.GetJSON(ctx, "/api/v1/admin/jobs?"+q.Encode(), &page); err != nil {
				return IdleState{}, err
			}
			state.Jobs = append(state.Jobs, page.Items...)
			if !page.HasMore || page.NextCursor == nil {
				break
			}
			cursor = *page.NextCursor
		}
	}
	var watch struct {
		State string `json:"state"`
	}
	if err := c.GetJSON(ctx, "/api/v1/drive/watch", &watch); err != nil {
		return IdleState{}, err
	}
	state.DriveState = watch.State
	return state, nil
}

// WaitIdle blocks until the Instance is idle as IdleState.Busy defines it.
// It never sleeps: it re-reads the Jobs API each time a job or the Drive
// watcher reports a change over SSE, and gives up only when ctx ends.
func (c *Client) WaitIdle(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	changed := make(chan struct{}, 1)
	signal := func(names ...string) func(Event) {
		return func(ev Event) {
			for _, name := range names {
				if ev.Name == name {
					select {
					case changed <- struct{}{}:
					default:
					}
					return
				}
			}
		}
	}
	// Subscribe before the first read so no change slips between them.
	adminEnded, err := c.Subscribe(ctx, "/api/v1/admin/events", signal("job.updated"))
	if err != nil {
		return err
	}
	userEnded, err := c.Subscribe(ctx, "/api/v1/events?pillars=drive", signal("job.updated", "sync.status"))
	if err != nil {
		return err
	}
	var last []string
	stillBusy := func() error {
		return fmt.Errorf("Instance never went idle; still busy with: %s", strings.Join(last, "; "))
	}
	for {
		state, err := c.IdleState(ctx)
		if err != nil {
			if ctx.Err() != nil && last != nil {
				return stillBusy()
			}
			return err
		}
		last = state.Busy(time.Now())
		if len(last) == 0 {
			return nil
		}
		select {
		case <-changed:
		case err := <-adminEnded:
			return streamEnded(ctx, err, stillBusy)
		case err := <-userEnded:
			return streamEnded(ctx, err, stillBusy)
		case <-ctx.Done():
			return stillBusy()
		}
	}
}

// streamEnded explains why WaitIdle stopped when an event stream closed. A
// stream also closes when ctx ends, and then what was still busy is the news.
func streamEnded(ctx context.Context, err error, stillBusy func() error) error {
	if ctx.Err() != nil || err == nil {
		return stillBusy()
	}
	return fmt.Errorf("waiting for idle: %w", err)
}

func snippet(body []byte) string {
	s := strings.TrimSpace(string(body))
	if len(s) > 300 {
		s = s[:300] + "..."
	}
	return s
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
