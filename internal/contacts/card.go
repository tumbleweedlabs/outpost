// Package contacts owns the canonical vCard and its editable projection.
package contacts

import (
	"errors"
	"fmt"
	"iter"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

type Fields struct {
	DisplayName  string `json:"display_name,omitempty"`
	Department   string `json:"department,omitempty" maxLength:"512"`
	NameSuffix   string `json:"name_suffix,omitempty" maxLength:"512"`
	NamePrefix   string `json:"name_prefix,omitempty" maxLength:"512"`
	MiddleName   string `json:"middle_name,omitempty" maxLength:"512"`
	FirstName    string `json:"first_name" maxLength:"512"`
	LastName     string `json:"last_name" maxLength:"512"`
	Organization string `json:"organization" maxLength:"512"`
}

type Detail struct {
	Line    int      `json:"line" minimum:"-1"`
	Kind    string   `json:"kind" enum:"EMAIL,TEL,ADR,URL,BDAY,ANNIVERSARY,IMPP,X-SOCIALPROFILE,NOTE,TITLE,NICKNAME"`
	Label   string   `json:"label" maxLength:"128"`
	Value   string   `json:"value" maxLength:"4000"`
	Address *Address `json:"address,omitempty"`
	// OtherDate distinguishes an Apple X-ABDATE from a standard anniversary.
	OtherDate bool `json:"other_date,omitempty"`
}

// Address follows the vCard ADR component order.
type Address struct {
	POBox      string `json:"po_box,omitempty" maxLength:"4000"`
	Extended   string `json:"extended,omitempty" maxLength:"4000"`
	Street     string `json:"street,omitempty" maxLength:"4000"`
	Locality   string `json:"locality,omitempty" maxLength:"4000"`
	Region     string `json:"region,omitempty" maxLength:"4000"`
	PostalCode string `json:"postal_code,omitempty" maxLength:"4000"`
	Country    string `json:"country,omitempty" maxLength:"4000"`
}

func (a *Address) components() []*string {
	return []*string{&a.POBox, &a.Extended, &a.Street, &a.Locality, &a.Region, &a.PostalCode, &a.Country}
}

type Edit struct {
	// Photo is a base64 JPEG or PNG data URI. An empty string removes it.
	Photo        *string  `json:"photo,omitempty" doc:"A cropped JPEG or PNG data URI. Omit to preserve the photo or send an empty string to remove it."`
	Department   *string  `json:"department,omitempty" maxLength:"512"`
	NameSuffix   *string  `json:"name_suffix,omitempty" maxLength:"512"`
	NamePrefix   *string  `json:"name_prefix,omitempty" maxLength:"512"`
	MiddleName   *string  `json:"middle_name,omitempty" maxLength:"512"`
	FirstName    *string  `json:"first_name,omitempty" maxLength:"512"`
	LastName     *string  `json:"last_name,omitempty" maxLength:"512"`
	Organization *string  `json:"organization,omitempty" maxLength:"512"`
	Details      []Detail `json:"details,omitempty" maxItems:"100"`
}

var unfold = strings.NewReplacer("\r\n ", "", "\r\n\t", "", "\n ", "", "\n\t", "")
var unescape = strings.NewReplacer(`\n`, "\n", `\N`, "\n", `\,`, ",", `\;`, ";", `\\`, `\`)
var escape = strings.NewReplacer(`\`, `\\`, "\r\n", `\n`, "\r", `\n`, "\n", `\n`, ",", `\,`, ";", `\;`)

// cardLines keeps each folded property in one slice of the original card.
func cardLines(card string) iter.Seq[string] {
	return func(yield func(string) bool) {
		start, end := 0, 0
		for line := range strings.SplitAfterSeq(card, "\n") {
			if line == "" {
				break
			}
			if end > start && line[0] != ' ' && line[0] != '\t' {
				if !yield(card[start:end]) {
					return
				}
				start = end
			}
			end += len(line)
		}
		if end > start {
			yield(card[start:end])
		}
	}
}

func physicalLines(card string) []string {
	return slices.Collect(cardLines(card))
}

func property(line string) (head, group, kind, value string) {
	line = strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
	line = unfold.Replace(line)
	// Parameter values may contain quoted colons.
	quoted := false
	for i, r := range line {
		if r == '"' {
			quoted = !quoted
		}
		if r == ':' && !quoted {
			head, value = line[:i], line[i+1:]
			break
		}
	}
	name, _, _ := strings.Cut(head, ";")
	if prefix, rest, ok := strings.Cut(name, "."); ok {
		group, name = prefix, rest
	}
	return head, strings.ToLower(group), strings.ToUpper(name), value
}

func components(value string) []string {
	return splitValue(value, ';')
}

func splitValue(value string, separator byte) []string {
	var out []string
	start := 0
	for i := 0; i < len(value); i++ {
		switch value[i] {
		case '\\':
			i++
		case separator:
			out = append(out, value[start:i])
			start = i + 1
		}
	}
	return append(out, value[start:])
}

func editable(kind string) bool {
	switch kind {
	case "EMAIL", "TEL", "ADR", "URL", "BDAY", "ANNIVERSARY", "IMPP", "X-SOCIALPROFILE", "NOTE", "TITLE", "NICKNAME":
		return true
	}
	return false
}

// FormattedName reads the first complete FN property from a card or its header.
func FormattedName(card string) string {
	for line := range cardLines(card) {
		if !strings.HasSuffix(line, "\n") {
			break
		}
		if _, _, kind, value := property(line); kind == "FN" && value != "" {
			return unescape.Replace(value)
		}
	}
	return ""
}

// ListLine holds what the Contacts list shows for a card: its formatted
// name and the first email address and phone number.
type ListLine struct {
	Name, Email, Phone string
}

// ReadListLine reads a ListLine from the start of a card. It stops at the
// first incomplete line, so a truncated card header gives what it holds.
func ReadListLine(card string) ListLine {
	var out ListLine
	for line := range cardLines(card) {
		if !strings.HasSuffix(line, "\n") {
			break
		}
		_, _, kind, value := property(line)
		if value == "" {
			continue
		}
		switch {
		case kind == "FN" && out.Name == "":
			out.Name = unescape.Replace(value)
		case kind == "EMAIL" && out.Email == "":
			out.Email = unescape.Replace(value)
		case kind == "TEL" && out.Phone == "":
			phone := unescape.Replace(value)
			if len(phone) >= len("tel:") && strings.EqualFold(phone[:len("tel:")], "tel:") {
				phone = phone[len("tel:"):]
			}
			out.Phone = phone
		}
	}
	return out
}

func Project(card string) (Fields, []Detail) {
	var fields Fields
	details := []Detail{}
	labels := map[string]string{}
	lines := physicalLines(card)
	for _, line := range lines {
		_, group, kind, value := property(line)
		if group != "" && kind == "X-ABLABEL" {
			labels[group] = unescape.Replace(value)
		}
	}
	version := cardVersion(lines)
	hasOrganization := false
	for i, line := range lines {
		head, group, kind, value := property(line)
		otherDate := kind == "X-ABDATE"
		if kind == "X-ANNIVERSARY" || otherDate {
			kind = "ANNIVERSARY"
		} else if version == "3.0" && kind == "ANNIVERSARY" {
			continue
		}
		switch {
		case kind == "FN" && fields.DisplayName == "":
			fields.DisplayName = unescape.Replace(value)
		case kind == "N":
			parts := components(value)
			names := []*string{&fields.LastName, &fields.FirstName, &fields.MiddleName, &fields.NamePrefix, &fields.NameSuffix}
			for i, target := range names {
				if i < len(parts) {
					*target = unescape.Replace(parts[i])
				}
			}
		case kind == "ORG" && !hasOrganization:
			hasOrganization = true
			parts := components(value)
			fields.Organization = unescape.Replace(parts[0])
			if len(parts) > 1 {
				fields.Department = unescape.Replace(parts[1])
			}
		case editable(kind):
			label := labels[group]
			if label == "" {
				label = typeLabel(head)
			}
			detail := Detail{Line: i, Kind: kind, Label: label, OtherDate: otherDate}
			if kind == "ADR" {
				detail.Address = &Address{}
				parts := components(value)
				for j, target := range detail.Address.components() {
					if j < len(parts) {
						*target = unescape.Replace(parts[j])
					}
				}
			} else {
				detail.Value = unescape.Replace(value)
			}
			details = append(details, detail)
		}
	}
	return fields, details
}

func cardVersion(lines []string) string {
	for _, line := range lines {
		if _, _, kind, value := property(line); kind == "VERSION" {
			return value
		}
	}
	return ""
}

// splitParameters splits a property head without breaking quoted parameter values.
func splitParameters(head string) []string {
	var parts []string
	start, quoted := 0, false
	for i, r := range head {
		switch r {
		case '"':
			quoted = !quoted
		case ';':
			if !quoted {
				parts = append(parts, head[start:i])
				start = i + 1
			}
		}
	}
	return append(parts, head[start:])
}

func typeLabel(head string) string {
	var labels []string
	for _, param := range splitParameters(head)[1:] {
		key, value, _ := strings.Cut(param, "=")
		if !strings.EqualFold(key, "TYPE") {
			continue
		}
		for _, label := range strings.Split(value, ",") {
			label = strings.Trim(label, `"`)
			switch strings.ToLower(label) {
			case "", "internet", "pref":
				continue
			case "home":
				label = "Home"
			case "work":
				label = "Work"
			case "cell":
				label = "Mobile"
			case "voice":
				label = "Voice"
			case "fax":
				label = "Fax"
			}
			labels = append(labels, label)
		}
	}
	return strings.Join(labels, ", ")
}

