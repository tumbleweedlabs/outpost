package providersync

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	nsDAV     = "DAV:"
	nsCalDAV  = "urn:ietf:params:xml:ns:caldav"
	nsCardDAV = "urn:ietf:params:xml:ns:carddav"
	nsApple   = "http://apple.com/ns/ical/"
	nsCalSrv  = "http://calendarserver.org/ns/"
	maxDAVXML = 16 << 20
	// MaxCollectionMembers bounds one remote collection like a feed.
	MaxCollectionMembers = 5000
	maxSyncRounds        = 50
	multigetBatch        = 25
	maxDAVRedirects      = 3
)

var (
	// ErrUnauthorized means the provider rejected the saved credentials.
	ErrUnauthorized = errors.New("The provider rejected the saved credentials. Reauthorize the connection to resume sync.")
	// ErrInvalidSyncToken means the provider no longer accepts the saved cursor.
	ErrInvalidSyncToken = errors.New("The provider no longer accepts the saved sync token.")
	// ErrOutOfScope means the provider pointed at an origin the credentials are not approved for.
	ErrOutOfScope  = errors.New("The provider pointed to a server outside the approved origin for these credentials.")
	errNoPrincipal = errors.New("The server did not identify a CalDAV account. Check the server URL.")
	// ErrPrecondition means the provider copy changed since Outpost last read it.
	ErrPrecondition = errors.New("The provider copy changed since Outpost last synced it.")
	errNoContacts   = errors.New("The server did not identify a CardDAV account. Check the server URL.")
)

// Pillar names the kind of data a remote collection holds.
type Pillar string

const (
	PillarCalendar Pillar = "calendar"
	PillarContacts Pillar = "contacts"
)

// Scope lists where a connection's credentials may be sent. Every DAV request
// carries credentials, so a request outside the scope is refused.
type Scope struct {
	Origin string
	// Hosts optionally admits further HTTPS hosts operated by the same
	// provider, such as iCloud's partition servers.
	Hosts *regexp.Regexp
}

func (s Scope) Allows(u *url.URL) bool {
	vetted, err := outbound.RequestURL(u)
	if err != nil {
		return false
	}
	if outbound.Origin(vetted) == s.Origin {
		return true
	}
	return s.Hosts != nil && vetted.Scheme == "https" && vetted.Port() == "" && s.Hosts.MatchString(vetted.Hostname())
}

// Authorizer adds credentials to one outgoing request.
type Authorizer interface {
	Authorize(*http.Request)
}

type BasicAuth struct{ Username, Password string }

func (b BasicAuth) Authorize(req *http.Request) { req.SetBasicAuth(b.Username, b.Password) }

type BearerToken string

func (b BearerToken) Authorize(req *http.Request) {
	req.Header.Set("Authorization", "Bearer "+string(b))
}

// DAVClient speaks the CalDAV and CardDAV subset Outpost needs to mirror
// collections.
type DAVClient struct {
	http  *http.Client
	scope Scope
	auth  Authorizer
}

func NewDAVClient(policy outbound.Policy, scope Scope, auth Authorizer) *DAVClient {
	client := policy.Client()
	// Redirects are followed by do so PROPFIND and REPORT keep their method
	// and body, and every hop is checked against the credential scope.
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &DAVClient{http: client, scope: scope, auth: auth}
}

// Collection describes one remote calendar or address book collection.
type Collection struct {
	Pillar       Pillar
	Href         string
	Name         string
	Color        string
	Writable     bool
	SupportsSync bool
	CTag         string
	SyncToken    string
}

type Discovery struct {
	Principal string
	Home      string
	Calendars []Collection
}

type Member struct {
	Href string
	ETag string
}

type Object struct {
	Href string
	ETag string
	Data string
}

type Changes struct {
	Changed []Member
	Removed []string
	Token   string
}

func (c *DAVClient) do(ctx context.Context, method string, target *url.URL, depth, body string) (*http.Response, *url.URL, error) {
	header := http.Header{}
	if body != "" {
		header.Set("Content-Type", "application/xml; charset=utf-8")
	}
	if depth != "" {
		header.Set("Depth", depth)
	}
	return c.send(ctx, method, target, header, body)
}

