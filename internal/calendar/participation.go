package calendar

import (
	"errors"
	"strings"

	"github.com/emersion/go-ical"
)

// Participation statuses an account can give an event invitation.
const (
	ParticipationAccepted    = "accepted"
	ParticipationTentative   = "tentative"
	ParticipationDeclined    = "declined"
	ParticipationNeedsAction = "needs_action"
)

var participationStatus = map[string]string{
	ParticipationAccepted:    "ACCEPTED",
	ParticipationTentative:   "TENTATIVE",
	ParticipationDeclined:    "DECLINED",
	ParticipationNeedsAction: "NEEDS-ACTION",
}

// ErrNotInvited means the account is not among the event's attendees.
var ErrNotInvited = errors.New("this Calendar's account is not invited to the event")

// Participation is the response the attendee with this address gave the
// event, or "" when the address is not an attendee. A missing PARTSTAT
// means the invitation has no response yet.
func Participation(raw, address string) string {
	if address == "" {
		return ""
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return ""
	}
	events := cal.Events()
	if len(events) == 0 {
		return ""
	}
	master := events[0]
	for _, event := range events {
		if event.Props.Get(ical.PropRecurrenceID) == nil {
			master = event
			break
		}
	}
	key := AttendeeKey(address)
	for _, prop := range master.Props.Values(ical.PropAttendee) {
		email, ok := attendeeEmail(prop.Value)
		if !ok || AttendeeKey(email) != key {
			continue
		}
		status := strings.ToUpper(prop.Params.Get(ical.ParamParticipationStatus))
		for name, value := range participationStatus {
			if value == status {
				return name
			}
		}
		return ParticipationNeedsAction
	}
	return ""
}

// Respond records the attendee's response on every VEVENT of the object, so
// the answer covers the whole series. Every other line is kept as it was.
func Respond(raw, address, status string) (Payload, error) {
	partstat, ok := participationStatus[status]
	if !ok || status == ParticipationNeedsAction {
		return Payload{}, errors.New("choose accepted, tentative or declined")
	}
	if Participation(raw, address) == "" {
		return Payload{}, ErrNotInvited
	}
	key := AttendeeKey(address)
	edited := rewriteEventLines(raw, false, func(out *strings.Builder, line, name string, delimiter int) bool {
		if name != ical.PropAttendee {
			return false
		}
		email, ok := attendeeEmail(line[delimiter+1:])
		if !ok || AttendeeKey(email) != key {
			return false
		}
		header := withoutParam(line[:delimiter], ical.ParamParticipationStatus)
		writeContentLine(out, header+";"+ical.ParamParticipationStatus+"="+partstat+line[delimiter:])
		return true
	})
	return Inspect(edited)
}

// withoutParam drops one parameter from a property header, keeping quoted
// values intact.
func withoutParam(header, param string) string {
	start := strings.IndexByte(header, ';')
	if start < 0 {
		return header
	}
	var out strings.Builder
	out.WriteString(header[:start])
	quoted := false
	for end := start + 1; end <= len(header); end++ {
		if end < len(header) {
			if header[end] == '"' {
				quoted = !quoted
			}
			if quoted || header[end] != ';' {
				continue
			}
		}
		name, _, _ := strings.Cut(header[start+1:end], "=")
		if !strings.EqualFold(name, param) {
			out.WriteString(header[start:end])
		}
		start = end
	}
	return out.String()
}
