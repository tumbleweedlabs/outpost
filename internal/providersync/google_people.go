package providersync

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// Google Contacts come from the People API v1, which an account reaches with
// the same token as its Calendars once it grants a Contacts scope.
const (
	GooglePeopleAPI = "https://people.googleapis.com/v1/"
	// GoogleContactsScope lets Outpost read and change the account's
	// contacts. It is what new Google applications ask for.
	GoogleContactsScope = "https://www.googleapis.com/auth/contacts"
	// GoogleContactsReadOnlyScope only lets Outpost read contacts. Accounts
	// that signed in with it keep Google Contacts read-only until the User
	// signs in again.
	GoogleContactsReadOnlyScope = "https://www.googleapis.com/auth/contacts.readonly"
)

// GoogleAsksForContacts reports whether an OAuth scope list includes either
// Contacts scope.
func GoogleAsksForContacts(scopes string) bool {
	for _, scope := range strings.Fields(scopes) {
		if scope == GoogleContactsScope || scope == GoogleContactsReadOnlyScope {
			return true
		}
	}
	return false
}

// GoogleGrantContactWrites reports whether a granted OAuth scope list lets
// Outpost change contacts.
func GoogleGrantContactWrites(scopes string) bool {
	return slices.Contains(strings.Fields(scopes), GoogleContactsScope)
}

// ErrContactsScope means the Google account did not let Outpost read its
// contacts. Calendars keep syncing; signing in again can grant it.
var ErrContactsScope = errors.New("Google did not give Outpost access to contacts. Sign in again and allow Outpost to see your contacts.")

// googlePersonFields are the person fields Outpost maps to vCards.
// clientData carries the UID of a contact Outpost created.
const googlePersonFields = "addresses,biographies,birthdays,clientData,emailAddresses,events,imClients,memberships,metadata,names,nicknames,organizations,phoneNumbers,relations,urls"

// GooglePeopleBase returns the People API address that goes with a Calendar
// API address. Google serves it from its own host; an Admin-supplied API
// address, such as a test double, serves both APIs from one origin, with the
// People API in place of the trailing calendar/v3/.
func GooglePeopleBase(calendar *url.URL) *url.URL {
	if calendar.String() == GoogleAPI {
		people, _ := url.Parse(GooglePeopleAPI)
		return people
	}
	people := *calendar
	people.RawPath = ""
	people.Path = strings.TrimSuffix(strings.TrimSuffix(people.Path, "/"), "calendar/v3")
	if !strings.HasSuffix(people.Path, "/") {
		people.Path += "/"
	}
	people.Path += "people/v1/"
	return &people
}

// GoogleScope is where a Google connection's token may be sent: the Calendar
// API origin and, for Google's own API, the People API host.
func GoogleScope(base *url.URL) Scope {
	scope := Scope{Origin: outbound.Origin(base)}
	if base.String() == GoogleAPI {
		scope.Hosts = googlePeopleHost
	}
	return scope
}

// GoogleFieldMetadata marks the primary value of a repeated field.
type GoogleFieldMetadata struct {
	Primary bool `json:"primary,omitempty"`
}

type GoogleName struct {
	DisplayName      string `json:"displayName,omitempty"`
	FamilyName       string `json:"familyName,omitempty"`
	GivenName        string `json:"givenName,omitempty"`
	MiddleName       string `json:"middleName,omitempty"`
	HonorificPrefix  string `json:"honorificPrefix,omitempty"`
	HonorificSuffix  string `json:"honorificSuffix,omitempty"`
	UnstructuredName string `json:"unstructuredName,omitempty"`
}

// GoogleValue is a typed field such as an email address, phone number, URL
// or relation. Type is Google's canonical type or the User's own label.
type GoogleValue struct {
	Metadata      *GoogleFieldMetadata `json:"metadata,omitempty"`
	Value         string               `json:"value,omitempty"`
	Type          string               `json:"type,omitempty"`
	FormattedType string               `json:"formattedType,omitempty"`
}

