package calendar

import (
	"strings"
	"unicode/utf8"
)

// NormalizeRemote restores CRLF line endings. XML parsing folds the CRLF
// that CalDAV providers send inside calendar-data to LF.
func NormalizeRemote(raw string) string {
	return strings.ReplaceAll(strings.ReplaceAll(raw, "\r\n", "\n"), "\n", "\r\n")
}

// volatileProperties are the properties a CalDAV provider may rewrite when it
// stores an object, without the object's content changing.
var volatileProperties = map[string]bool{"DTSTAMP": true, "LAST-MODIFIED": true, "CREATED": true, "SEQUENCE": true, "PRODID": true}

// SameRemote reports whether a provider copy holds the object Outpost sent,
// ignoring line folding and the stamps providers rewrite on store.
func SameRemote(remote, sent string) bool {
	return remoteContent(remote) == remoteContent(sent)
}

func remoteContent(raw string) string {
	unfolded := strings.NewReplacer("\r\n ", "", "\r\n\t", "").Replace(NormalizeRemote(raw))
	var kept []string
	for _, line := range strings.Split(unfolded, "\r\n") {
		name, _, _ := strings.Cut(line, ":")
		name, _, _ = strings.Cut(name, ";")
		if line == "" || volatileProperties[strings.ToUpper(name)] {
			continue
		}
		kept = append(kept, line)
	}
	return strings.Join(kept, "\r\n")
}

// InspectRemote reads one object from an external CalDAV collection. It
// reports false for an object without events, such as a task, which Outpost
// leaves untouched.
func InspectRemote(raw string) (Payload, bool, error) {
	if !utf8.ValidString(raw) {
		return Payload{}, true, ErrInvalidFeed
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return Payload{}, true, err
	}
	if len(cal.Events()) == 0 {
		return Payload{}, false, nil
	}
	_, payload, err := projectCalendar(cal, raw)
	return payload, true, err
}