// send makes one request, following redirects inside the scope.
func (c *DAVClient) send(ctx context.Context, method string, target *url.URL, header http.Header, body string) (*http.Response, *url.URL, error) {
	current := target
	for hop := 0; ; hop++ {
		if !c.scope.Allows(current) {
			return nil, nil, ErrOutOfScope
		}
		req, err := http.NewRequestWithContext(ctx, method, current.String(), strings.NewReader(body))
		if err != nil {
			return nil, nil, outbound.ErrURL
		}
		for name, values := range header {
			req.Header[name] = values
		}
		c.auth.Authorize(req)
		resp, err := c.http.Do(req)
		if err != nil {
			if errors.Is(err, outbound.ErrDestination) || errors.Is(err, outbound.ErrURL) {
				return nil, nil, outbound.ErrDestination
			}
			return nil, nil, errors.New("Could not reach the CalDAV provider within the request limits.")
		}
		switch resp.StatusCode {
		case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
			location, err := resp.Location()
			_ = resp.Body.Close()
			if err != nil || hop >= maxDAVRedirects {
				return nil, nil, errors.New("The CalDAV provider redirected too many times.")
			}
			if current.Scheme == "https" && location.Scheme != "https" {
				return nil, nil, outbound.ErrDestination
			}
			current = location
			continue
		case http.StatusUnauthorized:
			_ = resp.Body.Close()
			return nil, nil, ErrUnauthorized
		}
		return resp, current, nil
	}
}

type hrefProp struct {
	Href string `xml:"DAV: href"`
}

type innerXML struct {
	Inner []byte `xml:",innerxml"`
}

type davProps struct {
	ResourceType *struct {
		Collection  *struct{} `xml:"DAV: collection"`
		Calendar    *struct{} `xml:"urn:ietf:params:xml:ns:caldav calendar"`
		AddressBook *struct{} `xml:"urn:ietf:params:xml:ns:carddav addressbook"`
	} `xml:"DAV: resourcetype"`
	DisplayName          string    `xml:"DAV: displayname"`
	CurrentUserPrincipal *hrefProp `xml:"DAV: current-user-principal"`
	CalendarHomeSet      *hrefProp `xml:"urn:ietf:params:xml:ns:caldav calendar-home-set"`
	AddressBookHomeSet   *hrefProp `xml:"urn:ietf:params:xml:ns:carddav addressbook-home-set"`
	Color                string    `xml:"http://apple.com/ns/ical/ calendar-color"`
	CTag                 string    `xml:"http://calendarserver.org/ns/ getctag"`
	SyncToken            string    `xml:"DAV: sync-token"`
	ETag                 string    `xml:"DAV: getetag"`
	Components           *struct {
		Comps []struct {
			Name string `xml:"name,attr"`
		} `xml:"urn:ietf:params:xml:ns:caldav comp"`
	} `xml:"urn:ietf:params:xml:ns:caldav supported-calendar-component-set"`
	Privileges   *innerXML `xml:"DAV: current-user-privilege-set"`
	ReportSet    *innerXML `xml:"DAV: supported-report-set"`
	CalendarData *string   `xml:"urn:ietf:params:xml:ns:caldav calendar-data"`
	AddressData  *string   `xml:"urn:ietf:params:xml:ns:carddav address-data"`
}

type davResponse struct {
	Hrefs     []string `xml:"DAV: href"`
	Status    string   `xml:"DAV: status"`
	Propstats []struct {
		Prop   davProps `xml:"DAV: prop"`
		Status string   `xml:"DAV: status"`
	} `xml:"DAV: propstat"`
}

type multistatus struct {
	Responses []davResponse `xml:"DAV: response"`
	SyncToken string        `xml:"DAV: sync-token"`
}

func statusCode(line string) int {
	var proto string
	var code int
	if _, err := fmt.Sscanf(strings.TrimSpace(line), "%s %d", &proto, &code); err != nil {
		return 0
	}
	return code
}