type GooglePhone struct {
	Metadata      *GoogleFieldMetadata `json:"metadata,omitempty"`
	Value         string               `json:"value,omitempty"`
	CanonicalForm string               `json:"canonicalForm,omitempty"`
	Type          string               `json:"type,omitempty"`
	FormattedType string               `json:"formattedType,omitempty"`
}

type GoogleRelation struct {
	Person        string `json:"person,omitempty"`
	Type          string `json:"type,omitempty"`
	FormattedType string `json:"formattedType,omitempty"`
}

type GoogleAddress struct {
	Metadata        *GoogleFieldMetadata `json:"metadata,omitempty"`
	FormattedValue  string               `json:"formattedValue,omitempty"`
	Type            string               `json:"type,omitempty"`
	FormattedType   string               `json:"formattedType,omitempty"`
	PoBox           string               `json:"poBox,omitempty"`
	StreetAddress   string               `json:"streetAddress,omitempty"`
	ExtendedAddress string               `json:"extendedAddress,omitempty"`
	City            string               `json:"city,omitempty"`
	Region          string               `json:"region,omitempty"`
	PostalCode      string               `json:"postalCode,omitempty"`
	Country         string               `json:"country,omitempty"`
}

type GoogleOrganization struct {
	Name       string `json:"name,omitempty"`
	Department string `json:"department,omitempty"`
	Title      string `json:"title,omitempty"`
}

// GoogleDate may omit its year, or its month and day.
type GoogleDate struct {
	Year  int `json:"year,omitempty"`
	Month int `json:"month,omitempty"`
	Day   int `json:"day,omitempty"`
}

type GoogleDated struct {
	Date          *GoogleDate `json:"date,omitempty"`
	Text          string      `json:"text,omitempty"`
	Type          string      `json:"type,omitempty"`
	FormattedType string      `json:"formattedType,omitempty"`
}

type GoogleIM struct {
	Username          string `json:"username,omitempty"`
	Protocol          string `json:"protocol,omitempty"`
	FormattedProtocol string `json:"formattedProtocol,omitempty"`
	Type              string `json:"type,omitempty"`
	FormattedType     string `json:"formattedType,omitempty"`
}

type GoogleMembership struct {
	ContactGroupMembership *struct {
		ContactGroupResourceName string `json:"contactGroupResourceName,omitempty"`
	} `json:"contactGroupMembership,omitempty"`
}

// Group is the contact group resource name, or empty for other memberships.
func (m GoogleMembership) Group() string {
	if m.ContactGroupMembership == nil {
		return ""
	}
	return m.ContactGroupMembership.ContactGroupResourceName
}

type GoogleSource struct {
	Type       string `json:"type,omitempty"`
	UpdateTime string `json:"updateTime,omitempty"`
}

type GoogleContactMetadata struct {
	Deleted bool           `json:"deleted,omitempty"`
	Sources []GoogleSource `json:"sources,omitempty"`
}

// GoogleClientData is one key and value a client stored on a contact.
type GoogleClientData struct {
	Key   string `json:"key,omitempty"`
	Value string `json:"value,omitempty"`
}

// GoogleContact keeps the People API person fields Outpost maps to a vCard.
// An incremental listing reports a deleted contact by resource name with
// metadata.deleted set. Raw is the resource exactly as Google sent it, which
// keeps the fields Outpost does not map for writes that must not drop them.
type GoogleContact struct {
	ResourceName   string                 `json:"resourceName"`
	ETag           string                 `json:"etag,omitempty"`
	Metadata       *GoogleContactMetadata `json:"metadata,omitempty"`
	Names          []GoogleName           `json:"names,omitempty"`
	Nicknames      []GoogleValue          `json:"nicknames,omitempty"`
	EmailAddresses []GoogleValue          `json:"emailAddresses,omitempty"`
	PhoneNumbers   []GooglePhone          `json:"phoneNumbers,omitempty"`
	Addresses      []GoogleAddress        `json:"addresses,omitempty"`
	Organizations  []GoogleOrganization   `json:"organizations,omitempty"`
	Birthdays      []GoogleDated          `json:"birthdays,omitempty"`
	Events         []GoogleDated          `json:"events,omitempty"`
	URLs           []GoogleValue          `json:"urls,omitempty"`
	IMClients      []GoogleIM             `json:"imClients,omitempty"`
	Biographies    []GoogleValue          `json:"biographies,omitempty"`
	Relations      []GoogleRelation       `json:"relations,omitempty"`
	Memberships    []GoogleMembership     `json:"memberships,omitempty"`
	ClientData     []GoogleClientData     `json:"clientData,omitempty"`
	Raw            json.RawMessage        `json:"-"`
}