func removeTypeLabel(params []string) string {
	kept := params[:1]
	for _, param := range params[1:] {
		key, value, _ := strings.Cut(param, "=")
		if !strings.EqualFold(key, "TYPE") {
			kept = append(kept, param)
			continue
		}
		var metadata []string
		for _, part := range strings.Split(value, ",") {
			// These TYPE values express transport and preference in vCard 3.0.
			part = strings.Trim(part, `"`)
			switch strings.ToLower(part) {
			case "internet", "pref":
				metadata = append(metadata, part)
			}
		}
		if len(metadata) > 0 {
			kept = append(kept, key+"="+strings.Join(metadata, ","))
		}
	}
	return strings.Join(kept, ";")
}

func valueType(head string) string {
	for _, parameter := range splitParameters(head)[1:] {
		key, value, _ := strings.Cut(parameter, "=")
		if strings.EqualFold(key, "VALUE") {
			return strings.ToLower(strings.Trim(value, "\""))
		}
	}
	return ""
}

func detailValue(version, head, kind, value string) (string, error) {
	valueKind := valueType(head)
	if kind == "TEL" && valueKind == "uri" {
		if strings.ContainsAny(value, "\r\n") {
			return "", errors.New("enter the contact detail on one line")
		}
		if !strings.Contains(value, ":") {
			value = "tel:" + value
		}
		if strings.HasPrefix(strings.ToLower(value), "tel:") {
			subscriber, parameters, hasParameters := strings.Cut(value, ";")
			value = strings.Join(strings.Fields(subscriber), "")
			if hasParameters {
				value += ";" + parameters
			}
		}
		if strings.ContainsFunc(value, unicode.IsSpace) {
			return "", errors.New("the phone URI contains whitespace")
		}
	}
	switch {
	case kind == "URL", kind == "IMPP", kind == "X-SOCIALPROFILE", kind == "TEL" && valueKind == "uri":
		if strings.ContainsAny(value, "\r\n") {
			return "", errors.New("enter the contact detail on one line")
		}
		return value, nil
	case kind == "BDAY", kind == "ANNIVERSARY":
		if version != "3.0" && valueKind == "text" {
			return escape.Replace(value), nil
		}
		_, _, propertyKind, _ := property(head + ":")
		extendedDate := version == "3.0" || propertyKind == "X-ANNIVERSARY" || propertyKind == "X-ABDATE"
		for _, layout := range []string{"2006-01-02", "20060102"} {
			if parsed, err := time.Parse(layout, value); err == nil {
				if extendedDate {
					return parsed.Format("2006-01-02"), nil
				}
				return parsed.Format("20060102"), nil
			}
		}
		if !extendedDate {
			if parsed, err := time.Parse("--0102", value); err == nil {
				return parsed.Format("--0102"), nil
			}
		}
		return "", errors.New("enter a date as YYYY-MM-DD")
	}
	return escape.Replace(value), nil
}

