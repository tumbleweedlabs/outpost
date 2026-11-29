package httpapi

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// cardFilter is an RFC 6352 section 10.5 filter. Every test is evaluated
// against each instance of the named property, so a test passes when any
// instance satisfies it. test="allof" requires every test to pass.
type cardFilter struct {
	all   bool
	props []cardPropFilter
}

type cardPropFilter struct {
	name      string
	all       bool
	undefined bool
	texts     []cardTextMatch
	params    []cardParamFilter
}

type cardParamFilter struct {
	name      string
	undefined bool
	text      *cardTextMatch
}

type cardTextMatch struct {
	value     string
	negate    bool
	matchType string
	fold      func(string) string
}

func readCardTest(element dav.Element) (bool, error) {
	switch davAttribute(element, "test") {
	case "", "anyof":
		return false, nil
	case "allof":
		return true, nil
	}
	return false, davFailure{status: http.StatusBadRequest}
}

func readCardTextMatch(element dav.Element) (cardTextMatch, error) {
	match := cardTextMatch{value: element.Text, matchType: "contains"}
	if len(element.Children) != 0 {
		return match, davFailure{status: http.StatusBadRequest}
	}
	switch davAttribute(element, "collation") {
	case "", "i;unicode-casemap":
		match.fold = strings.ToLower
	case "i;ascii-casemap":
		match.fold = asciiLower
	case "i;octet":
		match.fold = func(value string) string { return value }
	default:
		return match, cardDAVError(http.StatusForbidden, "supported-collation")
	}
	switch kind := davAttribute(element, "match-type"); kind {
	case "":
	case "equals", "contains", "starts-with", "ends-with":
		match.matchType = kind
	default:
		return match, cardDAVError(http.StatusForbidden, "supported-filter")
	}
	switch davAttribute(element, "negate-condition") {
	case "", "no":
	case "yes":
		match.negate = true
	default:
		return match, davFailure{status: http.StatusBadRequest}
	}
	match.value = match.fold(match.value)
	return match, nil
}

func asciiLower(value string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, value)
}

func (m cardTextMatch) matches(value string) bool {
	value = m.fold(value)
	var found bool
	switch m.matchType {
	case "equals":
		found = value == m.value
	case "starts-with":
		found = strings.HasPrefix(value, m.value)
	case "ends-with":
		found = strings.HasSuffix(value, m.value)
	default:
		found = strings.Contains(value, m.value)
	}
	return found != m.negate
}

func readCardFilter(element dav.Element) (cardFilter, error) {
	var filter cardFilter
	var err error
	if filter.all, err = readCardTest(element); err != nil {
		return filter, err
	}
	unsupported := cardDAVError(http.StatusForbidden, "supported-filter")
	for _, child := range element.Children {
		if child.XMLName != cardDAVProperty("prop-filter").XMLName {
			return filter, unsupported
		}
		prop := cardPropFilter{name: strings.ToUpper(davAttribute(child, "name"))}
		if prop.name == "" {
			return filter, davFailure{status: http.StatusBadRequest}
		}
		if prop.all, err = readCardTest(child); err != nil {
			return filter, err
		}
		for _, test := range child.Children {
			switch test.XMLName {
			case cardDAVProperty("is-not-defined").XMLName:
				if len(child.Children) != 1 {
					return filter, davFailure{status: http.StatusBadRequest}
				}
				prop.undefined = true
			case cardDAVProperty("text-match").XMLName:
				match, err := readCardTextMatch(test)
				if err != nil {
					return filter, err
				}
				prop.texts = append(prop.texts, match)
			case cardDAVProperty("param-filter").XMLName:
				param := cardParamFilter{name: strings.ToUpper(davAttribute(test, "name"))}
				if param.name == "" || len(test.Children) > 1 {
					return filter, davFailure{status: http.StatusBadRequest}
				}
				if len(test.Children) == 1 {
					switch inner := test.Children[0]; inner.XMLName {
					case cardDAVProperty("is-not-defined").XMLName:
						param.undefined = true
					case cardDAVProperty("text-match").XMLName:
						match, err := readCardTextMatch(inner)
						if err != nil {
							return filter, err
						}
						param.text = &match
					default:
						return filter, unsupported
					}
				}
				prop.params = append(prop.params, param)
			default:
				return filter, unsupported
			}
		}
		filter.props = append(filter.props, prop)
	}
	return filter, nil
}

func (f cardFilter) matches(card string) bool {
	if len(f.props) == 0 {
		return true
	}
	properties := contacts.Properties(card)
	for _, prop := range f.props {
		if prop.matches(properties) != f.all {
			return !f.all
		}
	}
	return f.all
}

