package providersync

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
)

// People API writes. Google versions a contact by its etag, which an update
// carries in its body; Google refuses an update made against an older etag.
// Deleting a contact takes no version, so a delete reads the contact first.
// Google asks that one account's changes be sent one at a time, as the push
// queue does.

// googleResourceName is the shape of a contact's resource name.
var googleResourceName = regexp.MustCompile(`^people/[A-Za-z0-9_-]{1,128}$`)

// ErrGoogleContactGone means Google no longer has the contact.
var ErrGoogleContactGone = errors.New("Google Contacts no longer has this contact.")

func (c *GoogleClient) personHref(resourceName string) (string, error) {
	if !googleResourceName.MatchString(resourceName) {
		return "", errors.New("This is not a Google contact address.")
	}
	return c.people.String() + resourceName, nil
}

// GoogleResourceName is the resource name in a contact href under people,
// the People API address.
func GoogleResourceName(people, href string) (string, bool) {
	name, ok := strings.CutPrefix(href, people)
	return name, ok && googleResourceName.MatchString(name)
}

func personQuery() url.Values { return url.Values{"personFields": {googlePersonFields}} }

// Person reads one contact. It returns nil when Google no longer has it.
func (c *GoogleClient) Person(ctx context.Context, resourceName string) (*GoogleContact, error) {
	href, err := c.personHref(resourceName)
	if err != nil {
		return nil, err
	}
	var person GoogleContact
	err = c.get(ctx, googleContactsService, href, personQuery(), &person)
	if errors.Is(err, ErrGoogleContactGone) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if person.ResourceName != resourceName || person.Deleted() {
		return nil, nil
	}
	return &person, nil
}

// CreateContact creates a contact and returns Google's copy.
func (c *GoogleClient) CreateContact(ctx context.Context, body map[string]any) (GoogleContact, error) {
	var person GoogleContact
	err := c.send(ctx, googleContactsService, http.MethodPost, c.people.String()+"people:createContact", personQuery(), "", body, &person)
	if err == nil && !googleResourceName.MatchString(person.ResourceName) {
		err = errors.New("Google Contacts did not report the new contact.")
	}
	return person, err
}

// UpdateContact replaces the fields in update.Mask if the contact still has
// the etag in update.Body, and returns Google's copy.
func (c *GoogleClient) UpdateContact(ctx context.Context, resourceName string, update GoogleContactUpdate) (GoogleContact, error) {
	href, err := c.personHref(resourceName)
	if err != nil {
		return GoogleContact{}, err
	}
	query := personQuery()
	query.Set("updatePersonFields", strings.Join(update.Mask, ","))
	var person GoogleContact
	err = c.send(ctx, googleContactsService, http.MethodPatch, href+":updateContact", query, "", update.Body, &person)
	if err == nil && !googleResourceName.MatchString(person.ResourceName) {
		// Google may rename a contact an update links to a profile, so the
		// answer can carry a new name.
		err = errors.New("Google Contacts did not report the changed contact.")
	}
	return person, err
}

// FindContact finds the contact carrying a Contact's UID, or returns nil. It
// lists every contact without a sync token: Google can take minutes to show
// a write in a sync listing, but not in a plain one. Both sides are compared
// with contacts.NormalizeUID so legacy "urn:uuid:..." clientData values keep
// matching bare or differently cased UUIDs without creating duplicates.
func (c *GoogleClient) FindContact(ctx context.Context, uid string) (*GoogleContact, error) {
	want := contacts.NormalizeUID(strings.TrimSpace(uid))
	if want == "" {
		return nil, nil
	}
	page := ""
	for range maxSyncRounds {
		query := url.Values{"personFields": {"clientData,metadata"}, "pageSize": {"1000"}}
		if page != "" {
			query.Set("pageToken", page)
		}
		var body struct {
			Connections   []GoogleContact `json:"connections"`
			NextPageToken string          `json:"nextPageToken"`
		}
		if err := c.get(ctx, googleContactsService, c.ContactsHref(), query, &body); err != nil {
			return nil, err
		}
		for _, person := range body.Connections {
			if !person.Deleted() && googleResourceName.MatchString(person.ResourceName) && contacts.NormalizeUID(person.UID()) == want {
				// Read it whole: the listing asked for few fields.
				return c.Person(ctx, person.ResourceName)
			}
		}
		if page = body.NextPageToken; page == "" {
			return nil, nil
		}
	}
	return nil, errors.New("Google Contacts returned too many pages of contacts.")
}

// DeleteContact deletes a contact. Deleting one Google no longer has counts
// as done.
func (c *GoogleClient) DeleteContact(ctx context.Context, resourceName string) error {
	href, err := c.personHref(resourceName)
	if err != nil {
		return err
	}
	return c.send(ctx, googleContactsService, http.MethodDelete, href+":deleteContact", nil, "", nil, nil)
}

// googlePeopleWriteStatus maps a refused People API write to the sync errors.
func googlePeopleWriteStatus(status int, deleting bool, rejection googleRejection) error {
	limited := rejection.Error.Status == "RESOURCE_EXHAUSTED" ||
		rejection.has("rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "RATE_LIMIT_EXCEEDED")
	switch {
	case status == http.StatusUnauthorized:
		return ErrUnauthorized
	case status == http.StatusBadRequest && (rejection.Error.Status == "FAILED_PRECONDITION" || rejection.has("failedPrecondition")):
		// The contact changed since Outpost read it.
		return ErrPrecondition
	case (status == http.StatusNotFound || status == http.StatusGone) && deleting:
		return nil
	case status == http.StatusNotFound || status == http.StatusGone:
		return ErrPrecondition
	case status == http.StatusForbidden && rejection.has("ACCESS_TOKEN_SCOPE_INSUFFICIENT", "insufficientPermissions"):
		return RejectedError{Status: status, Message: "Google only lets Outpost read this account's contacts. Choose Reauthorize in Settings, Sync & DAV, and allow Outpost to change your contacts."}
	case status == http.StatusConflict && rejection.Error.Status == "ALREADY_EXISTS":
		return RejectedError{Status: status, Message: "Google Contacts already has a group with this name."}
	case status == http.StatusRequestTimeout || status == http.StatusConflict || status == http.StatusTooManyRequests ||
		status >= 500 || (status == http.StatusForbidden && limited):
		// 409 is Google's answer to two changes of one account at once.
		return TemporaryError{Status: status}
	}
	message := strings.TrimSpace(rejection.Error.Message)
	if message != "" {
		message = "Google Contacts refused the change: " + strings.TrimSuffix(message, ".") + "."
	}
	return RejectedError{Status: status, Message: message}
}