// props merges the successful propstat blocks of one response.
func (r davResponse) props() davProps {
	var merged davProps
	for _, ps := range r.Propstats {
		if code := statusCode(ps.Status); code != 0 && (code < 200 || code > 299) {
			continue
		}
		p := ps.Prop
		if p.ResourceType != nil {
			merged.ResourceType = p.ResourceType
		}
		if p.DisplayName != "" {
			merged.DisplayName = p.DisplayName
		}
		if p.CurrentUserPrincipal != nil {
			merged.CurrentUserPrincipal = p.CurrentUserPrincipal
		}
		if p.CalendarHomeSet != nil {
			merged.CalendarHomeSet = p.CalendarHomeSet
		}
		if p.AddressBookHomeSet != nil {
			merged.AddressBookHomeSet = p.AddressBookHomeSet
		}
		if p.Color != "" {
			merged.Color = p.Color
		}
		if p.CTag != "" {
			merged.CTag = p.CTag
		}
		if p.SyncToken != "" {
			merged.SyncToken = p.SyncToken
		}
		if p.ETag != "" {
			merged.ETag = p.ETag
		}
		if p.Components != nil {
			merged.Components = p.Components
		}
		if p.Privileges != nil {
			merged.Privileges = p.Privileges
		}
		if p.ReportSet != nil {
			merged.ReportSet = p.ReportSet
		}
		if p.CalendarData != nil {
			merged.CalendarData = p.CalendarData
		}
		if p.AddressData != nil {
			merged.AddressData = p.AddressData
		}
	}
	return merged
}

func readMultistatus(resp *http.Response) (multistatus, error) {
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusMultiStatus {
		return multistatus{}, fmt.Errorf("The CalDAV provider returned HTTP %d.", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxDAVXML+1))
	if err != nil {
		return multistatus{}, errors.New("Could not read the CalDAV response within the request limits.")
	}
	if len(data) > maxDAVXML {
		return multistatus{}, errors.New("The CalDAV response exceeds the 16 MiB limit.")
	}
	var ms multistatus
	if err := xml.Unmarshal(data, &ms); err != nil {
		return multistatus{}, errors.New("The CalDAV provider returned an unreadable response.")
	}
	return ms, nil
}

func (c *DAVClient) propfind(ctx context.Context, target *url.URL, depth, props string) (multistatus, *url.URL, error) {
	body := `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" ` +
		`xmlns:CR="urn:ietf:params:xml:ns:carddav" xmlns:A="http://apple.com/ns/ical/" xmlns:CS="http://calendarserver.org/ns/"><D:prop>` + props + `</D:prop></D:propfind>`
	resp, final, err := c.do(ctx, "PROPFIND", target, depth, body)
	if err != nil {
		return multistatus{}, nil, err
	}
	ms, err := readMultistatus(resp)
	return ms, final, err
}

// resolve turns a response href into an absolute URL string.
func resolve(base *url.URL, href string) (*url.URL, error) {
	ref, err := url.Parse(strings.TrimSpace(href))
	if err != nil {
		return nil, err
	}
	u := base.ResolveReference(ref)
	// Keep one canonical spelling so listings and fetches compare equal.
	u.Fragment, u.RawFragment, u.RawQuery, u.RawPath = "", "", "", ""
	return u, nil
}

func sameResource(a, b *url.URL) bool {
	return strings.TrimSuffix(a.Scheme+"://"+a.Host+a.EscapedPath(), "/") == strings.TrimSuffix(b.Scheme+"://"+b.Host+b.EscapedPath(), "/")
}

func (c *DAVClient) principal(ctx context.Context, target *url.URL, missing error) (*url.URL, error) {
	ms, final, err := c.propfind(ctx, target, "0", `<D:current-user-principal/>`)
	if err != nil {
		return nil, err
	}
	for _, r := range ms.Responses {
		if p := r.props().CurrentUserPrincipal; p != nil && strings.TrimSpace(p.Href) != "" {
			return resolve(final, p.Href)
		}
	}
	return nil, missing
}

// findPrincipal asks start for the account principal and falls back to the
// RFC 6764 well-known path.
func (c *DAVClient) findPrincipal(ctx context.Context, start *url.URL, wellKnownPath string, missing error) (*url.URL, error) {
	principal, err := c.principal(ctx, start, missing)
	if err != nil && !errors.Is(err, ErrUnauthorized) && !errors.Is(err, ErrOutOfScope) && !errors.Is(err, outbound.ErrDestination) {
		wellKnown := *start
		wellKnown.Path, wellKnown.RawPath, wellKnown.RawQuery = wellKnownPath, "", ""
		principal, err = c.principal(ctx, &wellKnown, missing)
	}
	return principal, err
}

