package contacts

import (
	"errors"
	"net/url"
	"strings"

	"github.com/google/uuid"
)

const appleGroupKind = "X-ADDRESSBOOKSERVER-KIND"
const appleMember = "X-ADDRESSBOOKSERVER-MEMBER"

// GroupCard is the projection of a separate vCard, including UIDs whose
// Contact cards have yet to arrive.
type GroupCard struct {
	UID        string
	Name       string
	MemberUIDs []string
}

// NewGroupCard uses the Apple vCard 3.0 group representation, including for
// groups with no members.
func NewGroupCard(uid, name string) string {
	return "BEGIN:VCARD\r\nVERSION:3.0\r\n" + fold("UID:"+escape.Replace(uid), "\r\n") +
		fold("FN:"+escape.Replace(name), "\r\n") + fold("N:"+escape.Replace(name)+";;;;", "\r\n") + appleGroupKind + ":group\r\nEND:VCARD\r\n"
}

// stripURNUUID removes one or more leading case-insensitive "urn:uuid:"
// prefixes when a non-blank remainder follows.
func stripURNUUID(value string) (string, bool) {
	bare := value
	stripped := false
	for len(bare) > len("urn:uuid:") && strings.EqualFold(bare[:len("urn:uuid:")], "urn:uuid:") {
		next := bare[len("urn:uuid:"):]
		if strings.TrimSpace(next) == "" {
			break
		}
		bare = next
		stripped = true
	}
	return bare, stripped
}

// CardRawUID returns the unescaped raw UID property value from a vCard,
// preserving its exact casing and any prefix as stored in the card.
func CardRawUID(card string) string {
	for line := range cardLines(card) {
		if _, _, kind, value := property(line); kind == "UID" {
			return unescape.Replace(value)
		}
	}
	return ""
}

// NormalizeUID matches UUID URNs, bare UUIDs, pre-Group local Contact IDs, and
// urn:uuid:-prefixed opaque UIDs used in Apple group member references.
// Raw Contact cards retain their original UID. Note: an externally issued
// non-UUID card carrying a literal "urn:uuid:<opaque>" UID is kept lossless
// per ADR-0004 while Apple group member lines strip leading "urn:uuid:" so it
// never doubles; iOS Contacts will not match that rare malformed form.
func NormalizeUID(value string) string {
	bare, strippedURN := stripURNUUID(value)
	candidate := strings.TrimPrefix(bare, "cnt_")
	if len(candidate) == 36 {
		if parsed, err := uuid.Parse(candidate); err == nil {
			return parsed.String()
		}
	}
	if strippedURN {
		return bare
	}
	return value
}

func ParseGroupCard(card string) (GroupCard, error) {
	var result GroupCard
	lines := physicalLines(card)
	endIndex := groupEndIndex(lines)
	if endIndex < 2 || strings.ContainsRune(card, 0) {
		return result, errors.New("expected one group vCard")
	}
	_, _, first, begin := property(lines[0])
	_, _, last, end := property(lines[endIndex])
	if first != "BEGIN" || last != "END" || !strings.EqualFold(begin, "VCARD") || !strings.EqualFold(end, "VCARD") {
		return result, errors.New("expected one group vCard")
	}
	seen := map[string]bool{}
	members := map[string]bool{}
	var version string
	for _, line := range lines[1:endIndex] {
		_, _, kind, value := property(line)
		switch kind {
		case "BEGIN", "END":
			return result, errors.New("expected one group vCard")
		case "FN", "UID", "VERSION", "KIND", appleGroupKind:
			if seen[kind] {
				if kind == "FN" {
					// vCard 4.0 may carry alternatives, such as localized names.
					continue
				}
				return result, errors.New("repeated group vCard property " + kind)
			}
			seen[kind] = true
			switch kind {
			case "FN":
				result.Name = unescape.Replace(value)
			case "UID":
				result.UID = NormalizeUID(unescape.Replace(value))
			case "VERSION":
				version = value
			default:
				if !strings.EqualFold(value, "group") {
					return result, errors.New("expected a group vCard")
				}
			}
		case "MEMBER", appleMember:
			if uid := NormalizeUID(unescape.Replace(value)); strings.TrimSpace(uid) != "" && !members[uid] {
				members[uid] = true
				result.MemberUIDs = append(result.MemberUIDs, uid)
			}
		}
	}
	if !seen["KIND"] && !seen[appleGroupKind] {
		return result, errors.New("expected a group vCard")
	}
	if (version != "3.0" && version != "4.0") || strings.TrimSpace(result.Name) == "" ||
		strings.TrimSpace(result.UID) == "" || strings.ContainsAny(result.UID, "\r\n") {
		return result, errors.New("group vCard requires a supported VERSION, an FN, and a UID")
	}
	return result, nil
}

