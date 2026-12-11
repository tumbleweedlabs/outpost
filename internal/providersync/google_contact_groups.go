package providersync

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
)

// Contact group writes. Google keeps a group's members on each member
// contact, as memberships, and changes them through members:modify, which
// takes no version and does nothing for a contact already in or out of the
// group. A rename carries the group's etag, and Google refuses one made
// against an older etag. Deleting a group keeps its member contacts.

// googleGroupFields are the group fields Outpost reads.
const googleGroupFields = "clientData,groupType,metadata,name"

// googleGroupResourceName is the shape of a contact group's resource name.
var googleGroupResourceName = regexp.MustCompile(`^contactGroups/[A-Za-z0-9_-]{1,128}$`)

// maxBatchPeople is the most people one people:batchGet reads.
const maxBatchPeople = 200

// GoogleGroupResourceName is the resource name in a group href under
// people, the People API address.
func GoogleGroupResourceName(people, href string) (string, bool) {
	name, ok := strings.CutPrefix(href, people)
	return name, ok && googleGroupResourceName.MatchString(name)
}

func (c *GoogleClient) groupHref(resourceName string) (string, error) {
	if !googleGroupResourceName.MatchString(resourceName) {
		return "", errors.New("This is not a Google contact group address.")
	}
	return c.people.String() + resourceName, nil
}

// ContactGroup reads one group with its members. It returns nil when Google
// no longer has it.
func (c *GoogleClient) ContactGroup(ctx context.Context, resourceName string) (*GoogleContactGroup, error) {
	href, err := c.groupHref(resourceName)
	if err != nil {
		return nil, err
	}
	query := url.Values{"groupFields": {googleGroupFields}, "maxMembers": {strconv.Itoa(MaxCollectionMembers)}}
	var group GoogleContactGroup
	err = c.get(ctx, googleContactsService, href, query, &group)
	if errors.Is(err, ErrGoogleContactGone) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if group.ResourceName != resourceName || (group.Metadata != nil && group.Metadata.Deleted) {
		return nil, nil
	}
	if group.MemberCount > len(group.MemberResourceNames) {
		return nil, errors.New("This Google contact group has more members than Outpost follows.")
	}
	return &group, nil
}

// CreateContactGroup creates a group carrying a Contact Group's UID and
// returns Google's copy.
func (c *GoogleClient) CreateContactGroup(ctx context.Context, name, uid string) (GoogleContactGroup, error) {
	uid = googleGroupUID(uid)
	body := map[string]any{
		"contactGroup": map[string]any{
			"name":       name,
			"clientData": []GoogleClientData{{Key: GoogleUIDKey, Value: uid}},
		},
		"readGroupFields": googleGroupFields,
	}
	var group GoogleContactGroup
	err := c.send(ctx, googleContactsService, http.MethodPost, c.people.String()+"contactGroups", nil, "", body, &group)
	if err == nil && !googleGroupResourceName.MatchString(group.ResourceName) {
		err = errors.New("Google Contacts did not report the new contact group.")
	}
	return group, err
}

// RenameContactGroup renames a group if it still has the etag of group, and
// returns Google's copy.
func (c *GoogleClient) RenameContactGroup(ctx context.Context, group GoogleContactGroup, name string) (GoogleContactGroup, error) {
	href, err := c.groupHref(group.ResourceName)
	if err != nil {
		return GoogleContactGroup{}, err
	}
	body := map[string]any{
		"contactGroup":      map[string]any{"name": name, "etag": group.ETag},
		"updateGroupFields": "name",
		"readGroupFields":   googleGroupFields,
	}
	var renamed GoogleContactGroup
	err = c.send(ctx, googleContactsService, http.MethodPut, href, nil, "", body, &renamed)
	if err == nil && renamed.ResourceName != group.ResourceName {
		err = errors.New("Google Contacts did not report the renamed contact group.")
	}
	return renamed, err
}