// UnmarshalJSON decodes a person resource and keeps its raw form.
func (c *GoogleContact) UnmarshalJSON(data []byte) error {
	type plain GoogleContact
	var decoded plain
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	*c = GoogleContact(decoded)
	c.Raw = append(json.RawMessage(nil), data...)
	return nil
}

// Data is the person resource to store: the raw resource Google sent, with the
// resource name Outpost keys it by.
func (c GoogleContact) Data() ([]byte, error) {
	if len(c.Raw) == 0 {
		return json.Marshal(c)
	}
	var raw map[string]json.RawMessage
	if json.Unmarshal(c.Raw, &raw) != nil || raw == nil {
		return json.Marshal(c)
	}
	name, err := json.Marshal(c.ResourceName)
	if err != nil {
		return nil, err
	}
	raw["resourceName"] = name
	return json.Marshal(raw)
}

func (c GoogleContact) Deleted() bool { return c.Metadata != nil && c.Metadata.Deleted }

// GoogleUIDKey is the clientData key that keeps the UID of a contact or
// contact group Outpost created on Google, so its card keeps the UID it had
// in Outpost.
const GoogleUIDKey = "outpost-uid"

// UID is the vCard UID of the contact: the one Outpost stored on it (with any
// legacy "urn:uuid:" or "cnt_" prefix stripped from a UUID so Apple Contacts
// matches it), or one derived from its resource name.
func (c GoogleContact) UID() string {
	for _, data := range c.ClientData {
		if data.Key == GoogleUIDKey {
			if uid := googleContactUID(data.Value); uid != "" {
				return uid
			}
		}
	}
	return GoogleUID(c.ResourceName)
}

// GoogleContactGroup is one contact group. Only the User's own groups become
// Contact Groups; system groups such as starred stay membership references.
// A group Outpost created carries its Contact Group's UID in clientData, as
// a contact does. MemberResourceNames is only filled by a single group read.
type GoogleContactGroup struct {
	ResourceName  string `json:"resourceName"`
	ETag          string `json:"etag,omitempty"`
	Name          string `json:"name,omitempty"`
	FormattedName string `json:"formattedName,omitempty"`
	GroupType     string `json:"groupType,omitempty"`
	Metadata      *struct {
		Deleted bool `json:"deleted,omitempty"`
	} `json:"metadata,omitempty"`
	ClientData          []GoogleClientData `json:"clientData,omitempty"`
	MemberResourceNames []string           `json:"memberResourceNames,omitempty"`
	MemberCount         int                `json:"memberCount,omitempty"`
}

// UID is the vCard UID of the group: the one Outpost stored on it (with any
// legacy "urn:uuid:" prefix stripped from a UUID), or one derived from its
// resource name.
func (g GoogleContactGroup) UID() string {
	for _, data := range g.ClientData {
		if data.Key == GoogleUIDKey {
			if uid := googleGroupUID(data.Value); uid != "" {
				return uid
			}
		}
	}
	return GoogleUID(g.ResourceName)
}

// UserGroup reports whether the group is one the User made.
func (g GoogleContactGroup) UserGroup() bool {
	return g.GroupType == "USER_CONTACT_GROUP" && (g.Metadata == nil || !g.Metadata.Deleted)
}

