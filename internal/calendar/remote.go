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
