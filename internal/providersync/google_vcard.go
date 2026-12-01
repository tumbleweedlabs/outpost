package providersync

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/google/uuid"
)

// googleUIDSpace names the UUIDs derived from Google resource names, so a
// contact keeps its UID across full listings, expired sync tokens and new
// sign-ins.
var googleUIDSpace = uuid.MustParse("4f1b7d7e-6a34-5c55-9d3e-2b0f8e6c1a90")

// GoogleUID is the vCard UID of a Google contact or contact group.
func GoogleUID(resourceName string) string {
	return "urn:uuid:" + uuid.NewSHA1(googleUIDSpace, []byte(resourceName)).String()
}

// GoogleResourceProperty names the Google contact or contact group a card
// mirrors. Only cards built from Google carry it.
const GoogleResourceProperty = "X-GOOGLE-RESOURCE"

// GoogleCardResource is the Google resource name a card mirrors, or empty
// for a card that does not come from Google.
func GoogleCardResource(card string) string {
	for line := range strings.SplitSeq(card, "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimRight(line, "\r"), GoogleResourceProperty+":"); ok {
			return rest
		}
	}
	return ""
}

// GoogleCards maps an account's contacts and groups to canonical vCards keyed
// by href under people, the People API address. Contacts become vCard 4.0
// cards that keep every group membership as an X-GOOGLE-GROUP resource
// name. The User's own groups become Apple-style group cards listing their
// members by UID, the format Outpost uses for Contact Groups. Contacts come
// first, so a group's members exist when it is applied. The result is
// deterministic, so each card's digest doubles as its etag.
func GoogleCards(people string, contacts []GoogleContact, groups []GoogleContactGroup) []Object {
	if len(contacts) == 0 {
		// Groups alone are not mirrored: a listing that lost every contact
		// then reads as empty, and the unexpected-empty guard can hold it.
		return []Object{}
	}
	contacts = slices.Clone(contacts)
	slices.SortFunc(contacts, func(a, b GoogleContact) int { return strings.Compare(a.ResourceName, b.ResourceName) })
	userGroups := make(map[string]GoogleContactGroup)
	for _, group := range groups {
		if group.UserGroup() {
			userGroups[group.ResourceName] = group
		}
	}
	members := make(map[string][]string)
	objects := make([]Object, 0, len(contacts)+len(userGroups))
	for _, contact := range contacts {
		uid := contact.UID()
		for _, membership := range contact.Memberships {
			if _, ok := userGroups[membership.Group()]; ok && !slices.Contains(members[membership.Group()], uid) {
				members[membership.Group()] = append(members[membership.Group()], uid)
			}
		}
		objects = append(objects, googleCardObject(people+contact.ResourceName, googleContactCard(contact, uid)))
	}
	names := make([]string, 0, len(userGroups))
	for name := range userGroups {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		objects = append(objects, googleCardObject(people+name, googleGroupCard(userGroups[name], members[name])))
	}
	return objects
}

// GoogleGroupCard is the card of one of the User's groups with the given
// member UIDs, as GoogleCards builds it.
func GoogleGroupCard(people string, group GoogleContactGroup, members []string) Object {
	return googleCardObject(people+group.ResourceName, googleGroupCard(group, slices.Clone(members)))
}

// GoogleContactCard is the card of one contact, as GoogleCards builds it.
func GoogleContactCard(people string, contact GoogleContact) Object {
	return googleCardObject(people+contact.ResourceName, googleContactCard(contact, contact.UID()))
}

func googleCardObject(href, data string) Object {
	sum := sha256.Sum256([]byte(data))
	return Object{Href: href, ETag: `"` + hex.EncodeToString(sum[:16]) + `"`, Data: data}
}

func googleGroupCard(group GoogleContactGroup, members []string) string {
	slices.Sort(members)
	var out strings.Builder
	out.WriteString("BEGIN:VCARD\r\nVERSION:3.0\r\n")
	name := escapeText(truncateRunes(group.DisplayName(), 128))
	writeICalLine(&out, "UID:"+group.UID())
	writeICalLine(&out, "FN:"+name)
	writeICalLine(&out, "N:"+name+";;;;")
	out.WriteString("X-ADDRESSBOOKSERVER-KIND:group\r\n")
	for _, uid := range members {
		writeICalLine(&out, "X-ADDRESSBOOKSERVER-MEMBER:"+uid)
	}
	writeICalLine(&out, GoogleResourceProperty+":"+escapeText(group.ResourceName))
	out.WriteString("END:VCARD\r\n")
	return out.String()
}

// vcardWriter numbers the property groups that carry custom labels.
type vcardWriter struct {
	out   strings.Builder
	items int
}