func patchAddress(value string, before, after *Address) string {
	parts := components(value)
	oldComponents, newComponents := before.components(), after.components()
	for len(parts) < len(newComponents) {
		parts = append(parts, "")
	}
	for i, next := range newComponents {
		if *next != *oldComponents[i] {
			parts[i] = escape.Replace(*next)
		}
	}
	return strings.Join(parts, ";")
}

func NewCard(uid string) string {
	return "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:" + uid + "\r\nFN:\r\nN:;;;;\r\nEND:VCARD\r\n"
}

func fold(line, lineEnding string) string {
	var out strings.Builder
	width := 75
	for len(line) > width {
		cut := width
		for !utf8.RuneStart(line[cut]) {
			cut--
		}
		out.WriteString(line[:cut])
		out.WriteString(lineEnding)
		out.WriteByte(' ')
		line = line[cut:]
		width = 74
	}
	out.WriteString(line)
	out.WriteString(lineEnding)
	return out.String()
}

// Patch replaces only explicitly edited properties. Physical lines (including
// continuations and parameter spelling) for untouched properties stay intact.
func Patch(card string, edit Edit) (string, error) {
	if !utf8.ValidString(card) {
		return "", errors.New("canonical vCards must be encoded in UTF-8")
	}
	lines := physicalLines(card)
	if len(lines) < 2 {
		return "", errors.New("invalid canonical card")
	}
	_, _, end, _ := property(lines[len(lines)-1])
	if end != "END" {
		return "", errors.New("invalid canonical card ending")
	}
	lineEnding := "\r\n"
	if !strings.HasSuffix(lines[0], lineEnding) {
		lineEnding = "\n"
	}
	foldLine := func(line string) string { return fold(line, lineEnding) }
	fields, details := Project(card)
	original := map[int]Detail{}
	groups := map[string]int{}
	groupLabels := map[string][]int{}
	for _, d := range details {
		original[d.Line] = d
	}
	for i, line := range lines {
		_, group, kind, _ := property(line)
		if group == "" {
			continue
		}
		if kind == "X-ABLABEL" {
			groupLabels[group] = append(groupLabels[group], i)
		} else {
			groups[group]++
		}
	}
	nameChanged := edit.LastName != nil || edit.FirstName != nil || edit.MiddleName != nil || edit.NamePrefix != nil || edit.NameSuffix != nil
	orgChanged := edit.Organization != nil || edit.Department != nil
	var oldNickname string
	if fields.DisplayName != "" && fields.Organization == "" && formattedPersonalName(fields, Edit{}) == "" {
		oldNickname = nicknameFromLines(lines)
	}
	nicknameChanged := false
	version := cardVersion(lines)
	var additions []string
	used := map[int]bool{}
	touchedGroups := map[string]bool{}
	if edit.Photo != nil {
		if *edit.Photo != "" {
			line, err := photoProperty(*edit.Photo, version)
			if err != nil {
				return "", err
			}
			additions = append(additions, foldLine(line))
		}
		for i, line := range lines {
			_, group, kind, _ := property(line)
			if kind != "PHOTO" {
				continue
			}
			lines[i] = ""
			if group != "" {
				groups[group]--
				touchedGroups[group] = true
			}
		}
	}
	for _, detail := range edit.Details {
		if !editable(detail.Kind) || (detail.OtherDate && detail.Kind != "ANNIVERSARY") {
			return "", errors.New("unsupported contact detail")
		}
		if (detail.Kind == "ADR" && detail.Value != "") || (detail.Kind != "ADR" && detail.Address != nil) {
			return "", errors.New("use address components for a postal address")
		}
		prev := original[detail.Line]
		head, group, rawValue := detail.Kind, "", ""
		if detail.Line < 0 {
			switch {
			case detail.OtherDate:
				head = "X-ABDATE"
			case version == "3.0" && detail.Kind == "ANNIVERSARY":
				head = "X-ANNIVERSARY"
			case version == "4.0" && detail.Kind == "TEL" && strings.HasPrefix(strings.ToLower(detail.Value), "tel:"):
				head = "TEL;VALUE=uri"
			}
		}
		if detail.Line >= 0 {
			if prev.Kind != detail.Kind || used[detail.Line] {
				return "", errors.New("invalid detail reference")
			}
			used[detail.Line] = true
			head, group, _, rawValue = property(lines[detail.Line])
		}
		valueChanged := detail.Value != prev.Value
		if detail.Kind == "ADR" {
			valueChanged = detail.Address != nil && (prev.Address == nil || *detail.Address != *prev.Address)
		}
		remove := detail.Value == ""
		if detail.Kind == "ADR" {
			remove = detail.Address == nil || *detail.Address == (Address{})
		}
		if detail.Kind == "NICKNAME" && valueChanged {
			nicknameChanged = true
		}
		if remove {
			if detail.Line >= 0 {
				lines[detail.Line] = ""
				if group != "" {
					groups[group]--
					touchedGroups[group] = true
				}
			}
			continue
		}
		labelChanged := detail.Label != prev.Label
		newHead := head
		if labelChanged {
			switch {
			case group != "" && groups[group] == 1 && detail.Label != "":
				indexes := groupLabels[group]
				if len(indexes) > 0 {
					index := indexes[len(indexes)-1]
					labelHead, _, _, _ := property(lines[index])
					lines[index] = foldLine(labelHead + ":" + escape.Replace(detail.Label))
				} else {
					groupName, _, _ := strings.Cut(head, ".")
					additions = append(additions, foldLine(groupName+".X-ABLABEL:"+escape.Replace(detail.Label)))
				}
			default:
				if group != "" {
					groups[group]--
					touchedGroups[group] = true
					_, newHead, _ = strings.Cut(head, ".")
				}
				if detail.Label == "" {
					// Remove the native label too so it does not resurface as the fallback.
					params := splitParameters(newHead)
					newHead = removeTypeLabel(params)
				} else {
					for i := 1; ; i++ {
						next := fmt.Sprintf("item%d", i)
						if groups[next] == 0 && len(groupLabels[next]) == 0 && !touchedGroups[next] {
							groups[next]++
							newHead = next + "." + newHead
							additions = append(additions, foldLine(next+".X-ABLABEL:"+escape.Replace(detail.Label)))
							break
						}
					}
				}
			}
		}
		if detail.Line >= 0 && !valueChanged && newHead == head {
			continue
		}
		if valueChanged {
			if detail.Kind == "ADR" {
				old := prev.Address
				if old == nil {
					old = &Address{}
				}
				rawValue = patchAddress(rawValue, old, detail.Address)
			} else {
				var err error
				rawValue, err = detailValue(version, head, detail.Kind, detail.Value)
				if err != nil {
					return "", err
				}
			}
		}
		if detail.Line >= 0 {
			lines[detail.Line] = foldLine(newHead + ":" + rawValue)
		} else {
			additions = append(additions, foldLine(newHead+":"+rawValue))
		}
	}
	for group := range touchedGroups {
		if groups[group] == 0 {
			for _, index := range groupLabels[group] {
				lines[index] = ""
			}
		}
	}

	var output strings.Builder
	pendingName, pendingOrg := nameChanged, orgChanged
	nameParts := []*string{edit.LastName, edit.FirstName, edit.MiddleName, edit.NamePrefix, edit.NameSuffix}
	orgParts := []*string{edit.Organization, edit.Department}
	var formattedName string
	if nameChanged || edit.Organization != nil || nicknameChanged {
		name := formattedPersonalName(fields, edit)
		org := fields.Organization
		if edit.Organization != nil {
			org = strings.TrimSpace(*edit.Organization)
		}
		nicknameWasDisplayName := fields.DisplayName == "" || fields.DisplayName == oldNickname
		if nameChanged || (name == "" && (edit.Organization != nil || (org == "" && nicknameChanged && nicknameWasDisplayName))) {
			display := name
			if display == "" {
				display = org
			}
			if display == "" {
				display = nicknameFromLines(lines)
			}
			if display == "" {
				display = nicknameFromLines(additions)
			}
			if display == "" {
				return "", errors.New("enter a name, nickname, or organization")
			}
			formattedName = escape.Replace(display)
		}
	}
	for _, line := range lines[:len(lines)-1] {
		head, _, kind, value := property(line)
		switch {
		case kind == "N" && pendingName:
			output.WriteString(foldLine(head + ":" + patchComponents(value, nameParts)))
			pendingName = false
		case kind == "ORG" && pendingOrg:
			output.WriteString(foldLine(head + ":" + patchComponents(value, orgParts)))
			pendingOrg = false
		case kind == "FN" && formattedName != "":
			output.WriteString(foldLine(head + ":" + formattedName))
			formattedName = ""
		default:
			output.WriteString(line)
		}
	}
	if pendingName {
		output.WriteString(foldLine("N:" + patchComponents("", nameParts)))
	}
	if formattedName != "" {
		output.WriteString(foldLine("FN:" + formattedName))
	}
	if pendingOrg {
		output.WriteString(foldLine("ORG:" + patchComponents("", orgParts)))
	}
	for _, line := range additions {
		output.WriteString(line)
	}
	output.WriteString(lines[len(lines)-1])
	return output.String(), nil
}

