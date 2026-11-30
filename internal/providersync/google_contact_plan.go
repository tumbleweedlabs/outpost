package providersync

import (
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
)

// Writing a Contact to Google Contacts. Outpost compares the card it built
// from Google's copy with the local card, one People API field at a time, and
// sends only the fields that differ, named in the update mask. Google keeps
// every field the mask leaves out, including the ones Outpost does not map.
// Within a field that changed, an entry the local card still has unchanged
// is sent back exactly as Google stored it, so its unmapped details survive.
// Card properties Google has no field for are not sent; after the change
// Outpost shows Google's copy.

// GoogleContactUpdate is the People API change for one local card.
type GoogleContactUpdate struct {
	Mask []string       // updatePersonFields
	Body map[string]any // the person to send, with its etag
}

// Empty reports whether Google already has the card.
func (u GoogleContactUpdate) Empty() bool { return len(u.Mask) == 0 }

// personField is one People API person field and the card properties that
// carry it.
type personField struct {
	name  string
	props []string
}

var personFields = []personField{
	{"names", []string{"N", "FN"}},
	{"nicknames", []string{"NICKNAME"}},
	{"organizations", []string{"ORG", "TITLE"}},
	{"emailAddresses", []string{"EMAIL"}},
	{"phoneNumbers", []string{"TEL"}},
	{"addresses", []string{"ADR"}},
	{"urls", []string{"URL"}},
	{"imClients", []string{"IMPP"}},
	{"birthdays", []string{"BDAY"}},
	{"events", []string{"ANNIVERSARY", "X-ANNIVERSARY", "X-ABDATE"}},
	{"relations", []string{"RELATED"}},
	{"biographies", []string{"NOTE"}},
	{"memberships", []string{"X-GOOGLE-GROUP"}},
}

// cardProp is one property of a vCard.
type cardProp struct {
	group, name string
	params      map[string][]string // upper-case names
	value       string              // as written, still escaped
	label       string              // the X-ABLABEL of its group
}

func (p cardProp) text() string { return unescapeText(p.value) }