func (w *vcardWriter) line(line string) { writeICalLine(&w.out, line) }

// labeled writes one property with either vCard TYPE values or, for a label
// vCard has no type for, an X-ABLABEL in the same property group.
func (w *vcardWriter) labeled(name, params, label, value string) {
	if label == "" {
		w.line(name + params + ":" + value)
		return
	}
	w.items++
	group := "item" + strconv.Itoa(w.items) + "."
	w.line(group + name + params + ":" + value)
	w.line(group + "X-ABLABEL:" + escapeText(label))
}

// typeParam is the TYPE parameter for vCard TYPE values, if any.
func typeParam(types string) string {
	if types == "" {
		return ""
	}
	return ";TYPE=" + types
}

// googleLabel maps Google's canonical type to vCard TYPE values, or returns
// the label to show instead. other and empty types carry no label.
func googleLabel(googleType, formatted string, types map[string]string) (string, string) {
	if mapped, ok := types[googleType]; ok {
		return mapped, ""
	}
	switch googleType {
	case "", "other":
		return "", ""
	}
	label := strings.TrimSpace(formatted)
	if label == "" {
		label = googleType
	}
	return "", truncateRunes(label, 64)
}

var (
	googleEmailTypes = map[string]string{"home": "home", "work": "work"}
	googlePhoneTypes = map[string]string{
		"home": "home,voice", "work": "work,voice", "mobile": "cell", "homeFax": "home,fax", "workFax": "work,fax",
		"otherFax": "fax", "pager": "pager", "workMobile": "work,cell", "workPager": "work,pager",
	}
	googleSiteTypes = map[string]string{"home": "home", "work": "work"}
)

func googleContactCard(contact GoogleContact, uid string) string {
	w := &vcardWriter{}
	w.out.WriteString("BEGIN:VCARD\r\nVERSION:4.0\r\n")
	w.line("UID:" + uid)
	w.line("FN:" + escapeText(truncateRunes(googleFormattedName(contact), 512)))
	if len(contact.Names) > 0 {
		n := contact.Names[0]
		w.line("N:" + strings.Join([]string{
			escapeText(n.FamilyName), escapeText(n.GivenName), escapeText(n.MiddleName), escapeText(n.HonorificPrefix), escapeText(n.HonorificSuffix),
		}, ";"))
	}
	for _, nickname := range contact.Nicknames {
		if value := strings.TrimSpace(nickname.Value); value != "" {
			w.line("NICKNAME:" + escapeText(value))
		}
	}
	for _, org := range contact.Organizations {
		if org.Name != "" || org.Department != "" {
			w.line("ORG:" + escapeText(org.Name) + optionalComponent(org.Department))
		}
		if title := strings.TrimSpace(org.Title); title != "" {
			w.line("TITLE:" + escapeText(title))
		}
	}
	for _, email := range contact.EmailAddresses {
		value := strings.TrimSpace(email.Value)
		if value == "" {
			continue
		}
		types, label := googleLabel(email.Type, email.FormattedType, googleEmailTypes)
		w.labeled("EMAIL", withPref(types, email.Metadata), label, escapeText(value))
	}
	for _, phone := range contact.PhoneNumbers {
		value := strings.TrimSpace(phone.Value)
		if value == "" {
			value = phone.CanonicalForm
		}
		if value == "" {
			continue
		}
		types, label := googleLabel(phone.Type, phone.FormattedType, googlePhoneTypes)
		w.labeled("TEL", withPref(types, phone.Metadata), label, escapeText(value))
	}
	for _, address := range contact.Addresses {
		parts := []string{address.PoBox, address.ExtendedAddress, address.StreetAddress, address.City, address.Region, address.PostalCode, address.Country}
		if strings.TrimSpace(strings.Join(parts, "")) == "" {
			// Only a free-form address: keep it as the street line.
			parts[2] = address.FormattedValue
		}
		if strings.TrimSpace(strings.Join(parts, "")) == "" {
			continue
		}
		for i := range parts {
			parts[i] = escapeText(parts[i])
		}
		types, label := googleLabel(address.Type, address.FormattedType, googleSiteTypes)
		w.labeled("ADR", withPref(types, address.Metadata), label, strings.Join(parts, ";"))
	}
	for _, url := range contact.URLs {
		value := strings.TrimSpace(url.Value)
		if value == "" {
			continue
		}
		types, label := googleLabel(url.Type, url.FormattedType, googleSiteTypes)
		w.labeled("URL", typeParam(types), label, escapeText(value))
	}
	for _, im := range contact.IMClients {
		if strings.TrimSpace(im.Username) == "" {
			continue
		}
		label := strings.TrimSpace(im.FormattedProtocol)
		if label == "" {
			label = im.Protocol
		}
		w.labeled("IMPP", "", truncateRunes(label, 64), escapeText(googleIMURI(im)))
	}
	for i, birthday := range contact.Birthdays {
		if i > 0 {
			break // A vCard has one birthday.
		}
		if value := googleDate(birthday.Date); value != "" {
			w.line("BDAY:" + value)
		} else if text := strings.TrimSpace(birthday.Text); text != "" {
			w.line("BDAY;VALUE=text:" + escapeText(text))
		}
	}
	for _, event := range contact.Events {
		value := googleDate(event.Date)
		if value == "" {
			continue
		}
		if event.Type == "anniversary" {
			w.line("ANNIVERSARY:" + value)
			continue
		}
		label := strings.TrimSpace(event.FormattedType)
		if label == "" {
			label = event.Type
		}
		w.labeled("X-ABDATE", "", truncateRunes(label, 64), value)
	}
	for _, relation := range contact.Relations {
		if strings.TrimSpace(relation.Person) == "" {
			continue
		}
		label := strings.TrimSpace(relation.FormattedType)
		if label == "" {
			label = relation.Type
		}
		w.labeled("RELATED;VALUE=text", "", truncateRunes(label, 64), escapeText(relation.Person))
	}
	for i, bio := range contact.Biographies {
		if i > 0 {
			break
		}
		if value := strings.TrimSpace(bio.Value); value != "" {
			w.line("NOTE:" + escapeText(value))
		}
	}
	for _, membership := range contact.Memberships {
		if group := membership.Group(); group != "" {
			w.line("X-GOOGLE-GROUP:" + escapeText(group))
		}
	}
	w.line(GoogleResourceProperty + ":" + escapeText(contact.ResourceName))
	if contact.Metadata != nil {
		for _, source := range contact.Metadata.Sources {
			if source.Type == "CONTACT" && source.UpdateTime != "" {
				if rev := googleStamp(source.UpdateTime); rev != "" {
					w.line("REV:" + rev)
				}
				break
			}
		}
	}
	w.out.WriteString("END:VCARD\r\n")
	return w.out.String()
}