// Discover follows RFC 6764 and RFC 4791 from a server URL to the account's
// calendar collections.
func (c *DAVClient) Discover(ctx context.Context, start *url.URL) (Discovery, error) {
	principal, err := c.findPrincipal(ctx, start, "/.well-known/caldav", errNoPrincipal)
	if err != nil {
		return Discovery{}, err
	}
	ms, final, err := c.propfind(ctx, principal, "0", `<C:calendar-home-set/>`)
	if err != nil {
		return Discovery{}, err
	}
	var home *url.URL
	for _, r := range ms.Responses {
		if h := r.props().CalendarHomeSet; h != nil && strings.TrimSpace(h.Href) != "" {
			home, err = resolve(final, h.Href)
			if err != nil {
				return Discovery{}, errors.New("The server reported an invalid calendar home.")
			}
		}
	}
	if home == nil {
		return Discovery{}, errors.New("The server did not report a calendar home for this account.")
	}
	calendars, err := c.Calendars(ctx, home)
	if err != nil {
		return Discovery{}, err
	}
	return Discovery{Principal: principal.String(), Home: home.String(), Calendars: calendars}, nil
}

// ErrNoAddressBookHome means the account has no CardDAV address book home.
var ErrNoAddressBookHome = errors.New("The server did not report an address book home for this account.")

// DiscoverAddressBooks follows RFC 6764 and RFC 6352 from a server URL to the
// account's address book collections. Home is the address book home set.
func (c *DAVClient) DiscoverAddressBooks(ctx context.Context, start *url.URL) (Discovery, error) {
	principal, err := c.findPrincipal(ctx, start, "/.well-known/carddav", errNoContacts)
	if err != nil {
		return Discovery{}, err
	}
	ms, final, err := c.propfind(ctx, principal, "0", `<CR:addressbook-home-set/>`)
	if err != nil {
		return Discovery{}, err
	}
	var home *url.URL
	for _, r := range ms.Responses {
		if h := r.props().AddressBookHomeSet; h != nil && strings.TrimSpace(h.Href) != "" {
			home, err = resolve(final, h.Href)
			if err != nil {
				return Discovery{}, errors.New("The server reported an invalid address book home.")
			}
		}
	}
	if home == nil {
		return Discovery{}, ErrNoAddressBookHome
	}
	books, err := c.AddressBooks(ctx, home)
	if err != nil {
		return Discovery{}, err
	}
	return Discovery{Principal: principal.String(), Home: home.String(), Calendars: books}, nil
}

const collectionProps = `<D:resourcetype/><D:displayname/><A:calendar-color/><CS:getctag/><D:sync-token/>` +
	`<C:supported-calendar-component-set/><D:current-user-privilege-set/><D:supported-report-set/>`

func collectionFrom(final *url.URL, r davResponse) (Collection, bool) {
	p := r.props()
	if p.ResourceType == nil || len(r.Hrefs) == 0 {
		return Collection{}, false
	}
	pillar := PillarCalendar
	switch {
	case p.ResourceType.Calendar != nil:
	case p.ResourceType.AddressBook != nil:
		pillar = PillarContacts
	default:
		return Collection{}, false
	}
	if pillar == PillarCalendar && p.Components != nil && len(p.Components.Comps) > 0 {
		events := false
		for _, comp := range p.Components.Comps {
			events = events || strings.EqualFold(comp.Name, "VEVENT")
		}
		if !events {
			return Collection{}, false // Task lists and journals stay untouched.
		}
	}
	href, err := resolve(final, r.Hrefs[0])
	if err != nil {
		return Collection{}, false
	}
	name := strings.TrimSpace(p.DisplayName)
	if name == "" {
		segments := strings.Split(strings.Trim(href.Path, "/"), "/")
		name = segments[len(segments)-1]
	}
	if len(name) > 128 {
		name = name[:128]
	}
	collection := Collection{
		Pillar: pillar, Href: href.String(), Name: name, Color: NormalizeColor(p.Color), CTag: p.CTag, SyncToken: p.SyncToken,
		Writable: p.Privileges != nil && hasElement(p.Privileges.Inner, "write", "write-content", "bind", "all"),
	}
	collection.SupportsSync = p.ReportSet != nil && hasElement(p.ReportSet.Inner, "sync-collection")
	return collection, true
}