func (p cardProp) types() []string {
	var out []string
	for _, value := range p.params["TYPE"] {
		for _, t := range strings.Split(value, ",") {
			t = strings.ToLower(strings.Trim(t, `"`))
			switch t {
			case "", "internet", "pref", "voice":
				continue
			}
			out = append(out, t)
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

func (p cardProp) preferred() bool {
	for _, value := range p.params["TYPE"] {
		for _, t := range strings.Split(value, ",") {
			if strings.EqualFold(strings.Trim(t, `"`), "pref") {
				return true
			}
		}
	}
	return slices.Contains(p.params["PREF"], "1")
}

// parseCard reads the properties of a vCard, attaching each X-ABLABEL to the
// property in its group.
func parseCard(card string) []cardProp {
	unfolded := strings.NewReplacer("\r\n ", "", "\r\n\t", "", "\n ", "", "\n\t", "").Replace(card)
	var props []cardProp
	labels := map[string]string{}
	for _, line := range strings.Split(unfolded, "\n") {
		line = strings.TrimSuffix(line, "\r")
		head, value, ok := splitContentLine(line)
		if !ok {
			continue
		}
		parts := splitHead(head)
		name := strings.ToUpper(parts[0])
		group := ""
		if dot := strings.LastIndexByte(name, '.'); dot >= 0 {
			group, name = name[:dot], name[dot+1:]
		}
		params := map[string][]string{}
		for _, param := range parts[1:] {
			key, v, _ := strings.Cut(param, "=")
			key = strings.ToUpper(key)
			params[key] = append(params[key], strings.Trim(v, `"`))
		}
		if name == "X-ABLABEL" && group != "" {
			labels[group] = unescapeText(value)
			continue
		}
		props = append(props, cardProp{group: group, name: name, params: params, value: value})
	}
	for i := range props {
		if props[i].group != "" {
			props[i].label = labels[props[i].group]
		}
	}
	return props
}

// splitContentLine splits a line at the colon that ends its head, outside
// quoted parameter values.
func splitContentLine(line string) (string, string, bool) {
	quoted := false
	for i, r := range line {
		switch r {
		case '"':
			quoted = !quoted
		case ':':
			if !quoted {
				return line[:i], line[i+1:], i > 0
			}
		}
	}
	return "", "", false
}

func splitHead(head string) []string {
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

func unescapeText(value string) string {
	var out strings.Builder
	for i := 0; i < len(value); i++ {
		if value[i] != '\\' || i+1 == len(value) {
			out.WriteByte(value[i])
			continue
		}
		i++
		switch value[i] {
		case 'n', 'N':
			out.WriteByte('\n')
		default:
			out.WriteByte(value[i])
		}
	}
	return out.String()
}

// splitComponents splits a structured value such as N or ADR at unescaped
// semicolons and unescapes each part.
func splitComponents(value string, sep byte) []string {
	var parts []string
	var current strings.Builder
	for i := 0; i < len(value); i++ {
		switch {
		case value[i] == '\\' && i+1 < len(value):
			current.WriteByte(value[i])
			current.WriteByte(value[i+1])
			i++
		case value[i] == sep:
			parts = append(parts, unescapeText(current.String()))
			current.Reset()
		default:
			current.WriteByte(value[i])
		}
	}
	return append(parts, unescapeText(current.String()))
}

// cardEntry is one entry of a person field as a card shows it: its
// properties and a key that is equal for entries Google stores alike.
type cardEntry struct {
	key   string
	props []cardProp
}

// fieldEntries groups the properties of one person field into entries.
func fieldEntries(field personField, props []cardProp) []cardEntry {
	var mine []cardProp
	for _, p := range props {
		if slices.Contains(field.props, p.name) {
			mine = append(mine, p)
		}
	}
	switch field.name {
	case "names":
		return nameEntries(props)
	case "organizations":
		var orgs, titles []cardProp
		for _, p := range mine {
			if p.name == "ORG" {
				orgs = append(orgs, p)
			} else {
				titles = append(titles, p)
			}
		}
		var out []cardEntry
		for i := range max(len(orgs), len(titles)) {
			var entry []cardProp
			if i < len(orgs) {
				entry = append(entry, orgs[i])
			}
			if i < len(titles) {
				entry = append(entry, titles[i])
			}
			out = append(out, cardEntry{key: entryKey(entry), props: entry})
		}
		return out
	case "birthdays", "biographies":
		if len(mine) > 1 {
			mine = mine[:1] // A card has one birthday and one note.
		}
	case "nicknames":
		var out []cardEntry
		for _, p := range mine {
			for _, nickname := range splitComponents(p.value, ',') {
				if nickname = strings.TrimSpace(nickname); nickname != "" {
					one := cardProp{name: "NICKNAME", value: escapeText(nickname)}
					out = append(out, cardEntry{key: entryKey([]cardProp{one}), props: []cardProp{one}})
				}
			}
		}
		return out
	}
	out := make([]cardEntry, 0, len(mine))
	for _, p := range mine {
		out = append(out, cardEntry{key: entryKey([]cardProp{p}), props: []cardProp{p}})
	}
	return out
}

// nameEntries is the card's one name, or none. Without a structured name,
// a formatted name other than the one Google would derive from the company,
// email or phone becomes Google's free-form name.
func nameEntries(props []cardProp) []cardEntry {
	var n, fn *cardProp
	for i := range props {
		switch {
		case props[i].name == "N" && n == nil:
			n = &props[i]
		case props[i].name == "FN" && fn == nil:
			fn = &props[i]
		}
	}
	if n != nil && strings.Trim(strings.Join(splitComponents(n.value, ';'), ""), " ") != "" {
		parts := splitComponents(n.value, ';')
		for len(parts) < 5 {
			parts = append(parts, "")
		}
		key := "N:" + strings.Join(parts[:5], "\x1f")
		return []cardEntry{{key: key, props: []cardProp{*n}}}
	}
	if fn == nil {
		return nil
	}
	name := strings.TrimSpace(fn.text())
	if name == "" || name == fallbackName(props) {
		return nil
	}
	return []cardEntry{{key: "FN:" + name, props: []cardProp{*fn}}}
}

// fallbackName is what Google shows for a contact without a name, as
// googleFormattedName derives it.
func fallbackName(props []cardProp) string {
	for _, name := range []string{"ORG", "EMAIL", "TEL"} {
		for _, p := range props {
			if p.name != name {
				continue
			}
			value := p.text()
			if name == "ORG" {
				value = splitComponents(p.value, ';')[0]
			}
			if value = strings.TrimSpace(value); value != "" {
				return value
			}
		}
	}
	return "Unnamed contact"
}

// entryKey identifies an entry by what Google stores for it.
func entryKey(props []cardProp) string {
	var b strings.Builder
	for _, p := range props {
		b.WriteString(p.name)
		b.WriteByte('|')
		b.WriteString(strings.Join(p.types(), ","))
		b.WriteByte('|')
		b.WriteString(strconv.FormatBool(p.preferred()))
		b.WriteByte('|')
		b.WriteString(p.label)
		b.WriteByte('|')
		switch p.name {
		case "ADR", "ORG":
			b.WriteString(strings.Join(splitComponents(p.value, ';'), "\x1f"))
		case "BDAY", "ANNIVERSARY", "X-ANNIVERSARY", "X-ABDATE":
			if date, ok := parseCardDate(p.text()); ok {
				b.WriteString(googleDate(date))
			} else {
				b.WriteString("text:" + strings.TrimSpace(p.text()))
			}
		default:
			b.WriteString(strings.TrimSpace(p.text()))
		}
		b.WriteByte('\x1e')
	}
	return b.String()
}

func entryKeys(entries []cardEntry) []string {
	keys := make([]string, 0, len(entries))
	for _, e := range entries {
		keys = append(keys, e.key)
	}
	slices.Sort(keys)
	return keys
}

// PlanGoogleContactUpdate is the change that makes Google's copy of base
// hold the local card.
func PlanGoogleContactUpdate(base GoogleContact, local string) (GoogleContactUpdate, error) {
	var raw map[string]json.RawMessage
	if len(base.Raw) > 0 {
		if err := json.Unmarshal(base.Raw, &raw); err != nil {
			return GoogleContactUpdate{}, errors.New("Outpost could not read its copy of the Google contact.")
		}
	}
	if base.ETag == "" {
		return GoogleContactUpdate{}, errors.New("Outpost has no Google version of this contact yet. Sync again to read it.")
	}
	uid := base.UID()
	baseProps := parseCard(googleContactCard(base, uid))
	localProps := parseCard(local)
	update := GoogleContactUpdate{Body: map[string]any{}}
	for _, field := range personFields {
		if field.name == "memberships" {
			// Groups are changed on Google only. A card that names fewer
			// groups, such as an imported one, leaves them as they are.
			continue
		}
		before, after := fieldEntries(field, baseProps), fieldEntries(field, localProps)
		if slices.Equal(entryKeys(before), entryKeys(after)) {
			continue
		}
		var stored []json.RawMessage
		if data, ok := raw[field.name]; ok {
			_ = json.Unmarshal(data, &stored)
		}
		value, err := buildGoogleField(field, after, stored)
		if err != nil {
			return GoogleContactUpdate{}, err
		}
		update.Mask = append(update.Mask, field.name)
		update.Body[field.name] = value
	}
	if update.Empty() {
		return update, nil
	}
	slices.Sort(update.Mask)
	versionGoogleUpdate(&update, base, raw)
	return update, nil
}

// PlanGoogleUIDKeep stores uid on person, which Google renamed, so its card
// keeps the UID it had under its old name. Client data other apps stored
// stays.
func PlanGoogleUIDKeep(person GoogleContact, uid string) (GoogleContactUpdate, error) {
	var raw map[string]json.RawMessage
	if len(person.Raw) > 0 {
		if err := json.Unmarshal(person.Raw, &raw); err != nil {
			return GoogleContactUpdate{}, errors.New("Outpost could not read its copy of the Google contact.")
		}
	}
	data := slices.DeleteFunc(slices.Clone(person.ClientData), func(d GoogleClientData) bool { return d.Key == googleUIDKey })
	update := GoogleContactUpdate{Mask: []string{"clientData"}, Body: map[string]any{
		"clientData": append(data, GoogleClientData{Key: googleUIDKey, Value: uid}),
	}}
	versionGoogleUpdate(&update, person, raw)
	return update, nil
}

// versionGoogleUpdate sends an update against base's version.
func versionGoogleUpdate(update *GoogleContactUpdate, base GoogleContact, raw map[string]json.RawMessage) {
	update.Body["etag"] = base.ETag
	// Google checks the contact source's etag, so the sources go back as
	// read. A copy without them names the contact source by the etag.
	update.Body["metadata"] = map[string]any{"sources": []map[string]string{{
		"type": "CONTACT", "id": strings.TrimPrefix(base.ResourceName, "people/"), "etag": base.ETag,
	}}}
	if data, ok := raw["metadata"]; ok {
		var metadata map[string]json.RawMessage
		if json.Unmarshal(data, &metadata) == nil && metadata["sources"] != nil {
			update.Body["metadata"] = map[string]json.RawMessage{"sources": metadata["sources"]}
		}
	}
}

// PlanGoogleContactCreate is the person to create for a local card. It
// carries the card's UID, exactly as the card writes it, as client data, so
// the contact keeps that UID when Outpost reads it back, even if the
// create's answer was lost.
func PlanGoogleContactCreate(local string) (map[string]any, error) {
	props := parseCard(local)
	uid := CardUID(local)
	if uid == "" {
		return nil, errors.New("The Contact has no UID.")
	}
	body := map[string]any{"clientData": []map[string]string{{"key": googleUIDKey, "value": uid}}}
	for _, field := range personFields {
		if field.name == "memberships" {
			// New contacts join My Contacts. Groups a copied card names may
			// belong to another account.
			continue
		}
		entries := fieldEntries(field, props)
		if len(entries) == 0 {
			continue
		}
		value, err := buildGoogleField(field, entries, nil)
		if err != nil {
			return nil, err
		}
		body[field.name] = value
	}
	return body, nil
}

// buildGoogleField builds the entries of one person field. An entry that
// matches one Google stored is sent back as stored; stored entries the card
// cannot show, such as domain memberships, are kept.
func buildGoogleField(field personField, entries []cardEntry, stored []json.RawMessage) ([]any, error) {
	type storedEntry struct {
		key  string
		data json.RawMessage
		used bool
	}
	var kept []storedEntry
	var hidden []any
	for _, data := range stored {
		key := storedEntryKey(field, data)
		if key == "" {
			hidden = append(hidden, data)
			continue
		}
		kept = append(kept, storedEntry{key: key, data: data})
	}
	out := make([]any, 0, len(entries)+len(hidden))
	for _, entry := range entries {
		reused := false
		for i := range kept {
			if !kept[i].used && kept[i].key == entry.key {
				kept[i].used, reused = true, true
				out = append(out, kept[i].data)
				break
			}
		}
		if reused {
			continue
		}
		value, ok := newGoogleEntry(field, entry)
		if !ok {
			continue
		}
		if field.name == "names" {
			// The name keeps what Google stored beside the parts Outpost edits,
			// such as phonetic spellings.
			if len(kept) > 0 {
				value = mergeStoredName(kept[0].data, value)
			} else if len(hidden) > 0 {
				value = mergeStoredName(hidden[0].(json.RawMessage), value)
				hidden = hidden[1:]
			}
		}
		out = append(out, value)
	}
	if field.name == "names" && len(out) > 1 {
		out = out[:1]
	}
	return append(out, hidden...), nil
}

// storedEntryKey is the key of one stored entry, found by building the card of
// a person with only that entry. It is empty for an entry no card shows.
func storedEntryKey(field personField, data json.RawMessage) string {
	var one GoogleContact
	fragment, err := json.Marshal(map[string]any{"resourceName": "people/x", field.name: []json.RawMessage{data}})
	if err != nil || json.Unmarshal(fragment, &one) != nil {
		return ""
	}
	entries := fieldEntries(field, parseCard(googleContactCard(one, "")))
	if len(entries) != 1 {
		return ""
	}
	return entries[0].key
}

func mergeStoredName(stored json.RawMessage, fresh map[string]any) map[string]any {
	var merged map[string]any
	if json.Unmarshal(stored, &merged) != nil || merged == nil {
		return fresh
	}
	for _, key := range []string{"displayName", "displayNameLastFirst", "unstructuredName", "familyName", "givenName", "middleName", "honorificPrefix", "honorificSuffix"} {
		delete(merged, key)
	}
	for key, value := range fresh {
		merged[key] = value
	}
	return merged
}

var (
	googleEmailTypesBack = map[string]string{"home": "home", "work": "work"}
	googlePhoneTypesBack = map[string]string{
		"home": "home", "work": "work", "cell": "mobile", "fax,home": "homeFax", "fax,work": "workFax",
		"fax": "otherFax", "pager": "pager", "cell,work": "workMobile", "pager,work": "workPager", "main": "main",
	}
	googleIMProtocols = map[string]string{
		"aim": "aim", "msnim": "msn", "ymsgr": "yahoo", "skype": "skype", "mqq": "qq", "xmpp": "jabber", "icq": "icq",
	}
)

// CardUID is the UID of a card, as the card writes it.
func CardUID(card string) string {
	for _, p := range parseCard(card) {
		if p.name == "UID" {
			return strings.TrimSpace(p.text())
		}
	}
	return ""
}

// googleType is Google's type for a property: a canonical type its label or
// vCard TYPE values name, its custom label, or a label made of its types.
func googleType(p cardProp, canonical map[string]string) string {
	if label := strings.TrimSpace(p.label); label != "" {
		if mapped, ok := canonicalLabel(label, canonical); ok {
			return mapped
		}
		return label
	}
	types := strings.Join(p.types(), ",")
	if mapped, ok := canonical[types]; ok {
		return mapped
	}
	return types // Empty for "other".
}

// canonicalLabel maps a label that names a standard type, such as "Work",
// "Mobile" or "Home, Fax" as Outpost's editor and Apple write them, to
// Google's type. "Other" is Google's default, sent as no type.
func canonicalLabel(label string, canonical map[string]string) (string, bool) {
	var tokens []string
	for _, token := range strings.FieldsFunc(strings.ToLower(label), func(r rune) bool { return r == ',' || r == ' ' }) {
		if token != "voice" && token != "internet" {
			tokens = append(tokens, token)
		}
	}
	slices.Sort(tokens)
	if len(tokens) == 1 && tokens[0] == "other" {
		return "", true
	}
	if mapped, ok := canonical[strings.Join(tokens, ",")]; ok {
		return mapped, true
	}
	joined := strings.Join(tokens, "")
	for _, mapped := range canonical {
		if strings.EqualFold(mapped, joined) {
			return mapped, true
		}
	}
	return "", false
}

func withType(entry map[string]any, t string) map[string]any {
	if t != "" {
		entry["type"] = t
	}
	return entry
}

func withPrimary(entry map[string]any, p cardProp) map[string]any {
	if p.preferred() {
		entry["metadata"] = map[string]any{"sourcePrimary": true}
	}
	return entry
}

// newGoogleEntry builds one person field entry from card properties.
func newGoogleEntry(field personField, entry cardEntry) (map[string]any, bool) {
	p := entry.props[0]
	switch field.name {
	case "names":
		if p.name == "FN" {
			return map[string]any{"unstructuredName": strings.TrimSpace(p.text())}, true
		}
		parts := splitComponents(p.value, ';')
		for len(parts) < 5 {
			parts = append(parts, "")
		}
		name := map[string]any{}
		for i, key := range []string{"familyName", "givenName", "middleName", "honorificPrefix", "honorificSuffix"} {
			if v := strings.TrimSpace(parts[i]); v != "" {
				name[key] = v
			}
		}
		return name, true
	case "nicknames":
		return map[string]any{"value": strings.TrimSpace(p.text())}, true
	case "organizations":
		org := map[string]any{}
		for _, prop := range entry.props {
			if prop.name == "ORG" {
				parts := splitComponents(prop.value, ';')
				if v := strings.TrimSpace(parts[0]); v != "" {
					org["name"] = v
				}
				if len(parts) > 1 && strings.TrimSpace(parts[1]) != "" {
					org["department"] = strings.TrimSpace(parts[1])
				}
			} else if v := strings.TrimSpace(prop.text()); v != "" {
				org["title"] = v
			}
		}
		return org, len(org) > 0
	case "emailAddresses":
		value := strings.TrimSpace(p.text())
		return withPrimary(withType(map[string]any{"value": value}, googleType(p, googleEmailTypesBack)), p), value != ""
	case "phoneNumbers":
		value := strings.TrimSpace(p.text())
		return withPrimary(withType(map[string]any{"value": value}, googleType(p, googlePhoneTypesBack)), p), value != ""
	case "addresses":
		parts := splitComponents(p.value, ';')
		for len(parts) < 7 {
			parts = append(parts, "")
		}
		address := map[string]any{}
		for i, key := range []string{"poBox", "extendedAddress", "streetAddress", "city", "region", "postalCode", "country"} {
			if v := strings.TrimSpace(parts[i]); v != "" {
				address[key] = v
			}
		}
		if len(address) == 0 {
			return nil, false
		}
		return withPrimary(withType(address, googleType(p, googleEmailTypesBack)), p), true
	case "urls":
		value := strings.TrimSpace(p.text())
		return withType(map[string]any{"value": value}, googleType(p, googleEmailTypesBack)), value != ""
	case "imClients":
		scheme, username, found := strings.Cut(strings.TrimSpace(p.text()), ":")
		if !found {
			scheme, username = "", scheme
		}
		protocol := googleIMProtocols[strings.ToLower(scheme)]
		if protocol == "" {
			protocol = strings.TrimSpace(p.label)
		}
		if username = strings.TrimSpace(username); username == "" {
			return nil, false
		}
		im := map[string]any{"username": username}
		if protocol != "" {
			im["protocol"] = protocol
		}
		return im, true
	case "birthdays":
		if date, ok := parseCardDate(p.text()); ok {
			return map[string]any{"date": date}, true
		}
		text := strings.TrimSpace(p.text())
		return map[string]any{"text": text}, text != ""
	case "events":
		date, ok := parseCardDate(p.text())
		if !ok {
			return nil, false
		}
		t := "anniversary"
		if p.name == "X-ABDATE" {
			t = strings.TrimSpace(p.label)
		}
		return withType(map[string]any{"date": date}, t), true
	case "relations":
		person := strings.TrimSpace(p.text())
		return withType(map[string]any{"person": person}, strings.TrimSpace(p.label)), person != ""
	case "biographies":
		value := strings.TrimSpace(p.text())
		return map[string]any{"value": value, "contentType": "TEXT_PLAIN"}, value != ""
	case "memberships":
		group := strings.TrimSpace(p.text())
		if !strings.HasPrefix(group, "contactGroups/") {
			return nil, false
		}
		return map[string]any{"contactGroupMembership": map[string]any{"contactGroupResourceName": group}}, true
	}
	return nil, false
}

// parseCardDate reads a vCard date: full (19850412, 1985-04-12) or without a
// year (--0412, --04-12).
func parseCardDate(value string) (*GoogleDate, bool) {
	value = strings.TrimSpace(value)
	if t, _, ok := strings.Cut(value, "T"); ok {
		value = t
	}
	yearless := strings.HasPrefix(value, "--")
	digits := strings.ReplaceAll(strings.TrimPrefix(value, "--"), "-", "")
	for _, r := range digits {
		if r < '0' || r > '9' {
			return nil, false
		}
	}
	date := &GoogleDate{}
	switch {
	case yearless && len(digits) == 4:
		date.Month, _ = strconv.Atoi(digits[:2])
		date.Day, _ = strconv.Atoi(digits[2:])
	case !yearless && len(digits) == 8:
		date.Year, _ = strconv.Atoi(digits[:4])
		date.Month, _ = strconv.Atoi(digits[4:6])
		date.Day, _ = strconv.Atoi(digits[6:])
	default:
		return nil, false
	}
	if googleDate(date) == "" {
		return nil, false
	}
	return date, true
}

// googleCardOnly are the properties of a Google card that carry no person
// field of their own.
var googleCardOnly = []string{"BEGIN", "END", "VERSION", "PRODID", "REV", "UID", "KIND", "PHOTO", "X-GOOGLE-RESOURCE"}

// KeepUnmappedProperties adds to card, Google's copy of a contact, the
// properties of local, the Outpost copy, that Google has no field for, so a
// vCard property only Outpost can keep survives Google's changes. Grouped
// properties stay out, since their labels belong to the ones Google maps.
func KeepUnmappedProperties(card, local string) string {
	mapped := slices.Clone(googleCardOnly)
	for _, field := range personFields {
		mapped = append(mapped, field.props...)
	}
	for _, prop := range parseCard(card) {
		mapped = append(mapped, prop.name)
	}
	unfolded := strings.NewReplacer("\r\n ", "", "\r\n\t", "", "\n ", "", "\n\t", "").Replace(local)
	var kept []string
	for _, line := range strings.Split(unfolded, "\n") {
		line = strings.TrimSuffix(line, "\r")
		head, _, ok := splitContentLine(line)
		if !ok {
			continue
		}
		name := strings.ToUpper(splitHead(head)[0])
		if strings.Contains(name, ".") || slices.Contains(mapped, name) {
			continue
		}
		kept = append(kept, line)
	}
	end := strings.LastIndex(card, "END:VCARD")
	if len(kept) == 0 || end < 0 {
		return card
	}
	return card[:end] + strings.Join(kept, "\r\n") + "\r\n" + card[end:]
}
