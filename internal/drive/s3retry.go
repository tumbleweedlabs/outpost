package drive

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

// Providers answer 429 and 5xx now and then as part of normal service and
// expect the client to send the request again. A request that fails that way,
// or gets no answer at all, is rebuilt, signed again and resent.
const (
	s3MaxAttempts = 4
	// s3RetryBase is the longest first wait. Each later wait may be twice as
	// long as the one before; the actual wait is a random amount up to that.
	s3RetryBase = 250 * time.Millisecond
	// s3RetryAfterMax caps a provider's Retry-After, so a provider that keeps
	// failing still produces "storage unavailable" within a bounded time.
	s3RetryAfterMax = 5 * time.Second
	// s3ErrorBodyWait bounds reading a failed answer's body, so a provider
	// that sends a 503's headers and then stalls can't hold up the retry.
	s3ErrorBodyWait = 5 * time.Second
)

// errS3WriteLanded ends a write's retries: the check before a resend found
// that an earlier try was stored.
var errS3WriteLanded = errors.New("an earlier try of this S3 write was stored")

// s3TriesError is the failure of a request that was sent more than once.
type s3TriesError struct {
	attempts int
	err      error
}

func (e *s3TriesError) Error() string {
	return fmt.Sprintf("%v (after %d tries)", e.err, e.attempts)
}

func (e *s3TriesError) Unwrap() error { return e.err }

// s3Attempts reports how many times the request behind err was sent.
func s3Attempts(err error) int {
	var tries *s3TriesError
	if errors.As(err, &tries) {
		return tries.attempts
	}
	return 1
}

func retryableS3Status(status int) bool {
	switch status {
	case http.StatusTooManyRequests, http.StatusInternalServerError, http.StatusBadGateway,
		http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	}
	return false
}

// send sends the request build returns, and sends a fresh one again after a
// network failure or a retryable status, up to attempts times. build must
// return a newly signed request with an unread body each time.
//
// The returned response is the provider's final answer, which the caller
// reads and closes. A retryable status on the last try comes back as an error
// instead. uncertain reports that an earlier try failed in a way that may have
// left it applied: a write's later answer can describe the state that try
// created rather than the state before it.
func (c *s3Client) send(ctx context.Context, op string, attempts int, build func() (*http.Request, error)) (resp *http.Response, uncertain bool, err error) {
	return c.sendChecked(ctx, op, attempts, build, nil)
}

// sendChecked is send with a check that runs before every resend. A write
// uses it to read the key again: the key may have changed while the request
// waited, and the earlier try may have been stored after all. The check
// returns nil to resend, errS3WriteLanded when the earlier try was stored, or
// the error that ends the write.
func (c *s3Client) sendChecked(ctx context.Context, op string, attempts int, build func() (*http.Request, error), recheck func() error) (resp *http.Response, uncertain bool, err error) {
	for attempt := 1; ; attempt++ {
		if attempt > 1 && recheck != nil {
			if err := recheck(); err != nil {
				if errors.Is(err, errS3WriteLanded) {
					return nil, uncertain, err
				}
				return nil, uncertain, &s3TriesError{attempts: attempt - 1, err: err}
			}
		}
		req, err := build()
		if err != nil {
			return nil, uncertain, err
		}
		resp, err := c.httpClient.Do(req)
		status := 0
		var failure error
		var retryAfter time.Duration
		switch {
		case err != nil:
			failure = errors.Join(ErrUnavailable, err)
			if ctx.Err() != nil {
				return nil, uncertain, triedErr(attempt, failure)
			}
		case retryableS3Status(resp.StatusCode):
			status = resp.StatusCode
			retryAfter = parseRetryAfter(resp.Header.Get("Retry-After"), c.clock.Now())
			stop := time.AfterFunc(s3ErrorBodyWait, func() { resp.Body.Close() })
			failure = parseS3Error(resp)
			stop.Stop()
			resp.Body.Close()
		default:
			return resp, uncertain, nil
		}
		if attempt >= attempts {
			return nil, uncertain, triedErr(attempt, failure)
		}
		uncertain = true
		wait := retryAfter
		if wait <= 0 {
			limit := s3RetryBase << (attempt - 1)
			wait = time.Duration(c.jitter(int64(limit) + 1))
		}
		wait = min(wait, s3RetryAfterMax)
		if c.logger != nil {
			c.logger.InfoContext(ctx, "S3 request failed; trying again",
				"op", op, "attempt", attempt, "status", status, "endpoint", c.cfg.Endpoint, "wait", wait, "error", failure)
		}
		timer := c.retryTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, uncertain, triedErr(attempt, errors.Join(failure, ctx.Err()))
		case <-timer.C():
		}
	}
}

func triedErr(attempts int, err error) error {
	if attempts > 1 {
		return &s3TriesError{attempts: attempts, err: err}
	}
	return err
}

func (c *s3Client) retryTimer(wait time.Duration) clock.Timer {
	if c.retryClock != nil {
		return c.retryClock.NewTimer(wait)
	}
	return clock.RealClock{}.NewTimer(wait)
}

func (c *s3Client) jitter(n int64) int64 {
	if c.randInt64N != nil {
		return c.randInt64N(n)
	}
	return rand.Int64N(n)
}

// parseRetryAfter reads a Retry-After header given in seconds or as an HTTP
// date. It returns 0 when the header is missing or unreadable.
func parseRetryAfter(raw string, now time.Time) time.Duration {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0
	}
	if seconds, err := strconv.ParseInt(raw, 10, 64); err == nil {
		if seconds <= 0 {
			return 0
		}
		return time.Duration(min(seconds, int64(s3RetryAfterMax/time.Second)+1)) * time.Second
	}
	if at, err := http.ParseTime(raw); err == nil && at.After(now) {
		return at.Sub(now)
	}
	return 0
}