var hexColor = regexp.MustCompile(`^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$`)

// NormalizeColor returns a lowercase #rrggbb color, or "" for anything else.
func NormalizeColor(raw string) string {
	raw = strings.TrimSpace(raw)
	if !hexColor.MatchString(raw) {
		return ""
	}
	return strings.ToLower(raw[:7])
}

func hasElement(inner []byte, names ...string) bool {
	decoder := xml.NewDecoder(bytes.NewReader(inner))
	for {
		token, err := decoder.Token()
		if err != nil {
			return false
		}
		if start, ok := token.(xml.StartElement); ok {
			for _, name := range names {
				if start.Name.Local == name {
					return true
				}
			}
		}
	}
}

// Calendars lists the event collections in a calendar home.
func (c *DAVClient) Calendars(ctx context.Context, home *url.URL) ([]Collection, error) {
	return c.collections(ctx, home, PillarCalendar)
}

// AddressBooks lists the address book collections in an address book home.
func (c *DAVClient) AddressBooks(ctx context.Context, home *url.URL) ([]Collection, error) {
	return c.collections(ctx, home, PillarContacts)
}

func (c *DAVClient) collections(ctx context.Context, home *url.URL, pillar Pillar) ([]Collection, error) {
	ms, final, err := c.propfind(ctx, home, "1", collectionProps)
	if err != nil {
		return nil, err
	}
	var result []Collection
	for _, r := range ms.Responses {
		if collection, ok := collectionFrom(final, r); ok && collection.Pillar == pillar {
			result = append(result, collection)
		}
	}
	return result, nil
}

// State reads one collection's change tags.
func (c *DAVClient) State(ctx context.Context, href string) (Collection, error) {
	target, err := url.Parse(href)
	if err != nil {
		return Collection{}, outbound.ErrURL
	}
	ms, final, err := c.propfind(ctx, target, "0", collectionProps)
	if err != nil {
		return Collection{}, err
	}
	for _, r := range ms.Responses {
		if collection, ok := collectionFrom(final, r); ok {
			return collection, nil
		}
	}
	return Collection{}, errors.New("The collection is no longer available on the provider.")
}

// Members lists every object in a collection with its ETag, for providers
// without RFC 6578 and for a full reconciliation.
func (c *DAVClient) Members(ctx context.Context, href string) ([]Member, error) {
	target, err := url.Parse(href)
	if err != nil {
		return nil, outbound.ErrURL
	}
	ms, final, err := c.propfind(ctx, target, "1", `<D:resourcetype/><D:getetag/>`)
	if err != nil {
		return nil, err
	}
	var members []Member
	for _, r := range ms.Responses {
		if len(r.Hrefs) == 0 {
			continue
		}
		u, err := resolve(final, r.Hrefs[0])
		if err != nil || sameResource(u, final) {
			continue
		}
		p := r.props()
		if p.ResourceType != nil && p.ResourceType.Collection != nil {
			continue
		}
		members = append(members, Member{Href: u.String(), ETag: p.ETag})
		if len(members) > MaxCollectionMembers {
			return nil, fmt.Errorf("The collection exceeds the limit of %d items.", MaxCollectionMembers)
		}
	}
	return members, nil
}

