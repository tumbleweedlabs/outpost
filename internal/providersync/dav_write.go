package providersync

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// RejectedError means the provider refused a change, for example because the
// account may not write to the Calendar or Address Book. Retrying the same
// change cannot help.
type RejectedError struct {
	Status  int
	Message string // the provider's own explanation, when it gave one
}

func (e RejectedError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	if e.Status == http.StatusForbidden {
		return "The provider does not allow this account to make this change."
	}
	return fmt.Sprintf("The provider refused the change (HTTP %d).", e.Status)
}

// TemporaryError means the provider could not take the change now. A later
// attempt may succeed.
type TemporaryError struct{ Status int }

func (e TemporaryError) Error() string {
	if e.Status == 0 {
		return "Could not reach the provider to send the change. Outpost will try again."
	}
	return fmt.Sprintf("The provider could not take the change right now (HTTP %d). Outpost will try again.", e.Status)
}

// DAVWriteOptions configures optional RFC 6638 scheduling headers on a CalDAV
// write. Its zero value sends default headers.
type DAVWriteOptions struct {
	// SuppressScheduleReply sends RFC 6638 "Schedule-Reply: F" so CalDAV
	// scheduling servers know not to send an automatic reply to the organizer.
	SuppressScheduleReply bool
}

// Put stores one calendar object or vCard. An empty ifMatch creates the object only if
// nothing exists at href yet. It returns the new entity tag, which is empty
// when the provider did not report one.
func (c *DAVClient) Put(ctx context.Context, href, data, ifMatch string) (string, error) {
	return c.PutWithOptions(ctx, href, data, ifMatch, DAVWriteOptions{})
}

// PutWithOptions stores one calendar object or vCard with optional CalDAV
// scheduling headers.
func (c *DAVClient) PutWithOptions(ctx context.Context, href, data, ifMatch string, opts DAVWriteOptions) (string, error) {
	target, err := url.Parse(href)
	if err != nil {
		return "", outbound.ErrURL
	}
	header := http.Header{}
	isCard := strings.HasPrefix(strings.TrimLeft(data, "\uFEFF \t\r\n"), "BEGIN:VCARD")
	if isCard {
		header.Set("Content-Type", "text/vcard; charset=utf-8")
	} else {
		header.Set("Content-Type", "text/calendar; charset=utf-8")
		if opts.SuppressScheduleReply {
			header.Set("Schedule-Reply", "F")
		}
	}
	if ifMatch == "" {
		header.Set("If-None-Match", "*")
	} else {
		header.Set("If-Match", ifMatch)
	}
	resp, _, err := c.send(ctx, http.MethodPut, target, header, data)
	if err != nil {
		return "", err
	}
	defer drain(resp)
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return resp.Header.Get("ETag"), nil
	default:
		return "", writeStatus(resp.StatusCode, false)
	}
}

// Delete removes one calendar object or vCard if it still has the entity tag ifMatch.
// An object that is already gone counts as removed.
func (c *DAVClient) Delete(ctx context.Context, href, ifMatch string) error {
	return c.DeleteWithOptions(ctx, href, ifMatch, DAVWriteOptions{})
}

// DeleteWithOptions removes one calendar object or vCard with optional CalDAV
// scheduling headers.
func (c *DAVClient) DeleteWithOptions(ctx context.Context, href, ifMatch string, opts DAVWriteOptions) error {
	target, err := url.Parse(href)
	if err != nil {
		return outbound.ErrURL
	}
	header := http.Header{}
	if ifMatch != "" {
		header.Set("If-Match", ifMatch)
	}
	if opts.SuppressScheduleReply {
		header.Set("Schedule-Reply", "F")
	}
	resp, _, err := c.send(ctx, http.MethodDelete, target, header, "")
	if err != nil {
		return err
	}
	defer drain(resp)
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	return writeStatus(resp.StatusCode, true)
}

func writeStatus(status int, deleting bool) error {
	switch {
	case status == http.StatusPreconditionFailed:
		return ErrPrecondition
	case status == http.StatusNotFound && deleting:
		return nil
	case status == http.StatusNotFound:
		// The object was removed, so If-Match no longer matches anything.
		return ErrPrecondition
	case status == http.StatusRequestTimeout || status == http.StatusLocked || status == http.StatusTooManyRequests || status >= 500:
		return TemporaryError{Status: status}
	default:
		return RejectedError{Status: status}
	}
}

func drain(resp *http.Response) {
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	_ = resp.Body.Close()
}

// Temporary reports whether a write error may succeed on a later attempt.
func Temporary(err error) bool {
	var rejected RejectedError
	return !errors.As(err, &rejected) && !errors.Is(err, ErrPrecondition) && !errors.Is(err, ErrUnauthorized) &&
		!errors.Is(err, ErrOutOfScope)
}