func (f cardPropFilter) matches(properties []contacts.Property) bool {
	var instances []contacts.Property
	for _, property := range properties {
		if property.Name == f.name {
			instances = append(instances, property)
		}
	}
	if f.undefined {
		return len(instances) == 0
	}
	if len(instances) == 0 {
		return false
	}
	tests := len(f.texts) + len(f.params)
	if tests == 0 {
		return true
	}
	passed := 0
	for _, text := range f.texts {
		for _, instance := range instances {
			if text.matches(instance.Value) {
				passed++
				break
			}
		}
	}
	for _, param := range f.params {
		for _, instance := range instances {
			if param.matches(instance) {
				passed++
				break
			}
		}
	}
	if f.all {
		return passed == tests
	}
	return passed > 0
}

func (f cardParamFilter) matches(property contacts.Property) bool {
	values, defined := property.Params[f.name]
	switch {
	case f.undefined:
		return !defined
	case !defined:
		return false
	case f.text == nil:
		return true
	}
	for _, value := range values {
		if f.text.matches(value) {
			return true
		}
	}
	return false
}

func (d cardDAVRequest) queryAddressBook(requestCtx context.Context, q *sqlcgen.Queries, book sqlcgen.AddressBook, doc dav.Element, depth string) (_ dav.MultiStatus, err error) {
	const queryTimeout = 5 * time.Second
	const maxMetadataMatches = 4096
	const maxCardScanBytes = 128 << 20

	ctx, cancel := context.WithTimeout(requestCtx, queryTimeout)
	defer cancel()
	defer func() {
		if ctx.Err() == context.DeadlineExceeded && requestCtx.Err() == nil {
			err = davReportLimit()
		}
	}()
	var out dav.MultiStatus
	switch depth {
	case "", "0", "1", "infinity":
	default:
		return out, davFailure{status: http.StatusBadRequest}
	}
	req, children, err := cardReportProperties(doc)
	if err != nil {
		return out, err
	}
	var filter *cardFilter
	var limit int64
	for _, child := range children {
		switch {
		case child.XMLName == cardDAVProperty("filter").XMLName && filter == nil:
			parsed, err := readCardFilter(child)
			if err != nil {
				return out, err
			}
			filter = &parsed
		case child.XMLName == cardDAVProperty("limit").XMLName && limit == 0 && len(child.Children) == 1 &&
			child.Children[0].XMLName == cardDAVProperty("nresults").XMLName && len(child.Children[0].Children) == 0:
			n, err := strconv.ParseInt(strings.TrimSpace(child.Children[0].Text), 10, 64)
			if err != nil || n <= 0 {
				return out, davFailure{status: http.StatusBadRequest}
			}
			limit = n
		default:
			return out, davFailure{status: http.StatusBadRequest}
		}
	}
	if filter == nil {
		return out, davFailure{status: http.StatusBadRequest}
	}
	_, withData := req.Requested(addressDataName)
	maxMatches := maxMetadataMatches
	if withData {
		maxMatches = maxDAVReportMembers
	}
	var returnBytes, scannedBytes int
	truncated := false
	add := func(href string, object davAddressObject) error {
		card := object.card()
		scannedBytes += len(card)
		if scannedBytes > maxCardScanBytes {
			return davReportLimit()
		}
		if !filter.matches(card) {
			return nil
		}
		if limit != 0 && int64(len(out.Responses)) == limit {
			truncated = true
			return nil
		}
		if withData {
			returnBytes += len(card)
		}
		if len(out.Responses) == maxMatches || returnBytes > maxDAVReportData {
			return davReportLimit()
		}
		out.Responses = append(out.Responses, d.reportCard(req, href, object))
		return nil
	}
	if d.target.kind == davCardResource {
		object, err := d.object(ctx, q, book.ID)
		if err != nil {
			return out, err
		}
		return out, add(d.target.href, object)
	}
	if depth == "" || depth == "0" {
		return out, nil
	}
	const batch = 16
	args := sqlcgen.ListDAVAddressQuerySourcesParams{WorkspaceID: book.WorkspaceID, AddressBookID: book.ID, PageSize: batch}
	for !truncated {
		rows, err := q.ListDAVAddressQuerySources(ctx, args)
		if err != nil {
			return out, err
		}
		for _, row := range rows {
			object := davAddressObject{contact: sqlcgen.Contact{ID: row.ID, Version: row.Version, Card: row.Card}}
			if strings.HasPrefix(row.ID, string(id.PrefixContactGroup)+"_") {
				object = davAddressObject{group: sqlcgen.ContactGroup{ID: row.ID, Version: row.Version, Card: row.Card}}
			}
			if err := add(d.target.href+url.PathEscape(row.Name), object); err != nil {
				return out, err
			}
			if truncated {
				break
			}
			args.AfterID = row.ID
		}
		if len(rows) < batch {
			break
		}
	}
	if truncated {
		// RFC 6352 section 8.6.1 reports a client-limited result on the request URI.
		out.Responses = append(out.Responses, dav.StatusResponse(d.target.href, http.StatusInsufficientStorage, dav.Property("number-of-matches-within-limits")))
	}
	return out, ctx.Err()
}
