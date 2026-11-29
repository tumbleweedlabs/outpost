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

// NormalizeUID matches UUID URNs, bare UUIDs, and pre-Group local Contact IDs.
// Raw Contact cards retain their original UID. Other UIDs are opaque.
func NormalizeUID(value string) string {
	bare := value
	if len(bare) > len("urn:uuid:") && strings.EqualFold(bare[:len("urn:uuid:")], "urn:uuid:") {
		bare = bare[len("urn:uuid:"):]
	} else {
		bare = strings.TrimPrefix(bare, "cnt_")
	}
	if len(bare) == 36 {
		if parsed, err := uuid.Parse(bare); err == nil {
			return parsed.String()
		}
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
			if uid := NormalizeUID(unescape.Replace(value)); uid != "" && !members[uid] {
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
// The caller supplies a previously validated group card and normalized UIDs.
func EditGroupCard(card string, name *string, add, remove []string) string {
	lines := physicalLines(card)
	removed := map[string]bool{}
	for _, uid := range remove {
		removed[uid] = true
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
	for _, uid := range add {
		if present[uid] {
			continue
		}
		present[uid] = true
		kind, value := memberKind, uid
		if parsed, err := uuid.Parse(uid); err == nil && len(uid) == 36 {
			value = parsed.URN()
		} else if kind == "MEMBER" {
			// Standard MEMBER takes a URI. The Apple extension can represent
			// a text UID without inventing a URI that differs from the UID.
			if parsed, err := url.Parse(uid); err != nil || !parsed.IsAbs() {
				kind = appleMember
			}
		}
		if kind == appleMember {
			value = escape.Replace(value)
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