// maxGroupMemberChanges is how many members one members:modify request may
// add and remove in all.
const maxGroupMemberChanges = 1000

// ModifyContactGroupMembers adds and removes group members, named by their
// resource names, and returns the members Google would not remove. A
// contact Google no longer has is left out.
func (c *GoogleClient) ModifyContactGroupMembers(ctx context.Context, resourceName string, add, remove []string) ([]string, error) {
	href, err := c.groupHref(resourceName)
	if err != nil {
		return nil, err
	}
	for _, name := range append(append([]string(nil), add...), remove...) {
		if !googleResourceName.MatchString(name) {
			return nil, errors.New("This is not a Google contact address.")
		}
	}
	var kept []string
	for len(add) > 0 || len(remove) > 0 {
		n := min(len(add), maxGroupMemberChanges)
		body := map[string]any{}
		if n > 0 {
			body["resourceNamesToAdd"] = add[:n]
		}
		if m := min(len(remove), maxGroupMemberChanges-n); m > 0 {
			body["resourceNamesToRemove"] = remove[:m]
			remove = remove[m:]
		}
		add = add[n:]
		var answer struct {
			CanNotRemove []string `json:"canNotRemoveLastContactGroupResourceNames"`
		}
		if err := c.send(ctx, googleContactsService, http.MethodPost, href+"/members:modify", nil, "", body, &answer); err != nil {
			return kept, err
		}
		kept = append(kept, answer.CanNotRemove...)
	}
	return kept, nil
}

// DeleteContactGroup deletes a group and keeps its member contacts.
// Deleting one Google no longer has counts as done.
func (c *GoogleClient) DeleteContactGroup(ctx context.Context, resourceName string) error {
	href, err := c.groupHref(resourceName)
	if err != nil {
		return err
	}
	return c.send(ctx, googleContactsService, http.MethodDelete, href, url.Values{"deleteContacts": {"false"}}, "", nil, nil)
}

// FindContactGroup finds the group carrying a Contact Group's UID, or
// returns nil, so a create whose answer was lost is not sent twice. The
// group comes from the listing, without its members. Both sides are compared
// with contacts.NormalizeUID so legacy "urn:uuid:..." clientData values keep
// matching bare or differently cased UUIDs without creating duplicates.
func (c *GoogleClient) FindContactGroup(ctx context.Context, uid string) (*GoogleContactGroup, error) {
	want := contacts.NormalizeUID(strings.TrimSpace(uid))
	if want == "" {
		return nil, nil
	}
	groups, err := c.ContactGroups(ctx)
	if err != nil {
		return nil, err
	}
	for _, group := range groups {
		if group.UserGroup() && googleGroupResourceName.MatchString(group.ResourceName) && contacts.NormalizeUID(group.UID()) == want {
			return &group, nil
		}
	}
	return nil, nil
}

// People reads several contacts, in the order named. A contact Google no
// longer has is left out.
func (c *GoogleClient) People(ctx context.Context, resourceNames []string) ([]GoogleContact, error) {
	var people []GoogleContact
	for start := 0; start < len(resourceNames); start += maxBatchPeople {
		batch := resourceNames[start:min(start+maxBatchPeople, len(resourceNames))]
		for _, name := range batch {
			if !googleResourceName.MatchString(name) {
				return nil, errors.New("This is not a Google contact address.")
			}
		}
		query := personQuery()
		query["resourceNames"] = batch
		var body struct {
			Responses []struct {
				RequestedResourceName string         `json:"requestedResourceName"`
				Person                *GoogleContact `json:"person"`
			} `json:"responses"`
		}
		if err := c.get(ctx, googleContactsService, c.people.String()+"people:batchGet", query, &body); err != nil {
			return nil, err
		}
		for _, response := range body.Responses {
			if person := response.Person; person != nil && !person.Deleted() && googleResourceName.MatchString(person.ResourceName) {
				people = append(people, *person)
			}
		}
	}
	return people, nil
}