func formattedPersonalName(fields Fields, edit Edit) string {
	parts := []struct {
		original string
		edit     *string
	}{
		{fields.NamePrefix, edit.NamePrefix},
		{fields.FirstName, edit.FirstName},
		{fields.MiddleName, edit.MiddleName},
		{fields.LastName, edit.LastName},
		{fields.NameSuffix, edit.NameSuffix},
	}
	var name []string
	for _, part := range parts {
		value := part.original
		if part.edit != nil {
			value = *part.edit
		}
		if value = strings.TrimSpace(value); value != "" {
			name = append(name, value)
		}
	}
	return strings.Join(name, " ")
}

func nicknameFromLines(lines []string) string {
	for _, line := range lines {
		if _, _, kind, value := property(line); kind == "NICKNAME" {
			for _, nickname := range splitValue(value, ',') {
				if name := strings.TrimSpace(unescape.Replace(nickname)); name != "" {
					return name
				}
			}
		}
	}
	return ""
}

func patchComponents(value string, edits []*string) string {
	parts := components(value)
	for len(parts) < len(edits) {
		parts = append(parts, "")
	}
	for i, edit := range edits {
		if edit != nil {
			parts[i] = escape.Replace(strings.TrimSpace(*edit))
		}
	}
	return strings.Join(parts, ";")
}