// DisplayName is the group's name as Google shows it.
func (g GoogleContactGroup) DisplayName() string {
	if name := strings.TrimSpace(g.FormattedName); name != "" {
		return name
	}
	if name := strings.TrimSpace(g.Name); name != "" {
		return name
	}
	return g.ResourceName
}

// GoogleContactChanges is one connections.list result. A full listing has
// every contact; an incremental one has only changes, including deletions.
type GoogleContactChanges struct {
	Contacts []GoogleContact
	Token    string
}

// GoogleContactsName is the name of the Address Book that mirrors a Google
// account's contacts.
const GoogleContactsName = "Google Contacts"

// GoogleContactsHref is the API address of an account's contacts for a
// Calendar API address. Outpost stores it as the Address Book collection href.
func GoogleContactsHref(calendar *url.URL) string {
	return GooglePeopleBase(calendar).String() + "people/me/connections"
}

// ContactsHref is the API address of the account's contacts.
func (c *GoogleClient) ContactsHref() string { return c.people.String() + "people/me/connections" }

// PeopleBase is the People API address card hrefs start with.
func (c *GoogleClient) PeopleBase() string { return c.people.String() }

// Contacts lists the account's contacts. An empty token lists every contact;
// otherwise only changes since the token, ErrInvalidSyncToken once Google
// expired it, and ErrTooManyChanges when there are too many to read.
func (c *GoogleClient) Contacts(ctx context.Context, syncToken string) (GoogleContactChanges, error) {
	var result GoogleContactChanges
	page := ""
	for range maxSyncRounds {
		query := url.Values{"personFields": {googlePersonFields}, "pageSize": {"1000"}, "requestSyncToken": {"true"}}
		if syncToken != "" {
			query.Set("syncToken", syncToken)
		}
		if page != "" {
			query.Set("pageToken", page)
		}
		var body struct {
			Connections   []GoogleContact `json:"connections"`
			NextPageToken string          `json:"nextPageToken"`
			NextSyncToken string          `json:"nextSyncToken"`
		}
		if err := c.get(ctx, googleContactsService, c.ContactsHref(), query, &body); err != nil {
			return result, err
		}
		for _, person := range body.Connections {
			if strings.HasPrefix(person.ResourceName, "people/") {
				result.Contacts = append(result.Contacts, person)
			}
		}
		if len(result.Contacts) > MaxCollectionMembers {
			if syncToken != "" {
				return result, ErrTooManyChanges
			}
			return result, errors.New("This Google account has more contacts than Outpost follows (" + strconv.Itoa(MaxCollectionMembers) + ").")
		}
		if page = body.NextPageToken; page == "" {
			if body.NextSyncToken == "" {
				return result, errors.New("Google Contacts did not return a sync token.")
			}
			result.Token = body.NextSyncToken
			return result, nil
		}
	}
	return result, errors.New("Google Contacts returned too many pages of contacts.")
}

// ContactGroups lists every contact group of the account.
func (c *GoogleClient) ContactGroups(ctx context.Context) ([]GoogleContactGroup, error) {
	var groups []GoogleContactGroup
	page := ""
	for range maxSyncRounds {
		query := url.Values{"pageSize": {"1000"}, "groupFields": {googleGroupFields}}
		if page != "" {
			query.Set("pageToken", page)
		}
		var body struct {
			ContactGroups []GoogleContactGroup `json:"contactGroups"`
			NextPageToken string               `json:"nextPageToken"`
		}
		if err := c.get(ctx, googleContactsService, c.people.String()+"contactGroups", query, &body); err != nil {
			return nil, err
		}
		for _, group := range body.ContactGroups {
			if strings.HasPrefix(group.ResourceName, "contactGroups/") {
				groups = append(groups, group)
			}
		}
		if len(groups) > MaxCollectionMembers {
			return nil, errors.New("This Google account has more contact groups than Outpost follows.")
		}
		if page = body.NextPageToken; page == "" {
			return groups, nil
		}
	}
	return nil, errors.New("Google Contacts returned too many pages of contact groups.")
}