func groupEndIndex(lines []string) int {
	end := len(lines) - 1
	for end >= 0 && strings.TrimSpace(lines[end]) == "" {
		end--
	}
	return end
}

// groupMemberKind follows the group's own marker: an Apple
// X-ADDRESSBOOKSERVER-KIND group lists X-ADDRESSBOOKSERVER-MEMBER lines and a
// KIND:group card lists MEMBER lines, whatever its VERSION says. A card with
// neither marker falls back to its version.
func groupMemberKind(lines []string) string {
	for _, line := range lines {
		switch _, _, kind, _ := property(line); kind {
		case appleGroupKind:
			return appleMember
		case "KIND":
			return "MEMBER"
		}
	}
	if cardVersion(lines) == "3.0" {
		return appleMember
	}
	return "MEMBER"
}

// EditGroupCard rewrites only a renamed FN and affected MEMBER lines. Keep
// the original representation, parameters, folding and unrelated extensions.
// The caller supplies a previously validated group card. Entries in add may
// carry the member card's raw UID (preserving exact casing for Apple-style
// X-ADDRESSBOOKSERVER-MEMBER references); remove accepts raw or normalized UIDs.
func EditGroupCard(card string, name *string, add, remove []string) string {
	lines := physicalLines(card)
	removed := map[string]bool{}
	for _, uid := range remove {
		removed[NormalizeUID(uid)] = true
	}
	present := map[string]bool{}
	ending := "\n"
	if strings.HasSuffix(lines[0], "\r\n") {
		ending = "\r\n"
	}
	renameFN, renameN := name, name
	memberKind := groupMemberKind(lines)
	endIndex := groupEndIndex(lines)
	rewrite := func(line, head, value string) string {
		if strings.HasSuffix(line, "\r\n") {
			return fold(head+":"+value, "\r\n")
		}
		return fold(head+":"+value, "\n")
	}
	var out strings.Builder
	for _, line := range lines[:endIndex] {
		head, _, kind, value := property(line)
		switch kind {
		case "FN":
			if renameFN != nil {
				line = rewrite(line, head, escape.Replace(*renameFN))
				renameFN = nil
			}
		case "N":
			if memberKind == appleMember && renameN != nil {
				line = rewrite(line, head, patchComponents(value, []*string{renameN}))
				renameN = nil
			}
		case "MEMBER", appleMember:
			uid := NormalizeUID(unescape.Replace(value))
			if removed[uid] {
				continue
			}
			present[uid] = true
		}
		out.WriteString(line)
	}
	for _, raw := range add {
		norm := NormalizeUID(raw)
		if strings.TrimSpace(norm) == "" || present[norm] {
			continue
		}
		present[norm] = true
		kind := memberKind
		var value string
		if memberKind == appleMember {
			// Apple Contacts strips urn:uuid: from X-ADDRESSBOOKSERVER-MEMBER
			// and matches the remainder against the person card's raw UID line.
			bare, _ := stripURNUUID(raw)
			value = escape.Replace("urn:uuid:" + bare)
		} else if parsed, err := uuid.Parse(norm); err == nil && len(norm) == 36 {
			value = parsed.URN()
		} else if parsed, err := url.Parse(raw); err == nil && parsed.IsAbs() {
			value = raw
		} else {
			// Standard MEMBER takes a URI (RFC 6350 §6.6.5). Fall back to the
			// Apple extension for non-URI opaque UIDs.
			kind = appleMember
			bare, _ := stripURNUUID(raw)
			value = escape.Replace("urn:uuid:" + bare)
		}
		out.WriteString(fold(kind+":"+value, ending))
	}
	for _, line := range lines[endIndex:] {
		out.WriteString(line)
	}
	return out.String()
}

// InlineCategories reads legacy labels without changing the underlying vCard
// or treating the labels as editable separate-card memberships.
func InlineCategories(card string) []string {
	labels := []string{}
	seen := map[string]bool{}
	for _, line := range physicalLines(card) {
		_, _, kind, value := property(line)
		if kind != "CATEGORIES" {
			continue
		}
		start := 0
		appendLabel := func(raw string) {
			label := strings.TrimSpace(unescape.Replace(raw))
			if label != "" && !seen[label] {
				seen[label] = true
				labels = append(labels, label)
			}
		}
		for i := 0; i < len(value); i++ {
			switch value[i] {
			case '\\':
				i++
			case ',':
				appendLabel(value[start:i])
				start = i + 1
			}
		}
		appendLabel(value[start:])
	}
	return labels
}
