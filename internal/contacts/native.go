package contacts

import (
	"strings"
)

// Cards Outpost writes to an external CardDAV Address Book follow the
// format that book already uses, so the provider and its other clients see
// the cards they expect.

// GroupStyle names how a separate group card marks itself.
type GroupStyle string

const (
	// GroupStyleApple is the vCard 3.0 X-ADDRESSBOOKSERVER-KIND group that
	// iCloud, macOS and many servers use.
	GroupStyleApple GroupStyle = "apple"
	// GroupStyleKind is the vCard 4.0 KIND:group card with MEMBER URIs.
	GroupStyleKind GroupStyle = "kind"
)

// CardVersion returns a card's VERSION value, or "" when it has none.
func CardVersion(card string) string {
	return cardVersion(physicalLines(card))
}

// NewCardVersion starts an empty person card in vCard 3.0 or 4.0.
func NewCardVersion(uid, version string) string {
	if version != "3.0" {
		return NewCard(uid)
	}
	return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:\r\nN:;;;;\r\nEND:VCARD\r\n"
}

// NewGroupCardStyle starts an empty group card in the given style.
func NewGroupCardStyle(uid, name string, style GroupStyle) string {
	if style != GroupStyleKind {
		return NewGroupCard(uid, name)
	}
	return "BEGIN:VCARD\r\nVERSION:4.0\r\nKIND:group\r\n" + fold("UID:"+escape.Replace(uid), "\r\n") +
		fold("FN:"+escape.Replace(name), "\r\n") + "END:VCARD\r\n"
}

// ConvertCard rewrites a person card in another vCard version. Properties
// keep their parameters and groups; dates, anniversaries, phone URIs and
// embedded media change to the target version's form. A card already in that
// version is returned unchanged.
func ConvertCard(card, version string) (string, error) {
	lines, from, err := mergeCardLines(card)
	if err != nil {
		return "", err
	}
	if from == version || (version != "3.0" && version != "4.0") {
		return card, nil
	}
	var template strings.Builder
	template.WriteString("BEGIN:VCARD\r\nVERSION:" + version + "\r\n")
	for _, raw := range lines {
		head, _, kind, value := property(raw)
		switch kind {
		case "UID", "FN", "N":
			template.WriteString(fold(head+":"+value, "\r\n"))
		}
	}
	template.WriteString("END:VCARD\r\n")
	merge, err := NewCardMerge(template.String())
	if err != nil {
		return "", err
	}
	if err := merge.Add(card); err != nil {
		return "", err
	}
	return merge.Card(), nil
}

// WireCard returns a card with CRLF line endings, as vCard requires on the
// wire. Cards read from a CardDAV REPORT arrive with bare LF because XML
// parsing normalizes line endings, and edits keep the stored ending.
func WireCard(card string) string {
	if !strings.Contains(card, "\n") || strings.Count(card, "\r\n") == strings.Count(card, "\n") {
		return card
	}
	return strings.ReplaceAll(strings.ReplaceAll(card, "\r\n", "\n"), "\n", "\r\n")
}

// volatileCardProperties are stamps CardDAV servers rewrite when they store a
// card.
var volatileCardProperties = map[string]bool{"REV": true, "PRODID": true}

// SameRemote reports whether a provider copy holds the card Outpost sent,
// ignoring line endings, folding, a byte-order mark, and the stamps
// providers rewrite on store.
func SameRemote(remote, sent string) bool {
	return remoteCardContent(remote) == remoteCardContent(sent)
}

func remoteCardContent(raw string) string {
	var kept []string
	for line := range cardLines(strings.TrimPrefix(raw, "\uFEFF")) {
		head, _, kind, value := property(line)
		if strings.TrimSpace(line) == "" || volatileCardProperties[kind] {
			continue
		}
		kept = append(kept, head+":"+value)
	}
	return strings.Join(kept, "\n")
}
