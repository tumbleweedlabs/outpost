package contacts

import (
	"errors"
	"net/url"
	"strings"
	"unicode/utf8"
)

// ImportEntry retains the exact source bytes of each valid card. Warning
// entries also account for malformed records and text outside card boundaries.
type ImportEntry struct {
	Card    string
	Name    string
	UID     string
	Group   bool
	Warning string
}

const MaxImportEntries = 5000
const MaxImportBytes = 25 << 20

func ParseImport(source string) ([]ImportEntry, error) {
	source = strings.TrimPrefix(source, "\ufeff")
	entries := []ImportEntry{}
	var start, junk, offset int
	open := false
	for line := range strings.SplitAfterSeq(source, "\n") {
		marker := strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
		switch {
		case strings.EqualFold(marker, "BEGIN:VCARD"):
			if open {
				entries = append(entries, ImportEntry{Warning: "Missing END:VCARD before the next card."})
			} else if strings.TrimSpace(source[junk:offset]) != "" {
				entries = append(entries, ImportEntry{Warning: "Text outside a vCard was skipped."})
			}
			start, open = offset, true
		case open && strings.EqualFold(marker, "END:VCARD"):
			end := offset + len(line)
			entries = append(entries, parseImportCard(source[start:end]))
			junk, open = end, false
		}
		if len(entries) > MaxImportEntries {
			return nil, errors.New("the file contains more than 5,000 entries")
		}
		offset += len(line)
	}
	if open {
		entries = append(entries, ImportEntry{Warning: "Missing END:VCARD."})
	} else if strings.TrimSpace(source[junk:]) != "" {
		entries = append(entries, ImportEntry{Warning: "Text outside a vCard was skipped."})
	}
	if len(entries) > MaxImportEntries {
		return nil, errors.New("the file contains more than 5,000 entries")
	}
	return entries, nil
}

func parseImportCard(card string) ImportEntry {
	invalid := func(warning string) ImportEntry { return ImportEntry{Warning: warning} }
	if len(card) > 5<<20 {
		return invalid("A vCard must fit within 5 MiB.")
	}
	if !utf8.ValidString(card) || strings.ContainsRune(card, 0) {
		return invalid("A vCard must contain valid UTF-8 text.")
	}
	var entry ImportEntry
	var version string
	var hasFN, hasUID bool
	lines := physicalLines(card)
	if len(lines) < 3 || !strings.EqualFold(strings.TrimRight(lines[len(lines)-1], "\r\n"), "END:VCARD") {
		return invalid("Invalid vCard boundary.")
	}
	for _, line := range lines[1 : len(lines)-1] {
		head, _, kind, value := property(line)
		if head == "" || kind == "" || strings.ContainsAny(kind, " \t\r\n") {
			return invalid("A vCard property has an invalid content line.")
		}
		switch kind {
		case "BEGIN", "END":
			return invalid("Unexpected vCard boundary.")
		case "VERSION":
			if version != "" || (value != "3.0" && value != "4.0") {
				return invalid("Expected a single VERSION of 3.0 or 4.0.")
			}
			version = value
		case "FN":
			if !hasFN {
				entry.Name = unescape.Replace(value)
			}
			hasFN = true
		case "UID":
			entry.UID = NormalizeUID(unescape.Replace(value))
			if hasUID || strings.TrimSpace(entry.UID) == "" || strings.ContainsAny(entry.UID, "\r\n") {
				return invalid("Expected a single nonempty UID.")
			}
			hasUID = true
		case "KIND", appleGroupKind:
			entry.Group = entry.Group || strings.EqualFold(value, "group")
		}
	}
	if version == "" || !hasFN {
		return invalid("A vCard requires a supported VERSION and an FN property.")
	}
	if entry.Group {
		if len(card) > 1<<20 {
			return invalid("A group vCard must fit within 1 MiB.")
		}
		check := card
		if !hasUID {
			check = RewriteImportCard(card, "00000000-0000-4000-8000-000000000000", nil)
		}
		if _, err := ParseGroupCard(check); err != nil {
			return invalid(err.Error())
		}
	}
	if !hasUID {
		entry.Warning = "No UID. Outpost will assign one."
	}
	entry.Card = card
	return entry
}

// RewriteImportCard updates only the identity and relocated member references.
// An empty UID leaves the original UID spelling, parameters and folding intact.
func RewriteImportCard(card, uid string, remappedMembers map[string]string) string {
	if uid == "" && len(remappedMembers) == 0 {
		return card
	}
	lines := physicalLines(card)
	end := len(lines) - 1
	ending := "\n"
	if strings.HasSuffix(lines[0], "\r\n") {
		ending = "\r\n"
	}
	var out strings.Builder
	out.Grow(len(card))
	for _, line := range lines[:end] {
		head, _, kind, value := property(line)
		var replacement string
		switch kind {
		case "UID":
			if uid != "" {
				replacement, uid = uid, ""
				if parsed, err := url.Parse(replacement); err != nil || !parsed.IsAbs() {
					head = stripValueURIParam(head)
				}
			}
		case "MEMBER", appleMember:
			replacement = remappedMembers[NormalizeUID(unescape.Replace(value))]
		}
		if replacement != "" {
			lineEnding := "\n"
			if strings.HasSuffix(line, "\r\n") {
				lineEnding = "\r\n"
			}
			line = fold(head+":"+replacement, lineEnding)
		}
		out.WriteString(line)
	}
	if uid != "" {
		out.WriteString(fold("UID:"+uid, ending))
	}
	out.WriteString(lines[end])
	return out.String()
}