// Sync runs RFC 6578 sync-collection from token, following truncated results.
func (c *DAVClient) Sync(ctx context.Context, href, token string) (Changes, error) {
	target, err := url.Parse(href)
	if err != nil {
		return Changes{}, outbound.ErrURL
	}
	changed := make(map[string]string)
	removed := make(map[string]bool)
	var order []string
	for round := 0; round < maxSyncRounds; round++ {
		body := `<?xml version="1.0" encoding="utf-8"?><D:sync-collection xmlns:D="DAV:"><D:sync-token>` +
			html.EscapeString(token) + `</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`
		resp, final, err := c.do(ctx, "REPORT", target, "", body)
		if err != nil {
			return Changes{}, err
		}
		if resp.StatusCode != http.StatusMultiStatus {
			data, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
			_ = resp.Body.Close()
			if token != "" && (resp.StatusCode == http.StatusGone || bytes.Contains(data, []byte("valid-sync-token"))) {
				return Changes{}, ErrInvalidSyncToken
			}
			return Changes{}, fmt.Errorf("The CalDAV provider returned HTTP %d for incremental sync.", resp.StatusCode)
		}
		ms, err := readMultistatus(resp)
		if err != nil {
			return Changes{}, err
		}
		truncated := false
		for _, r := range ms.Responses {
			if len(r.Hrefs) == 0 {
				continue
			}
			u, err := resolve(final, r.Hrefs[0])
			if err != nil {
				continue
			}
			if sameResource(u, final) {
				truncated = truncated || statusCode(r.Status) == http.StatusInsufficientStorage
				continue
			}
			key := u.String()
			if _, seen := changed[key]; !seen && !removed[key] {
				order = append(order, key)
			}
			if statusCode(r.Status) == http.StatusNotFound {
				delete(changed, key)
				removed[key] = true
				continue
			}
			p := r.props()
			if p.ResourceType != nil && p.ResourceType.Collection != nil {
				continue
			}
			delete(removed, key)
			changed[key] = p.ETag
		}
		if len(order) > MaxCollectionMembers {
			return Changes{}, fmt.Errorf("The collection exceeds the limit of %d items.", MaxCollectionMembers)
		}
		if strings.TrimSpace(ms.SyncToken) == "" {
			return Changes{}, errors.New("The CalDAV provider did not return a sync token.")
		}
		token = strings.TrimSpace(ms.SyncToken)
		if !truncated {
			result := Changes{Token: token}
			for _, key := range order {
				if removed[key] {
					result.Removed = append(result.Removed, key)
				} else if etag, ok := changed[key]; ok {
					result.Changed = append(result.Changed, Member{Href: key, ETag: etag})
				}
			}
			return result, nil
		}
	}
	return Changes{}, errors.New("The CalDAV provider returned too many incremental pages.")
}

// crlf restores the CRLF line breaks iCalendar and vCard require. Servers
// such as Radicale send them unescaped inside the XML reply, and an XML
// parser turns every line break in text into a bare LF.
func crlf(data string) string {
	return strings.ReplaceAll(strings.ReplaceAll(data, "\r\n", "\n"), "\n", "\r\n")
}

// Multiget fetches the named objects of one calendar or address book.
func (c *DAVClient) Multiget(ctx context.Context, pillar Pillar, href string, hrefs []string) ([]Object, error) {
	target, err := url.Parse(href)
	if err != nil {
		return nil, outbound.ErrURL
	}
	var result []Object
	for start := 0; start < len(hrefs); start += multigetBatch {
		end := min(start+multigetBatch, len(hrefs))
		requested := make(map[string]bool, end-start)
		var body strings.Builder
		report, data, namespace := `C:calendar-multiget`, `<C:calendar-data/>`, nsCalDAV
		if pillar == PillarContacts {
			report, data, namespace = `C:addressbook-multiget`, `<C:address-data/>`, nsCardDAV
		}
		body.WriteString(`<?xml version="1.0" encoding="utf-8"?><` + report + ` xmlns:D="DAV:" xmlns:C="` + namespace + `">` +
			`<D:prop><D:getetag/>` + data + `</D:prop>`)
		for _, member := range hrefs[start:end] {
			u, err := url.Parse(member)
			if err != nil {
				return nil, outbound.ErrURL
			}
			requested[member] = true
			body.WriteString("<D:href>" + html.EscapeString(u.EscapedPath()) + "</D:href>")
		}
		body.WriteString(`</` + report + `>`)
		resp, final, err := c.do(ctx, "REPORT", target, "1", body.String())
		if err != nil {
			return nil, err
		}
		ms, err := readMultistatus(resp)
		if err != nil {
			return nil, err
		}
		for _, r := range ms.Responses {
			if len(r.Hrefs) == 0 {
				continue
			}
			u, err := resolve(final, r.Hrefs[0])
			if err != nil || !requested[u.String()] {
				continue // Only objects this request asked for.
			}
			p := r.props()
			data := p.CalendarData
			if pillar == PillarContacts {
				data = p.AddressData
			}
			if data == nil {
				continue // Removed between listing and fetch; the next sync sees it.
			}
			result = append(result, Object{Href: u.String(), ETag: p.ETag, Data: crlf(*data)})
		}
	}
	return result, nil
}