// googleFormattedName is the contact's display name, falling back to what
// Google would show for an unnamed contact.
func googleFormattedName(contact GoogleContact) string {
	for _, name := range contact.Names {
		if value := strings.TrimSpace(name.DisplayName); value != "" {
			return value
		}
		parts := []string{name.HonorificPrefix, name.GivenName, name.MiddleName, name.FamilyName, name.HonorificSuffix}
		if value := strings.Join(strings.Fields(strings.Join(parts, " ")), " "); value != "" {
			return value
		}
		if value := strings.TrimSpace(name.UnstructuredName); value != "" {
			return value
		}
	}
	for _, org := range contact.Organizations {
		if value := strings.TrimSpace(org.Name); value != "" {
			return value
		}
	}
	for _, email := range contact.EmailAddresses {
		if value := strings.TrimSpace(email.Value); value != "" {
			return value
		}
	}
	for _, phone := range contact.PhoneNumbers {
		if value := strings.TrimSpace(phone.Value); value != "" {
			return value
		}
	}
	return "Unnamed contact"
}

func optionalComponent(value string) string {
	if value == "" {
		return ""
	}
	return ";" + escapeText(value)
}

// withPref adds vCard 4.0's PREF=1 to the value Google marks primary.
func withPref(types string, metadata *GoogleFieldMetadata) string {
	if metadata == nil || !metadata.Primary {
		return typeParam(types)
	}
	return typeParam(types) + ";PREF=1"
}

// googleDate formats a full or year-less date the vCard 4.0 way.
func googleDate(date *GoogleDate) string {
	if date == nil || date.Month < 1 || date.Month > 12 || date.Day < 1 || date.Day > 31 {
		return ""
	}
	if date.Year <= 0 || date.Year > 9999 {
		return fmt.Sprintf("--%02d%02d", date.Month, date.Day)
	}
	return fmt.Sprintf("%04d%02d%02d", date.Year, date.Month, date.Day)
}

// googleIMURI names an instant messaging account by its protocol's URI scheme.
func googleIMURI(im GoogleIM) string {
	scheme := map[string]string{
		"aim": "aim", "msn": "msnim", "yahoo": "ymsgr", "skype": "skype", "qq": "mqq", "googleTalk": "xmpp", "icq": "icq", "jabber": "xmpp",
	}[im.Protocol]
	if scheme == "" {
		scheme = "x-apple"
	}
	return scheme + ":" + strings.TrimSpace(im.Username)
}

func truncateRunes(value string, limit int) string {
	if runes := []rune(value); len(runes) > limit {
		return string(runes[:limit])
	}
	return value
}
