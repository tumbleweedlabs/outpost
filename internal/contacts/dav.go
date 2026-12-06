package contacts

import (
	"errors"
	"strings"
)

// ErrDAVAddressData reports a CardDAV body that is not one valid vCard with a UID.
var ErrDAVAddressData = errors.New("expected one vCard 3.0 or 4.0 address object with a UID")

// InspectDAV validates one CardDAV address object. The returned entry keeps the
// exact card bytes. A body may only add a byte-order mark or surrounding blank
// lines, which are not part of the stored card.
func InspectDAV(raw string) (ImportEntry, error) {
	if len(raw) > MaxCardBytes {
		return ImportEntry{}, ErrDAVAddressData
	}
	entries, err := ParseImport(raw)
	if err != nil || len(entries) != 1 || entries[0].Card == "" || entries[0].UID == "" {
		return ImportEntry{}, ErrDAVAddressData
	}
	return entries[0], nil
}

// InspectDAVGroup projects a CardDAV group card and validates its name the same
// way the browser does.
func InspectDAVGroup(card string) (GroupCard, error) {
	projected, err := ParseGroupCard(card)
	if err == nil {
		projected.Name, err = ValidateGroupName(projected.Name)
	}
	if err != nil {
		return projected, ErrDAVAddressData
	}
	return projected, nil
}

// Property is one unfolded vCard content line.
type Property struct {
	Name   string
	Group  string // lower case, without its dot; empty when ungrouped
	Params map[string][]string
	Value  string // unescaped
	Raw    string // the value as written, still escaped
	Line   string // the whole unfolded line, without its line break
}

// Properties lists the content lines of a stored card, excluding its
// boundaries. Names and parameter names are upper case, group prefixes are
// split off into Group, and text values are unescaped.
func Properties(card string) []Property {
	var out []Property
	for line := range cardLines(card) {
		head, group, kind, value := property(line)
		if head == "" || kind == "BEGIN" || kind == "END" {
			continue
		}
		prop := Property{Name: kind, Group: group, Value: unescape.Replace(value), Raw: value,
			Line: strings.TrimSuffix(strings.TrimSuffix(unfold.Replace(line), "\n"), "\r")}
		for _, param := range splitParameters(head)[1:] {
			key, values, found := strings.Cut(param, "=")
			key = strings.ToUpper(strings.TrimSpace(key))
			if prop.Params == nil {
				prop.Params = map[string][]string{}
			}
			if !found {
				// vCard 2.1 style bare TYPE values, still seen in some clients.
				prop.Params["TYPE"] = append(prop.Params["TYPE"], key)
				continue
			}
			for _, v := range splitValue(values, ',') {
				prop.Params[key] = append(prop.Params[key], strings.Trim(v, `"`))
			}
		}
		out = append(out, prop)
	}
	return out
}

// UnescapeText reads a vCard text value.
func UnescapeText(value string) string {
	return unescape.Replace(value)
}

// SplitText splits a structured or list value, such as N, ADR or NICKNAME,
// at unescaped separators and unescapes each part.
func SplitText(value string, separator byte) []string {
	parts := splitValue(value, separator)
	for i, part := range parts {
		parts[i] = unescape.Replace(part)
	}
	return parts
}
